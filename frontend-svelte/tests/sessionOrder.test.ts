import { describe, expect, it } from 'vitest'
import { recencyOf, sortByRecent } from '../src/lib/pure/sessionOrder'
import type { Session } from '../src/lib/stores/session'

let n = 0

function session(extra: Partial<Session>): Session {
  return {
    id: `kw/proj/claude/s${n++}`,
    project_id: 'kw/proj',
    agent_id: 'claude',
    status: 'stopped',
    created_at: '',
    prompt: '',
    output: '',
    create_time: 0,
    update_time: 0,
    ...extra,
  }
}

const ids = (list: Session[]) => list.map((s) => s.id)

describe('sortByRecent', () => {
  it('puts the most recently active session first', () => {
    const old = session({ id: 'kw/p/claude/old', last_activity: 100, update_time: 100 })
    const newest = session({ id: 'kw/p/claude/new', last_activity: 300, update_time: 300 })
    const middle = session({ id: 'kw/p/claude/mid', last_activity: 200, update_time: 200 })
    expect(ids(sortByRecent([old, newest, middle]))).toEqual([
      'kw/p/claude/new',
      'kw/p/claude/mid',
      'kw/p/claude/old',
    ])
  })

  it('falls back to update_time when the backend sends no last_activity', () => {
    const noField = session({ id: 'kw/p/claude/a', update_time: 300 })
    const withField = session({ id: 'kw/p/claude/b', last_activity: 200, update_time: 200 })
    expect(recencyOf(noField)).toBe(300)
    expect(ids(sortByRecent([withField, noField]))).toEqual(['kw/p/claude/a', 'kw/p/claude/b'])
  })

  it('uses the newer of last_activity and update_time', () => {
    expect(recencyOf(session({ last_activity: 100, update_time: 500 }))).toBe(500)
    expect(recencyOf(session({ last_activity: 900, update_time: 500 }))).toBe(900)
  })

  it('breaks ties by create_time, then id', () => {
    const b = session({ id: 'kw/p/claude/b', last_activity: 100, create_time: 10 })
    const a = session({ id: 'kw/p/claude/a', last_activity: 100, create_time: 10 })
    const c = session({ id: 'kw/p/claude/c', last_activity: 100, create_time: 20 })
    expect(ids(sortByRecent([b, a, c]))).toEqual(['kw/p/claude/c', 'kw/p/claude/a', 'kw/p/claude/b'])
  })

  it('returns a new array and leaves the input untouched', () => {
    const input = [session({ id: 'kw/p/claude/a', last_activity: 1 }), session({ id: 'kw/p/claude/b', last_activity: 2 })]
    const out = sortByRecent(input)
    expect(out).not.toBe(input)
    expect(ids(input)).toEqual(['kw/p/claude/a', 'kw/p/claude/b'])
    expect(ids(out)).toEqual(['kw/p/claude/b', 'kw/p/claude/a'])
  })

  it('handles an empty list', () => {
    expect(sortByRecent([])).toEqual([])
  })
})
