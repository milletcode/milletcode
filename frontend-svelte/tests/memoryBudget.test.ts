import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MEMORY_LIMITS,
  MIB,
  followedMib,
  formatBytes,
  formatMemoryReport,
  historyLimitsValid,
  isOverBudget,
  memoryMibFor,
  readHistoryLimits,
  resolveMemoryLimits,
  type MemoryReport,
} from '../src/lib/pure/memoryBudget'

describe('resolveMemoryLimits', () => {
  it('takes the defaults when the section is missing or unusable', () => {
    expect(resolveMemoryLimits(undefined)).toEqual(DEFAULT_MEMORY_LIMITS)
    expect(resolveMemoryLimits(null)).toEqual(DEFAULT_MEMORY_LIMITS)
    expect(resolveMemoryLimits('nope')).toEqual(DEFAULT_MEMORY_LIMITS)
    expect(resolveMemoryLimits({ max_messages_per_session: 'abc', max_mib_per_session: null })).toEqual(
      DEFAULT_MEMORY_LIMITS,
    )
  })

  it('reads explicit values and keeps zero as a valid idle time', () => {
    const limits = resolveMemoryLimits({
      max_messages_per_session: 300,
      max_mib_per_session: 8,
      idle_minutes: 0,
      max_inactive_sessions: 2,
    })
    expect(limits).toEqual({ maxMessages: 300, maxBytes: 8 * MIB, idleMinutes: 0, maxInactiveSessions: 2 })
  })

  it('clamps out-of-range values instead of trusting them', () => {
    const limits = resolveMemoryLimits({
      max_messages_per_session: 0,
      max_mib_per_session: 1_000_000,
      idle_minutes: -5,
      max_inactive_sessions: 1_000_000,
    })
    expect(limits).toEqual({
      maxMessages: 1,
      maxBytes: 65_536 * MIB,
      idleMinutes: 0,
      maxInactiveSessions: 1000,
    })
  })

  it('accepts numeric strings and drops fractions', () => {
    expect(resolveMemoryLimits({ max_messages_per_session: '1500.9' }).maxMessages).toBe(1500)
  })
})

describe('readHistoryLimits / historyLimitsValid', () => {
  it('shows the two limits as written, in messages and MiB', () => {
    expect(readHistoryLimits({ max_messages_per_session: 20_000, max_mib_per_session: 240 })).toEqual({
      maxMessages: 20_000,
      maxMib: 240,
    })
  })

  it('falls back to the defaults and clamps like the buffers do', () => {
    expect(readHistoryLimits(undefined)).toEqual({ maxMessages: 2000, maxMib: 24 })
    expect(readHistoryLimits({ max_messages_per_session: 0, max_mib_per_session: 1_000_000 })).toEqual({
      maxMessages: 1,
      maxMib: 65_536,
    })
  })

  it('accepts whole numbers in range and nothing else', () => {
    expect(historyLimitsValid({ maxMessages: 2000, maxMib: 24 })).toBe(true)
    expect(historyLimitsValid({ maxMessages: 1_000_000, maxMib: 65_536 })).toBe(true)
    expect(historyLimitsValid({ maxMessages: 0, maxMib: 24 })).toBe(false)
    expect(historyLimitsValid({ maxMessages: 1_000_001, maxMib: 24 })).toBe(false)
    expect(historyLimitsValid({ maxMessages: 2000.5, maxMib: 24 })).toBe(false)
    expect(historyLimitsValid({ maxMessages: NaN, maxMib: 24 })).toBe(false)
    expect(historyLimitsValid({ maxMessages: 2000, maxMib: 0 })).toBe(false)
    expect(historyLimitsValid({ maxMessages: 2000, maxMib: 65_537 })).toBe(false)
  })
})

describe('memoryMibFor', () => {
  it('keeps the default ratio of 24 MiB per 2000 messages', () => {
    expect(memoryMibFor(2000)).toBe(24)
    expect(memoryMibFor(10_000)).toBe(120)
    expect(memoryMibFor(1_000_000)).toBe(12_000)
  })

  it('never drops below 1 MiB', () => {
    expect(memoryMibFor(1)).toBe(1)
    expect(memoryMibFor(0)).toBe(1)
  })
})

describe('followedMib', () => {
  it('follows the message count while the size still stands at the default ratio', () => {
    expect(followedMib(2000, 24, 20_000)).toBe(240)
    expect(followedMib(20_000, 240, 2000)).toBe(24)
  })

  it('stays as set once it was edited on its own', () => {
    expect(followedMib(2000, 32, 20_000)).toBe(32)
    expect(followedMib(2000, 32, 2000)).toBe(32)
  })
})

describe('formatMemoryReport', () => {
  const report: MemoryReport = {
    limits: { maxMessages: 2000, maxBytes: 24 * MIB, idleMinutes: 60, maxInactiveSessions: 6 },
    sessions: [
      {
        key: 'demo/demo/claude/default',
        messages: 1029,
        bytes: 1.5 * MIB,
        trimmed: 40,
        active: true,
        limitMessages: 8000,
        limitBytes: 96 * MIB,
      },
      {
        key: 'demo/demo/claude/other',
        messages: 2100,
        bytes: 200 * 1024,
        trimmed: 0,
        active: false,
        limitMessages: 2000,
        limitBytes: 24 * MIB,
      },
    ],
    totalMessages: 3129,
    totalBytes: 1.5 * MIB + 200 * 1024,
    transport: { frames: 4200, bytes: 3 * MIB, reconnects: 2 },
  }

  it('summarizes buffers, limits and transport on the first line', () => {
    const [summary] = formatMemoryReport(report).split('\n')
    expect(summary).toContain('buffers 2 (1 viewed)')
    expect(summary).toContain('3129 msgs')
    expect(summary).toContain('limits 2000 msgs / 24.0 MB')
    expect(summary).toContain('idle 60 min / keep 6')
    expect(summary).toContain('ws 4200 frames 3.0 MB')
    expect(summary).toContain('2 reconnects')
    expect(summary).not.toContain('heap')
  })

  it('lists each session and flags the ones past their budget', () => {
    const lines = formatMemoryReport(report).split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toBe(
      '  demo/demo/claude/default · 1029/8000 msgs · 1.5 MB/96.0 MB · trimmed 40 · viewed',
    )
    expect(lines[2]).toContain('demo/demo/claude/other · 2100/2000 msgs')
    expect(lines[2]).toContain('OVER')
  })

  it('adds the heap size when the browser reports one', () => {
    const withHeap = formatMemoryReport({ ...report, heapBytes: 70 * MIB })
    expect(withHeap.split('\n')[0]).toContain('heap 70.0 MB')
  })
})

describe('formatBytes / isOverBudget', () => {
  it('picks a readable unit', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(20 * 1024)).toBe('20.0 KB')
    expect(formatBytes(24 * MIB)).toBe('24.0 MB')
  })

  it('flags a session past either of its limits', () => {
    const base = { key: 'k', bytes: 100, trimmed: 0, active: false, limitMessages: 10, limitBytes: 1000 }
    expect(isOverBudget({ ...base, messages: 10 })).toBe(false)
    expect(isOverBudget({ ...base, messages: 11 })).toBe(true)
    expect(isOverBudget({ ...base, messages: 1, limitBytes: 99 })).toBe(true)
  })
})
