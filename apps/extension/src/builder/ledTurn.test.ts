import { describe, expect, test } from 'vitest'
import type { RecordingStep } from '@bwa/workflow-schema'
import { rowLogStep, stepFromRanStep, type ConfirmedStepInput } from './log'
import { confirmedStepsOf, ledTurnOf, unsavedReads } from './ledTurn'

const step = (n: number, kind: string, name: string, extra: Partial<ConfirmedStepInput> = {}): RecordingStep =>
  stepFromRanStep({
    step: n,
    kind,
    locators: [{ locator: 'css=a', matches: 1 }],
    entry: { id: `e${n}`, role: kind === 'extract' ? 'generic' : 'link', name, nearby: '2000 €' },
    url: 'https://jobs.example/ads',
    dataSent: false,
    ...extra,
  }) as RecordingStep

const each = { locator: 'css=li a', count: 30 }
const log = [step(1, 'click', 'Chef', { each }), step(2, 'extract', '', { extractName: 'salary' })]
const outline = { entries: [{ id: 'e1', role: 'link', name: 'Next', nearby: '', pager: true as const }] }

describe('the turn after each step (add-ai-led-building 4.2)', () => {
  test('it carries the sentence, the corrections, the numbered steps, the open repeat, unsaved names and the outline', () => {
    const turn = ledTurnOf({ goal: 'save every salary', origin: 'jobs.example', log, corrections: [{ about: 'Open “Reports”', words: 'the ads, not reports' }], refused: [{ sentence: 'Open “Reports”' }], outline })
    for (const part of ['save every salary', 'jobs.example', 'the ads, not reports', '“Chef” (for each item)', 'A repeat is OPEN (level 1)', 'Values read and not saved: salary.', '"pager": true', '[read as "salary"]']) {
      expect(turn.content).toContain(part)
    }
  })

  test('no read value is in it, whatever the read step was captured with', () => {
    const read = step(2, 'extract', '', { extractName: 'salary' })
    const steps = confirmedStepsOf([log[0]!, read])
    expect(JSON.stringify(steps)).not.toContain('2000')
    const turn = ledTurnOf({ goal: 'g', origin: 'o', log: [log[0]!, read], outline: { entries: [] } })
    expect(turn.content).not.toContain('2000')
  })

  test('a saved value is no longer waiting', () => {
    const row = rowLogStep({ step: 3, url: 'https://jobs.example/ad/1', columns: [{ name: 'Salary', from: 'salary' }], file: 'ads.csv', inRepeat: true })
    expect(unsavedReads([...log, row])).toEqual([])
    expect(ledTurnOf({ goal: 'g', origin: 'o', log: [...log, row], outline: { entries: [] } }).content).not.toContain('ads.csv')
  })
})
