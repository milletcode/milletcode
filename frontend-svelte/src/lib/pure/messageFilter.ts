import type { HistoryMessage } from '../stores/session'

export type ViewMode = 'compact' | 'outline' | 'detailed'

export interface DisplayMessage {
  msg: HistoryMessage
  isRoot: boolean
  depth: number
  hasChildren: boolean
  /** AskUserQuestion cards only, once answered: question → the option the user chose, or the correction they typed. */
  answers?: Record<string, string>
}

/**
 * Filter and process messages for display.
 * - compact (缩略): per turn, the user's question, the agent's last answer
 *   before the next question and the question cards in between
 * - outline: hide external assistant messages, collapse tool-only messages
 * - detailed: show everything
 */
export function filterAndBuildMessages(raw: HistoryMessage[], viewMode: ViewMode = 'detailed'): DisplayMessage[] {
  // Filter out invisible messages (api_helper, etc.)
  let visible = raw.filter((msg) => {
    if (msg.userType === 'api_helper') {
      return false
    }
    // Hidden control message: the idle-notify trigger is delivered to the
    // agent (so the skill can act) but never shown in the transcript.
    if (msg.role === 'user' && typeof msg.content === 'string' && msg.content.trimStart().startsWith('/millet-msg')) {
      return false
    }
    return true
  })

  // An answered question card takes its answer from the tool result of the same id, which the outline and compact views hide
  const answered = answeredRecords(visible)

  // Outline and compact modes: filter out external assistant messages
  if (viewMode === 'outline' || viewMode === 'compact') {
    visible = visible.filter((msg) => {
      // Drop external assistant messages
      if (msg.role === 'assistant' && msg.userType === 'external') {
        return false
      }
      // Drop tool messages — they render nothing in these modes
      // Keep AskUserQuestion since it has its own compact rendering
      if ((msg.toolName || msg.toolUseId) && msg.toolName !== 'AskUserQuestion') {
        return false
      }
      return true
    })
  }

  // Compact mode: question and last answer, turn by turn
  if (viewMode === 'compact') {
    visible = reviewTurns(visible)
  }

  // Outline mode: filter out assistant messages that only contain tool blocks (no real text and no thinking)
  if (viewMode === 'outline') {
    visible = visible.filter((msg) => {
      if (msg.role !== 'assistant') return true
      const content = msg.content || ''
      // Keep messages that contain ask_user_question blocks
      if (/\[ask_user_question[^\]]*\]/.test(content)) return true
      // Keep AskUserQuestion tool messages
      if (msg.toolName === 'AskUserQuestion') return true
      // Keep messages that contain thinking blocks (show thinking in outline mode)
      if (/\[thinking\]/.test(content)) return true
      return answerText(msg).length > 0
    })
  }

  // Direct mapping to DisplayMessage (no thread tree, no tool merging)
  return visible.map((msg) => ({
    msg,
    isRoot: true,
    depth: 0,
    hasChildren: false,
    answers: msg.toolUseId && msg.toolName === 'AskUserQuestion' ? cardAnswers(msg, answered.get(msg.toolUseId)) : undefined,
  }))
}

/** How the agent's record of an answered question card opens, and how it closes. */
const ANSWERED_CARD = 'User has answered your questions: '
const ANSWERED_END = ". You can now continue with the user's answers in mind."
/** Appended to a tool result the backend cut short before sending it to the page */
const TRUNCATED_NOTE = '...\n(truncated, '

/**
 * The records of answered question cards among `messages`, by the tool_use id
 * of the card they answer. `messages` still holds its tool results.
 */
function answeredRecords(messages: HistoryMessage[]): Map<string, HistoryMessage> {
  const records = new Map<string, HistoryMessage>()
  for (const msg of messages) {
    if (msg.role === 'user' && msg.toolUseId && typeof msg.content === 'string' && msg.content.startsWith(ANSWERED_CARD)) {
      records.set(msg.toolUseId, msg)
    }
  }
  return records
}

/**
 * What the user chose on the questions of `card`. The agent writes one
 * `"question"="answer"` pair per answered question into `record`, joined by
 * `", "`: an option's label, or the text the user typed instead. Neither is
 * escaped, so each pair is located by the card's own question text.
 */
function cardAnswers(card: HistoryMessage, record: HistoryMessage | undefined): Record<string, string> | undefined {
  if (!record) return undefined
  let questions: Array<{ question: string }> = []
  try {
    questions = JSON.parse(card.content).questions || []
  } catch {
    return {}
  }
  const text = record.content
  const answers: Record<string, string> = {}
  questions.forEach(({ question }, i) => {
    const at = text.indexOf(`"${question}"="`, ANSWERED_CARD.length)
    if (at < 0) return
    const from = at + question.length + 4
    // The answer closes before the pair of a question asked after it, or where the record's last answer ends
    const closing = questions
      .slice(i + 1)
      .map((later) => text.indexOf(`, "${later.question}"=`, from))
      .filter((at) => at >= 0)
    const end = closing.length ? Math.min(...closing) - 1 : lastAnswerEnd(text, from)
    answers[question] = text.slice(from, Math.max(end, from))
  })
  return answers
}

/** Where the last answer of `record` ends: before the closing sentence, or before the backend's note that it cut the record short */
function lastAnswerEnd(text: string, from: number): number {
  const close = text.indexOf(ANSWERED_END, from)
  if (close >= 0) return close - 1
  const cut = text.indexOf(TRUNCATED_NOTE, from)
  return cut >= 0 ? cut : text.length
}

/** What an assistant message says outside every block marker. */
function answerText(msg: HistoryMessage): string {
  return (msg.content || '')
    .replace(/\[thinking\][\s\S]*?\[\/thinking\]/g, '')
    .replace(/\[tool_use[^\]]*\][\s\S]*?\[\/tool_use\]/g, '')
    .replace(/\[tool_result[^\]]*\][\s\S]*?\[\/tool_result\]/g, '')
    .replace(/\[ask_user_question[^\]]*\][\s\S]*?\[\/ask_user_question\]/g, '')
    .trim()
}

/** The summary the CLI writes when it compacts the context, mid-turn: the user never typed it. */
const COMPACTION_SUMMARY = 'This session is being continued from a previous conversation'

/**
 * The turns of a conversation for reviewing it: every user message, and of
 * the agent's replies up to the next one only the last — a later one supersedes
 * the earlier. Question cards stay, each on the side of the answer it was asked.
 * `messages` has passed the shared pre-filter already: no tool traffic in it.
 */
function reviewTurns(messages: HistoryMessage[]): HistoryMessage[] {
  const turns: HistoryMessage[] = []
  let cardsBefore: HistoryMessage[] = []
  let cardsAfter: HistoryMessage[] = []
  let answer: HistoryMessage | undefined

  const endTurn = () => {
    turns.push(...cardsBefore)
    if (answer) turns.push(answer)
    turns.push(...cardsAfter)
    cardsBefore = []
    cardsAfter = []
    answer = undefined
  }

  for (const msg of messages) {
    if (msg.toolName === 'AskUserQuestion') {
      cardsAfter.push(msg)
    } else if (msg.role === 'user') {
      if ((msg.content || '').trimStart().startsWith(COMPACTION_SUMMARY)) continue
      endTurn()
      turns.push(msg)
    } else if (answerText(msg)) {
      cardsBefore.push(...cardsAfter)
      cardsAfter = []
      answer = msg
    }
  }
  endTurn()
  return turns
}
