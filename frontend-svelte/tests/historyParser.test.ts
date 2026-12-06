import { describe, expect, it } from 'vitest'
import { parseFlattenedHistory } from '../src/lib/pure/historyParser'
import type { HistoryMessage } from '../src/lib/stores/session'

function raw(overrides: Partial<HistoryMessage> = {}): HistoryMessage {
  return {
    role: 'assistant',
    type: 'assistant',
    content: 'plain answer',
    timestamp: 1700000000000,
    uuid: 'u-1',
    parentUuid: 'p-1',
    userType: 'external',
    ...overrides,
  }
}

describe('parseFlattenedHistory', () => {
  it('returns a single finished block for a plain message', () => {
    const [block] = parseFlattenedHistory([raw({ seq: 3 })])
    expect(block).toMatchObject({
      role: 'assistant',
      type: 'assistant',
      content: 'plain answer',
      id: 'u-1-0',
      seq: 3,
      done: true,
      uuid: 'u-1',
      parentUuid: 'p-1',
      userType: 'external',
      timestamp: 1700000000000,
    })
  })

  it('splits flattened markers into ordered blocks', () => {
    const content = [
      'before',
      '[thinking]\nthought\n[/thinking]',
      '[tool_use id="tu_1"]Bash {"command":"ls"}[/tool_use]',
      '[tool_result tool_use_id="tu_1"]a.txt\n[/tool_result]',
      'after',
    ].join('\n')
    const blocks = parseFlattenedHistory([raw({ content })])
    expect(blocks.map((b) => b.id)).toEqual(['u-1-0', 'u-1-1', 'u-1-2', 'u-1-3', 'u-1-4'])
    expect(blocks[0]).toMatchObject({ role: 'assistant', content: 'before' })
    expect(blocks[1]).toMatchObject({ role: 'assistant', content: '[thinking]\nthought\n[/thinking]' })
    expect(blocks[2]).toMatchObject({ role: 'assistant', content: '{"command":"ls"}', toolName: 'Bash', toolUseId: 'tu_1' })
    expect(blocks[3]).toMatchObject({ role: 'user', content: 'a.txt', toolUseId: 'tu_1' })
    expect(blocks[4]).toMatchObject({ role: 'assistant', content: 'after' })
    expect(blocks.every((b) => b.done === true)).toBe(true)
  })

  it('turns ask_user_question into an AskUserQuestion tool block carrying its id', () => {
    const content = '[ask_user_question id="q_9"]{"question":"Which?"}[/ask_user_question]'
    const [block] = parseFlattenedHistory([raw({ content })])
    expect(block).toMatchObject({ role: 'assistant', toolName: 'AskUserQuestion', toolUseId: 'q_9', content: '{"question":"Which?"}' })
  })

  it('falls back to a running number when the record has neither a uuid nor a seq', () => {
    const blocks = parseFlattenedHistory([raw({ uuid: undefined }), raw({ uuid: undefined, content: 'a[thinking]t[/thinking]b' })])
    const nums = blocks.map((b) => Number(b.id!.slice('hist-'.length))).sort((a, b) => a - b)
    expect(blocks.every((b) => /^hist-\d+$/.test(b.id!))).toBe(true)
    expect(nums.slice(1).every((n, i) => n === nums[i] + 1)).toBe(true)
  })

  it('never hands out the same generated id twice', () => {
    const [first] = parseFlattenedHistory([raw({ uuid: undefined })])
    const [again] = parseFlattenedHistory([raw({ uuid: undefined })])
    expect(first.id).not.toBe(again.id)
  })

  it('takes block ids from the seq when the record has no uuid, so pages never collide', () => {
    const blocks = parseFlattenedHistory([
      raw({ uuid: undefined, seq: 7, content: 'a[thinking]t[/thinking]b' }),
      raw({ uuid: undefined, seq: 8, role: 'user', type: 'user', content: 'two' }),
    ])
    expect(blocks.map((b) => [b.id, b.seq])).toEqual([
      ['hist-7-0', 7],
      ['hist-7-1', 7],
      ['hist-7-2', 7],
      ['hist-8-0', 8],
    ])
  })

  it('keeps the records order and block indices per record', () => {
    const blocks = parseFlattenedHistory([
      raw({ uuid: 'a', content: 'one[thinking]t[/thinking]' }),
      raw({ uuid: 'b', role: 'user', type: 'user', content: 'two' }),
    ])
    expect(blocks.map((b) => [b.id, b.role])).toEqual([
      ['a-0', 'assistant'],
      ['a-1', 'assistant'],
      ['b-0', 'user'],
    ])
  })
})
