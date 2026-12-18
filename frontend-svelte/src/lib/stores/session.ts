import { writable, derived } from 'svelte/store'
import { sortByRecent } from '../pure/sessionOrder'
import {
  DEBUG_RING_SIZE,
  appendLive,
  capFor,
  capPayload,
  createSessionBuffer,
  finalizeLive,
  historyPageLimit,
  pagingState,
  prependHistory,
  reconcileTail,
  setHistory,
  trimBuffer,
  type PagingState,
  type SessionBuffer,
} from '../pure/sessionBuffer'
import {
  DEFAULT_MEMORY_LIMITS,
  type MemoryLimits,
  type MemoryReportSession,
} from '../pure/memoryBudget'

export interface HistoryMessage {
  role: 'user' | 'assistant'
  type: 'user' | 'assistant'
  content: string
  timestamp?: number
  userType?: string
  uuid?: string
  parentUuid?: string
  /** Position of the record in the session history: the cursor for loading older pages. */
  seq?: number
  // --- New fields for better message handling ---
  id?: string          // Dedup key / Svelte {#each} key
  done?: boolean       // Streaming complete
  stopReason?: string | null  // Claude's reason for stopping this assistant message
  isError?: boolean    // Error flag
  toolName?: string    // Tool name (for tool_use)
  toolUseId?: string   // Links tool_use ↔ tool_result
}

export interface Session {
  /** Composite key: "org/project/agent-name/session-name" (primary identifier) */
  id: string
  /** Claude CLI UUID (used internally for --session-id/--resume, disk paths) */
  claude_session_id?: string
  /** @deprecated Use `id` — was separate composite key, now same as `id` */
  session_key?: string
  project_id: string | null
  agent_id: string
  status: string
  created_at: string
  prompt: string
  output: string
  create_time: number
  update_time: number
  /** Most recent activity (unix ms) as the backend has it in memory while it runs; not persisted, falls back to `update_time` */
  last_activity?: number
  /** Last crash/error reason (stderr tail) — persisted on the record, cleared when the session runs again */
  last_error?: string | null
}

// Writable stores
export const sessions = writable<Session[]>([])
export const activeSession = writable<string | null>(null)
export const viewMode = writable<'list' | 'card'>('list')
export const sessionMessages = writable<Map<string, HistoryMessage[]>>(new Map())
/** Newest WS frames per session — kept only while the debug panel is open. */
export const wsSessionMessages = writable<Map<string, HistoryMessage[]>>(new Map())

// Derived stores
export const sortedSessions = derived(sessions, ($sessions) => sortByRecent($sessions))

// Actions
export function setSessions(s: Session[]) {
  sessions.set(s)
}

export function addSession(session: Session) {
  sessions.update((current) => [...current, session])
}

export function setActiveSession(id: string | null) {
  activeSession.set(id)
}

export function setViewMode(mode: 'list' | 'card') {
  viewMode.set(mode)
}

export function updateSessionStatus(id: string, status: string) {
  sessions.update((current) =>
    current.map((s) => (s.id === id ? { ...s, status } : s))
  )
}

export function replaceOutput(id: string, text: string) {
  sessions.update((current) =>
    current.map((s) => (s.id === id ? { ...s, output: text } : s))
  )
}

export function appendOutput(id: string, text: string) {
  sessions.update((current) =>
    current.map((s) => (s.id === id ? { ...s, output: s.output + text } : s))
  )
}

// ---------------------------------------------------------------------------
// Conversation buffers
//
// Each session holds a bounded buffer (see pure/sessionBuffer). Live frames
// queue up and are merged once per animation frame, so a fast stream costs
// one store update per frame instead of one per message.
// ---------------------------------------------------------------------------

interface LiveSession {
  buf: SessionBuffer
  /** Live frames received since the last flush. */
  pending: HistoryMessage[]
}

const live = new Map<string, LiveSession>()
const debugRings = new Map<string, { items: HistoryMessage[]; dirty: boolean }>()

let limits: MemoryLimits = DEFAULT_MEMORY_LIMITS

/** requestAnimationFrame stops in background tabs: the timer keeps draining there. */
const FLUSH_FALLBACK_MS = 1_000
/** Both rAF and timers can be held off by a long task or a throttled tab. */
export const PENDING_HARD_CAP = 500

let flushFrame: number | undefined
let flushTimer: ReturnType<typeof setTimeout> | undefined

/** New limits apply at once: idle buffers past them are cut back. */
export function setBufferLimits(next: MemoryLimits) {
  limits = next
  for (const [id, s] of live) {
    if (s.buf.active) {
      // The page reads the cap off a published buffer: publish, so it takes the new one
      publish(id, s.buf)
      continue
    }
    const trimmed = trimBuffer(s.buf, limits)
    if (trimmed === s.buf) continue
    s.buf = trimmed
    publish(id, trimmed)
  }
}

export function getBufferLimits(): MemoryLimits {
  return limits
}

function ensure(id: string): LiveSession {
  let s = live.get(id)
  if (!s) {
    s = { buf: createSessionBuffer(), pending: [] }
    live.set(id, s)
  }
  return s
}

function publish(id: string, buf: SessionBuffer) {
  sessionMessages.update((map) => new Map(map).set(id, buf.messages))
}

/** Merge a session's pending frames into its buffer and publish the result. */
function drain(id: string): LiveSession | undefined {
  const s = live.get(id)
  if (!s || s.pending.length === 0) return s
  s.buf = appendLive(s.buf, s.pending, limits)
  s.pending = []
  publish(id, s.buf)
  return s
}

function scheduleFlush() {
  if (flushTimer !== undefined) return
  if (typeof requestAnimationFrame === 'function') {
    flushFrame = requestAnimationFrame(flushSessionBuffers)
  }
  flushTimer = setTimeout(flushSessionBuffers, FLUSH_FALLBACK_MS)
}

export function flushSessionBuffers() {
  if (flushFrame !== undefined) cancelAnimationFrame(flushFrame)
  if (flushTimer !== undefined) clearTimeout(flushTimer)
  flushFrame = undefined
  flushTimer = undefined
  for (const id of live.keys()) drain(id)
  for (const [id, ring] of debugRings) {
    if (!ring.dirty) continue
    ring.dirty = false
    wsSessionMessages.update((map) => new Map(map).set(id, ring.items.slice()))
  }
}

/** A whole page from the history API: replaces whatever was held before. */
export function setSessionMessages(id: string, messages: HistoryMessage[], hasMore = false) {
  const s = ensure(id)
  s.pending = []
  s.buf = setHistory(messages, hasMore, limits, s.buf.active)
  publish(id, s.buf)
}

/** Older history the user scrolled back to: goes in front, never trimmed away. */
export function prependSessionMessages(id: string, messages: HistoryMessage[], hasMore = false) {
  const s = drain(id)
  if (!s) return
  s.buf = prependHistory(s.buf, messages, hasMore)
  publish(id, s.buf)
}

/** Bring a cached buffer up to date with the newest history page. */
export function syncSessionHistory(id: string, latest: HistoryMessage[], hasMore = false) {
  const s = ensure(id)
  drain(id)
  s.buf = reconcileTail(s.buf, latest, hasMore, limits)
  publish(id, s.buf)
}

let nextLocalId = 0

export function appendSessionMessage(id: string, message: HistoryMessage) {
  const s = ensure(id)
  // The user's own message is shown before the CLI echoes it and carries no
  // id yet: it gets one, since the list and the window track messages by it.
  s.pending.push(message.id ? message : { ...message, id: `local-${nextLocalId++}` })
  if (s.pending.length >= PENDING_HARD_CAP) drain(id)
  else scheduleFlush()
}

export function appendWSMessage(id: string, message: HistoryMessage) {
  const ring = debugRings.get(id)
  if (!ring) return
  ring.items.push(capPayload(message))
  if (ring.items.length > DEBUG_RING_SIZE) ring.items.splice(0, ring.items.length - DEBUG_RING_SIZE)
  ring.dirty = true
  scheduleFlush()
}

/** Start or stop keeping this session's frames for the debug panel. */
export function setWSDebugCapture(id: string, on: boolean) {
  if (on) {
    if (!debugRings.has(id)) debugRings.set(id, { items: [], dirty: false })
  } else if (debugRings.delete(id)) {
    wsSessionMessages.update((map) => {
      const next = new Map(map)
      next.delete(id)
      return next
    })
  }
}

/** A session page is mounted on this session: its buffer gets the larger cap. */
export function markSessionActive(id: string) {
  const s = ensure(id)
  const now = Date.now()
  if (s.buf.active) {
    s.buf = { ...s.buf, lastTouched: now }
    return
  }
  // The larger cap applies from now on: publish so the readers re-check against it.
  s.buf = { ...s.buf, active: true, lastTouched: now }
  publish(id, s.buf)
}

/** The page moved away: apply the plain cap and let the sweep reclaim it later. */
export function markSessionInactive(id: string) {
  const s = drain(id)
  if (!s) return
  if (s.buf.messages.length === 0) {
    releaseSession(id)
    return
  }
  s.buf = trimBuffer({ ...s.buf, active: false, lastTouched: Date.now() }, limits)
  publish(id, s.buf)
  sweepSessionBuffers()
}

/** Drop a buffer together with its turn flag: a stale one would read as busy on return. */
function dropBuffer(id: string) {
  live.delete(id)
  sessionMessages.update((map) => {
    if (!map.has(id)) return map
    const next = new Map(map)
    next.delete(id)
    return next
  })
  turnComplete.update((map) => {
    if (!map.has(id)) return map
    const next = new Map(map)
    next.delete(id)
    return next
  })
}

export function releaseSession(id: string) {
  dropBuffer(id)
}

/** Switched-away buffers are dropped once idle, or past the LRU size. */
export function sweepSessionBuffers(now = Date.now()) {
  const idleMs = limits.idleMinutes * 60_000
  const inactive = [...live].filter(([, s]) => !s.buf.active)
  inactive.sort((a, b) => b[1].buf.lastTouched - a[1].buf.lastTouched)
  const dropped: string[] = []
  inactive.forEach(([id, s], rank) => {
    if (rank >= limits.maxInactiveSessions || (idleMs > 0 && now - s.buf.lastTouched >= idleMs)) {
      dropped.push(id)
    }
  })
  for (const id of dropped) dropBuffer(id)
}

/** The buffer as last published, pending frames excluded — safe to read while rendering. */
export function getCachedSession(id: string): SessionBuffer | undefined {
  return live.get(id)?.buf
}

export function getSessionPaging(id: string): PagingState {
  const s = live.get(id)
  return s ? pagingState(s.buf, limits) : { hasMore: false, capped: false }
}

/** Records to ask the history API for next: a page, kept inside the room left under the cap. */
export function getSessionPageLimit(id: string, pageSize: number): number {
  const s = live.get(id)
  return s ? historyPageLimit(s.buf, limits, pageSize) : pageSize
}

export function getSessionBufferStats(): MemoryReportSession[] {
  return [...live].map(([key, s]) => {
    const { maxMessages, maxBytes } = capFor(limits, s.buf.active)
    return {
      key,
      messages: s.buf.messages.length,
      bytes: s.buf.bytes,
      trimmed: s.buf.trimmed,
      active: s.buf.active,
      limitMessages: maxMessages,
      limitBytes: maxBytes,
    }
  })
}

/**
 * Authoritative turn-end flag per session, set by the CLI's `result` line.
 * Thread-based "last assistant stop_reason" detection misses cases like
 * interrupted turns that end on a user message.
 */
export const turnComplete = writable<Map<string, boolean>>(new Map())

export function setTurnComplete(id: string, complete: boolean) {
  turnComplete.update((map) => {
    const newMap = new Map(map)
    newMap.set(id, complete)
    return newMap
  })
  // The turn is over, so nothing in the buffer is streaming any more.
  if (complete) finalizeSessionMessages(id)
}

/** Close whatever is still marked streaming in this session — now, so that
 *  frames of the next turn stay open. */
export function finalizeSessionMessages(id: string) {
  const s = drain(id)
  if (!s) return
  const next = finalizeLive(s.buf)
  if (next === s.buf) return
  s.buf = next
  publish(id, next)
}

/** Frames sent while a project's socket was down are never replayed, so no
 *  later frame will close the messages that were streaming at the drop. */
export function finalizeProjectLive(projectKey: string) {
  const prefix = `${projectKey}/`
  for (const id of live.keys()) {
    if (id.startsWith(prefix)) finalizeSessionMessages(id)
  }
}

export async function fetchSessions() {
  try {
    const { apiFetch } = await import('$lib/api')
    const res = await apiFetch('/api/sessions')
    const data = await res.json()
    sessions.set(data)
  } catch {
    // ignore
  }
}
