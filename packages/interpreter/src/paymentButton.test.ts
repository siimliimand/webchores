/**
 * A run never presses a clear payment button (add-ai-judged-steps task 7.2):
 * the page side refuses the click, and the run ends as failed at once, with
 * the button's name, without a retry, a question or a repair.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import { FakePageAdapter, fakeDownloadHooks, type FakeElement, type FakePageScript } from './fakeAdapter'
import { SITE, makeAdapter, makeDoc, makeState } from './testSupport'

const BASE = `https://${SITE}`

async function runAll(doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  const now = () => adapter.clock.now()
  let state = await startRun(doc, {}, makeState({ resolvedInputs: {} }), { adapter, now, succeededKeys: new Set<string>() })
  for (let guard = 0; guard < 500 && !isTerminal(state.status) && !isWaiting(state.status); guard++) {
    state = await advance(state, doc, adapter, { type: 'step-completed' }, { now })
  }
  return state
}

const page = (button: Partial<FakeElement>): FakePageScript[] => [{ urlPrefix: `${BASE}/`, elements: [{ matchLocatorIndex: 0, locators: ['css=button'], text: 'Pay now', onEvent: { goto: `${BASE}/paid` }, ...button }] }]
const single = (step: object, more: Partial<WorkflowDocument> = {}): WorkflowDocument =>
  makeDoc([{ id: 'go', type: 'navigate', url: `${BASE}/`, expect: { elementPresent: 'css=button' } }, { id: 'press', type: 'click', effect: 'read', target: { locators: ['css=button'] }, expect: { elementPresent: 'css=h1.paid' }, ...step }] as WorkflowStep[], { inputs: {}, ...more })

const downloading = () => {
  const { clock } = makeAdapter()
  const hooks = fakeDownloadHooks({ ok: false, reason: 'deadline' })
  return { hooks, adapter: new FakePageAdapter({ clock, pages: page({ paymentButton: 'Pay now' }), downloads: hooks }) }
}

describe('a payment button in a run', () => {
  test('is not pressed, and the reason names it', async () => {
    const { adapter } = makeAdapter(page({ paymentButton: 'Pay now' }))
    const done = await runAll(single({}), adapter)
    expect(done.status).toBe('failed-and-notified')
    expect(done.failure).toMatchObject({ code: FAILURE_CODES.PAYMENT_BUTTON, stepId: 'press' })
    expect(done.failure?.message).toContain('“Pay now”')
    expect(done.failure?.message).toContain('nothing was clicked')
  })

  test('it is not tried again, not asked about and not offered for repair', async () => {
    for (const onFail of [undefined, 'ask_human', 'request_sign_in']) {
      const { adapter } = makeAdapter(page({ paymentButton: 'Pay now' }))
      const done = await runAll(single(onFail === undefined ? {} : { onFail }, { onFailure: { retry: 2, then: 'stop' } as WorkflowDocument['onFailure'] }), adapter)
      expect(done.status, onFail).toBe('failed-and-notified')
      expect(done.waiting, onFail).toBeUndefined()
      const tries = done.log.filter((entry) => entry.stepId === 'press')
      expect(tries, onFail).toHaveLength(1)
      expect(tries[0]?.outcome).toBeUndefined()
    }
  })

  test('a download step does not press it either', async () => {
    const { adapter, hooks } = downloading()
    const done = await runAll(single({ type: 'download', saveAs: 'a.pdf', expect: { mime: 'application/pdf' } }), adapter)
    expect(done.failure?.code).toBe(FAILURE_CODES.PAYMENT_BUTTON)
    // What was armed for the file is let go, so a later download can be armed.
    expect(hooks.cancelled).toEqual(['arm-1'])
  })

  test('the fourth item of a repeat has one: the run ends there and no later item is opened', async () => {
    const list = `${BASE}/ads/`
    const items: FakeElement[] = Array.from({ length: 6 }, (_, index) => ({
      locators: ['css=li a', `nth=${index + 1}|css=li a`],
      text: `ad ${index + 1}`,
      onEvent: { goto: `${BASE}/ad/${index + 1}/`, switchPage: true },
      ...(index === 3 ? { paymentButton: 'Buy now' } : {}),
    }))
    const ads: FakePageScript[] = items.map((_, index) => ({ urlPrefix: `${BASE}/ad/${index + 1}/`, elements: [{ locators: ['css=h1'], text: 'Ad' }] }))
    const { adapter } = makeAdapter([{ urlPrefix: list, elements: items }, ...ads])
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: list, expect: { elementPresent: 'css=li a' } },
        { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 100, steps: ['open', 'row', 'back'] },
        { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
        { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
        { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
      ] as WorkflowStep[],
      { inputs: {} },
    )
    const done = await runAll(doc, adapter)
    expect(done.status).toBe('failed-and-notified')
    expect(done.failure).toMatchObject({ code: FAILURE_CODES.PAYMENT_BUTTON, stepId: 'open' })
    expect(done.failure?.message).toContain('“Buy now”')
    expect(done.progress?.done).toHaveLength(3)
    expect(done.progress?.aside).toEqual([])
    expect(done.log.filter((entry) => entry.stepId === 'open')).toHaveLength(4)
  })
})
