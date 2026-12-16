/**
 * What one AI request carries of a long session. A session may take 60 AI
 * turns (about 120 messages), but the hosted relay accepts at most 64
 * messages and 512 KB in one request. The saved session keeps everything;
 * only the request is shortened, by leaving out page outlines that are out
 * of date (their ids are dead anyway) and folding older messages into the
 * first one. What was instructed, done and answered stays readable.
 */
import type { DraftingTurn } from '@bwa/drafting'

/** Below the relay's 64 (backend `draftingTurnBodySchema`). */
export const SEND_MAX_MESSAGES = 60
/** Below the relay's 512 KB body limit, with room for the envelope. */
export const SEND_MAX_BYTES = 440 * 1024
/** The newest messages that go out as they are when older ones are folded. */
const RECENT_MESSAGES = 30
/** Page outlines kept: the current one and the one before it. */
const KEPT_OUTLINES = 2
/** One folded message is cut here; the words of an instruction come first. */
const FOLDED_MAX_CHARS = 1_200

const OUTLINE = /^--- OUTLINE DATA BEGIN ---$[\s\S]*?^--- OUTLINE DATA END ---$/gm
const OUTLINE_GONE = '[an earlier page outline, left out: it is out of date]'

const bytesOf = (turns: readonly DraftingTurn[]): number => new TextEncoder().encode(JSON.stringify(turns)).length

function withoutOldOutlines(turns: readonly DraftingTurn[], keep: number): DraftingTurn[] {
  let seen = 0
  return [...turns]
    .reverse()
    .map((turn) => {
      if (turn.role !== 'user' || turn.content.search(OUTLINE) === -1) return turn
      seen += 1
      return seen <= keep ? turn : { ...turn, content: turn.content.replace(OUTLINE, OUTLINE_GONE) }
    })
    .reverse()
}

/** Folds everything between the first message and the last `recent` ones into the first. */
function folded(turns: DraftingTurn[], recent: number): DraftingTurn[] {
  const first = turns[0]
  // Roles must alternate: after the first (user) message comes an answer.
  const from = turns.findIndex((turn, index) => index >= Math.max(1, turns.length - recent) && turn.role === 'assistant')
  // No answer among them: only the pending message is left to send.
  const start = from === -1 ? turns.length - 1 : from
  if (first === undefined || first.role !== 'user' || start <= 1) return turns
  const lines = turns.slice(1, start).map((turn) => {
    const text = turn.content.replace(OUTLINE, OUTLINE_GONE).trim()
    const short = text.length > FOLDED_MAX_CHARS ? `${text.slice(0, FOLDED_MAX_CHARS)} […]` : text
    return `${turn.role === 'assistant' ? 'YOU ANSWERED' : 'YOU WERE TOLD'}: ${short}`
  })
  const note = `${first.content}\n\n=== EARLIER IN THIS SESSION (shortened; already done, do not answer it again) ===\n${lines.join('\n\n')}\n=== END OF THE EARLIER PART ===`
  const rest = turns.slice(start)
  const next = rest[0]
  if (next !== undefined && next.role === 'user') return [{ role: 'user', content: `${note}\n\n${next.content}` }, ...rest.slice(1)]
  return [{ role: 'user', content: note }, ...rest]
}

/** The messages to send. A session within the limits goes out unchanged. */
export function turnsToSend(turns: readonly DraftingTurn[]): DraftingTurn[] {
  const fits = (candidate: readonly DraftingTurn[]): boolean => candidate.length <= SEND_MAX_MESSAGES && bytesOf(candidate) <= SEND_MAX_BYTES
  if (fits(turns)) return [...turns]
  const lean = withoutOldOutlines(turns, KEPT_OUTLINES)
  if (fits(lean)) return lean
  for (const recent of [RECENT_MESSAGES, 12, 4]) {
    const candidate = folded(lean, recent)
    if (fits(candidate)) return candidate
  }
  return folded(withoutOldOutlines(turns, 1), 2)
}
