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

function pick(section: unknown, key: string, fallback: number, min: number, max: number): number {
  const raw = section && typeof section === 'object' ? (section as Record<string, unknown>)[key] : undefined
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Read the `memory` section of /api/settings; missing or invalid values take the defaults. */
export function resolveMemoryLimits(section: unknown): MemoryLimits {
  return {
    maxMessages: pick(section, 'max_messages_per_session', DEFAULT_MEMORY_LIMITS.maxMessages, 1, 1_000_000),
    maxBytes: pick(section, 'max_mib_per_session', DEFAULT_MEMORY_LIMITS.maxBytes / MIB, 1, 65_536) * MIB,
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
