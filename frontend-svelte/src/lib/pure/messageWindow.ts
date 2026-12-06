/**
 * Tail window over a session's display messages.
 *
 * Only the messages inside `[from, to)` are rendered. The window follows the
 * newest messages until the user scrolls up, then stays on the same messages
 * and grows upwards on demand.
 */

/** Messages rendered when a session opens. */
export const WINDOW_SIZE = 150
/** Messages uncovered per scroll towards the top. */
export const WINDOW_STEP = 100

export interface MessageWindow {
  from: number
  to: number
}

/** Identity of a message across rebuilds: its record id, or else its uuid. */
export function messageKey(msg: { id?: string; uuid?: string }): string | undefined {
  return msg.id || msg.uuid
}

/** The newest `cap` of `total` messages. */
export function tailWindow(total: number, cap = WINDOW_SIZE): MessageWindow {
  return { from: Math.max(0, total - cap), to: total }
}

/**
 * Keep showing the same messages once the list changed. `anchor` is where the
 * window's first message moved to, -1 when it was dropped (the oldest ones
 * are shown then); `uncoverAbove` also shows what lies above it.
 */
export function anchorWindow(
  total: number,
  anchor: number,
  count: number,
  uncoverAbove = false,
): MessageWindow {
  const head = Math.max(0, anchor)
  const from = uncoverAbove ? 0 : head
  return { from, to: Math.min(total, Math.max(from, head + count)) }
}

/** Uncover `by` more messages above the window. */
export function expandUp(window: MessageWindow, by = WINDOW_STEP): MessageWindow {
  return { from: Math.max(0, window.from - by), to: window.to }
}

/**
 * The window over a rebuilt list: the tail while following (or after a view
 * change, which shows every message differently), else the same messages as
 * before — found again by the key of the one the window started at.
 */
export function reframeWindow(
  keys: (string | undefined)[],
  prev: MessageWindow,
  headKey: string | undefined,
  { following, viewChanged, reveal }: { following: boolean; viewChanged: boolean; reveal: boolean },
): MessageWindow {
  if (following || viewChanged) return tailWindow(keys.length)
  const anchor = headKey === undefined ? -1 : keys.indexOf(headKey)
  return anchorWindow(keys.length, anchor, prev.to - prev.from, reveal)
}
