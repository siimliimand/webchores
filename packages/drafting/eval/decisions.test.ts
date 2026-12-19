import { describe, expect, it } from 'vitest'
import { ScriptedDraftingProvider } from '../src/provider'
import { formatReport, runEval, type EvalProvider } from '../src/ledEval'
import { EVAL_DECISIONS, type EvalDecision, type RightAnswer } from './decisions'
import { HOLDOUT_DECISIONS } from './holdout'

const JOBS = ['one file', 'a file for each item', 'values from a list', 'values from opened items', 'result pages', 'a condition', 'a list inside a list', 'a job that cannot be done']
const fence = (value: unknown): string => '```json\n' + JSON.stringify(value) + '\n```'

/** The answer text that is right for a decision: what a perfect model would send. */
function oracle(right: RightAnswer): string {
  switch (right.type) {
    case 'proposal':
      return fence({ say: 'ok', action: { kind: right.kind, target: right.targets[0], ...(right.kind === 'extract' ? { value: 'v' } : {}), ...(right.each === true ? { each: true } : {}), expect: { text: 'ok' }, ...(right.kind === 'click' || right.kind === 'download' ? { money: { moves: false, why: 'a link' } } : {}) } })
    case 'condition':
      return fence({ say: 'ok', condition: { target: right.targets[0], is: 'contains', text: 'x' } })
    case 'item-done':
      return fence({ say: 'ok', itemDone: true })
    case 'next-pages':
      return fence({ say: 'ok', nextPages: { target: right.targets[0] } })
    case 'save':
      return fence({ say: 'ok', save: { values: right.values } })
    case 'stuck':
      return fence({ say: 'ok', stuck: { looked: 'it' } })
    case 'finished':
      return fence({ say: 'ok', finished: true })
  }
}

const withUsage = (provider: ScriptedDraftingProvider): EvalProvider => ({ send: async (turns) => ({ text: await provider.send(turns), inputTokens: 1000, outputTokens: 100 }) })

describe('the measurement set', () => {
  it('has at least 40 decisions covering the 8 jobs, with unique ids', () => {
    expect(EVAL_DECISIONS.length).toBeGreaterThanOrEqual(40)
    expect(new Set(EVAL_DECISIONS.map((decision) => decision.id)).size).toBe(EVAL_DECISIONS.length)
    for (const job of JOBS) expect(EVAL_DECISIONS.filter((decision) => decision.job === job).length, job).toBeGreaterThanOrEqual(4)
  })
  it('names only elements that exist in its own outline', () => {
    for (const decision of EVAL_DECISIONS) {
      const ids = new Set(decision.entries.map((entry) => entry.id))
      const right = decision.right
      if ('targets' in right) for (const target of right.targets) expect(ids.has(target), `${decision.id} ${target}`).toBe(true)
    }
  })
  it('holds no real personal data: no email addresses, phone numbers or long digit runs', () => {
    const text = JSON.stringify(EVAL_DECISIONS)
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/)
    expect(text).not.toMatch(/\+?\d[\d ()-]{8,}\d/)
    expect(text).not.toMatch(/\b\d{9,}\b/)
    for (const decision of EVAL_DECISIONS) expect(decision.site).toMatch(/^https:\/\/[a-z]+\.example$/)
  })
})

describe('runEval with a fake provider', () => {
  it('passes the bar when every answer is right, and counts requests and cost', async () => {
    const provider = new ScriptedDraftingProvider(EVAL_DECISIONS.map((decision: EvalDecision) => oracle(decision.right)))
    const report = await runEval(EVAL_DECISIONS, withUsage(provider), { input: 1, output: 2 })
    expect(report.right).toBe(EVAL_DECISIONS.length)
    expect(report.passes).toBe(true)
    expect(report.turns).toBe(EVAL_DECISIONS.length)
    expect(report.inputTokens).toBe(1000 * EVAL_DECISIONS.length)
    expect(report.costUsd).toBeCloseTo((1000 * EVAL_DECISIONS.length * 1 + 100 * EVAL_DECISIONS.length * 2) / 1_000_000, 8)
    expect(formatReport(report, 'oracle')).toContain('PASSED')
  })
  it('counts wrong, unusable and invented answers and fails the bar', async () => {
    const [first, second, third, ...rest] = EVAL_DECISIONS
    expect(first && second && third).toBeTruthy()
    const script = [
      fence({ say: 'x', finished: true }), // wrong for decision 1
      'no json here', 'still no json', // unusable for decision 2 (one retry)
      fence({ say: 'x', action: { kind: 'click', target: 'e999', expect: { text: 'x' }, money: { moves: false, why: 'x' } } }), // invented for decision 3
      ...rest.map((decision) => oracle(decision.right)),
    ]
    const report = await runEval(EVAL_DECISIONS, withUsage(new ScriptedDraftingProvider(script)))
    expect(report.wrong).toBe(2)
    expect(report.unusable).toBe(1)
    expect(report.invented).toBe(1)
    expect(report.turns).toBe(EVAL_DECISIONS.length + 1)
    expect(report.passes).toBe(false)
    const text = formatReport(report, 'broken')
    expect(text).toContain('NOT PASSED')
    expect(text).toContain('INVENTED ELEMENT')
    expect(text).toContain('UNUSABLE')
  })
  it('an unusable answer that is fixed by the feedback turn counts as right with two requests', async () => {
    const [first] = EVAL_DECISIONS
    if (first === undefined) throw new Error('no decision')
    const report = await runEval([first], withUsage(new ScriptedDraftingProvider(['nonsense', oracle(first.right)])))
    expect(report).toMatchObject({ right: 1, unusable: 0, turns: 2 })
  })
})

describe('the held-out decisions', () => {
  it('name only elements that exist in their own outline, and a perfect model passes them', async () => {
    for (const decision of HOLDOUT_DECISIONS) {
      if ('targets' in decision.right) for (const target of decision.right.targets) expect(decision.entries.some((entry) => entry.id === target), decision.id).toBe(true)
    }
    const report = await runEval(HOLDOUT_DECISIONS, withUsage(new ScriptedDraftingProvider(HOLDOUT_DECISIONS.map((decision) => oracle(decision.right)))))
    expect(report.right).toBe(HOLDOUT_DECISIONS.length)
  })
})
