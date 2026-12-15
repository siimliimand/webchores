import { describe, expect, test } from 'vitest'
import { validateWorkflow, type RecordingStep, type WorkflowStep } from '@bwa/workflow-schema'
import { createDraftFromRecording } from '../recorder/draft'
import { sessionRecordingFrom, stepFromRanStep, type ConfirmedStepInput } from './log'
import { logStepIdOf, openRepeat, renameSteps, withRepeats } from './repeat'

const LIST = 'https://shop.example/items'
const ITEM = 'https://shop.example/items/17'
const EACH = { locator: 'css=ul > li > a', count: 24 }

function step(input: Partial<ConfirmedStepInput> & { step: number; kind: string }): RecordingStep {
  return stepFromRanStep({ locators: [], entry: null, url: ITEM, dataSent: false, ...input }) as RecordingStep
}

const open = step({
  step: 1,
  kind: 'click',
  url: LIST,
  each: EACH,
  locators: [{ locator: 'role=link[name=Oak table]', matches: 1 }],
  entry: { id: 'e1', role: 'link', name: 'Oak table', nearby: '' },
})
const read = step({
  step: 2,
  kind: 'extract',
  extractName: 'price',
  locators: [{ locator: 'role=heading[name=120 EUR]', matches: 1 }, { locator: 'css=main > h2', matches: 1 }],
})
const download = step({
  step: 3,
  kind: 'download',
  locators: [{ locator: 'role=link[name=Download]', matches: 1 }, { locator: 'attr:href=/f/17.pdf', matches: 1 }, { locator: 'css=main > a', matches: 1 }],
})
const back = step({ step: 4, kind: 'navigate', url: LIST, navigateUrl: LIST, endsEach: true })

async function draft(log: RecordingStep[]) {
  const recording = sessionRecordingFrom({
    workflowId: 'wf_1', name: 'Shop: items', origin: 'shop.example', startedAt: '', startUrl: LIST, log, declaredInputs: {}, capturedAt: '2026-12-15T00:00:00.000Z',
  })
  const made = await createDraftFromRecording(recording, async () => ({}))
  if (!made.ok) throw new Error(made.errors.join(' '))
  const doc = withRepeats(made.doc, recording.steps)
  const validation = validateWorkflow(doc)
  if (!validation.ok) throw new Error(JSON.stringify(validation.errors))
  return doc
}
const byId = (steps: WorkflowStep[], id: string) => steps.find((candidate) => candidate.id === id) as WorkflowStep & { target: { locators: string[] }; expect: unknown }

describe('withRepeats', () => {
  test('repeats the steps of one item for the whole list, and keeps what is read as rows', async () => {
    const { steps } = await draft([open, read, download, back])
    expect(steps.map((s) => s.id)).toEqual(['open-start-page', 'repeat_s1', 's1', 's2', 's3', 'rows_s1', 's4'])
    expect(byId(steps, 'repeat_s1')).toMatchObject({ each: [EACH.locator], steps: ['s1', 's2', 's3', 'rows_s1', 's4'] })
    expect(byId(steps, 's1').target.locators).toEqual(['nth={{repeat_s1_item}}|css=ul > li > a'])
    // What names this one item is gone; the rest holds for the others too.
    expect(byId(steps, 's2').target.locators).toEqual(['css=main > h2'])
    expect(byId(steps, 's3').target.locators).toEqual(['role=link[name=Download]', 'css=main > a'])
    expect(byId(steps, 'rows_s1')).toMatchObject({ values: { price: '{{price}}' }, saveAs: 'Shop items.csv' })
    expect(byId(steps, 'open-start-page').expect).toMatchObject({ elementPresent: EACH.locator })
    expect(byId(steps, 's4').expect).toMatchObject({ elementPresent: EACH.locator })
  })

  test('goes back by itself when the session ended on the item page', async () => {
    const { steps } = await draft([open, download])
    expect(steps.map((s) => s.id)).toEqual(['open-start-page', 'repeat_s1', 's1', 's3', 'back_s1'])
    expect(byId(steps, 'back_s1')).toMatchObject({ type: 'navigate', url: LIST })
  })

  test('a download in every row needs no way back', async () => {
    const { steps } = await draft([step({ step: 1, kind: 'download', url: LIST, each: EACH, locators: [{ locator: 'css=ul > li:nth-of-type(2) > a', matches: 1 }] })])
    expect(byId(steps, 'repeat_s1')).toMatchObject({ steps: ['s1'] })
  })
})

test('openRepeat follows the log; made steps lead back to the step they came from', () => {
  expect(openRepeat([open, read])).toEqual({ listUrl: LIST, each: EACH })
  expect(openRepeat([open, read, back])).toBeNull()
  expect(['repeat_s1', 'back_s1', 'rows_s1', 's2'].map(logStepIdOf)).toEqual(['s1', 's1', 's1', 's2'])
})

test('renameSteps keeps the loop and its current item together', async () => {
  const { steps } = await draft([open, download, back])
  const renamed = renameSteps(steps, new Map([['repeat_s1', 'u1'], ['s1', 'u2']]))
  expect(byId(renamed, 'u1')).toMatchObject({ steps: ['u2', 's3', 's4'] })
  expect(byId(renamed, 'u2').target.locators).toEqual(['nth={{u1_item}}|css=ul > li > a'])
})
