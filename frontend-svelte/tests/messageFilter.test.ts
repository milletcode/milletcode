import { describe, expect, it } from 'vitest'
import { filterAndBuildMessages, type ViewMode } from '../src/lib/pure/messageFilter'
import type { HistoryMessage } from '../src/lib/stores/session'

let n = 0

/** One content block as the page holds it, keyed by id. */
function m(msg: Partial<HistoryMessage>): HistoryMessage {
  return { role: 'assistant', type: 'assistant', content: '', id: `m${n++}`, ...msg }
}

const user = (content: string, extra: Partial<HistoryMessage> = {}) =>
  m({ role: 'user', type: 'user', content, ...extra })
const text = (content: string, extra: Partial<HistoryMessage> = {}) => m({ content, ...extra })
const thinking = (content: string) => m({ content: `[thinking]\n${content}\n[/thinking]` })
const toolUse = (name = 'Read') => m({ content: '{"file_path":"a.ts"}', toolName: name, toolUseId: `toolu_${name}` })
const toolResult = (toolUseId = 'toolu_Read', role: 'user' | 'assistant' = 'user') =>
  m({ role, type: role, content: 'file content', toolUseId })
const ask = (id = 'toolu_ask') =>
  m({
    content: '{"questions":[{"question":"Which?","options":[{"label":"A"}]}]}',
    toolName: 'AskUserQuestion',
    toolUseId: id,
  })

const ids = (viewMode: ViewMode, raw: HistoryMessage[]) =>
  filterAndBuildMessages(raw, viewMode).map((d) => d.msg.id)

describe('compact (缩略): question and last answer, turn by turn', () => {
  it('keeps only the last answer before the next question', () => {
    const q1 = user('first')
    const t1 = text('let me look')
    const t2 = text('still looking')
    const t3 = text('here is the result')
    const q2 = user('second')
    const t4 = text('working on it')
    const t5 = text('all done')
    expect(ids('compact', [q1, t1, t2, t3, q2, t4, t5])).toEqual([q1.id, t3.id, q2.id, t5.id])
  })

  it('drops thinking, tool calls and tool results of either role', () => {
    const q = user('question')
    const a = text('answer')
    expect(ids('compact', [q, thinking('plan'), toolUse(), toolResult(), toolResult('toolu_x', 'assistant'), a])).toEqual([
      q.id,
      a.id,
    ])
  })

  it('never takes text made of block markers for an answer', () => {
    const q = user('question')
    const a = text('answer')
    const bareToolUse = m({ content: '[tool_use id=""]Read {"command":"ls"}[/tool_use]' })
    const bareToolResult = m({ content: '[tool_result]output[/tool_result]' })
    const mixed = m({ content: '[thinking]\nplan\n[/thinking]\n[tool_use id=""]Read {}[/tool_use]' })
    expect(ids('compact', [q, bareToolUse, bareToolResult, mixed, a])).toEqual([q.id, a.id])
  })

  it('shows the text of a message that also carries thinking', () => {
    const q = user('question')
    const both = m({ content: '[thinking]\nplan\n[/thinking]\nReal text' })
    expect(ids('compact', [q, both])).toEqual([q.id, both.id])
  })

  it('shows a turn that got no answer as its question only', () => {
    const q1 = user('first')
    const q2 = user('second')
    const a = text('answer')
    expect(ids('compact', [q1, thinking('plan'), toolUse(), q2, a])).toEqual([q1.id, q2.id, a.id])
  })

  it('shows an answer that precedes the first question', () => {
    const a0 = text('earlier answer')
    const q = user('question')
    const a = text('answer')
    expect(ids('compact', [a0, q, a])).toEqual([a0.id, q.id, a.id])
  })

  it('keeps the question cards in order around the final answer', () => {
    const q = user('question')
    const ask1 = ask('toolu_1')
    const ask2 = ask('toolu_2')
    const a1 = text('first try')
    const a2 = text('final')
    expect(ids('compact', [q, ask1, a1, ask2, a2])).toEqual([q.id, ask1.id, ask2.id, a2.id])
    expect(ids('compact', [q, a1, ask1])).toEqual([q.id, a1.id, ask1.id])
  })

  it('keeps a card that has no answer yet', () => {
    const q1 = user('first')
    const q2 = user('second')
    const card = ask()
    expect(ids('compact', [q1, card])).toEqual([q1.id, card.id])
    expect(ids('compact', [q1, card, q2])).toEqual([q1.id, card.id, q2.id])
  })

  it('leaves a card asked after an answer on that turn only', () => {
    const q1 = user('first')
    const a1 = text('first answer')
    const card = ask()
    const q2 = user('second')
    const a2 = text('second answer')
    expect(ids('compact', [q1, a1, card, q2, a2])).toEqual([q1.id, a1.id, card.id, q2.id, a2.id])
  })

  it('lets no empty text take the place of an answer', () => {
    const q = user('question')
    const a = text('the answer')
    expect(ids('compact', [q, a, text(''), text('  \n')])).toEqual([q.id, a.id])
  })

  it('hides a context compaction summary at either end of the list', () => {
    const summary = user('This session is being continued from a previous conversation that ran out of context. …')
    const q = user('question')
    const a = text('answer')
    expect(ids('compact', [summary, a])).toEqual([a.id])
    expect(ids('compact', [q, a, summary])).toEqual([q.id, a.id])
  })

  it('hides a context compaction summary without ending the turn', () => {
    const q = user('question')
    const t = text('let me check')
    const summary = user(
      'This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:\n…',
    )
    const a = text('the result')
    expect(ids('compact', [q, t, toolUse(), toolResult(), summary, a])).toEqual([q.id, a.id])
  })

  it('treats an interrupt line, a slash command and a task notice as questions', () => {
    const q1 = user('first')
    const partial = text('half of it')
    const interrupt = user('[Request interrupted by user]')
    const q2 = user('second')
    const a = text('answer')
    expect(ids('compact', [q1, partial, interrupt, q2, a])).toEqual([q1.id, partial.id, interrupt.id, q2.id, a.id])

    const command = user('<command-message>git</command-message> <command-name>/git</command-name>')
    const notice = user('<task-notification><task-id>a1</task-id><status>completed</status></task-notification>')
    const reacted = text('the background task finished')
    expect(ids('compact', [command, a, notice, reacted])).toEqual([command.id, a.id, notice.id, reacted.id])
  })

  it("counts the page's own copy of a sent message as a question", () => {
    const q1 = user('first')
    const t = text('working')
    const followUp = user('and also this', { id: 'local-1', uuid: undefined })
    const a = text('both done')
    expect(ids('compact', [q1, t, followUp, a])).toEqual([q1.id, t.id, 'local-1', a.id])
  })

  it('shows the answer as far as it has streamed', () => {
    const q = user('question')
    const streaming = text('so far', { done: false })
    expect(ids('compact', [q, streaming])).toEqual([q.id, streaming.id])
  })

  it('leaves out external assistants, api helpers and control lines', () => {
    const q = user('question')
    const external = text('from elsewhere', { userType: 'external' })
    const helper = user('behind the scenes', { userType: 'api_helper' })
    const control = user('/millet-msg ou_1 something happened')
    const mine = text('mine')
    expect(ids('compact', [q, external, helper, control, mine])).toEqual([q.id, mine.id])
  })
})

describe('outline and detailed are left as they were', () => {
  const q = user('question')
  const plan = thinking('plan')
  const call = toolUse()
  const result = toolResult()
  const a = text('answer')
  const card = ask()

  it('outline keeps thinking and the cards, drops tool traffic', () => {
    expect(ids('outline', [q, plan, call, result, a, card])).toEqual([q.id, plan.id, a.id, card.id])
  })

  it('detailed shows everything', () => {
    expect(ids('detailed', [q, plan, call, result, a, card])).toEqual([q.id, plan.id, call.id, result.id, a.id, card.id])
  })
})

describe('question cards carry what the user answered', () => {
  // The record the agent writes once a card is answered: the tool result of the card's id
  const toolResultOf = (toolUseId: string, content: string) =>
    m({ role: 'user', type: 'user', content, toolUseId })
  const answered = (toolUseId: string, pairs: string) =>
    toolResultOf(toolUseId, `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`)
  const twoQuestions = (toolUseId: string) =>
    m({ content: '{"questions":[{"question":"First?"},{"question":"Second?"}]}', toolName: 'AskUserQuestion', toolUseId })
  const cardAnswers = (raw: HistoryMessage[], viewMode: ViewMode = 'compact') =>
    filterAndBuildMessages(raw, viewMode).find((d) => d.msg.toolName === 'AskUserQuestion')?.answers

  it("takes the user's choice from the record that carries the card's id", () => {
    expect(cardAnswers([user('go'), ask('toolu_1'), answered('toolu_1', '"Which?"="A"'), text('done')])).toEqual({
      'Which?': 'A',
    })
  })

  it('has the answers in every view', () => {
    const raw = [ask('toolu_2'), answered('toolu_2', '"Which?"="A"')]
    expect(cardAnswers(raw, 'outline')).toEqual({ 'Which?': 'A' })
    expect(cardAnswers(raw, 'detailed')).toEqual({ 'Which?': 'A' })
  })

  it('tells the questions apart by their text', () => {
    expect(cardAnswers([twoQuestions('toolu_3'), answered('toolu_3', '"First?"="A", "Second?"="B"')])).toEqual({
      'First?': 'A',
      'Second?': 'B',
    })
  })

  it("reads an answer that ends before a later question's, quotes and commas included", () => {
    // The agent puts question and answer between quotes exactly as they were written
    const typed = '用 "A", "B" 都行'
    expect(cardAnswers([twoQuestions('toolu_4'), answered('toolu_4', `"First?"="${typed}", "Second?"="B"`)])).toEqual({
      'First?': typed,
      'Second?': 'B',
    })
  })

  it('reads a question that carries quotes of its own', () => {
    const quoted = m({
      content: '{"questions":[{"question":"Say \\"hi\\"?"}]}',
      toolName: 'AskUserQuestion',
      toolUseId: 'toolu_5',
    })
    expect(cardAnswers([quoted, answered('toolu_5', '"Say "hi"?"="so "called" ok"')])).toEqual({
      'Say "hi"?': 'so "called" ok',
    })
  })

  it('keeps a typed correction as it was typed', () => {
    const typed = '都要， 我觉得问题不大，因为每次切换教材目录后，AI 要重新跑一次。'
    expect(cardAnswers([ask('toolu_6'), answered('toolu_6', `"Which?"="${typed}"`)])).toEqual({ 'Which?': typed })
  })

  it('leaves out a question the user gave no option for', () => {
    const three = m({
      content: '{"questions":[{"question":"First?"},{"question":"Second?"},{"question":"Third?"}]}',
      toolName: 'AskUserQuestion',
      toolUseId: 'toolu_7',
    })
    expect(cardAnswers([three, answered('toolu_7', '"First?"="A", "Second?"=(no option selected), "Third?"="C"')])).toEqual({
      'First?': 'A',
      'Third?': 'C',
    })
  })

  it('leaves out the answer given to another card', () => {
    expect(cardAnswers([ask('toolu_8'), answered('toolu_other', '"Which?"="A"')])).toBeUndefined()
  })

  it('has nothing to show as long as the card has no answer record', () => {
    expect(cardAnswers([user('go'), ask('toolu_9')])).toBeUndefined()
    // a tool result on the card's id that is not an answer (the user walked away)
    expect(cardAnswers([ask('toolu_10'), toolResultOf('toolu_10', 'The user interrupted')])).toBeUndefined()
  })

  it('keeps a typed answer that runs over several lines', () => {
    const typed = '先这样：\n1. 跑一遍测试\n2. 再看结果'
    expect(cardAnswers([ask('toolu_11'), answered('toolu_11', `"Which?"="${typed}"`)])).toEqual({ 'Which?': typed })
  })

  it('answers two cards that ask the same text separately', () => {
    const raw = [ask('toolu_12'), answered('toolu_12', '"Which?"="A"'), ask('toolu_13'), answered('toolu_13', '"Which?"="B"')]
    expect(filterAndBuildMessages(raw, 'compact').map((d) => d.answers)).toEqual([{ 'Which?': 'A' }, { 'Which?': 'B' }])
  })

  it('shows the answer of a record cut short before its closing sentence', () => {
    // the backend shortens a long tool result on its way to the page; the full record comes back on reload
    const cut = toolResultOf('toolu_14', 'User has answered your questions: "Which?"="the first part of a long answer...\n(truncated, 90 chars total)')
    expect(cardAnswers([ask('toolu_14'), cut])).toEqual({ 'Which?': 'the first part of a long answer' })
  })

  it('leaves a tool result whose content is not text alone', () => {
    const blocks = m({ role: 'user', type: 'user', content: [{ type: 'text', text: 'x' }] as unknown as string, toolUseId: 'toolu_15' })
    expect(cardAnswers([user('go'), ask('toolu_15'), blocks])).toBeUndefined()
  })
})
