import type { HistoryMessage } from '../stores/session'
import type { MemoryLimits } from './memoryBudget'

/**
 * Bounded conversation buffer for one session.
 *
 * Every function takes a buffer and returns the next one; nothing here touches
 * the DOM, timers or stores. Over-limit buffers are cut back from the head —
 * those records stay loadable through the history cursor (`seq`), so trimming
 * only ever trades memory for a later fetch.
 */

/** Longest payload kept for one message; anything beyond is cut with a marker. */
export const MAX_PAYLOAD_CHARS = 32_000
/** The session being viewed keeps this multiple of the configured limits. */
export const ACTIVE_MULTIPLIER = 4
/** Once past a limit, a buffer is cut back to this share of it (hysteresis). */
export const TRIM_RATIO = 0.75
/** Loading more history stops this close to the cap: a page past it is trimmed away again. */
export const LOAD_MARGIN_RATIO = 0.1
/** WS frames kept per session in the debug ring while the debug panel is open. */
export const DEBUG_RING_SIZE = 200

export interface SessionBuffer {
  messages: HistoryMessage[]
  /** Sum of estimateMessageBytes over `messages`. */
  bytes: number
  /** Messages dropped from the head so far — a monotonic trim counter. */
  trimmed: number
  /** Older messages exist that this buffer does not hold. */
  hasMore: boolean
  /** A session page is mounted and reading this buffer. */
  active: boolean
  lastTouched: number
}

export interface BufferCap {
  maxMessages: number
  maxBytes: number
}

/** What a buffer may hold right now; the session being viewed gets the multiplier. */
export function capFor(limits: MemoryLimits, active: boolean): BufferCap {
  const factor = active ? ACTIVE_MULTIPLIER : 1
  return { maxMessages: limits.maxMessages * factor, maxBytes: limits.maxBytes * factor }
}

export function createSessionBuffer(active = false, now = Date.now()): SessionBuffer {
  return { messages: [], bytes: 0, trimmed: 0, hasMore: false, active, lastTouched: now }
}

/** Rough payload size: strings are UTF-16 in the heap (2 bytes per code unit). */
export function estimateMessageBytes(msg: HistoryMessage): number {
  const text =
    msg.content.length + (msg.id?.length ?? 0) + (msg.uuid?.length ?? 0) +
    (msg.parentUuid?.length ?? 0) + (msg.toolName?.length ?? 0)
  return 64 + text * 2
}

function sumBytes(messages: HistoryMessage[]): number {
  let total = 0
  for (const msg of messages) total += estimateMessageBytes(msg)
  return total
}

export function capPayload<T extends HistoryMessage>(msg: T): T {
  const content = msg.content
  if (typeof content !== 'string' || content.length <= MAX_PAYLOAD_CHARS) return msg
  const marker = `\n...(truncated, ${content.length} chars total)`
  return { ...msg, content: content.slice(0, MAX_PAYLOAD_CHARS - marker.length) + marker }
}

function capped(messages: HistoryMessage[]): HistoryMessage[] {
  return messages.map(capPayload)
}

/**
 * Drop the oldest messages until the buffer is back within TRIM_RATIO of its
 * cap. The newest message always survives, whatever a single payload weighs.
 * Records are dropped whole: the head's `seq` is the cursor that loads the
 * dropped ones back, and it could never complete a record left half cut.
 */
export function trimBuffer(buf: SessionBuffer, limits: MemoryLimits): SessionBuffer {
  const { maxMessages, maxBytes } = capFor(limits, buf.active)
  if (buf.messages.length <= maxMessages && buf.bytes <= maxBytes) return buf
  const targetMessages = Math.floor(maxMessages * TRIM_RATIO)
  const targetBytes = maxBytes * TRIM_RATIO
  let bytes = buf.bytes
  let drop = 0
  while (drop < buf.messages.length - 1) {
    if (buf.messages.length - drop <= targetMessages && bytes <= targetBytes) break
    const seq = buf.messages[drop].seq
    do {
      bytes -= estimateMessageBytes(buf.messages[drop])
      drop++
    } while (drop < buf.messages.length - 1 && seq !== undefined && buf.messages[drop].seq === seq)
  }
  if (drop === 0) return buf
  return {
    ...buf,
    messages: buf.messages.slice(drop),
    bytes,
    trimmed: buf.trimmed + drop,
    hasMore: true,
  }
}

/** A whole page from the history API: replaces whatever was held before. */
export function setHistory(
  messages: HistoryMessage[],
  hasMore: boolean,
  limits: MemoryLimits,
  active = false,
  now = Date.now(),
): SessionBuffer {
  const held = capped(messages)
  return trimBuffer(
    { messages: held, bytes: sumBytes(held), trimmed: 0, hasMore, active, lastTouched: now },
    limits,
  )
}

/** `id` → position, so merging a batch never scans the buffer per record. */
function idIndex(messages: HistoryMessage[]): Map<string, number> {
  const index = new Map<string, number>()
  for (let i = 0; i < messages.length; i++) {
    const id = messages[i].id
    if (id && !index.has(id)) index.set(id, i)
  }
  return index
}

/** Merge one flush worth of live messages by id, then trim. */
export function appendLive(
  buf: SessionBuffer,
  batch: HistoryMessage[],
  limits: MemoryLimits,
  now = Date.now(),
): SessionBuffer {
  if (batch.length === 0) return buf
  const messages = buf.messages.slice()
  const index = idIndex(messages)
  for (const raw of batch) {
    const msg = capPayload(raw)
    const idx = msg.id ? index.get(msg.id) : undefined
    if (idx !== undefined) messages[idx] = { ...messages[idx], ...msg }
    else {
      if (msg.id) index.set(msg.id, messages.length)
      messages.push(msg)
    }
  }
  return trimBuffer({ ...buf, messages, bytes: sumBytes(messages), lastTouched: now }, limits)
}

/** Older history the user scrolled back to: goes in front, never trimmed away. */
export function prependHistory(
  buf: SessionBuffer,
  older: HistoryMessage[],
  hasMore: boolean,
  now = Date.now(),
): SessionBuffer {
  if (older.length === 0) return { ...buf, hasMore, lastTouched: now }
  const messages = capped(older).concat(buf.messages)
  return { ...buf, messages, bytes: sumBytes(messages), hasMore, lastTouched: now }
}

/** Turn ended: nothing in the buffer is still streaming. */
export function finalizeLive(buf: SessionBuffer): SessionBuffer {
  if (!buf.messages.some((m) => m.done === false)) return buf
  return { ...buf, messages: buf.messages.map((m) => (m.done === false ? { ...m, done: true } : m)) }
}

/**
 * The page's own copy of a message it sent: shown at once, before the agent
 * had written the message to disk, and never confirmed with an id.
 */
function isOwnCopy(msg: HistoryMessage): boolean {
  return (
    msg.role === 'user' &&
    msg.uuid === undefined &&
    msg.seq === undefined &&
    msg.toolUseId === undefined
  )
}

/**
 * Copies of sent messages that records on the page stand for, by buffer
 * position.
 *
 * A message sent from the page reaches disk after every record the buffer
 * held at send time — right away, or once the running turn is over — and the
 * agent is handed the text as typed. So a user record the page adds stands
 * for the oldest copy with the same text that sits in the buffer ahead of
 * the next record the buffer already holds. As a rule that keeps an earlier
 * same-text record from taking a copy sent later: a held record comes
 * between the two.
 */
function claimedCopies(
  buf: SessionBuffer,
  page: HistoryMessage[],
  heldAt: (number | undefined)[],
): Set<number> {
  // Buffer position of the first held record that follows each page record.
  const heldAfter: number[] = new Array(page.length).fill(Infinity)
  let next = Infinity
  for (let j = page.length - 1; j >= 0; j--) {
    heldAfter[j] = next
    const at = heldAt[j]
    if (at !== undefined && at < next) next = at
  }
  const copies: number[] = []
  for (let i = 0; i < buf.messages.length; i++) {
    if (isOwnCopy(buf.messages[i])) copies.push(i)
  }
  const claimed = new Set<number>()
  for (let j = 0; j < page.length; j++) {
    const msg = page[j]
    if (heldAt[j] !== undefined || msg.role !== 'user' || msg.toolUseId !== undefined) continue
    const copy = copies.find(
      (i) => !claimed.has(i) && i < heldAfter[j] && buf.messages[i].content === msg.content,
    )
    if (copy !== undefined) claimed.add(copy)
  }
  return claimed
}

/**
 * Bring a cached buffer up to date with the newest history page. A record the
 * page adds slots in right before the next one the buffer already holds —
 * or right after the last held one, ahead of the live frames that raced
 * past the fetch. Where the page holds a message the page itself sent, the
 * record on disk takes the place of the copy shown at send time.
 *
 * The page replaces the buffer when it has nothing in common with it, or
 * when the buffer starts with a live frame and older records exist: live
 * frames carry no `seq`, so nothing could load the older ones back — the
 * page can. What is not on disk yet stays either way.
 */
export function reconcileTail(
  buf: SessionBuffer,
  latest: HistoryMessage[],
  hasMore: boolean,
  limits: MemoryLimits,
  now = Date.now(),
): SessionBuffer {
  if (buf.messages.length === 0) return setHistory(latest, hasMore, limits, buf.active, now)
  // Nothing on disk: keep what only this page ever received. Records can be
  // loaded back; frames still on their way and copies of sent messages cannot.
  if (latest.length === 0) {
    const live = buf.messages.filter((m) => m.seq === undefined)
    // What was cut leaves no cursor to load it back by, so none is promised.
    if (live.length === 0) return setHistory([], false, limits, buf.active, now)
    return trimBuffer(
      { ...buf, messages: live, hasMore: false, bytes: sumBytes(live), lastTouched: now },
      limits,
    )
  }
  const index = idIndex(buf.messages)
  const page = latest.map(capPayload)
  const heldAt = page.map((msg) => (msg.id ? index.get(msg.id) : undefined))
  const claimed = claimedCopies(buf, page, heldAt)
  const messages: HistoryMessage[] = []
  const waiting: HistoryMessage[] = []
  const queued: HistoryMessage[] = []
  let firstHeld = -1
  let inTail = false
  // A frame of a turn still running went before: what follows was sent into
  // that turn, and its record waits for the turn to end.
  let running = false
  const carry = (at: number): void => {
    const msg = buf.messages[at]
    if (claimed.has(at)) return
    messages.push(msg)
    if (isOwnCopy(msg)) {
      // A follow-up appended to a running turn sits between the frames of that
      // run, and its record is written only once the turn is over: on neither
      // page nor disk. A held record before it says so, and so does a frame of
      // a turn not over yet — the page may start after those that came before.
      if (!inTail && (at > firstHeld || running)) queued.push(msg)
    } else if (msg.done === false) {
      running = true
    }
  }
  let cursor = 0
  let matched = 0
  for (let j = 0; j < page.length; j++) {
    const idx = heldAt[j]
    if (idx === undefined) {
      waiting.push(page[j])
      continue
    }
    if (idx < cursor) continue // the page lists this record again
    if (matched === 0) firstHeld = idx
    while (cursor < idx) carry(cursor++)
    messages.push(...waiting, { ...buf.messages[idx], ...page[j] })
    waiting.length = 0
    cursor = idx + 1
    matched++
  }
  messages.push(...waiting)
  const tailFrom = messages.length
  inTail = true
  for (; cursor < buf.messages.length; cursor++) carry(cursor)
  // The page knows of records older than its first one. They lie beyond this
  // buffer too, unless the buffer already reaches further back.
  const head = buf.messages[0]
  const older =
    buf.hasMore ||
    (hasMore && (head.seq === undefined || page[0].seq === undefined || head.seq >= page[0].seq))
  if (matched === 0) {
    // Nothing in common: the page is the truth. Frames still on their way
    // and copies of sent messages are newer than anything on disk and stay
    // after it.
    const live: HistoryMessage[] = []
    buf.messages.forEach((msg, i) => {
      if (msg.seq === undefined && !claimed.has(i)) live.push(msg)
    })
    return setHistory([...page, ...live], older, limits, buf.active, now)
  }
  if (older && messages[0]?.seq === undefined) {
    // Live frames carry no cursor, so the records before them could never be
    // loaded back: the page takes the buffer's place.
    const tail = messages.slice(tailFrom).filter((m) => m.seq === undefined)
    return setHistory([...page, ...queued, ...tail], older, limits, buf.active, now)
  }
  return trimBuffer(
    { ...buf, messages, hasMore: older, bytes: sumBytes(messages), lastTouched: now },
    limits,
  )
}

export interface PagingState {
  /** Older messages exist that the buffer does not hold. */
  hasMore: boolean
  /** Cursor for the history API: `seq` of the oldest held record, if any. */
  headSeq?: number
  /** The buffer is at its soft cap: loading more would only be trimmed again. */
  capped: boolean
}

export function pagingState(buf: SessionBuffer, limits: MemoryLimits): PagingState {
  const { maxMessages, maxBytes } = capFor(limits, buf.active)
  return {
    hasMore: buf.hasMore,
    headSeq: buf.messages[0]?.seq,
    capped:
      buf.messages.length >= maxMessages * (1 - LOAD_MARGIN_RATIO) ||
      buf.bytes >= maxBytes * (1 - LOAD_MARGIN_RATIO),
  }
}

/**
 * Records to ask the history API for: `pageSize`, less whatever would carry the
 * buffer past the cap loading stops at (see `pagingState`). A record counts as
 * one message and weighs what the held messages weigh on average, so a page
 * may still end past the cap, by less than its own length.
 */
export function historyPageLimit(buf: SessionBuffer, limits: MemoryLimits, pageSize: number): number {
  const { maxMessages, maxBytes } = capFor(limits, buf.active)
  const stop = 1 - LOAD_MARGIN_RATIO
  let room = maxMessages * stop - buf.messages.length
  if (buf.messages.length > 0) {
    const perMessage = buf.bytes / buf.messages.length
    room = Math.min(room, (maxBytes * stop - buf.bytes) / perMessage)
  }
  return Math.max(1, Math.min(pageSize, Math.floor(room)))
}
