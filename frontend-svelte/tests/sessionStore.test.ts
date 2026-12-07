import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { DEBUG_RING_SIZE, MAX_PAYLOAD_CHARS } from '../src/lib/pure/sessionBuffer'
import { DEFAULT_MEMORY_LIMITS, type MemoryLimits } from '../src/lib/pure/memoryBudget'
import {
  appendSessionMessage,
  appendWSMessage,
  finalizeProjectLive,
  flushSessionBuffers,
  getSessionBufferStats,
  getSessionPageLimit,
  getSessionPaging,
  markSessionActive,
  markSessionInactive,
  PENDING_HARD_CAP,
  prependSessionMessages,
  releaseSession,
  sessionMessages,
  setBufferLimits,
  setSessionMessages,
  setTurnComplete,
  setWSDebugCapture,
  sweepSessionBuffers,
  syncSessionHistory,
  turnComplete,
  wsSessionMessages,
  type HistoryMessage,
} from '../src/lib/stores/session'

const limits: MemoryLimits = {
  ...DEFAULT_MEMORY_LIMITS,
  maxMessages: 10,
  idleMinutes: 1,
  maxInactiveSessions: 2,
}
const KEY = 'demo/demo/claude/s1'
const T0 = 1_700_000_000_000
const MINUTE = 60_000

function msg(id: string, done = true, extra: Partial<HistoryMessage> = {}): HistoryMessage {
  return { role: 'assistant', type: 'assistant', content: id, id, done, ...extra }
}

function published(key: string): HistoryMessage[] {
  const list = get(sessionMessages).get(key)
  if (!list) throw new Error(`${key} is not published`)
  return list
}

function ids(key: string): (string | undefined)[] {
  return published(key).map((m) => m.id)
}

function stat(key: string) {
  const entry = getSessionBufferStats().find((s) => s.key === key)
  if (!entry) throw new Error(`${key} has no buffer`)
  return entry
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  setBufferLimits(limits)
})

afterEach(() => {
  for (const s of getSessionBufferStats()) releaseSession(s.key)
  for (const key of get(wsSessionMessages).keys()) setWSDebugCapture(key, false)
  vi.useRealTimers()
})

describe('live frames', () => {
  it('publishes once per flush, merged by id in arrival order', () => {
    appendSessionMessage(KEY, msg('u1', false))
    appendSessionMessage(KEY, msg('a1', false))
    appendSessionMessage(KEY, msg('a1', true, { content: 'full' }))
    expect(get(sessionMessages).has(KEY)).toBe(false)

    flushSessionBuffers()
    expect(published(KEY).map((m) => [m.id, m.content, m.done])).toEqual([
      ['u1', 'u1', false],
      ['a1', 'full', true],
    ])
  })

  it('still drains on the timer when animation frames are not running', () => {
    appendSessionMessage(KEY, msg('a'))
    vi.advanceTimersByTime(1000)
    expect(ids(KEY)).toEqual(['a'])
  })

  it('closes streaming messages once the turn ends', () => {
    appendSessionMessage(KEY, msg('a', false))
    setTurnComplete(KEY, true)
    expect(published(KEY).map((m) => m.done)).toEqual([true])
  })

  it('leaves the frames of the next turn open', () => {
    appendSessionMessage(KEY, msg('a', false))
    setTurnComplete(KEY, true)
    appendSessionMessage(KEY, msg('b', false))
    flushSessionBuffers()
    expect(published(KEY).map((m) => m.done)).toEqual([true, false])
  })

  it('closes every session of a project after its socket reconnected', () => {
    appendSessionMessage(KEY, msg('s1', false))
    appendSessionMessage('demo/demo/claude/s2', msg('s2', false))
    appendSessionMessage('demo/demo/codex/s3', msg('s3', false))
    finalizeProjectLive('demo/demo/claude')
    flushSessionBuffers()
    expect(published(KEY)[0].done).toBe(true)
    expect(published('demo/demo/claude/s2')[0].done).toBe(true)
    expect(published('demo/demo/codex/s3')[0].done).toBe(false)
  })

  it('drains without waiting once the pending queue is at its hard cap', () => {
    setBufferLimits({ ...limits, maxMessages: PENDING_HARD_CAP * 2 })
    for (let i = 0; i < PENDING_HARD_CAP; i++) appendSessionMessage(KEY, msg(`f${i}`))
    expect(published(KEY)).toHaveLength(PENDING_HARD_CAP)
  })

  it('gives an id to a message that arrived without one, and keeps it', () => {
    const own = { role: 'user' as const, type: 'user' as const, content: 'hello' }
    appendSessionMessage(KEY, own)
    appendSessionMessage(KEY, { ...own, content: 'again' })
    flushSessionBuffers()
    const [first, second] = published(KEY)
    expect(first!.id).toMatch(/^local-\d+$/)
    expect(second!.id).not.toBe(first!.id)
    expect(own).not.toHaveProperty('id')
  })
})

describe('debug ring', () => {
  it('keeps frames only while the panel captures, bounded to the ring size', () => {
    appendWSMessage(KEY, msg('before'))
    setWSDebugCapture(KEY, true)
    appendWSMessage(KEY, msg('first'))
    appendWSMessage(KEY, msg('second'))
    for (let i = 0; i < DEBUG_RING_SIZE; i++) appendWSMessage(KEY, msg(`f${i}`))
    flushSessionBuffers()

    const ring = get(wsSessionMessages).get(KEY)!
    expect(ring).toHaveLength(DEBUG_RING_SIZE)
    expect(ring[0].id).toBe('f0')
    expect(ring.at(-1)?.id).toBe(`f${DEBUG_RING_SIZE - 1}`)

    setWSDebugCapture(KEY, false)
    expect(get(wsSessionMessages).has(KEY)).toBe(false)
  })

  it('cuts an oversized payload to the cap', () => {
    setWSDebugCapture(KEY, true)
    appendWSMessage(KEY, { ...msg('big'), content: 'x'.repeat(MAX_PAYLOAD_CHARS * 2) })
    flushSessionBuffers()
    const content = get(wsSessionMessages).get(KEY)![0].content
    expect(content.length).toBeLessThanOrEqual(MAX_PAYLOAD_CHARS)
    expect(content.endsWith(`\n...(truncated, ${MAX_PAYLOAD_CHARS * 2} chars total)`)).toBe(true)
  })
})

describe('history pages', () => {
  it('replaces on a fresh page and prepends older ones in front', () => {
    setSessionMessages(KEY, [msg('a'), msg('b')], true)
    expect(getSessionPaging(KEY)).toMatchObject({ hasMore: true })

    appendSessionMessage(KEY, msg('live', false))
    prependSessionMessages(KEY, [msg('c'), msg('d')])
    expect(ids(KEY)).toEqual(['c', 'd', 'a', 'b', 'live'])
    expect(getSessionPaging(KEY).hasMore).toBe(false)
  })

  it('reconciles a cached buffer with the newest page', () => {
    setSessionMessages(KEY, [msg('a'), msg('b')])
    appendSessionMessage(KEY, msg('x', false))
    syncSessionHistory(KEY, [msg('a'), msg('b'), msg('c')])
    expect(ids(KEY)).toEqual(['a', 'b', 'c', 'x'])
  })
})

describe('session lifecycle', () => {
  it('trims to the viewed cap while mounted and to the plain cap after leaving', () => {
    markSessionActive(KEY)
    const twelve = Array.from({ length: 12 }, (_, i) => msg(`m${i}`))
    setSessionMessages(KEY, twelve)
    expect(published(KEY)).toHaveLength(12)
    expect(stat(KEY)).toMatchObject({ active: true, limitMessages: 40, trimmed: 0 })

    markSessionInactive(KEY)
    expect(published(KEY)).toHaveLength(7)
    expect(stat(KEY)).toMatchObject({ active: false, limitMessages: 10, trimmed: 5 })
  })

  it('drops idle buffers and keeps the most recently used inactive ones', () => {
    const keys = ['demo/demo/claude/l1', 'demo/demo/claude/l2', 'demo/demo/claude/l3']
    for (const key of keys) {
      markSessionActive(key)
      setSessionMessages(key, [msg('m')])
      markSessionInactive(key)
      vi.advanceTimersByTime(10_000)
    }
    // Two inactive buffers fit; the least recently used one is gone
    expect(getSessionBufferStats().map((s) => s.key)).toEqual(keys.slice(1))
    expect(get(sessionMessages).has(keys[0])).toBe(false)

    vi.advanceTimersByTime(MINUTE)
    sweepSessionBuffers()
    expect(getSessionBufferStats()).toEqual([])
    expect(get(sessionMessages).has(keys[2])).toBe(false)
  })

  it('releases a session without keeping an empty buffer', () => {
    markSessionActive(KEY)
    markSessionInactive(KEY)
    expect(getSessionBufferStats()).toEqual([])

    setSessionMessages(KEY, [msg('a')])
    releaseSession(KEY)
    expect(get(sessionMessages).has(KEY)).toBe(false)
  })

  it('forgets the turn flag with the buffer', () => {
    setTurnComplete(KEY, false)
    releaseSession(KEY)
    expect(get(turnComplete).has(KEY)).toBe(false)
  })

  it('publishes the larger cap as soon as the session is viewed', () => {
    setSessionMessages(KEY, Array.from({ length: 9 }, (_, i) => msg(`m${i}`)), true)
    expect(getSessionPaging(KEY).capped).toBe(true)

    let updates = 0
    const unsub = sessionMessages.subscribe(() => {
      updates++
    })
    markSessionActive(KEY)
    unsub()
    expect(updates).toBe(2)
    expect(getSessionPaging(KEY)).toMatchObject({ hasMore: true, capped: false })
  })

  it('cuts idle buffers back once the limits tighten', () => {
    setSessionMessages(KEY, Array.from({ length: 8 }, (_, i) => msg(`m${i}`)))
    setBufferLimits({ ...limits, maxMessages: 4 })
    expect(published(KEY)).toHaveLength(3)
  })

  it('lets the viewed session load further as soon as the limits are raised', () => {
    markSessionActive(KEY)
    // Viewed cap is 40, loading stops at 36
    setSessionMessages(KEY, Array.from({ length: 36 }, (_, i) => msg(`m${i}`)), true)
    expect(getSessionPaging(KEY)).toMatchObject({ hasMore: true, capped: true })

    let updates = 0
    const unsub = sessionMessages.subscribe(() => {
      updates++
    })
    setBufferLimits({ ...limits, maxMessages: 100 })
    unsub()
    // The page learns the cap from a published buffer
    expect(updates).toBe(2)
    expect(getSessionPaging(KEY)).toMatchObject({ hasMore: true, capped: false })

    // Lowered again, the viewed buffer is left alone and stops loading
    setBufferLimits({ ...limits, maxMessages: 10 })
    expect(published(KEY)).toHaveLength(36)
    expect(getSessionPaging(KEY).capped).toBe(true)
  })

  it('keeps the next page inside the room left under the cap', () => {
    setSessionMessages(KEY, Array.from({ length: 8 }, (_, i) => msg(`m${i}`)), true)
    // Inactive cap 10, loading stops at 9
    expect(getSessionPageLimit(KEY, 1000)).toBe(1)
    markSessionActive(KEY)
    expect(getSessionPageLimit(KEY, 1000)).toBe(28)
    expect(getSessionPageLimit('demo/demo/claude/none', 500)).toBe(500)
  })
})
