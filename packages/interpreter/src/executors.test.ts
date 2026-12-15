/**
 * Engine tests for the executors of tasks 3.5, 3.6 and 3.7, driven through
 * the fake adapter with an injected clock (task 3.11): ranked locators with
 * the fallback warning, expected-result checks naming the failed check,
 * wait_for through the observer with its time limit, every onFail policy,
 * branch/loop control flow, outputs, ask_human, and the retry policy on
 * read-only steps.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { validateWorkflow } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { isTerminal, isWaiting, type RunState } from './runState'
import { FakeClock, FakePageAdapter, type FakePageScript } from './fakeAdapter'
import { LIST_URL, makeAdapter, makeDoc, makeState } from './testSupport'

const PORTAL_PAGE: FakePageScript = {
  urlPrefix: LIST_URL,
  elements: [{ text: 'Statements for February 2026', tag: 'h1' }],
}

const OK_INPUTS = { month_input: '2026-02' }

/** A navigate step that passes on any page carrying `Statements` text. */
const NAV: WorkflowStep = { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } }
/** A valid seed step for advance-driven documents (bypassing makeDoc validation). */
const SEED: WorkflowStep = { id: 'seed', type: 'transform', set: 'seed', fn: 'parse_number', args: { value: '1' } }
const BASE_TEXT = { text: 'Statements for February' }

function withNav(steps: WorkflowStep[]): WorkflowStep[] {
  return [NAV, ...steps]
}

function opts(adapter: FakePageAdapter) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

/**
 * Drives the machine step by step until the run settles. A queued state
 * enters through `startRun` (prechecks + first step), the rest through
 * `step-completed` events.
 */
async function runAll(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  let current = state
  if (current.status === 'queued') {
    current = await startRun(doc, OK_INPUTS, current, opts(adapter))
  }
  for (let guard = 0; guard < 200; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
  }
  return current
}

/** Lets every microtask (retry chaining, observer wake-ups) drain before the next clock move. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('page steps: ranked locators (task 3.4)', () => {
  test('a fallback locator matching is logged as a warning naming the locator', async () => {
    const doc = makeDoc(withNav([
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Next"]', 'css=a.next'] },
        expect: { textVisible: 'Page 2' },
      },
    ]))
    // Drifted page: only the SECOND locator has an element.
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [BASE_TEXT, { matchLocatorIndex: 1, locators: ['css=a.next'], onEvent: { reveal: 'Page 2' } }],
      },
    ])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log[1]
    expect(entry?.status).toBe('warned')
    expect(entry?.locatorMatched).toBe('css=a.next')
    expect(entry?.warnings?.join(' ')).toContain('fallback locator "css=a.next"')
    expect(entry?.warnings?.join(' ')).toContain('position 1 of 2')
  })

  test('the primary locator matching logs no warning', async () => {
    const doc = makeDoc(withNav([
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=a.next'] },
        expect: { textVisible: 'Page 2' },
      },
    ]))
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['css=a.next'], onEvent: { reveal: 'Page 2' } }] },
    ])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('succeeded')
    const entry = state.log[1]
    expect(entry?.status).toBe('passed')
    expect(entry?.locatorMatched).toBe('css=a.next')
    expect(entry?.warnings).toBeUndefined()
  })

  test('no locator matching fails the step with LOCATOR_MISS instead of guessing', async () => {
    const doc = makeDoc(withNav([
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Next"]', 'css=a.next'] },
        expect: { textVisible: 'Page 2' },
      },
    ]))
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [BASE_TEXT] }])
    const state = await runAll(makeState(), doc, adapter)

    // add-repair-flow (task 1.2): the locator miss waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(state.failure?.stepId).toBe('press')
    expect(state.failure?.message).toContain('css=a.next')
    expect(state.log[1]?.status).toBe('failed')
    expect(state.log[1]?.outcome).toBe('page-changed')
  })

  test('a page step with no open session fails and points at navigate', async () => {
    const doc = makeDoc([
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=a.x'] },
        expect: { textVisible: 'Whatever' },
      },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.STEP_FAILED)
    expect(state.failure?.message).toContain('navigate')
  })
})

describe('page steps: acting executors (task 3.5)', () => {
  function clickDoc(onFail?: 'request_sign_in' | 'ask_human' | 'stop'): WorkflowDocument {
    return makeDoc(withNav([
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=a.x'] },
        expect: { textVisible: 'Page 2' },
        onFail,
      },
    ]))
  }
  const CLICK_PAGE: FakePageScript[] = [
    { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['css=a.x'] }] },
  ]

  test('type interpolates its value and the input event lands in the field', async () => {
    const doc = makeDoc(withNav([
      {
        id: 'fill',
        type: 'type',
        effect: 'read',
        target: { locators: ['css=input.month'] },
        value: '{{month_input}}',
        expect: { fieldEquals: '2026-02' },
      },
    ]))
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['css=input.month'] }] },
    ])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(state.log[1]?.checkResults).toEqual([{ check: 'fieldEquals', passed: true, expected: '2026-02' }])
  })

  test('select sets the value and fieldEquals checks it; a mismatch names the check', async () => {
    const doc = makeDoc(withNav([
      {
        id: 'pick',
        type: 'select',
        effect: 'read',
        target: { locators: ['label=Month'] },
        value: '2026-02',
        expect: { fieldEquals: '2026-02' },
      },
    ]))
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['label=Month'] }] },
    ])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(state.log[1]?.locatorMatched).toBe('label=Month')

    const wrong = makeDoc(withNav([
      {
        id: 'pick',
        type: 'select',
        effect: 'read',
        target: { locators: ['label=Month'] },
        value: '2026-02',
        expect: { fieldEquals: '2025-01' },
      },
    ]))
    const failed = await runAll(makeState(), wrong, adapter)
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(failed.failure?.message).toContain('fieldEquals')
  })

  test('check toggles with a plain click, or dispatches change when a value is declared', async () => {
    const toggle = makeDoc(withNav([
      {
        id: 'tick',
        type: 'check',
        effect: 'read',
        target: { locators: ['role=checkbox[name="Confirm"]'] },
        expect: { textVisible: 'Confirmed' },
      },
    ]))
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['role=checkbox[name="Confirm"]'], onEvent: { reveal: 'Confirmed' } }] },
    ])
    const state = await runAll(makeState(), toggle, adapter)
    expect(state.status).toBe('succeeded')

    const withValue = makeDoc(withNav([
      {
        id: 'tick',
        type: 'check',
        effect: 'read',
        target: { locators: ['role=checkbox[name="Confirm"]'] },
        value: 'yes',
        expect: { fieldEquals: 'yes' },
      },
    ]))
    const valueState = await runAll(makeState(), withValue, adapter)
    expect(valueState.status).toBe('succeeded')
  })

  test('each onFail policy is honoured end-to-end for an acting step', async () => {
    // Task 6.1: the sign-in branch needs the signal armed (the fixture page
    // stands in for a signed-out portal with its sign-in form).
    const signInAdapter = new FakePageAdapter({ clock: new FakeClock(), pages: CLICK_PAGE })
    signInAdapter.armSignInSignal()
    const signIn = await runAll(makeState(), clickDoc('request_sign_in'), signInAdapter)
    expect(signIn.status).toBe('sign-in-requested')
    expect(signIn.waiting?.reason).toBe('sign-in')
    expect(signIn.waiting?.stepId).toBe('press')
    expect(signIn.failure).toBeUndefined()

    const askAdapter = new FakePageAdapter({ clock: new FakeClock(), pages: CLICK_PAGE })
    const ask = await runAll(makeState(), clickDoc('ask_human'), askAdapter)
    expect(ask.status).toBe('ask-human')
    expect(ask.waiting?.reason).toBe('question')
    expect(ask.waiting?.message).toContain('textVisible')

    const stop = await runAll(makeState(), clickDoc('stop'), new FakePageAdapter({ clock: new FakeClock(), pages: CLICK_PAGE }))
    expect(stop.status).toBe('failed-and-notified')
    expect(stop.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(stop.failure?.message).toContain('textVisible')

    const absent = await runAll(makeState(), clickDoc(undefined), new FakePageAdapter({ clock: new FakeClock(), pages: CLICK_PAGE }))
    expect(absent.status).toBe('failed-and-notified')
    expect(absent.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
  })

  test('a click that moves the tab off-site stops before reading there', async () => {
    const doc = makeDoc([
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements' } },
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=a.go'] },
        expect: { textVisible: 'Statements' },
      },
    ])
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['css=a.go'], onEvent: { goto: 'https://evil.example/next' } }] },
    ])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.OFF_SITE)
    expect(state.failure?.stepId).toBe('press')
    expect(state.failure?.message).toContain('evil.example')
  })
})

describe('page steps: extract and assert (task 3.5)', () => {
  test('extract puts the matched text into vars and a later step interpolates it', async () => {
    // Driven through `advance` directly: the extract step declares no `set`
    // name in the schema (its shape is exactly {target, expect}), so the
    // extracted value lives under the step id — and the static placeholder
    // pass does not know it, so a document referencing `{{grab}}` cannot
    // pass `validateWorkflow` yet. The machine-level contract is tested here.
    const doc: WorkflowDocument = {
      ...makeDoc([SEED]),
      steps: [
        NAV,
        {
          id: 'grab',
          type: 'extract',
          target: { locators: ['css=h1', 'text=February'] },
          expect: { elementPresent: 'css=h1' },
        },
        {
          id: 'note',
          type: 'type',
          effect: 'read',
          target: { locators: ['css=input.note'] },
          value: 'Note: {{grab}}',
          expect: { fieldEquals: 'Note: February 2026 statement' },
        },
      ],
    }
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          { text: 'Statements for February' },
          { matchLocatorIndex: 0, locators: ['css=h1'], text: 'February 2026 statement' },
          { matchLocatorIndex: 0, locators: ['css=input.note'] },
        ],
      },
    ])
    const state = await runAll(makeState({ status: 'running', stepIndex: 0 }), doc, adapter)

    expect(state.status).toBe('succeeded')
    expect(state.vars['grab']).toBe('February 2026 statement')
    expect(state.log[1]?.locatorMatched).toBe('css=h1')
    expect(state.log[2]?.status).toBe('passed')
  })

  test('extract with a declared set name stores under it and the document validates', async () => {
    // With `set` on the extract step, the static placeholder pass knows the
    // name, so a document referencing `{{heading}}` passes validateWorkflow —
    // the full validate → run path, not just the machine-level contract.
    const steps: WorkflowStep[] = [
      NAV,
      {
        id: 'grab',
        type: 'extract',
        set: 'heading',
        target: { locators: ['css=h1'] },
        expect: { elementPresent: 'css=h1' },
      },
      {
        id: 'note',
        type: 'type',
        effect: 'read',
        target: { locators: ['css=input.note'] },
        value: 'Note: {{heading}}',
        expect: { fieldEquals: 'Note: February 2026 statement' },
      },
    ]
    const doc: WorkflowDocument = { ...makeDoc([SEED]), steps }
    expect(validateWorkflow(doc).ok).toBe(true)

    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          { text: 'Statements for February' },
          { matchLocatorIndex: 0, locators: ['css=h1'], text: 'February 2026 statement' },
          { matchLocatorIndex: 0, locators: ['css=input.note'] },
        ],
      },
    ])
    const state = await runAll(makeState({ status: 'running', stepIndex: 0 }), doc, adapter)

    expect(state.status).toBe('succeeded')
    expect(state.vars['heading']).toBe('February 2026 statement')
    expect(state.vars['grab']).toBeUndefined()
  })

  test('assert evaluates its checks without acting', async () => {
    const doc = makeDoc(withNav([
      {
        id: 'verify',
        type: 'assert',
        target: { locators: ['css=h1'] },
        expect: { textVisible: 'Statements' },
      },
    ]))
    // The fake's read() resolves by index, so the assert's target element
    // gets its own scripted page (navigate's text check uses the text).
    const assertPage: FakePageScript[] = [
      { urlPrefix: LIST_URL, elements: [{ text: 'Statements for February 2026', tag: 'h1', matchLocatorIndex: 0, locators: ['css=h1'] }] },
    ]
    const { adapter } = makeAdapter(assertPage)
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(state.log[1]?.checkResults?.map((c) => c.check)).toEqual(['targetResolved', 'textVisible'])
    expect(state.log[1]?.locatorMatched).toBe('css=h1')

    const failing = makeDoc(withNav([
      {
        id: 'verify',
        type: 'assert',
        expect: { textVisible: 'Totally absent' },
      },
    ]))
    const failed = await runAll(makeState(), failing, adapter)
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(failed.failure?.message).toContain('textVisible')
  })
})

describe('wait_for (task 3.7)', () => {
  test('waits in the page until a deferred condition holds', async () => {
    const doc = makeDoc([
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
      { id: 'hold', type: 'wait_for', expect: { textVisible: 'Later content', timeoutMs: 5000 } },
    ])
    const { adapter, clock } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          { text: 'Statements for February' },
          { text: 'Later content', appearsAfterMs: 2000 },
        ],
      },
    ])
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const done = runAll(started, doc, adapter)
    await settle()
    clock.advance(2000) // the deferred content appears; the observer wait resolves
    const state = await done

    expect(state.status).toBe('succeeded')
    expect(state.log[1]?.checkResults).toEqual([{ check: 'textVisible', passed: true, expected: 'Later content' }])
  })

  test('a wait_for target contributes its primary locator as a presence condition', async () => {
    const doc = makeDoc([
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements for February', timeoutMs: 5000 } },
      { id: 'hold', type: 'wait_for', target: { locators: ['css=table.results'] }, expect: { timeoutMs: 5000 } },
    ])
    const { adapter, clock } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          { text: 'Statements for February' },
          { locators: ['css=table.results'], text: 'Results', appearsAfterMs: 2000 },
        ],
      },
    ])
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const done = runAll(started, doc, adapter)
    await settle()
    clock.advance(2000)
    const state = await done
    expect(state.status).toBe('succeeded')
    expect(state.log[1]?.checkResults?.[0]).toMatchObject({ check: 'elementPresent', passed: true })
  })

  test('a wait_for timeout fails the step and follows onFail', async () => {
    const doc = makeDoc([
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
      {
        id: 'hold',
        type: 'wait_for',
        expect: { textVisible: 'Never arrives', timeoutMs: 5000 },
        onFail: 'ask_human',
      },
    ])
    const { adapter, clock } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [{ text: 'Statements for February' }, { text: 'Never arrives', appearsAfterMs: 60000 }],
      },
    ])
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const done = runAll(started, doc, adapter)
    await settle()
    clock.advance(30000) // far past the step's time limit, condition still absent
    const state = await done

    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('question')
    expect(state.waiting?.stepId).toBe('hold')
    const entry = state.log[1]
    expect(entry?.status).toBe('failed')
    expect(entry?.checkResults).toEqual([{ check: 'textVisible', passed: false, expected: 'Never arrives' }])

    // Without the policy the same timeout fails the run naming the check.
    const plainDoc: WorkflowDocument = { ...doc, steps: [doc.steps[0]!, { ...doc.steps[1]! }] as WorkflowDocument['steps'] }
    delete (plainDoc.steps[1] as { onFail?: string }).onFail
    const plainAdapter = new FakePageAdapter({ clock: new FakeClock('2026-03-01T06:00:01.000Z'), pages: adapter.pages })
    const plainStarted = await startRun(plainDoc, OK_INPUTS, makeState(), opts(plainAdapter))
    const plainDone = runAll(plainStarted, plainDoc, plainAdapter)
    await settle()
    plainAdapter.clock.advance(30000)
    const failed = await plainDone
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(failed.failure?.message).toContain('textVisible')
  })
})

describe('branch (task 3.6)', () => {
  // Authoring convention for the flat machine: a branch side that must skip
  // the other side ends with an unconditional jump (a branch comparing a
  // value to itself) to the join step.
  function branchDoc(left: string, right: string): WorkflowDocument {
    return makeDoc([
      {
        id: 'gate',
        type: 'branch',
        left,
        op: '==',
        right,
        thenStep: 't1',
        elseStep: 'e1',
      },
      { id: 't1', type: 'transform', set: 'flag', fn: 'table_lookup', args: { table: '{"t":"then"}', key: 't' } },
      { id: 'tj', type: 'branch', left: 'x', op: '==', right: 'x', thenStep: 'fin' },
      { id: 'e1', type: 'transform', set: 'flag', fn: 'table_lookup', args: { table: '{"e":"else"}', key: 'e' } },
      { id: 'ej', type: 'branch', left: 'x', op: '==', right: 'x', thenStep: 'fin' },
      { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
    ])
  }

  test('a true condition jumps to thenStep', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), branchDoc('{{month_input}}', '2026-02'), adapter)
    expect(state.status).toBe('succeeded')
    expect(state.vars['flag']).toBe('then')
    expect(state.log.map((e) => e.stepId)).toEqual(['gate', 't1', 'tj', 'fin'])
  })

  test('a false condition jumps to elseStep', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), branchDoc('{{month_input}}', '2099-01'), adapter)
    expect(state.status).toBe('succeeded')
    expect(state.vars['flag']).toBe('else')
    expect(state.log.map((e) => e.stepId)).toEqual(['gate', 'e1', 'ej', 'fin'])
  })

  test('a false condition without elseStep falls through; a true one jumps over steps', async () => {
    // Flat machine: without elseStep the run continues at the NEXT step;
    // with a true condition the jump skips the steps in between.
    const doc = makeDoc([
      { id: 'gate', type: 'branch', left: '{{month_input}}', op: '==', right: '2099-01', thenStep: 'skip' },
      { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
      { id: 'skip', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '2' } },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(state.log.map((e) => e.stepId)).toEqual(['gate', 'fin', 'skip']) // fell through 'fin'

    const jumping = makeDoc([
      { id: 'gate', type: 'branch', left: '{{month_input}}', op: '==', right: '2026-02', thenStep: 'skip' },
      { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
      { id: 'skip', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '2' } },
    ])
    const jumped = await runAll(makeState(), jumping, adapter)
    expect(jumped.status).toBe('succeeded')
    expect(jumped.log.map((e) => e.stepId)).toEqual(['gate', 'skip']) // jumped over 'fin'
  })

  test('comparisons: contains, numeric and inequality', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const contains = makeDoc([
      { id: 'gate', type: 'branch', left: '{{month_input}}', op: 'contains', right: '2026', thenStep: 'fin' },
      { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
    ])
    expect((await runAll(makeState(), contains, adapter)).status).toBe('succeeded')

    const numericFalse = makeDoc([
      { id: 'gate', type: 'branch', left: '5', op: '>', right: '9', thenStep: 'fin' },
      { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
    ])
    // False comparison, numeric operands: no jump, fall-through — the log
    // shows the gate evaluated to "else".
    const state = await runAll(makeState(), numericFalse, adapter)
    expect(state.status).toBe('succeeded')
    expect(state.log[0]?.warnings?.join(' ')).toContain('else')

    const numericTrue = makeDoc([
      { id: 'gate', type: 'branch', left: '10', op: '>=', right: '9', thenStep: 'fin' },
      { id: 'fin', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
    ])
    const jumped = await runAll(makeState(), numericTrue, adapter)
    expect(jumped.status).toBe('succeeded')
    expect(jumped.log[0]?.warnings?.join(' ')).toContain('then')
  })
})

describe('loop (task 3.6)', () => {
  test('a while-condition still true beyond maxIterations fails with ITERATION_CAP', async () => {
    const doc = makeDoc([
      {
        id: 'spin',
        type: 'loop',
        while: { left: '1', op: '<', right: '2' },
        maxIterations: 3,
        steps: ['tick'],
      },
      { id: 'tick', type: 'transform', set: 'acc', fn: 'parse_number', args: { value: '1' } },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.ITERATION_CAP)
    expect(state.failure?.stepId).toBe('spin')
    expect(state.failure?.message).toContain('maxIterations')
    const spinEntries = state.log.filter((e) => e.stepId === 'spin')
    expect(spinEntries).toHaveLength(4) // three iterations entered, the fourth refused
    expect(spinEntries[3]?.status).toBe('failed')
    expect(state.log.filter((e) => e.stepId === 'tick')).toHaveLength(3)
  })

  test('iterates over an array variable once per item', async () => {
    // The body stands right after the loop; a finished loop goes on behind it.
    const doc = makeDoc(
      [
        {
          id: 'spin',
          type: 'loop',
          over: 'items',
          maxIterations: 10,
          steps: ['tick'],
        },
        { id: 'tick', type: 'transform', set: 'acc', fn: 'parse_number', args: { value: '1' } },
      ],
      { inputs: { month_input: { type: 'month', required: true }, items: { type: 'text' } } },
    )
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const started = await startRun(doc, { ...OK_INPUTS, items: '["a","b","c"]' }, makeState(), opts(adapter))
    const done = await runAll(started, doc, adapter)

    expect(done.status).toBe('succeeded')
    expect(done.vars['spin_item']).toBe('c') // the last item stays exposed
    expect(done.log.filter((e) => e.stepId === 'spin')).toHaveLength(4) // 3 iterations + the finish
    expect(done.log.filter((e) => e.stepId === 'tick')).toHaveLength(3)
  })

  test('the current item interpolates into the loop body', async () => {
    // Advance-driven: `{{spin_item}}` is a loop-provided variable the static
    // placeholder pass does not know about (see the extract note above).
    const doc: WorkflowDocument = {
      ...makeDoc([SEED]),
      steps: [
        {
          id: 'spin',
          type: 'loop',
          over: 'items',
          maxIterations: 10,
          steps: ['tick'],
        },
        {
          id: 'tick',
          type: 'transform',
          set: 'last',
          fn: 'regex',
          args: { value: '{{spin_item}}', pattern: '^.+$' },
        },
      ],
    }
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = makeState({
      status: 'running',
      stepIndex: 0,
      resolvedInputs: { month_input: '2026-02', items: '["x","y","c"]' },
    })
    const done = await runAll(state, doc, adapter)
    expect(done.status).toBe('succeeded')
    expect(done.vars['last']).toBe('c')
  })

  const EACH_STEPS = [
    { id: 'go', type: 'navigate', url: LIST_URL, expect: { elementPresent: 'css=li a' } },
    { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 10, steps: ['open', 'read', 'back'] },
    { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
    { id: 'read', type: 'extract', set: 'title', target: { locators: ['css=h1'] }, expect: {} },
    { id: 'back', type: 'navigate', url: LIST_URL, expect: { elementPresent: 'css=li a' } },
    { id: 'after', type: 'transform', set: 'done', fn: 'parse_number', args: { value: '1' } },
  ] as WorkflowStep[]
  const listPage = (count: number) => ({
    urlPrefix: LIST_URL,
    elements: [
      { locators: ['css=h1'], text: 'Title' },
      ...Array.from({ length: count }, (_, index) => ({ locators: ['css=li a', `nth=${index + 1}|css=li a`], text: `item ${index + 1}` })),
    ],
  })

  test('each: opens every item of the list once, going back in between, then goes on behind the body', async () => {
    const { adapter } = makeAdapter([listPage(3)])
    const done = await runAll(makeState(), makeDoc(EACH_STEPS), adapter)
    expect(done.failure).toBeUndefined()
    expect(done.status).toBe('succeeded')
    expect(done.log.filter((e) => e.stepId === 'open').map((e) => e.locatorMatched)).toEqual(['nth=1|css=li a', 'nth=2|css=li a', 'nth=3|css=li a'])
    expect(done.log.filter((e) => e.stepId === 'back')).toHaveLength(3)
    expect(done.log.filter((e) => e.stepId === 'after')).toHaveLength(1)
    // Going back LOADS the list again instead of taking the tab up where it stands.
    expect(adapter.openedUrls).toHaveLength(4)
    expect(adapter.liveSessionUrls()).toHaveLength(4)
  })

  test('each: the limit leaves the rest out with a warning, and the host can lower it for a test run', async () => {
    const { adapter } = makeAdapter([listPage(5)])
    const done = await runAll(makeState({ eachLimit: 2 }), makeDoc(EACH_STEPS), adapter)
    expect(done.status).toBe('succeeded')
    expect(done.log.filter((e) => e.stepId === 'open')).toHaveLength(2)
    expect(done.log.filter((e) => e.stepId === 'each').at(-1)?.status).toBe('warned')
  })

  test('each: an empty list is a changed page, or nothing to fetch when the workflow says so', async () => {
    const steps = EACH_STEPS.map((step) => (step.id === 'go' ? { ...step, expect: { elementPresent: 'css=h1' } } : step)) as WorkflowStep[]
    const failed = await runAll(makeState(), makeDoc(steps), makeAdapter([listPage(0)]).adapter)
    expect(JSON.stringify(failed)).toContain('not-found')
    const empty = await runAll(makeState(), makeDoc(steps, { cases: { nothingFound: 'succeed_empty', item: 'open' } }), makeAdapter([listPage(0)]).adapter)
    expect(empty.status).toBe('succeeded')
    expect(empty.nothingFound).toBe(true)
  })

  test('an over-variable that is missing or not an array fails the step', async () => {
    const doc = makeDoc([
      {
        id: 'spin',
        type: 'loop',
        over: 'missing',
        maxIterations: 5,
        steps: ['tick'],
      },
      { id: 'tick', type: 'transform', set: 'acc', fn: 'parse_number', args: { value: '1' } },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.STEP_FAILED)
    expect(state.failure?.message).toContain('"missing"')

    const notArray: WorkflowDocument = {
      ...doc,
      steps: [{ ...doc.steps[0]!, over: 'items' } as typeof doc.steps[0], doc.steps[1]!],
    }
    const adapter2 = new FakePageAdapter({ clock: new FakeClock(), pages: [PORTAL_PAGE] })
    // Advance-driven with a resolved value that is valid JSON but no array.
    const state2 = await runAll(
      makeState({ status: 'running', stepIndex: 0, resolvedInputs: { items: '{"a":1}' } }),
      notArray,
      adapter2,
    )
    expect(state2.failure?.message).toContain('not an array')
  })
})

describe('output and ask_human (task 3.6)', () => {
  test('email_notice produces an output record with the interpolated subject', async () => {
    const doc = makeDoc([
      { id: 'send', type: 'output', kind: 'email_notice', subject: 'Statements {{month_input}} ready' },
    ])
    const { adapter, clock } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(state.outputs).toEqual([
      {
        stepId: 'send',
        kind: 'email_notice',
        subject: 'Statements 2026-02 ready',
        createdAtIso: clock.now().toISOString(),
      },
    ])
  })

  test('local_file produces a record with the interpolated path; output records survive JSON', async () => {
    const doc = makeDoc([
      { id: 'save', type: 'output', kind: 'local_file', path: 'downloads/{{month_input}}.pdf' },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.outputs?.[0]).toMatchObject({ stepId: 'save', kind: 'local_file', path: 'downloads/2026-02.pdf' })
    const restored = JSON.parse(JSON.stringify(state)) as RunState
    expect(restored).toEqual(state)

    const bad: WorkflowDocument = {
      ...makeDoc([SEED]),
      steps: [{ id: 'save', type: 'output', kind: 'email_notice', subject: '{{nope}}' }],
    }
    const failed = await runAll(makeState({ status: 'running', stepIndex: 0 }), bad, adapter)
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe('PLACEHOLDER_UNKNOWN')
    expect(failed.outputs).toBeUndefined()
  })

  test('ask_human pauses the run with the question on waiting', async () => {
    const doc = makeDoc([{ id: 'ask', type: 'ask_human', question: 'Which account should be used?' }])
    const { adapter, clock } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('ask-human')
    expect(state.failure).toBeUndefined()
    expect(state.waiting).toEqual({
      reason: 'question',
      stepId: 'ask',
      sinceIso: clock.now().toISOString(),
      message: 'Which account should be used?',
    })
    expect(state.log[0]?.status).toBe('skipped')
  })
})

describe('retry policy (task 3.7)', () => {
  test('a read-only step retried within the policy logs one entry per attempt, then fails', async () => {
    const base = makeDoc(undefined, { onFailure: { retry: 1, then: 'pause_and_notify' } })
    const doc: WorkflowDocument = {
      ...base,
      steps: [{ ...base.steps[0]!, expect: { textVisible: 'Totally Absent Heading' } } as typeof base.steps[0]],
    }
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    const goEntries = state.log.filter((e) => e.stepId === 'go')
    expect(goEntries).toHaveLength(2)
    expect(goEntries[0]?.status).toBe('failed')
    expect(goEntries[1]?.status).toBe('failed')
    expect(goEntries[1]?.warnings?.join(' ')).toContain('retry attempt 1 of 1')
  })

  test('a retry can succeed when the deferred condition appears for the second attempt', async () => {
    const base = makeDoc(undefined, { onFailure: { retry: 1, then: 'pause_and_notify' } })
    const doc: WorkflowDocument = {
      ...base,
      steps: [
        { ...base.steps[0]!, expect: { textVisible: 'Late bulletin', timeoutMs: 5000 } } as typeof base.steps[0],
      ],
    }
    const { adapter, clock } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [{ text: 'Statements for February' }, { text: 'Late bulletin', appearsAfterMs: 6000 }],
      },
    ])
    const done = startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    await settle()
    clock.advance(5500) // past attempt 1's limit, before the content appears
    await settle() // attempt 1 fails, the retry re-enters the page and waits
    clock.advance(1000) // now past appearsAfterMs: attempt 2 sees it
    const state = await done

    expect(state.status).toBe('succeeded')
    const goEntries = state.log.filter((e) => e.stepId === 'go')
    expect(goEntries).toHaveLength(2)
    expect(goEntries[0]?.status).toBe('failed')
    expect(goEntries[1]?.status).toBe('warned')
    expect(goEntries[1]?.warnings?.join(' ')).toContain('retry attempt 1 of 1')
    expect(goEntries[1]?.checkResults?.[0]).toMatchObject({ check: 'textVisible', passed: true })
  })

  test('an acting step with effect read is read-only for retry purposes', async () => {
    const doc = makeDoc(
      withNav([
        {
          id: 'press',
          type: 'click',
          effect: 'read',
          target: { locators: ['css=a.x'] },
          expect: { textVisible: 'Page 2' },
        },
      ]),
      { onFailure: { retry: 2, then: 'pause_and_notify' } },
    )
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['css=a.x'] }] },
    ])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.log.filter((e) => e.stepId === 'press')).toHaveLength(3) // 1 + 2 retries
  })

  test('failures a retry cannot answer are not retried', async () => {
    // OFF_SITE: the tab left the declared sites — running the step again
    // cannot help, so the policy is not spent.
    const doc = makeDoc(undefined, { onFailure: { retry: 3, then: 'pause_and_notify' } })
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, redirectsTo: 'https://login.provider.example/signin' },
    ])
    const state = await runAll(makeState(), doc, adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.OFF_SITE)
    expect(state.log.filter((e) => e.stepId === 'go')).toHaveLength(1)

    // No policy declared: a retryable failure kind still runs once.
    const noPolicy = makeDoc(withNav([
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=a.x'] },
        expect: { textVisible: 'Page 2' },
      },
    ]))
    const adapter2 = new FakePageAdapter({ clock: new FakeClock(), pages: [
      { urlPrefix: LIST_URL, elements: [BASE_TEXT, { matchLocatorIndex: 0, locators: ['css=a.x'] }] },
    ] })
    const state2 = await runAll(makeState(), noPolicy, adapter2)
    expect(state2.status).toBe('failed-and-notified')
    expect(state2.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state2.log.filter((e) => e.stepId === 'press')).toHaveLength(1)
  })

  test('the retry budget is per step: a spent budget does not carry to the next step', async () => {
    const base = makeDoc(undefined, { onFailure: { retry: 1, then: 'pause_and_notify' } })
    const doc: WorkflowDocument = {
      ...base,
      steps: [
        { ...base.steps[0]!, expect: { textVisible: 'Late bulletin', timeoutMs: 5000 } } as typeof base.steps[0],
        { ...base.steps[0]!, id: 'go2', expect: { textVisible: 'Totally Absent', timeoutMs: 5000 } } as typeof base.steps[0],
      ],
    }
    const { adapter, clock } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [{ text: 'Statements for February' }, { text: 'Late bulletin', appearsAfterMs: 6000 }],
      },
    ])
    // The whole run is in flight while the clock moves: 'go' times out once,
    // passes on its retry; 'go2' then times out twice on its OWN budget.
    const done = startRun(doc, OK_INPUTS, makeState(), opts(adapter)).then((started) => runAll(started, doc, adapter))
    await settle()
    clock.advance(5500) // go: attempt 1 times out before the content appears
    await settle() // go retries; the second attempt registers its wait
    clock.advance(1000) // past appearsAfterMs: go attempt 2 passes; go2 attempt 1 starts waiting
    await settle()
    clock.advance(20000) // go2 attempt 1 times out; its retry starts
    await settle()
    clock.advance(40000) // go2 retry times out: budget spent
    const state = await done

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.failure?.stepId).toBe('go2')
    expect(state.log.filter((e) => e.stepId === 'go')).toHaveLength(2)
    expect(state.log.filter((e) => e.stepId === 'go2')).toHaveLength(2) // its OWN retry, despite 'go' having spent one
    expect(state.log[1]?.status).toBe('warned')
  })
})
