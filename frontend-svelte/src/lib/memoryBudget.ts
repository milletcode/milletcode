import { apiFetch } from './api'
import { getBufferLimits, getSessionBufferStats, setBufferLimits, sweepSessionBuffers } from './stores/session'
import { getTransportStats } from './wsPool'
import { formatMemoryReport, isOverBudget, resolveMemoryLimits, type MemoryReport } from './pure/memoryBudget'

const SWEEP_INTERVAL_MS = 5 * 60_000
const WARN_INTERVAL_MS = 60_000

let lastWarnAt = 0

/** Read the `[memory]` limits into the buffers; true when they were read. */
export async function refreshBufferLimits(): Promise<boolean> {
  try {
    const res = await apiFetch('/api/settings')
    if (!res.ok) return false
    setBufferLimits(resolveMemoryLimits((await res.json()).memory))
    return true
  } catch {
    // The defaults stay in force.
    return false
  }
}

/** Read the `[memory]` limits and start releasing idle session buffers. */
export async function initMemoryBudget() {
  setInterval(() => sweepSessionBuffers(), SWEEP_INTERVAL_MS)
  await refreshBufferLimits()
}

/** Snapshot for the debug panel; warns when a buffer is past its budget. */
export function getMemoryReport(): MemoryReport {
  const sessions = getSessionBufferStats()
  const heapBytes = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
    ?.usedJSHeapSize
  const report: MemoryReport = {
    limits: getBufferLimits(),
    sessions,
    totalMessages: sessions.reduce((sum, s) => sum + s.messages, 0),
    totalBytes: sessions.reduce((sum, s) => sum + s.bytes, 0),
    transport: getTransportStats(),
    ...(heapBytes !== undefined ? { heapBytes } : {}),
  }
  const now = Date.now()
  if (sessions.some(isOverBudget) && now - lastWarnAt >= WARN_INTERVAL_MS) {
    lastWarnAt = now
    console.warn('[memory] session buffer over budget\n' + formatMemoryReport(report))
  }
  return report
}
