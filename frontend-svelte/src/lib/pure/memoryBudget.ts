/**
 * Memory budget for the browser-side conversation buffers.
 *
 * The limits mirror the backend `[memory]` config, which /api/settings serves
 * as the `memory` section. Every value is optional there: anything missing or
 * invalid falls back to the default below.
 */

export interface MemoryLimits {
  /** Messages kept per session; the session being viewed keeps ACTIVE_MULTIPLIER × this. */
  maxMessages: number
  /** Estimated payload bytes kept per session (same multiplier while viewed). */
  maxBytes: number
  /** A switched-away session's buffer is dropped after this many idle minutes; 0 = never. */
  idleMinutes: number
  /** How many switched-away session buffers are kept at most. */
  maxInactiveSessions: number
}

export const MIB = 1024 * 1024

export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  maxMessages: 2000,
  maxBytes: 24 * MIB,
  idleMinutes: 60,
  maxInactiveSessions: 6,
}

/** The largest values the Settings page writes for the two limits it shows; the backend checks the same. */
export const MEMORY_LIMIT_MAX = { messages: 1_000_000, mib: 65_536 } as const

/** The two limits the Settings page edits, the way it shows them: messages and MiB. */
export interface HistoryLimits {
  maxMessages: number
  maxMib: number
}

function pick(section: unknown, key: string, fallback: number, min: number, max: number): number {
  const raw = section && typeof section === 'object' ? (section as Record<string, unknown>)[key] : undefined
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Read the `memory` section of /api/settings; missing or invalid values take the defaults. */
export function resolveMemoryLimits(section: unknown): MemoryLimits {
  return {
    maxMessages: pick(section, 'max_messages_per_session', DEFAULT_MEMORY_LIMITS.maxMessages, 1, MEMORY_LIMIT_MAX.messages),
    maxBytes: pick(section, 'max_mib_per_session', DEFAULT_MEMORY_LIMITS.maxBytes / MIB, 1, MEMORY_LIMIT_MAX.mib) * MIB,
    idleMinutes: pick(section, 'idle_minutes', DEFAULT_MEMORY_LIMITS.idleMinutes, 0, 525_600),
    maxInactiveSessions: pick(
      section,
      'max_inactive_sessions',
      DEFAULT_MEMORY_LIMITS.maxInactiveSessions,
      0,
      1000,
    ),
  }
}

/** The two limits as the Settings page shows them; missing or invalid values take the defaults. */
export function readHistoryLimits(section: unknown): HistoryLimits {
  const limits = resolveMemoryLimits(section)
  return { maxMessages: limits.maxMessages, maxMib: limits.maxBytes / MIB }
}

/** Whether both limits are whole numbers the backend accepts. */
export function historyLimitsValid(limits: HistoryLimits): boolean {
  const inRange = (value: number, max: number): boolean => Number.isInteger(value) && value >= 1 && value <= max
  return inRange(limits.maxMessages, MEMORY_LIMIT_MAX.messages) && inRange(limits.maxMib, MEMORY_LIMIT_MAX.mib)
}

/** The size limit that goes with `messages` at the default ratio of 24 MiB per 2000 messages, at least 1 MiB. */
export function memoryMibFor(messages: number): number {
  const perMessage = DEFAULT_MEMORY_LIMITS.maxBytes / DEFAULT_MEMORY_LIMITS.maxMessages
  return Math.max(1, Math.round((messages * perMessage) / MIB))
}

/**
 * The size that goes with `messages` once the message count changes: the one
 * that went with `seenMessages` while `mib` still is that one, else `mib` as
 * edited on its own.
 */
export function followedMib(seenMessages: number, mib: number, messages: number): number {
  return mib === memoryMibFor(seenMessages) ? memoryMibFor(messages) : mib
}

export interface MemoryReportSession {
  key: string
  messages: number
  bytes: number
  /** Messages dropped from the head so far (loadable again from history). */
  trimmed: number
  active: boolean
  /** The cap this session is currently held to (viewed sessions get the multiplier). */
  limitMessages: number
  limitBytes: number
}

export interface MemoryReport {
  limits: MemoryLimits
  sessions: MemoryReportSession[]
  totalMessages: number
  totalBytes: number
  /** Inbound WS traffic since the last (re)connect. */
  transport: { frames: number; bytes: number; reconnects: number }
  /** `performance.memory` where available (Chromium only). */
  heapBytes?: number
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / MIB).toFixed(1)} MB`
}

export function isOverBudget(session: MemoryReportSession): boolean {
  return session.messages > session.limitMessages || session.bytes > session.limitBytes
}

/** One summary line followed by one line per session, for the debug panel. */
export function formatMemoryReport(report: MemoryReport): string {
  const viewed = report.sessions.filter((s) => s.active).length
  const summary =
    `buffers ${report.sessions.length} (${viewed} viewed) · ${report.totalMessages} msgs · ` +
    `${formatBytes(report.totalBytes)} · limits ${report.limits.maxMessages} msgs / ` +
    `${formatBytes(report.limits.maxBytes)} · idle ${report.limits.idleMinutes} min / keep ${report.limits.maxInactiveSessions} · ` +
    `ws ${report.transport.frames} frames ${formatBytes(report.transport.bytes)} · ` +
    `${report.transport.reconnects} reconnects` +
    (report.heapBytes !== undefined ? ` · heap ${formatBytes(report.heapBytes)}` : '')
  const lines = report.sessions.map(
    (s) =>
      `  ${s.key} · ${s.messages}/${s.limitMessages} msgs · ${formatBytes(s.bytes)}/${formatBytes(s.limitBytes)}` +
      `${s.trimmed > 0 ? ` · trimmed ${s.trimmed}` : ''}${s.active ? ' · viewed' : ''}${isOverBudget(s) ? ' · OVER' : ''}`,
  )
  return [summary, ...lines].join('\n')
}
