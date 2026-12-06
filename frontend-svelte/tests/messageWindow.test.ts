import { describe, expect, it } from 'vitest'
import { WINDOW_SIZE, anchorWindow, expandUp, messageKey, reframeWindow, tailWindow } from '../src/lib/pure/messageWindow'

const KEYS = Array.from({ length: 200 }, (_, i) => `k${i}`)
const frozen = { following: false, viewChanged: false, reveal: false }

describe('tailWindow', () => {
  it('takes the newest messages and never goes below zero', () => {
    expect(tailWindow(1029)).toEqual({ from: 1029 - WINDOW_SIZE, to: 1029 })
    expect(tailWindow(40)).toEqual({ from: 0, to: 40 })
    expect(tailWindow(0)).toEqual({ from: 0, to: 0 })
  })
})

describe('anchorWindow', () => {
  it('shows the same messages once the list grew behind them', () => {
    expect(anchorWindow(120, 30, 50)).toEqual({ from: 30, to: 80 })
  })

  it('uncovers what was added above the anchor', () => {
    expect(anchorWindow(120, 30, 50, true)).toEqual({ from: 0, to: 80 })
    expect(anchorWindow(40, 30, 50, true)).toEqual({ from: 0, to: 40 })
  })

  it('falls back to the oldest messages when the anchor was dropped', () => {
    expect(anchorWindow(120, -1, 50)).toEqual({ from: 0, to: 50 })
    expect(anchorWindow(40, -1, 50)).toEqual({ from: 0, to: 40 })
  })
})

describe('expandUp', () => {
  it('grows upwards and stops at the first message', () => {
    expect(expandUp({ from: 230, to: 380 })).toEqual({ from: 130, to: 380 })
    expect(expandUp({ from: 60, to: 210 })).toEqual({ from: 0, to: 210 })
  })
})

describe('messageKey', () => {
  it('prefers the record id and falls back to the uuid', () => {
    expect(messageKey({ id: 'a-0', uuid: 'a' })).toBe('a-0')
    expect(messageKey({ uuid: 'a' })).toBe('a')
    expect(messageKey({})).toBeUndefined()
  })
})

describe('reframeWindow', () => {
  it('follows the tail, whatever the window showed before', () => {
    expect(reframeWindow(KEYS, { from: 10, to: 160 }, 'k10', { following: true, viewChanged: false, reveal: false })).toEqual({
      from: 200 - WINDOW_SIZE,
      to: 200,
    })
  })

  it('starts over from the tail when the view changed', () => {
    expect(reframeWindow(KEYS, { from: 10, to: 160 }, 'k10', { following: false, viewChanged: true, reveal: false })).toEqual({
      from: 200 - WINDOW_SIZE,
      to: 200,
    })
  })

  it('stays on the same messages while more arrive behind them', () => {
    const grown = [...KEYS, 'k200', 'k201']
    expect(reframeWindow(grown, { from: 50, to: 200 }, 'k50', frozen)).toEqual({ from: 50, to: 200 })
  })

  it('stays on the same messages when older ones were added in front of them', () => {
    const prepended = ['p0', 'p1', ...KEYS]
    expect(reframeWindow(prepended, { from: 50, to: 200 }, 'k50', frozen)).toEqual({ from: 52, to: 202 })
  })

  it('uncovers the older messages once a page landed in front of them', () => {
    const prepended = ['p0', 'p1', ...KEYS]
    expect(reframeWindow(prepended, { from: 50, to: 200 }, 'k50', { ...frozen, reveal: true })).toEqual({ from: 0, to: 202 })
  })

  it('shows the oldest messages once the head it started at was trimmed away', () => {
    const trimmed = KEYS.slice(40)
    expect(reframeWindow(trimmed, { from: 10, to: 160 }, 'k10', frozen)).toEqual({ from: 0, to: 150 })
  })

  it('never anchors on a message that carries no key', () => {
    const keys = [undefined, 'a', 'b', 'c', 'd']
    expect(reframeWindow(keys, { from: 3, to: 5 }, undefined, frozen)).toEqual({ from: 0, to: 2 })
    expect(reframeWindow(keys, { from: 3, to: 5 }, 'd', frozen)).toEqual({ from: 4, to: 5 })
  })
})
