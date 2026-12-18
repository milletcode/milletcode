import type { Session } from '../stores/session'

/** Most recent activity first; an older backend without `last_activity` still orders by `update_time`. */
export function recencyOf(session: Pick<Session, 'last_activity' | 'update_time'>): number {
  return Math.max(session.last_activity || 0, session.update_time || 0)
}

/** Most recent first; ties go to the newer `create_time`, then to `id`, so the order never flickers. */
export function sortByRecent<T extends Session>(list: readonly T[]): T[] {
  return [...list].sort(
    (a, b) =>
      recencyOf(b) - recencyOf(a) ||
      (b.create_time || 0) - (a.create_time || 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}
