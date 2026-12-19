import { parseLedAnswer, type LedAnswer } from './led'
import { buildLedTurn } from './ledPrompt'
import type { DraftingTurn } from './turn'
import type { EvalDecision, RightAnswer } from '../eval/decisions'

/**
 * Replays recorded decisions against a model and counts right, wrong and unusable
 * answers, requests and cost (add-ai-led-building design decision 1). Pure: the
 * provider moves text; this file never touches the network.
 */

export interface EvalReply {
  text: string
  inputTokens?: number
  outputTokens?: number
}

export interface EvalProvider {
  send(turns: readonly DraftingTurn[]): Promise<EvalReply>
}

export type Verdict = 'right' | 'wrong' | 'unusable'

export interface DecisionResult {
  id: string
  job: string
  verdict: Verdict
  /** The answer's type, or the reason for unusable. */
  got: string
  /** The model's last reply as it came, to see why a decision was wrong. */
  reply: string
  turns: number
  /** The model named an element that is not in the outline. */
  invented: boolean
  inputTokens: number
  outputTokens: number
  listOrPager: boolean
}

export interface EvalPrices {
  /** USD per million tokens. */
  input: number
  output: number
}

export interface EvalReport {
  results: DecisionResult[]
  total: number
  right: number
  wrong: number
  unusable: number
  rightRate: number
  /** Right answers among decisions about a list or pager; 1 when there are none. */
  listRate: number
  invented: number
  turns: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  /** The bars of design decision 1. */
  passes: boolean
}

export const BAR_RIGHT = 0.8
export const BAR_LIST = 0.9

const MAX_TURNS_PER_DECISION = 2

function targetsOf(answer: LedAnswer): string[] {
  switch (answer.type) {
    case 'proposal':
      return [answer.action.target]
    case 'condition':
      return [answer.condition.target]
    case 'next-pages':
      return [answer.nextPages.target]
    default:
      return []
  }
}

export function judge(answer: LedAnswer, right: RightAnswer): boolean {
  if (answer.type !== right.type) return false
  switch (right.type) {
    case 'proposal':
      return answer.type === 'proposal' && answer.action.kind === right.kind && right.targets.includes(answer.action.target) && (right.each === true) === (answer.action.each === true)
    case 'condition':
    case 'next-pages':
      return targetsOf(answer).every((target) => right.targets.includes(target))
    case 'save':
      return answer.type === 'save' && right.values.every((value) => answer.save.values.includes(value)) && answer.save.values.every((value) => right.values.includes(value))
    default:
      return true
  }
}

export async function runDecision(decision: EvalDecision, provider: EvalProvider): Promise<DecisionResult> {
  const turns: DraftingTurn[] = [
    buildLedTurn({
      sentence: decision.sentence,
      site: decision.site,
      confirmed: decision.confirmed,
      refused: [],
      corrections: [],
      repeatLevel: decision.repeatLevel,
      unsaved: decision.unsaved,
      ...(decision.pagesPossible !== undefined ? { pagesPossible: decision.pagesPossible } : {}),
      // Each decision is replayed alone, so it carries the opening instructions a real session has in its history.
      first: true,
      outline: { entries: decision.entries },
    }),
  ]
  const ids = new Set(decision.entries.map((entry) => entry.id))
  let inputTokens = 0
  let outputTokens = 0
  let used = 0
  let reason = 'no answer'
  let last = ''
  for (; used < MAX_TURNS_PER_DECISION; ) {
    used += 1
    const reply = await provider.send(turns)
    inputTokens += reply.inputTokens ?? 0
    outputTokens += reply.outputTokens ?? 0
    last = reply.text
    const parsed = parseLedAnswer(reply.text)
    if (parsed.type === 'refused') {
      reason = parsed.reason
      turns.push({ role: 'assistant', content: reply.text }, parsed.feedbackTurn)
      continue
    }
    const invented = targetsOf(parsed).some((target) => !ids.has(target))
    return {
      id: decision.id,
      job: decision.job,
      verdict: !invented && judge(parsed, decision.right) ? 'right' : 'wrong',
      got: parsed.type,
      reply: last,
      turns: used,
      invented,
      inputTokens,
      outputTokens,
      listOrPager: decision.listOrPager === true,
    }
  }
  return { id: decision.id, job: decision.job, verdict: 'unusable', got: reason, reply: last, turns: used, invented: false, inputTokens, outputTokens, listOrPager: decision.listOrPager === true }
}

export async function runEval(decisions: readonly EvalDecision[], provider: EvalProvider, prices: EvalPrices = { input: 0, output: 0 }): Promise<EvalReport> {
  const results: DecisionResult[] = []
  for (const decision of decisions) results.push(await runDecision(decision, provider))
  const count = (verdict: Verdict): number => results.filter((result) => result.verdict === verdict).length
  const listed = results.filter((result) => result.listOrPager)
  const inputTokens = results.reduce((sum, result) => sum + result.inputTokens, 0)
  const outputTokens = results.reduce((sum, result) => sum + result.outputTokens, 0)
  const right = count('right')
  const invented = results.filter((result) => result.invented).length
  const rightRate = results.length === 0 ? 0 : right / results.length
  const listRate = listed.length === 0 ? 1 : listed.filter((result) => result.verdict === 'right').length / listed.length
  return {
    results,
    total: results.length,
    right,
    wrong: count('wrong'),
    unusable: count('unusable'),
    rightRate,
    listRate,
    invented,
    turns: results.reduce((sum, result) => sum + result.turns, 0),
    inputTokens,
    outputTokens,
    costUsd: (inputTokens * prices.input + outputTokens * prices.output) / 1_000_000,
    passes: rightRate >= BAR_RIGHT && listRate >= BAR_LIST && invented === 0,
  }
}

export function formatReport(report: EvalReport, label: string): string {
  const pct = (value: number): string => `${(value * 100).toFixed(0)} %`
  const lines = [
    `Model: ${label}`,
    `Decisions: ${report.total}   right ${report.right} (${pct(report.rightRate)})   wrong ${report.wrong}   unusable ${report.unusable}`,
    `Lists and pagers recognised: ${pct(report.listRate)}   invented elements: ${report.invented}`,
    `Requests: ${report.turns}   tokens in/out: ${report.inputTokens}/${report.outputTokens}   cost: ${report.costUsd.toFixed(4)} USD`,
    `Bar (80 % right, 90 % lists, no invented element): ${report.passes ? 'PASSED' : 'NOT PASSED'}`,
    '',
  ]
  for (const result of report.results) {
    if (result.verdict !== 'right') lines.push(`  ${result.verdict.toUpperCase().padEnd(8)} ${result.id} (${result.job}): ${result.got}${result.invented ? ' — INVENTED ELEMENT' : ''}`)
  }
  return lines.join('\n')
}
