/**
 * WebSocket Connection Pool
 *
 * Manages per-project WebSocket connections.
 * Key format: "org/project/agent-type" (e.g. "smartcode/git-kanban/claude-code")
 *
 * Architecture: one WS connection per project+agent-type, with multiple
 * session-names as subscribers within that connection.
 *
 * The pool maintains a session→projectKey mapping so callers can send
 * messages by session_id without knowing the projectKey.
 *
 * A connection whose last subscriber left is closed after a short grace: the
 * server caps live connections at max_total_sessions, so an idle one would
 * hold a slot that the next project page needs.
 */

import { apiFetch } from './api'

type WSStatus = 'connecting' | 'connected' | 'disconnected'

type StatusListener = (status: WSStatus) => void

const wsPool = new Map<string, WebSocket>()
const subscribedSets = new Map<string, Set<string>>()
const statusMap = new Map<string, WSStatus>()
const statusListeners = new Map<string, Set<StatusListener>>()
const expectingReplay = new Map<string, Set<string>>()

// Broadcast-only connection: /ws/global carries approvals/questions/turn-complete
// to pages that hold no per-project connection. Distinct from the '__global__'
// listener key in subscribeWSStatus (which means "aggregate status").
export const GLOBAL_WS_KEY = '__global_ws__'

// Consecutive reconnect attempts per projectKey — drives the backoff below.
// Reset to zero whenever a connection opens successfully.
const reconnectAttempts = new Map<string, number>()

// Pending reconnect timer per projectKey. initWebSocket clears it so a manual
// retry never forks a second retry chain: each rejected attempt schedules its
// own timer, and two chains running in parallel collapse the ~12s backoff into
// a steady hammering of /api/ws-ticket.
const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearReconnectTimer(projectKey: string) {
  const timer = reconnectTimers.get(projectKey)
  if (timer !== undefined) {
    clearTimeout(timer)
    reconnectTimers.delete(projectKey)
  }
}

// A project connection whose last subscriber left. Closed after a grace so a
// same-project navigation (whose loadSession runs two fetches first) can still
// reuse it.
const IDLE_CLOSE_DELAY_MS = 1_000
const idleCloseTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearIdleClose(projectKey: string) {
  const timer = idleCloseTimers.get(projectKey)
  if (timer !== undefined) {
    clearTimeout(timer)
    idleCloseTimers.delete(projectKey)
  }
}

function scheduleIdleClose(projectKey: string) {
  if (idleCloseTimers.has(projectKey)) return
  idleCloseTimers.set(
    projectKey,
    setTimeout(() => {
      idleCloseTimers.delete(projectKey)
      closeWebSocket(projectKey)
    }, IDLE_CLOSE_DELAY_MS),
  )
}

// Bumped by initWebSocket and closeWebSocket: a ws-ticket fetch still in flight
// when its connection is closed (or superseded by a newer attempt) must not
// open a socket afterwards.
const connGeneration = new Map<string, number>()

function bumpGeneration(projectKey: string) {
  const generation = (connGeneration.get(projectKey) ?? 0) + 1
  connGeneration.set(projectKey, generation)
  return generation
}

// One rejection warning per projectKey per cooldown — the backend closes the
// connection right after the frame and backoff retries every ≤15s, so an
// unthrottled toast would spam the notification bar.
const REJECT_WARN_COOLDOWN_MS = 60_000
const lastRejectWarn = new Map<string, number>()

function shouldWarnRejected(projectKey: string): boolean {
  const now = Date.now()
  const last = lastRejectWarn.get(projectKey) ?? 0
  if (now - last < REJECT_WARN_COOLDOWN_MS) return false
  lastRejectWarn.set(projectKey, now)
  return true
}

// Session → projectKey mapping for routing messages
const sessionToProject = new Map<string, string>()

// Global message handler (set by App.tsx)
let onMessage: ((msg: any) => void) | null = null

export function setWSMessageHandler(handler: (msg: any) => void) {
  onMessage = handler
}

function setStatus(projectKey: string, status: WSStatus) {
  statusMap.set(projectKey, status)
  const listeners = statusListeners.get(projectKey)
  if (listeners) {
    listeners.forEach((fn) => fn(status))
  }
}

export function getWSStatus(projectKey?: string): WSStatus {
  if (projectKey) {
    return statusMap.get(projectKey) || 'disconnected'
  }
  // Aggregate: connected if ANY session-capable connection is connected.
  // The broadcast-only global channel is excluded — it cannot carry client
  // traffic (approvals etc.), so counting it would mask real disconnections.
  // Idle project connections are released, so a page holding none (session
  // list) legitimately reads 'disconnected' and must fall back to REST.
  const statuses = [...statusMap.entries()]
    .filter(([key]) => key !== GLOBAL_WS_KEY)
    .map(([, status]) => status)
  if (statuses.includes('connected')) return 'connected'
  if (statuses.includes('connecting')) return 'connecting'
  return 'disconnected'
}

export function subscribeWSStatus(projectKey: string | undefined, fn: StatusListener) {
  const key = projectKey || '__global__'
  if (!statusListeners.has(key)) {
    statusListeners.set(key, new Set())
  }
  statusListeners.get(key)!.add(fn)
  // Immediately fire with current status
  fn(getWSStatus(projectKey))
  return () => {
    statusListeners.get(key)?.delete(fn)
  }
}

/**
 * Initialize a WebSocket connection for a specific project+agent-type.
 * The session WS cannot use Basic auth (browser WS API cannot set headers),
 * so a one-time ticket is minted over an authenticated REST call first.
 */
export function initWebSocket(projectKey: string, opts?: { manual?: boolean }) {
  clearReconnectTimer(projectKey)
  clearIdleClose(projectKey)
  const generation = bumpGeneration(projectKey)
  // A user-clicked retry must surface the rejection again even if the automatic
  // reconnect loop toasted within the cooldown — the throttle is for machines,
  // not for people asking "is it still full?".
  if (opts?.manual) lastRejectWarn.delete(projectKey)

  const existing = wsPool.get(projectKey)
  if (existing && (existing.readyState === WebSocket.CONNECTING || existing.readyState === WebSocket.OPEN)) {
    return
  }

  // Clean up old connection if any
  if (existing) {
    existing.onclose = null
    existing.onerror = null
    existing.onopen = null
    existing.onmessage = null
    existing.close()
  }

  setStatus(projectKey, 'connecting')

  apiFetch('/api/ws-ticket', { method: 'POST' })
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`ws-ticket ${res.status}`))))
    .then(({ ticket }) => {
      if (connGeneration.get(projectKey) !== generation) return
      connectWithTicket(projectKey, ticket)
    })
    .catch(() => {
      if (connGeneration.get(projectKey) !== generation) return
      setStatus(projectKey, 'disconnected')
    })
}

/**
 * Open the broadcast-only global connection (App mounts once, lives app-long).
 */
export function initGlobalWebSocket() {
  initWebSocket(GLOBAL_WS_KEY)
}

function connectWithTicket(projectKey: string, ticket: string) {
  // A newer connection attempt may already be in flight for this key.
  const current = wsPool.get(projectKey)
  if (current && (current.readyState === WebSocket.CONNECTING || current.readyState === WebSocket.OPEN)) {
    return
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const path = projectKey === GLOBAL_WS_KEY ? '/ws/global' : `/ws/${projectKey}`
  const url = `${protocol}//${window.location.host}${path}?ticket=${encodeURIComponent(ticket)}`

  const ws = new WebSocket(url)
  wsPool.set(projectKey, ws)
  if (!subscribedSets.has(projectKey)) {
    subscribedSets.set(projectKey, new Set())
  }
  if (!expectingReplay.has(projectKey)) {
    expectingReplay.set(projectKey, new Set())
  }

  ws.onopen = () => {
    reconnectAttempts.delete(projectKey)
    setStatus(projectKey, 'connected')
    // Re-subscribe sessions that were tracked before reconnect
    const subscribed = subscribedSets.get(projectKey) || new Set()
    const idsToResubscribe = [...subscribed]
    subscribed.clear()
    idsToResubscribe.forEach((sessionId) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'subscribe_session',
          session_id: sessionId,
        }))
        subscribed.add(sessionId)
      }
    })
  }

  ws.onclose = () => {
    setStatus(projectKey, 'disconnected')
    wsPool.delete(projectKey)
    // Exponential backoff (3s → 6s → 12s → 15s cap): a flat 3s retry keeps
    // hammering /api/ws-ticket on bad mobile networks, which is exactly when
    // connections drop the most.
    const attempt = reconnectAttempts.get(projectKey) ?? 0
    const delay = Math.min(3000 * 2 ** attempt, 15000)
    reconnectAttempts.set(projectKey, attempt + 1)
    reconnectTimers.set(
      projectKey,
      setTimeout(() => {
        reconnectTimers.delete(projectKey)
        initWebSocket(projectKey)
      }, delay),
    )
  }

  ws.onerror = () => {
    ws.close()
  }

  ws.onmessage = (event) => {
    let msg: any
    try {
      msg = JSON.parse(event.data)
    } catch {
      // ignore parse errors
      return
    }
    if (msg.type === 'connection_rejected') {
      // Admission limit: the backend closes the connection right after this
      // frame. Throttle the toast, and pin the next reconnect to the long end
      // of the backoff (~12s) so freed slots are picked up without log spam.
      reconnectAttempts.set(projectKey, 2)
      if (shouldWarnRejected(projectKey) && onMessage) onMessage(msg)
      return
    }
    if (onMessage) onMessage(msg)
  }
}

/**
 * Register a session→projectKey mapping.
 */
export function registerSessionProject(sessionId: string, projectKey: string) {
  sessionToProject.set(sessionId, projectKey)
}

/**
 * Unregister a session.
 */
export function unregisterSession(sessionId: string) {
  sessionToProject.delete(sessionId)
}

/**
 * Look up the projectKey for a session.
 */
export function getProjectForSession(sessionId: string): string | null {
  return sessionToProject.get(sessionId) || null
}

/**
 * Check if a session is currently subscribed (receiving WS messages).
 */
export function isSessionSubscribed(sessionId: string): boolean {
  const key = sessionToProject.get(sessionId)
  if (!key) return false
  return subscribedSets.get(key)?.has(sessionId) ?? false
}

/**
 * Subscribe to a session on its project connection.
 */
export function subscribeSession(sessionId: string, projectKey: string) {
  registerSessionProject(sessionId, projectKey)
  clearIdleClose(projectKey)

  const subscribed = subscribedSets.get(projectKey) || new Set()
  subscribedSets.set(projectKey, subscribed)

  const replaySet = expectingReplay.get(projectKey) || new Set()
  expectingReplay.set(projectKey, replaySet)

  if (!subscribed.has(sessionId)) {
    replaySet.add(sessionId)
  }

  subscribed.add(sessionId)

  // If WS is already open, send subscribe immediately.
  // Otherwise, the session is registered and onopen will send it.
  const ws = wsPool.get(projectKey)
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'subscribe_session',
      session_id: sessionId,
    }))
  }
}

/**
 * Unsubscribe from a session. The project connection is released once its
 * last subscriber is gone (after IDLE_CLOSE_DELAY_MS).
 */
export function unsubscribeSession(sessionId: string, projectKey?: string) {
  const key = projectKey || sessionToProject.get(sessionId)
  if (!key) return

  subscribedSets.get(key)?.delete(sessionId)
  expectingReplay.get(key)?.delete(sessionId)

  const ws = wsPool.get(key)
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'unsubscribe_session',
      session_id: sessionId,
    }))
  }
  sessionToProject.delete(sessionId)

  if ((subscribedSets.get(key)?.size ?? 0) === 0) scheduleIdleClose(key)
}

/**
 * Send a message for a specific session. Routes to the correct connection.
 */
export function sendWSMessage(msg: any, projectKey?: string) {
  // If projectKey is provided, use it directly
  if (projectKey) {
    const ws = wsPool.get(projectKey)
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg))
    }
    return
  }
  // Otherwise, try to route by session_id
  const sessionId = msg.session_id
  if (sessionId) {
    const key = sessionToProject.get(sessionId)
    if (key) {
      const ws = wsPool.get(key)
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg))
      }
      return
    }
  }
  // Fallback: send on any connected session-capable WS. The broadcast-only
  // global channel must be skipped — the backend drains and drops all client
  // frames there, so an approve routed to it would vanish silently.
  for (const [key, ws] of wsPool.entries()) {
    if (key === GLOBAL_WS_KEY) continue
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg))
      return
    }
  }
}

/**
 * Close a project's WebSocket connection and cancel its pending reconnect.
 */
export function closeWebSocket(projectKey: string) {
  clearReconnectTimer(projectKey)
  clearIdleClose(projectKey)
  bumpGeneration(projectKey)
  reconnectAttempts.delete(projectKey)

  const ws = wsPool.get(projectKey)
  if (ws) {
    ws.onclose = null // prevent auto-reconnect
    ws.close()
    wsPool.delete(projectKey)
  }
  subscribedSets.delete(projectKey)
  expectingReplay.delete(projectKey)
  statusMap.delete(projectKey)
  setStatus(projectKey, 'disconnected')
}

/**
 * Check if a session is expecting replay (first output after subscribe).
 * Returns true on first call (consuming the flag), false on subsequent calls.
 */
export function consumeReplay(sessionId: string, projectKey?: string): boolean {
  const key = projectKey || sessionToProject.get(sessionId)
  if (!key) return false
  const replaySet = expectingReplay.get(key)
  if (replaySet && replaySet.has(sessionId)) {
    replaySet.delete(sessionId)
    return true
  }
  return false
}

/**
 * Clear replay flag for a session (e.g. on restart).
 */
export function clearReplay(sessionId: string, projectKey?: string) {
  const key = projectKey || sessionToProject.get(sessionId)
  if (key) {
    expectingReplay.get(key)?.delete(sessionId)
  }
}

/**
 * Get all active project keys.
 */
export function getActiveProjectKeys(): string[] {
  return [...wsPool.keys()]
}

/**
 * Get the count of active connections.
 */
export function getConnectionCount(): number {
  return wsPool.size
}

/**
 * Get the count of subscribed sessions across all connections.
 */
export function getSubscribedSessionCount(): number {
  let count = 0
  for (const set of subscribedSets.values()) {
    count += set.size
  }
  return count
}

/**
 * Get connection status map.
 */
export function getWSStatusMap(): Map<string, WSStatus> {
  return new Map(statusMap)
}
