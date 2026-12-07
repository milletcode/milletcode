import { describe, expect, it } from 'vitest'
import {
  ACTIVE_MULTIPLIER,
  MAX_PAYLOAD_CHARS,
  appendLive,
  capFor,
  capPayload,
  createSessionBuffer,
  estimateMessageBytes,
  finalizeLive,
  historyPageLimit,
  pagingState,
  prependHistory,
  reconcileTail,
  setHistory,
  trimBuffer,
  type SessionBuffer,
} from '../src/lib/pure/sessionBuffer'
import { DEFAULT_MEMORY_LIMITS, type MemoryLimits } from '../src/lib/pure/memoryBudget'
import type { HistoryMessage } from '../src/lib/stores/session'

const limits: MemoryLimits = { ...DEFAULT_MEMORY_LIMITS, maxMessages: 100, maxBytes: 100_000 }
const NOW = 1_700_000_000_000

function msg(id: string, content = 'x'.repeat(10), extra: Partial<HistoryMessage> = {}): HistoryMessage {
  return { role: 'assistant', type: 'assistant', content, id, done: true, ...extra }
}

function range(from: number, to: number): HistoryMessage[] {
  return Array.from({ length: to - from }, (_, i) => msg(`m${from + i}`))
}

/** Messages of identical size (fixed-width ids) for byte-limit arithmetic. */
function uniform(count: number, from = 0): HistoryMessage[] {
  return Array.from({ length: count }, (_, i) => msg(`m${String(from + i).padStart(4, '0')}`))
}

/** A record as the history API pages it: every one carries its `seq`. */
function rec(id: string, seq: number, content = 'x'.repeat(10), extra: Partial<HistoryMessage> = {}): HistoryMessage {
  return { ...msg(id, content, extra), seq }
}

/** What the page shows the moment the user hits send: no id the agent confirms. */
function ownCopy(id: string, content: string): HistoryMessage {
  return { role: 'user', type: 'user', content, id, done: true }
}

/** The same message once the agent wrote it to disk. */
function userRec(id: string, seq: number, content: string, uuid: string): HistoryMessage {
  return { ...ownCopy(id, content), seq, uuid }
}

function ids(buf: SessionBuffer): (string | undefined)[] {
  return buf.messages.map((m) => m.id)
}

describe('capPayload', () => {
  it('leaves short and non-string payloads alone', () => {
    const short = msg('a', 'hello')
    expect(capPayload(short)).toBe(short)
    const odd = { ...msg('b'), content: [{ type: 'text' }] } as unknown as HistoryMessage
    expect(capPayload(odd)).toBe(odd)
  })

  it('cuts a long payload to the cap and says how long it was', () => {
    const out = capPayload(msg('a', 'y'.repeat(MAX_PAYLOAD_CHARS * 2)))
    expect(out.content.length).toBeLessThanOrEqual(MAX_PAYLOAD_CHARS)
    expect(out.content.startsWith('y'.repeat(100))).toBe(true)
    expect(out.content.endsWith(`\n...(truncated, ${MAX_PAYLOAD_CHARS * 2} chars total)`)).toBe(true)
  })
})

describe('estimateMessageBytes', () => {
  it('counts two bytes per character plus a fixed overhead', () => {
    const base = estimateMessageBytes(msg('a', ''))
    expect(estimateMessageBytes(msg('a', 'x'.repeat(50)))).toBe(base + 100)
    expect(estimateMessageBytes(msg('longer-id', ''))).toBeGreaterThan(base)
  })
})

describe('setHistory', () => {
  it('keeps a page that fits and takes has_more from the server', () => {
    const buf = setHistory(range(0, 50), true, limits, false, NOW)
    expect(ids(buf)).toHaveLength(50)
    expect(buf).toMatchObject({ trimmed: 0, hasMore: true, active: false, lastTouched: NOW })
    expect(buf.bytes).toBeGreaterThan(0)
  })

  it('trims an oversized first page from the head and marks it loadable', () => {
    const buf = setHistory(range(0, 130), false, limits, false, NOW)
    expect(ids(buf)).toEqual(ids({ messages: range(55, 130) } as SessionBuffer))
    expect(buf).toMatchObject({ trimmed: 55, hasMore: true })
  })

  it('drops records whole, so the head seq can load the dropped ones back', () => {
    const small = { ...limits, maxMessages: 10 }
    const blocks = [
      ...['s0', 's1', 's2', 's3'].map((id, seq) => ({ ...msg(id), seq })),
      ...['b0', 'b1', 'b2', 'b3'].map((id) => ({ ...msg(id), seq: 4 })),
      ...['s5', 's6', 's7', 's8'].map((id, i) => ({ ...msg(id), seq: 5 + i })),
    ]
    const buf = setHistory(blocks, true, small, false, NOW)
    expect(ids(buf)).toEqual(['s5', 's6', 's7', 's8'])
    expect(buf).toMatchObject({ trimmed: 8, hasMore: true })
    expect(pagingState(buf, small).headSeq).toBe(5)
  })
})

describe('appendLive', () => {
  it('merges by id and appends what is new', () => {
    const buf = appendLive(setHistory([msg('a'), msg('b')], true, limits), [
      msg('c', 'fresh', { done: false }),
      msg('b', 'streamed', { done: false }),
      msg('d'),
    ], limits, NOW)
    expect(ids(buf)).toEqual(['a', 'b', 'c', 'd'])
    expect(buf.messages[1]).toMatchObject({ content: 'streamed', done: false })
    expect(buf.hasMore).toBe(true)
  })

  it('merges a frame against one pushed earlier in the same batch', () => {
    const buf = appendLive(setHistory([msg('a')], false, limits), [
      msg('b', 'first', { done: false }),
      msg('b', 'second'),
    ], limits)
    expect(buf.messages.map((m) => [m.id, m.content])).toEqual([['a', 'xxxxxxxxxx'], ['b', 'second']])
  })

  it('cuts back to 75% of the cap once past it', () => {
    const small = { ...limits, maxMessages: 10 }
    const buf = appendLive(setHistory(range(0, 8), false, small), range(8, 12), small, NOW)
    expect(ids(buf)).toEqual(ids({ messages: range(5, 12) } as SessionBuffer))
    expect(buf).toMatchObject({ trimmed: 5, hasMore: true })
  })

  it('lets the session being viewed run to the multiplied cap', () => {
    const small = { ...limits, maxMessages: 10 }
    const active = { ...setHistory(range(0, 8), false, small), active: true }
    const buf = appendLive(active, range(8, 12), small, NOW)
    expect(buf.messages).toHaveLength(12)
    expect(buf.trimmed).toBe(0)
    expect(capFor(small, true)).toEqual({ maxMessages: 40, maxBytes: 400_000 })
    expect(capFor(small, false).maxMessages * ACTIVE_MULTIPLIER).toBe(40)
  })

  it('trims on the byte limit as well', () => {
    // Same-size messages so the arithmetic stays obvious: cap = 20 messages worth.
    const perMessage = estimateMessageBytes(uniform(1)[0])
    const tight = { ...limits, maxMessages: 10_000, maxBytes: perMessage * 20 }
    const buf = appendLive(setHistory(uniform(10), false, tight), uniform(20, 10), tight, NOW)
    expect(buf.messages).toHaveLength(15)
    expect(buf.bytes).toBe(perMessage * 15)
    expect(buf.trimmed).toBe(15)
  })

  it('keeps the newest message even when it alone exceeds the cap', () => {
    const huge = msg('huge', 'z'.repeat(5_000))
    const tight = { ...limits, maxMessages: 10_000, maxBytes: 1_024 }
    const buf = appendLive(setHistory([msg('a'), msg('b')], false, tight), [huge], tight, NOW)
    expect(ids(buf)).toEqual(['huge'])
    expect(buf.bytes).toBe(estimateMessageBytes(huge))
  })

  it('does nothing for an empty batch', () => {
    const buf = setHistory(range(0, 3), false, limits)
    expect(appendLive(buf, [], limits, NOW)).toBe(buf)
  })
})

describe('trimBuffer', () => {
  it('returns the same buffer while within its cap', () => {
    const buf = setHistory(range(0, 100), false, limits)
    expect(trimBuffer(buf, limits)).toBe(buf)
  })

  it('applies the plain cap once a session is no longer being viewed', () => {
    const small = { ...limits, maxMessages: 10 }
    let buf = { ...setHistory(range(0, 30), false, limits), active: true }
    buf = trimBuffer(buf, small)
    expect(buf.messages).toHaveLength(30)
    buf = trimBuffer({ ...buf, active: false }, small)
    expect(buf.messages).toHaveLength(7)
    expect(buf.trimmed).toBe(23)
  })
})

describe('prependHistory', () => {
  it('puts the older page in front without trimming and keeps the trim counter', () => {
    const buf = { ...setHistory(range(100, 130), true, limits), trimmed: 10 }
    const out = prependHistory(buf, range(0, 100), false, NOW)
    expect(ids(out)[0]).toBe('m0')
    expect(out.messages).toHaveLength(130)
    expect(out).toMatchObject({ trimmed: 10, hasMore: false, lastTouched: NOW })
  })

  it('only updates has_more when the page is empty', () => {
    const buf = setHistory(range(0, 3), true, limits)
    expect(prependHistory(buf, [], false, NOW)).toMatchObject({ messages: buf.messages, hasMore: false })
  })
})

describe('finalizeLive', () => {
  it('closes every unfinished message once the turn ends', () => {
    const buf = setHistory([msg('a', 'x', { done: false }), msg('b')], false, limits)
    expect(finalizeLive(buf).messages.map((m) => m.done)).toEqual([true, true])
  })

  it('returns the same buffer when nothing is streaming', () => {
    const buf = setHistory([msg('a')], false, limits)
    expect(finalizeLive(buf)).toBe(buf)
  })
})

describe('reconcileTail', () => {
  it('leaves an up-to-date cache alone', () => {
    const buf = setHistory([msg('a'), msg('b')], true, limits)
    const out = reconcileTail(buf, [msg('a'), msg('b')], true, limits, NOW)
    expect(ids(out)).toEqual(['a', 'b'])
    expect(out.hasMore).toBe(true)
  })

  it('appends the records that arrived while the session was not watched', () => {
    const buf = setHistory([msg('a'), msg('b')], false, limits)
    const out = reconcileTail(buf, [msg('a'), msg('b'), msg('c'), msg('d')], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('refreshes the cached copy of a record that was still streaming', () => {
    const buf = setHistory([msg('a', 'partial', { done: false })], false, limits)
    const out = reconcileTail(buf, [msg('a', 'complete', { done: true })], false, limits, NOW)
    expect(out.messages[0]).toMatchObject({ content: 'complete', done: true })
  })

  it('keeps live frames that raced ahead of the fetch after the inserted ones', () => {
    const buf = appendLive(setHistory([msg('a')], false, limits), [msg('x', 'live', { done: false })], limits)
    const out = reconcileTail(buf, [msg('a'), msg('b'), msg('c')], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'b', 'c', 'x'])
  })

  it('fills the gap a dropped socket left between held records, in order', () => {
    const buf = setHistory([msg('a'), msg('c'), msg('x', 'live', { done: false })], false, limits)
    const out = reconcileTail(buf, [msg('a'), msg('b'), msg('c'), msg('d')], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'b', 'c', 'd', 'x'])
  })

  it('puts records older than a trimmed head in front of it', () => {
    const buf = setHistory([msg('c'), msg('d')], true, limits)
    const out = reconcileTail(buf, [msg('a'), msg('b'), msg('c'), msg('d')], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('leaves records older than the page alone when the page starts later', () => {
    const buf = setHistory([rec('old1', 10), rec('old2', 11), rec('c', 12)], true, limits)
    const out = reconcileTail(buf, [rec('c', 12), rec('d', 13)], false, limits, NOW)
    expect(ids(out)).toEqual(['old1', 'old2', 'c', 'd'])
  })

  it('replaces a cache that has nothing in common with the current page', () => {
    const buf = setHistory([rec('old1', 1), rec('old2', 2)], false, limits)
    const out = reconcileTail(buf, [rec('new1', 1), rec('new2', 2)], true, limits, NOW)
    expect(ids(out)).toEqual(['new1', 'new2'])
    expect(out).toMatchObject({ hasMore: true, trimmed: 0 })
  })

  it('treats an empty cache as a plain first page', () => {
    const out = reconcileTail(createSessionBuffer(true), [msg('a')], false, limits, NOW)
    expect(ids(out)).toEqual(['a'])
    expect(out.active).toBe(true)
  })

  it("lets the record on disk take the page's own copy of a sent message", () => {
    // Sent from the page, answered live; the newest page then holds the
    // message under the uuid the agent gave it, plus that same turn.
    const buf = appendLive(setHistory([rec('a', 1)], false, limits), [ownCopy('local-0', 'how do I scroll back?'), msg('u9-0', 'reply', { uuid: 'u9' })], limits)
    const page = [rec('a', 1), userRec('u8-0', 2, 'how do I scroll back?', 'u8')]
    const out = reconcileTail(buf, page, false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'u8-0', 'u9-0'])
  })

  it("keeps the page's copy of a message the agent has not written yet", () => {
    const buf = appendLive(setHistory([rec('a', 1)], false, limits), [ownCopy('local-0', 'still on its way')], limits)
    const out = reconcileTail(buf, [rec('a', 1)], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'local-0'])
  })

  it("drops the page's copies one for one when the same text was sent twice", () => {
    const buf = appendLive(setHistory([rec('a', 1)], false, limits), [ownCopy('local-0', 'continue'), ownCopy('local-1', 'continue')], limits)
    const page = [rec('a', 1), userRec('u7-0', 2, 'continue', 'u7')]
    const out = reconcileTail(buf, page, false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'u7-0', 'local-1'])
  })

  it('keeps the copy of a message sent again while an earlier record with the same text is held', () => {
    // "go on" was sent once and is on disk; sent again, the second is still
    // on its way when the newest page arrives.
    const earlier = userRec('u3-0', 2, 'go on', 'u3')
    const buf = appendLive(setHistory([rec('a', 1), earlier], false, limits), [ownCopy('local-0', 'go on')], limits)
    const out = reconcileTail(buf, [rec('a', 1), earlier], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'u3-0', 'local-0'])
  })

  it('never lets an earlier record with the same text take the copy of a later send', () => {
    // A turn run from elsewhere put "next" between a and b, missed over a
    // dropped socket; the copy in the buffer is a later send from this page.
    const buf = appendLive(setHistory([rec('a', 1), rec('b', 3)], false, limits), [ownCopy('local-0', 'next'), msg('c')], limits)
    const page = [rec('a', 1), userRec('u5-0', 2, 'next', 'u5'), rec('b', 3), rec('c', 4)]
    const out = reconcileTail(buf, page, false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'u5-0', 'b', 'local-0', 'c'])
  })

  it('takes a message the agent confirmed for a record, whatever it says', () => {
    const confirmed = msg('u9-0', 'as you wish', { uuid: 'u9', role: 'user', type: 'user' })
    const buf = appendLive(setHistory([rec('a', 1)], false, limits), [confirmed], limits)
    const page = [rec('a', 1), userRec('u8-0', 2, 'as you wish', 'u8')]
    const out = reconcileTail(buf, page, false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'u8-0', 'u9-0'])
  })

  it('replaces a buffer that was cut back to live frames, which have no cursor', () => {
    const small = { ...limits, maxMessages: 10 }
    const buf = appendLive(createSessionBuffer(false), range(0, 12), small)
    expect(buf).toMatchObject({ hasMore: true, trimmed: 5 })
    // The newest page covers the tail only: the head it leaves is older than it.
    const out = reconcileTail(buf, [rec('m9', 9), rec('m10', 10), rec('m11', 11)], true, small, NOW)
    expect(ids(out)).toEqual(['m9', 'm10', 'm11'])
    expect(out).toMatchObject({ hasMore: true, trimmed: 0, active: false })
    expect(pagingState(out, small).headSeq).toBe(9)
  })

  it('keeps the live frames newer than the page when it replaces a cut-back buffer', () => {
    const small = { ...limits, maxMessages: 10 }
    const cut = appendLive(createSessionBuffer(false), range(0, 12), small)
    const buf = appendLive(cut, [msg('m12', 'still streaming', { done: false })], small)
    const out = reconcileTail(buf, [rec('m9', 9), rec('m10', 10), rec('m11', 11)], true, small, NOW)
    expect(ids(out)).toEqual(['m9', 'm10', 'm11', 'm12'])
    expect(out.messages[3].done).toBe(false)
    expect(out.trimmed).toBe(0)
  })

  it('keeps every frame still on their way when the page has nothing in common with a cut-back buffer', () => {
    // A long reply whose lines reach disk only once it ends: the page knows
    // the question, none of the frames the buffer kept.
    const small = { ...limits, maxMessages: 10 }
    const cut = appendLive(createSessionBuffer(false), range(0, 12), small)
    const buf = appendLive(cut, [msg('m12', 'still streaming', { done: false })], small)
    const out = reconcileTail(buf, [userRec('u1-0', 0, 'go on', 'u1')], true, small, NOW)
    expect(ids(out)).toEqual(['u1-0', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12'])
    expect(out.messages.at(-1)?.done).toBe(false)
    expect(out.hasMore).toBe(true)
  })

  it('takes the copy of a follow-up queued into a running turn for the record written after the run', () => {
    // Sent with Append while the agent was busy: the copy sits between the
    // frames of that run, its record comes last on disk.
    const first = msg('u9-0', 'part 1', { uuid: 'u9' })
    const second = msg('u9-1', 'part 2', { uuid: 'u9' })
    const buf = appendLive(setHistory([rec('a', 1)], false, limits), [first, ownCopy('local-0', 'and also'), second], limits)
    const page = [rec('a', 1), { ...first, seq: 2 }, { ...second, seq: 3 }, userRec('u8-0', 4, 'and also', 'u8')]
    const out = reconcileTail(buf, page, false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'u9-0', 'u9-1', 'u8-0'])
  })

  it('keeps a queued follow-up whose record is not written yet when the page replaces the buffer', () => {
    // Same as above in a buffer of frames only: the newest page covers the end
    // of the run and takes the buffer's place, but the copy still stands for a
    // message the agent has yet to answer.
    const small = { ...limits, maxMessages: 10 }
    const cut = appendLive(createSessionBuffer(false), range(0, 12), small)
    const buf = appendLive(cut, [ownCopy('local-0', 'and also'), msg('m12', 'part')], small)
    const page = range(9, 13).map((m, i) => ({ ...m, seq: 9 + i }))
    const out = reconcileTail(buf, page, true, small, NOW)
    expect(ids(out)).toEqual(['m9', 'm10', 'm11', 'm12', 'local-0'])
    expect(pagingState(out, small)).toMatchObject({ hasMore: true, headSeq: 9 })
  })

  it('keeps a follow-up appended to a running turn though the page starts after the frames before it', () => {
    // A long run, still going: the newest page begins after the frames that
    // came before the follow-up, so no held record vouches for it.
    const frames = Array.from({ length: 50 }, (_, i) => msg(`u1-${i + 1}`, 'part', { uuid: 'u1', done: false }))
    const buf = appendLive(
      createSessionBuffer(false),
      [ownCopy('local-0', 'hi'), msg('u1-0', 'part', { uuid: 'u1', done: false }), ownCopy('local-1', 'and also'), ...frames],
      limits,
    )
    const out = reconcileTail(buf, frames.map((m, i) => ({ ...m, seq: i + 2 })), true, limits, NOW)
    // The first message was sent before the run: its record lies before the page.
    expect(ids(out)).toEqual([...frames.map((m) => m.id), 'local-1'])
    expect(pagingState(out, limits)).toMatchObject({ hasMore: true, headSeq: 2 })
  })

  it('drops a copy sent after a turn is over, where the frames before it are on disk', () => {
    // "next" was a send of its own, not a follow-up: its record follows the
    // turn before it and loads with the rest.
    const buf = appendLive(
      createSessionBuffer(false),
      [msg('u1-0', 'part', { uuid: 'u1' }), msg('u1-1', 'part', { uuid: 'u1' }), ownCopy('local-0', 'next'), msg('u2-0', 'answer', { uuid: 'u2', done: false })],
      limits,
    )
    const out = reconcileTail(buf, [msg('u2-0', 'answer', { uuid: 'u2', seq: 4 })], true, limits, NOW)
    expect(ids(out)).toEqual(['u2-0'])
    expect(pagingState(out, limits)).toMatchObject({ hasMore: true, headSeq: 4 })
  })

  it('lists a record the page adds before any it holds once, though it carries no seq', () => {
    const buf = appendLive(createSessionBuffer(true), [msg('u9-0', 'hello', { uuid: 'u9', done: false })], limits)
    const out = reconcileTail(buf, [{ role: 'user', type: 'user', content: 'go on', uuid: 'u1', id: 'u1-0' }], false, limits, NOW)
    expect(ids(out)).toEqual(['u1-0', 'u9-0'])
  })

  it('keeps the reply of a new session when only its question is on disk', () => {
    // The page opened before the first record landed, so it holds nothing
    // the page knows yet.
    const buf = appendLive(createSessionBuffer(true), [ownCopy('local-0', 'hi'), msg('u9-0', 'hello', { uuid: 'u9', done: false })], limits)
    const out = reconcileTail(buf, [userRec('u8-0', 0, 'hi', 'u8')], false, limits, NOW)
    expect(ids(out)).toEqual(['u8-0', 'u9-0'])
    expect(out.messages[1].done).toBe(false)
  })

  it('keeps what the page received while nothing is on disk yet', () => {
    const buf = appendLive(createSessionBuffer(true), [msg('u9-0', 'hello', { uuid: 'u9', done: false }), msg('u9-1', 'there', { uuid: 'u9', done: false })], limits)
    const out = reconcileTail(buf, [], true, limits, NOW)
    expect(ids(out)).toEqual(['u9-0', 'u9-1'])
    expect(out.messages.every((m) => m.done === false)).toBe(true)
    expect(out.hasMore).toBe(false)
  })

  it('promises no older records once only frames are left, whatever was cut', () => {
    // Nothing kept carries a cursor, so the cut records could not be loaded.
    const cut = setHistory(range(0, 120).map((m, i) => ({ ...m, seq: i })), true, limits)
    expect(cut.hasMore).toBe(true)
    const buf = appendLive(cut, [msg('u9-0', 'hello', { uuid: 'u9', done: false })], limits)
    const out = reconcileTail(buf, [], false, limits, NOW)
    expect(ids(out)).toEqual(['u9-0'])
    expect(out.hasMore).toBe(false)
  })

  it('drops the records of an earlier session that shared the key', () => {
    // The session was deleted and created again under the same name; its new
    // page is empty while the first prompt is still on its way.
    const buf = appendLive(setHistory([rec('a', 0), rec('b', 1)], false, limits), [msg('u9-0', 'hello', { uuid: 'u9' })], limits)
    const out = reconcileTail(buf, [], false, limits, NOW)
    expect(ids(out)).toEqual(['u9-0'])
    expect(out.hasMore).toBe(false)
    const gone = reconcileTail(setHistory([rec('a', 0)], true, limits), [], false, limits, NOW)
    expect(ids(gone)).toEqual([])
    expect(gone.hasMore).toBe(false)
  })

  it('lists a record once even when the page carries it twice', () => {
    const buf = setHistory([rec('a', 1), rec('b', 3)], false, limits)
    const out = reconcileTail(buf, [rec('a', 1), rec('a', 1), rec('b', 3)], false, limits, NOW)
    expect(ids(out)).toEqual(['a', 'b'])
  })

  it('cuts a merged buffer back that grew past its cap', () => {
    const small = { ...limits, maxMessages: 10 }
    const buf = setHistory(range(0, 8).map((m, i) => ({ ...m, seq: i })), false, small)
    const page = range(0, 12).map((m, i) => ({ ...m, seq: i }))
    const out = reconcileTail(buf, page, false, small, NOW)
    expect(ids(out)).toEqual(['m5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11'])
    expect(out).toMatchObject({ hasMore: true, trimmed: 5 })
    expect(pagingState(out, small).headSeq).toBe(5)
  })

  it('learns from the page that records older than its first one exist', () => {
    // Both frames reached disk, and there is more before them.
    const frames = [msg('u9-0', 'part', { uuid: 'u9' }), msg('u9-1', 'part', { uuid: 'u9' })]
    const buf = appendLive(createSessionBuffer(false), frames, limits)
    const page = [{ ...frames[0], seq: 7 }, { ...frames[1], seq: 8 }]
    const out = reconcileTail(buf, page, true, limits, NOW)
    expect(ids(out)).toEqual(['u9-0', 'u9-1'])
    expect(pagingState(out, limits)).toMatchObject({ hasMore: true, headSeq: 7 })
  })

  it('lets the page replace frames that reached disk late, so the start can be loaded', () => {
    // Opened before the first record landed. By the time the user is back
    // the whole turn is on disk, and the page covers only its end.
    const buf = appendLive(createSessionBuffer(false), [msg('u3-0', 'a', { uuid: 'u3' }), msg('u3-1', 'b', { uuid: 'u3' }), msg('u3-2', 'c', { uuid: 'u3' })], limits)
    const out = reconcileTail(buf, [msg('u3-2', 'c', { uuid: 'u3', seq: 2 })], true, limits, NOW)
    expect(ids(out)).toEqual(['u3-2'])
    expect(pagingState(out, limits)).toMatchObject({ hasMore: true, headSeq: 2 })
  })

  it('drops a copy older than the page when the page takes the buffer\'s place, and its record can be loaded back', () => {
    // Asked from the page, answered at length; the newest page starts after
    // the question. The page brings a cursor, so the question loads with the rest.
    const buf = appendLive(createSessionBuffer(false), [ownCopy('local-0', 'go on'), msg('u1-0', 'part', { uuid: 'u1' })], limits)
    const out = reconcileTail(buf, [msg('u1-0', 'part', { uuid: 'u1', seq: 5 })], true, limits, NOW)
    expect(ids(out)).toEqual(['u1-0'])
    expect(pagingState(out, limits)).toMatchObject({ hasMore: true, headSeq: 5 })
  })

  it('does not ask for records older than a head the buffer already reaches beyond', () => {
    // Everything is held; the newest page knows of records before its own
    // first one, which are the very records the buffer holds.
    const buf = setHistory(range(0, 12).map((m, i) => ({ ...m, seq: i })), false, limits)
    const out = reconcileTail(buf, range(7, 12).map((m, i) => ({ ...m, seq: 7 + i })), true, limits, NOW)
    expect(ids(out)).toEqual(ids(buf))
    expect(pagingState(out, limits)).toMatchObject({ hasMore: false, headSeq: 0 })
  })

  it('keeps a cut-back buffer whose head the page reaches, and gains its cursor', () => {
    const small = { ...limits, maxMessages: 10 }
    const buf = appendLive(createSessionBuffer(false), range(0, 12), small)
    const out = reconcileTail(buf, range(5, 12).map((m, i) => ({ ...m, seq: 5 + i })), false, limits, NOW)
    expect(ids(out)).toEqual(ids(buf))
    expect(pagingState(out, limits).headSeq).toBe(5)
  })

  it('keeps a buffer of live frames that was never cut back, cut records or not', () => {
    // Nothing was dropped, so nothing older is missing.
    const buf = appendLive(createSessionBuffer(false), [ownCopy('local-0', 'hello'), msg('u1-0', 'hi', { uuid: 'u1' })], limits)
    const out = reconcileTail(buf, [rec('u1-0', 0, 'hi')], false, limits, NOW)
    expect(ids(out)).toEqual(['local-0', 'u1-0'])
    expect(pagingState(out, limits)).toMatchObject({ hasMore: false, headSeq: undefined })
  })
})

describe('pagingState', () => {
  it('exposes the head seq as cursor and reports the soft cap', () => {
    const small = { ...limits, maxMessages: 10 }
    const page = Array.from({ length: 5 }, (_, i) => ({ ...msg(`m${i}`), seq: i }))
    const open = pagingState(setHistory(page, true, small, true), small)
    expect(open).toEqual({ hasMore: true, headSeq: 0, capped: false })
    // The cap applies at 90%: a trimmed buffer (75%) can still load more.
    expect(pagingState(setHistory(range(0, 30), true, small, true), small).capped).toBe(false)
    expect(pagingState(setHistory(range(0, 36), true, small, true), small).capped).toBe(true)
  })

  it('has no cursor when the head is a live-only message', () => {
    const buf = appendLive(createSessionBuffer(), [msg('live')], limits)
    expect(pagingState(buf, limits).headSeq).toBeUndefined()
  })
})

describe('historyPageLimit', () => {
  it('asks for the whole page while the buffer is far from its cap', () => {
    const roomy = { ...limits, maxMessages: 100_000, maxBytes: 1_000_000_000 }
    expect(historyPageLimit(setHistory(range(0, 20), true, roomy), roomy, 1000)).toBe(1000)
  })

  it('asks for no more records than the message cap has room for', () => {
    // 100 messages cap, loading stops at 90: 85 held leave room for 5
    expect(historyPageLimit(setHistory(range(0, 85), true, limits), limits, 50)).toBe(5)
  })

  it('goes by the size cap too, at the average weight of the held messages', () => {
    const bySize = { ...limits, maxMessages: 1_000_000 }
    // 100,000 bytes cap, loading stops at 90,000; each message weighs 64 + 15 chars × 2 = 94
    const buf = setHistory(uniform(600), true, bySize)
    expect(historyPageLimit(buf, bySize, 1000)).toBe(Math.floor((90_000 - 600 * 94) / 94))
    expect(historyPageLimit(buf, bySize, 100)).toBe(100)
  })

  it('gives the viewed session the larger cap', () => {
    // 100 messages cap × 4, loading stops at 360: 200 held leave room for 160
    expect(historyPageLimit(setHistory(range(0, 200), true, limits, true), limits, 1000)).toBe(160)
  })

  it('never asks for less than one record', () => {
    expect(historyPageLimit(setHistory(range(0, 100), true, limits), limits, 50)).toBe(1)
  })
})
