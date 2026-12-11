import { describe, expect, test } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  FAILURE_CODES,
  advance,
  getExecutor,
  implementedStepTypes,
  registerExecutor,
  startRun,
  unregisterExecutor,
} from './machine'
import { DUE_TIME, LIST_URL, SITE, makeAdapter, makeDoc, makeState, makeWatchDoc } from './testSupport'
import type { RunState } from './runState'
import type { PageAdapterCapabilities } from './adapter'
import { expectJsonRoundTrip } from './testSupport'
import { FakeClock, FakePageAdapter } from './fakeAdapter'

const PORTAL_PAGE = {
  urlPrefix: LIST_URL,
  elements: [{ text: 'Statements for February 2026', tag: 'h1' }],
}

const OK_INPUTS = { month_input: '2026-02' }

function opts(adapter: ReturnType<typeof makeAdapter>['adapter']) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

describe('happy path', () => {
  test('navigate → transform → end of steps succeeds, logging each step', async () => {
    const { adapter, clock } = makeAdapter([PORTAL_PAGE])
    const initial = makeState()

    const afterStart = await startRun(makeDoc(), OK_INPUTS, initial, opts(adapter))

    // Purity: the machine returned a NEW state; the input state is untouched.
    expect(initial.status).toBe('queued')
    expect(afterStart.status).toBe('running')
    expect(afterStart.stepIndex).toBe(1)
    expect(adapter.openedUrls).toEqual([LIST_URL])

    clock.advance(1000)
    const done = await advance(afterStart, makeDoc(), adapter, { type: 'step-completed' }, { now: () => clock.now() })

    expect(done.status).toBe('succeeded')
    expect(done.stepIndex).toBe(2)
    expect(done.vars['month']).toBe('02/2026')
    expect(done.failure).toBeUndefined()
    expect(done.log).toHaveLength(2)

    const go = done.log[0]
    expect(go?.stepId).toBe('go')
    expect(go?.type).toBe('navigate')
    expect(go?.status).toBe('passed')
    expect(go?.checkResults).toEqual([{ check: 'textVisible', passed: true, expected: 'Statements' }])
    expect(go?.startedAt).toBe('2026-03-01T06:00:01.000Z')
    expect(go?.endedAt).toBe('2026-03-01T06:00:01.000Z')

    const transform = done.log[1]
    expect(transform?.stepId).toBe('pick_month')
    expect(transform?.type).toBe('transform')
    expect(transform?.status).toBe('passed')
    expect(transform?.endedAt).toBe('2026-03-01T06:00:02.000Z')
  })

  test('the run state round-trips through JSON at every boundary', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const saved1 = expectJsonRoundTrip(await startRun(makeDoc(), OK_INPUTS, makeState(), opts(adapter)))
    const saved2 = expectJsonRoundTrip(
      await advance(saved1, makeDoc(), adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() }),
    )
    expect(saved2.status).toBe('succeeded')
  })

  test('a transform variable interpolates into a later navigate URL', async () => {
    const doc = makeDoc([
      {
        id: 'fmt',
        type: 'transform',
        set: 'pretty',
        fn: 'format_date',
        args: { value: '{{month_input}}', from: 'YYYY-MM', to: 'MM/YYYY' },
      },
      {
        id: 'go_deep',
        type: 'navigate',
        url: `https://${SITE}/list/{{pretty}}`,
        expect: { textVisible: 'Statement February' },
      },
    ])
    const { adapter } = makeAdapter([
      { urlPrefix: `https://${SITE}/list/02/2026`, elements: [{ text: 'Statement February 2026' }] },
    ])
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(started.stepIndex).toBe(1)
    // The first step was the transform; the navigate runs next.
    const done = await advance(started, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(done.status).toBe('succeeded')
    expect(adapter.openedUrls).toEqual([`https://${SITE}/list/02/2026`])
    expect(done.vars['pretty']).toBe('02/2026')
  })
})

describe('resume', () => {
  test('a running run continues from the saved step', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const started = await startRun(makeDoc(), OK_INPUTS, makeState(), opts(adapter))
    expect(started.stepIndex).toBe(1)

    // The host reloads the saved state on the next event and continues.
    const done = await advance(started, makeDoc(), adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
    expect(done.status).toBe('succeeded')
    expect(done.log).toHaveLength(2)
    // navigate ran once; the transform re-entry did not reopen the page.
    expect(adapter.openedUrls).toEqual([LIST_URL])
  })

  test('a waiting run (ask-human) resumes and re-runs its paused step', async () => {
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, captcha: true }])
    const paused = await startRun(makeDoc(), OK_INPUTS, makeState(), opts(adapter))
    expect(paused.status).toBe('ask-human')
    expect(paused.waiting?.reason).toBe('captcha')

    // The user solved the captcha; the host resumes the run.
    adapter.solveCaptcha()
    const resumed = await advance(paused, makeDoc(), adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
    expect(resumed.status).toBe('running')
    expect(resumed.waiting).toBeUndefined()
    expect(resumed.stepIndex).toBe(1)
    expect(adapter.openedUrls).toEqual([LIST_URL, LIST_URL])
  })
})

describe('interruptions and the restart budget', () => {
  test('tab-gone restarts from step 1 and counts a restart', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const started = await startRun(makeDoc(), OK_INPUTS, makeState(), opts(adapter))

    const restarted = await advance(started, makeDoc(), adapter, { type: 'interrupted', reason: 'tab-gone' }, {
      now: () => adapter.clock.now(),
    })
    expect(restarted.status).toBe('running')
    expect(restarted.stepIndex).toBe(0)
    expect(restarted.restartCount).toBe(1)

    // The host reopened its window and drives the run again.
    const afterResume = await advance(restarted, makeDoc(), adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
    expect(afterResume.stepIndex).toBe(1)
    expect(adapter.openedUrls).toEqual([LIST_URL, LIST_URL])
  })

  test('the third interruption ends the run (budget of two)', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc()
    let state = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const interrupt = (s: RunState) =>
      advance(s, doc, adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now: () => adapter.clock.now() })

    state = await interrupt(state)
    expect(state.restartCount).toBe(1)
    state = await advance(state, doc, adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
    state = await interrupt(state)
    expect(state.restartCount).toBe(2)
    state = await advance(state, doc, adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
    state = await interrupt(state)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.RESTART_BUDGET_EXHAUSTED)
    expect(state.restartCount).toBe(2)
    // Terminal: further interruptions cannot revive it.
    const ignored = await interrupt(state)
    expect(ignored.status).toBe('failed-and-notified')
  })

  test('worker-restart continues from the saved step without counting a restart', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc()
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))

    const continued = await advance(started, doc, adapter, { type: 'interrupted', reason: 'worker-restart' }, {
      now: () => adapter.clock.now(),
    })
    expect(continued.restartCount).toBe(0)
    expect(continued.status).toBe('succeeded')
    expect(continued.vars['month']).toBe('02/2026')
  })

  test('an interruption of a waiting run restarts it and clears the wait', async () => {
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, captcha: true }])
    const doc = makeDoc()
    const paused = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const restarted = await advance(paused, doc, adapter, { type: 'interrupted', reason: 'tab-gone' }, {
      now: () => adapter.clock.now(),
    })
    expect(restarted.status).toBe('running')
    expect(restarted.waiting).toBeUndefined()
    expect(restarted.stepIndex).toBe(0)
    expect(restarted.restartCount).toBe(1)
  })
})

describe('deadline (watchdog, host-armed)', () => {
  test('a deadline event fails the run naming the step', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc()
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))

    const failed = await advance(started, doc, adapter, { type: 'deadline', stepId: 'pick_month' }, {
      now: () => adapter.clock.now(),
    })
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe(FAILURE_CODES.STEP_DEADLINE)
    expect(failed.failure?.stepId).toBe('pick_month')
    expect(failed.failure?.message).toContain('pick_month')
  })

  test('a deadline can end a waiting run', async () => {
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, captcha: true }])
    const doc = makeDoc()
    const paused = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const failed = await advance(paused, doc, adapter, { type: 'deadline', stepId: 'go' }, { now: () => adapter.clock.now() })
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe(FAILURE_CODES.STEP_DEADLINE)
  })

  test('a racing deadline cannot corrupt a finished run', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc()
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const done = await advance(started, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(done.status).toBe('succeeded')
    const ignored = await advance(done, doc, adapter, { type: 'deadline', stepId: 'go' }, { now: () => adapter.clock.now() })
    expect(ignored.status).toBe('succeeded')
    expect(ignored.failure).toBeUndefined()
  })

  test('a stalled step is ended by the deadline event while the executor hangs', async () => {
    // The tab froze: openPage never resolves. The host's watchdog fires and
    // the machine reacts on the SAVED state; the orphaned executor run is
    // discarded (the host is the last writer).
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, stall: 'openPage' }])
    const doc = makeDoc()
    const saved = makeState({ status: 'running', stepIndex: 0 })
    const inFlight = advance(saved, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })

    const watchdogged = await advance(saved, doc, adapter, { type: 'deadline', stepId: 'go' }, {
      now: () => adapter.clock.now(),
    })
    expect(watchdogged.status).toBe('failed-and-notified')
    expect(watchdogged.failure?.code).toBe(FAILURE_CODES.STEP_DEADLINE)
    expect(watchdogged.failure?.stepId).toBe('go')

    adapter.releaseStalls()
    await inFlight // settle the orphaned run so the test exits clean
  })
})

describe('stop request (kill switch)', () => {
  test('a running run becomes stopped-by-user', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc()
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const stopped = await advance(started, doc, adapter, { type: 'stop-request' }, { now: () => adapter.clock.now() })
    expect(stopped.status).toBe('stopped-by-user')
    expect(stopped.failure).toBeUndefined()
  })

  test('a waiting run can be stopped, a terminal run cannot change', async () => {
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, captcha: true }])
    const doc = makeDoc()
    const paused = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    const stopped = await advance(paused, doc, adapter, { type: 'stop-request' }, { now: () => adapter.clock.now() })
    expect(stopped.status).toBe('stopped-by-user')
    expect(stopped.waiting).toBeUndefined()

    const done = makeState({ status: 'succeeded', stepIndex: 2 })
    const ignored = await advance(done, doc, adapter, { type: 'stop-request' }, { now: () => adapter.clock.now() })
    expect(ignored.status).toBe('succeeded')
  })
})

describe('pre-run gates through startRun', () => {
  test('a duplicate idempotency key ends as skipped-duplicate without running', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    // Task 1.3's key rule: the declared key must be built from a
    // time-relative input — `statement:{{month}}` with `month` defaulting
    // to `previous_month`. The HOST resolves the key per occurrence; the
    // resolved keys passed to startRun below are unchanged.
    const doc = makeDoc(undefined, {
      idempotencyKey: 'statement:{{month}}',
      inputs: { month_input: { type: 'month', required: true }, month: { type: 'month', default: 'previous_month' } },
    })
    const state = await startRun(doc, OK_INPUTS, makeState(), {
      ...opts(adapter),
      succeededKeys: new Set(['wf-statements:2026-02']),
      idempotencyKey: 'wf-statements:2026-02',
    })
    expect(state.status).toBe('skipped-duplicate')
    expect(adapter.openedUrls).toEqual([])
    expect(state.log).toEqual([])
  })

  test('a fresh idempotency key runs', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc(undefined, {
      idempotencyKey: 'statement:{{month}}',
      inputs: { month_input: { type: 'month', required: true }, month: { type: 'month', default: 'previous_month' } },
    })
    const state = await startRun(doc, OK_INPUTS, makeState(), {
      ...opts(adapter),
      succeededKeys: new Set(['wf-statements:2026-01']),
      idempotencyKey: 'wf-statements:2026-02',
    })
    expect(state.status).toBe('running')
    expect(adapter.openedUrls).toEqual([LIST_URL])
  })

  test('a required input without a value is refused before the first step', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await startRun(makeDoc(), {}, makeState(), opts(adapter))
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('month_input')
    expect(state.failure?.stepId).toBeUndefined()
    expect(adapter.openedUrls).toEqual([])
  })

  test('a step type this build does not implement is refused, naming the step', async () => {
    // The interpreter implements every v1 type (compare included since
    // add-watch-workflows), so the startRun refusal for an unimplemented
    // type is pinned by UNREGISTERING the compare executor — an older build
    // meeting a newer watch document must refuse it before the first step,
    // naming the offending step and opening nothing.
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeWatchDoc()
    const saved = getExecutor('compare')
    unregisterExecutor('compare')
    try {
      expect(implementedStepTypes()).not.toContain('compare')
      const state = await startRun(doc, {}, makeState({ workflowId: doc.id }), opts(adapter))
      expect(state.status).toBe('failed-and-notified')
      expect(state.failure?.code).toBe('STEP_TYPE_REJECTED')
      expect(state.failure?.message).toContain('"check_updates"')
      expect(adapter.openedUrls).toEqual([])
      expect(state.log).toEqual([])
    } finally {
      if (saved !== undefined) registerExecutor('compare', saved)
    }
    expect(implementedStepTypes()).toContain('compare')
  })

  test('an adapter breaking the port contract is refused', async () => {
    class TrustedInputAdapter extends FakePageAdapter {
      override readonly capabilities: PageAdapterCapabilities = {
        trustedEventsOnly: true,
        downloadHooks: false,
        observerWaits: true,
      }
    }
    const lying = new TrustedInputAdapter({ clock: new FakeClock() })
    const state = await startRun(makeDoc(), OK_INPUTS, makeState(), opts(lying))
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.ADAPTER_REJECTED)
    expect(lying.openedUrls).toEqual([])
  })
})

describe('site boundary (task 3.9)', () => {
  test('a resolved URL on an undeclared host is refused, naming the domain', async () => {
    // A placeholder inside the host part: the validator sees the declared
    // subdomain (the template minus the placeholder), but the interpolation
    // at run time turns it into a host the workflow never declared — exactly
    // the resolved-URL check (task 3.9, design decision 9).
    const doc = makeDoc(
      [
        {
          id: 'go_other',
          type: 'navigate',
          url: 'https://{{sub}}x.portal.example.com/report',
          expect: { textVisible: 'Report' },
        },
      ],
      { inputs: { sub: { type: 'text', required: true } } },
    )
    const { adapter } = makeAdapter([])
    const state = await startRun(doc, { sub: 'evil.com/' }, makeState(), opts(adapter))

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.OFF_SITE)
    expect(state.failure?.stepId).toBe('go_other')
    expect(state.failure?.message).toContain('evil.com')
    expect(state.failure?.message).toContain('https://evil.com/x.portal.example.com/report')
    expect(state.failure?.message).toContain('portal.example.com')
    // Refused BEFORE openPage: nothing was opened.
    expect(adapter.openedUrls).toEqual([])
  })

  test('a redirect off-site after openPage refuses any read or action there', async () => {
    const doc = makeDoc()
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, redirectsTo: 'https://login.provider.example/signin' },
    ])
    const state = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.OFF_SITE)
    expect(state.failure?.stepId).toBe('go')
    expect(state.failure?.message).toContain('login.provider.example')
    expect(adapter.openedUrls).toEqual([LIST_URL])
  })
})

describe('captcha pause (task 3.10)', () => {
  test('a captcha present after opening pauses the run as ask-human', async () => {
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, captcha: true }])
    const state = await startRun(makeDoc(), OK_INPUTS, makeState(), opts(adapter))

    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('captcha')
    expect(state.waiting?.stepId).toBe('go')
    expect(state.failure).toBeUndefined()
    expect(state.log[0]?.status).toBe('skipped')
    // The step did not fail its checks — it paused before them.
    expect(state.log[0]?.checkResults).toBeUndefined()
  })
})

describe('onFail policies', () => {
  function docWithOnFail(onFail: 'request_sign_in' | 'ask_human' | 'stop' | undefined): WorkflowDocument {
    const base = makeDoc()
    const go = base.steps[0]
    if (go === undefined || go.type !== 'navigate') throw new Error('fixture broken')
    return { ...base, steps: [{ ...go, expect: { textVisible: 'Totally Absent Heading' }, onFail }] }
  }

  test('request_sign_in turns the failure into a sign-in request, not a failure (signal present)', async () => {
    // Task 6.1: the sign-in branch is signal-gated. The fixture page carries
    // a sign-in form (the signed-out portal case), so the request is raised.
    const { adapter } = makeAdapter([{ ...PORTAL_PAGE, signInSignal: true }])
    const state = await startRun(docWithOnFail('request_sign_in'), OK_INPUTS, makeState(), opts(adapter))

    expect(state.status).toBe('sign-in-requested')
    expect(state.failure).toBeUndefined()
    expect(state.waiting?.reason).toBe('sign-in')
    expect(state.waiting?.stepId).toBe('go')
    // add-soak-evidence-report (task 1.1): the waiting page's origin —
    // scheme + host only — rides the wait for the backend's per-site table.
    expect(state.waiting?.origin).toBe(`https://${SITE}`)
    expect(state.stepIndex).toBe(0)
    const entry = state.log[0]
    expect(entry?.status).toBe('failed')
    expect(entry?.checkResults?.some((c) => c.check === 'textVisible' && !c.passed)).toBe(true)
    // The signal that justified the wait is recorded on the failed entry.
    expect(entry?.warnings?.some((w) => w.includes('sign-in signal detected'))).toBe(true)
  })

  test('request_sign_in WITHOUT a signal ends failed-and-notified with a broken-page report (task 6.1)', async () => {
    // The page is missing its expected content and shows no sign-in form:
    // the site is down, not signed out — no request is raised.
    const { adapter } = makeAdapter([PORTAL_PAGE]) // default: signal absent
    const state = await startRun(docWithOnFail('request_sign_in'), OK_INPUTS, makeState(), opts(adapter))

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.failure?.stepId).toBe('go')
    // The report names the step, the failed check and the absent sign-in form.
    expect(state.failure?.message).toContain('"go"')
    expect(state.failure?.message).toContain('textVisible')
    expect(state.failure?.message).toContain('no sign-in form')
    expect(state.waiting).toBeUndefined()
    expect(state.log[0]?.warnings?.some((w) => w.includes('sign-in signal detected')) ?? false).toBe(false)
  })

  test('the tab leaving the workflow sites counts as the signal even with no form (SSO redirect)', async () => {
    const { adapter } = makeAdapter([
      { urlPrefix: LIST_URL, redirectsTo: 'https://login.provider.example/signin' },
    ])
    const state = await startRun(docWithOnFail('request_sign_in'), OK_INPUTS, makeState(), opts(adapter))

    // No form was detected (absent signal), but the redirect OUTSIDE the
    // declared sites is itself the sign-in signal (design decision 10).
    expect(state.status).toBe('sign-in-requested')
    expect(state.failure).toBeUndefined()
    expect(state.waiting?.reason).toBe('sign-in')
    expect(state.log[0]?.warnings?.some((w) => w.includes('login.provider.example'))).toBe(true)
    // add-soak-evidence-report (task 1.1): the origin is the page the tab
    // actually sat on when it waited — the SSO host, scheme + host only.
    expect(state.waiting?.origin).toBe('https://login.provider.example')
  })

  test('ask_human pauses the run for the side panel', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await startRun(docWithOnFail('ask_human'), OK_INPUTS, makeState(), opts(adapter))
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('question')
    expect(state.failure).toBeUndefined()
  })

  test('stop (and absent) policy fails the run naming the step and the failed check', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await startRun(docWithOnFail('stop'), OK_INPUTS, makeState(), opts(adapter))
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.failure?.stepId).toBe('go')
    expect(state.failure?.message).toContain('go')
    expect(state.failure?.message).toContain('textVisible')

    const absent = await startRun(docWithOnFail(undefined), OK_INPUTS, makeState(), opts(adapter))
    expect(absent.status).toBe('failed-and-notified')
    expect(absent.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
  })

  test('a drifted page fails the same way: an unmet expect stops the run', async () => {
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Drifted heading' }] }])
    const state = await startRun(docWithOnFail(undefined), OK_INPUTS, makeState(), opts(adapter))
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
  })
})

describe('transform failures', () => {
  test('a failing transform stops the run and names the function', async () => {
    const doc = makeDoc([
      {
        id: 'bad',
        type: 'transform',
        set: 'x',
        fn: 'regex',
        args: { value: 'no digits here', pattern: '\\d+' },
      },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.TRANSFORM_FAILED)
    expect(state.failure?.stepId).toBe('bad')
    expect(state.failure?.message).toContain('regex')
    expect(state.vars['x']).toBeUndefined()
  })
})

describe('executor registry (extension point)', () => {
  test('the bundled executors of tasks 3.5–3.7 + 7 + watch are registered', () => {
    // All 16 step types of the vocabulary execute (compare since
    // add-watch-workflows task 2.2).
    const registered = implementedStepTypes()
    for (const type of [
      'navigate',
      'click',
      'type',
      'select',
      'check',
      'extract',
      'transform',
      'assert',
      'branch',
      'loop',
      'output',
      'ask_human',
      'wait_for',
      'download',
      'save_page',
      'compare',
    ]) {
      expect(registered, type).toContain(type)
    }
  })

  test('executors register by step type and prechecks follow', async () => {
    expect(getExecutor('navigate')).toBeTypeOf('function')
    expect(getExecutor('transform')).toBeTypeOf('function')
    expect(getExecutor('save_page')).toBeTypeOf('function') // task 7.7
    expect(implementedStepTypes()).toEqual(expect.arrayContaining(['navigate', 'transform']))

    // The extension point overwrites per type — demonstrated with
    // `output`, which no other test in this file exercises (the real
    // save_page executor is pinned by savePage.test.ts's own module).
    const calls: string[] = []
    registerExecutor('output', async () => {
      calls.push('recorded')
      return { kind: 'passed' }
    })
    expect(getExecutor('output')).toBeTypeOf('function')
    expect(implementedStepTypes()).toContain('output')

    // An output step is now dispatched to the OVERWRITING executor.
    const base = makeDoc()
    const doc: WorkflowDocument = {
      ...base,
      steps: [
        {
          id: 'archive',
          type: 'output',
          kind: 'local_file',
          path: 'Archive/result.txt',
        },
      ],
    }
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(calls).toEqual(['recorded'])
    expect(state.status).toBe('succeeded')
  })
})

describe('occurrence bookkeeping', () => {
  test('the machine carries the occurrence and due reference untouched', async () => {
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const doc = makeDoc()
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(started.occurrence).toEqual({ id: `wf-statements@${DUE_TIME}`, dueTimeIso: DUE_TIME })
    expect(started.startedAtDueRef).toBe(DUE_TIME)
    const done = await advance(started, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    expect(done.occurrence).toEqual({ id: `wf-statements@${DUE_TIME}`, dueTimeIso: DUE_TIME })
  })
})

// -- helpers ----------------------------------------------------------------
