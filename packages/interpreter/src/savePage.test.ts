/**
 * save_page engine tests (task 7.7) against the fake adapter: the kind knob
 * (html default, text), saveAs interpolation and the documented no-saveAs
 * derivation from the page URL + kind, the optional target's ranked-locator
 * resolution, page expectations BEFORE the snapshot, the mime/minBytes/
 * maxBytes assertions naming the failed check, the failure outcomes (deadline
 * / interrupted / cancelled never reporting a file), and the
 * DOWNLOADS_UNAVAILABLE refusal (the save primitive rides the downloads
 * stack, decision 11).
 */

import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { FakeClock, FakePageAdapter, fakeDownloadHooks, type FakePageScript } from './fakeAdapter'
import { LIST_URL, SITE, makeAdapter, makeDoc, makeState, makeSteps } from './testSupport'
import type { RunState } from './runState'

const OK_INPUTS = { month_input: '2026-02' }

const STATEMENTS_PAGE: FakePageScript = {
  urlPrefix: LIST_URL,
  elements: [
    { text: 'Statements for February 2026', tag: 'h1' },
    // matchLocatorIndex 1: the element answers locators[1], so a two-locator
    // target exercises the FALLBACK path (primary miss → second match).
    { matchLocatorIndex: 1, locators: ['css=#missing', 'css=#main-content'], text: 'Statement table' },
  ],
}

const NO_ANCHOR_PAGE: FakePageScript = {
  urlPrefix: LIST_URL,
  elements: [{ text: 'Statements for February 2026', tag: 'h1' }],
}

function savePageStep(overrides: Partial<Extract<WorkflowStep, { type: 'save_page' }>> = {}): Extract<WorkflowStep, { type: 'save_page' }> {
  return {
    id: 'archive',
    type: 'save_page',
    saveAs: '{{month}}-statement.html',
    expect: { mime: 'text/html' },
    ...overrides,
  }
}

function makeSavePageDoc(stepOverrides: Partial<Extract<WorkflowStep, { type: 'save_page' }>> = {}, docOverrides: Partial<WorkflowDocument> = {}): WorkflowDocument {
  return makeDoc(makeSteps([savePageStep(stepOverrides)]), docOverrides)
}

function makeAdapterWithDownloads(pages: FakePageScript[] = [STATEMENTS_PAGE]): { adapter: FakePageAdapter; clock: FakeClock } {
  // The port must expose a NON-null downloads slot (the save primitive rides
  // the downloads stack, decision 11); the executor never arms it — the fake
  // session's capturePage produces the canned outcome.
  const made = makeAdapter(pages)
  made.adapter.downloads = fakeDownloadHooks({ ok: true, method: 'watch' })
  return made
}

function opts(adapter: FakePageAdapter) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

/** Drives the machine until the run settles (the save_page step is the last one). */
async function runAll(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  let current = state
  if (current.status === 'queued') {
    current = await startRun(doc, OK_INPUTS, current, opts(adapter))
  }
  for (let guard = 0; guard < 20; guard++) {
    if (current.stepIndex >= doc.steps.length) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
    if (current.status === 'failed-and-notified' || current.status === 'succeeded' || current.status === 'ask-human' || current.status === 'sign-in-requested') {
      return current
    }
  }
  return current
}

async function startSavePageRun(doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  return runAll(makeState(), doc, adapter)
}

/* ------------------------------------------------------------------ */
/* Happy paths                                                         */
/* ------------------------------------------------------------------ */

describe('save_page executor: ok outcomes', () => {
  test('html kind (default): the capture rides the session, the log names the save', async () => {
    const { adapter } = makeAdapterWithDownloads()
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('succeeded')
    // No explicit kind: the schema default `html` rides the request.
    expect(adapter.captureRequests).toEqual([{ kind: 'html', filename: '02/2026-statement.html' }])
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.status).toBe('passed')
    expect(entry?.warnings).toContain('page saved: 02/2026-statement.html')
    expect(entry?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'text/html' })
  })

  test('text kind captures text and asserts text/plain', async () => {
    const { adapter } = makeAdapterWithDownloads()
    const state = await startSavePageRun(makeSavePageDoc({ kind: 'text', saveAs: 'statement.txt', expect: { mime: 'text/plain', minBytes: 1, maxBytes: 99_999 } }), adapter)

    expect(state.status).toBe('succeeded')
    expect(adapter.captureRequests).toEqual([{ kind: 'text', filename: 'statement.txt' }])
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.checkResults).toEqual([
      { check: 'mime', passed: true, expected: 'text/plain' },
      { check: 'minBytes', passed: true, expected: '1' },
      { check: 'maxBytes', passed: true, expected: '99999' },
    ])
  })

  test('saveAs absent: the name derives from the page URL basename plus the kind extension', async () => {
    const { adapter } = makeAdapterWithDownloads()
    await startSavePageRun(makeSavePageDoc({ saveAs: undefined }), adapter)
    expect(adapter.captureRequests).toEqual([{ kind: 'html', filename: 'list.html' }])

    const text = makeAdapterWithDownloads()
    await startSavePageRun(makeSavePageDoc({ saveAs: undefined, kind: 'text' }), text.adapter)
    expect(text.adapter.captureRequests).toEqual([{ kind: 'text', filename: 'list.txt' }])
  })

  test('saveAs absent with no usable basename falls back to the constant page.<ext>', async () => {
    // The navigate URL's path is the domain root: no basename segment exists,
    // so the derivation lands on the documented `page` stem.
    const { adapter } = makeAdapterWithDownloads([{ urlPrefix: `https://${SITE}/`, elements: STATEMENTS_PAGE.elements }])
    const doc = makeDoc(
      makeSteps([savePageStep({ saveAs: undefined, expect: { textVisible: 'Statements' } })]).map((step) =>
        step.type === 'navigate' ? { ...step, url: `https://${SITE}/` } : step,
      ),
    )
    const state = await startSavePageRun(doc, adapter)
    expect(state.status).toBe('succeeded')
    expect(adapter.captureRequests).toEqual([{ kind: 'html', filename: 'page.html' }])
  })

  test('an unresolvable saveAs placeholder fails the step before the capture', async () => {
    const { adapter } = makeAdapterWithDownloads()
    const doc = makeSavePageDoc(
      { saveAs: '{{report_name}}.html' },
      { inputs: { month_input: { type: 'month', required: true }, report_name: { type: 'text' } } },
    )
    const state = await startSavePageRun(doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('saveAs')
    expect(adapter.captureRequests).toEqual([]) // refused before the capture
  })
})

/* ------------------------------------------------------------------ */
/* Target + page expectations                                          */
/* ------------------------------------------------------------------ */

describe('save_page executor: target and page expectations', () => {
  test('a declared target resolves through the ranked locators and logs the match', async () => {
    const { adapter } = makeAdapterWithDownloads()
    const state = await startSavePageRun(makeSavePageDoc({ target: { locators: ['css=#missing', 'css=#main-content'] } }), adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.locatorMatched).toBe('css=#main-content')
    // A FALLBACK locator matched: the warning names it (task 3.4's logging).
    expect(entry?.warnings?.some((w) => w.includes('fallback locator'))).toBe(true)
  })

  test('a target matching nothing waits page-changed before the capture', async () => {
    const { adapter } = makeAdapterWithDownloads([NO_ANCHOR_PAGE])
    const state = await startSavePageRun(makeSavePageDoc({ target: { locators: ['css=#main-content'] } }), adapter)

    // add-repair-flow (task 1.2): the target miss is the page having changed
    // — the run waits for repair; the wrong page was never captured.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(adapter.captureRequests).toEqual([])
  })

  test('an unmet page expectation fails the step BEFORE archiving the wrong page', async () => {
    const { adapter } = makeAdapterWithDownloads()
    const state = await startSavePageRun(makeSavePageDoc({ expect: { textVisible: 'Totally Absent Heading' } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.failure?.message).toContain('textVisible')
    expect(adapter.captureRequests).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Assertions (mime / minBytes / maxBytes)                             */
/* ------------------------------------------------------------------ */

describe('save_page executor: assertions', () => {
  test('a wrong adapter-reported mime fails the check, naming it', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: true, metadata: { filename: 'x.html', mimeType: 'text/plain;charset=utf-8', bytes: 500 } })
    const state = await startSavePageRun(makeSavePageDoc({ expect: { mime: 'text/html' } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.failure?.message).toContain('save_page check failed')
    expect(state.failure?.message).toContain('mime')
    expect(state.failure?.message).toContain('(expected "text/html")')
    // The file WAS saved — the failure is the check, not the capture; the
    // log records both the save note and the failed check.
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.warnings).toContain('page saved: 02/2026-statement.html')
    expect(entry?.checkResults).toContainEqual({ check: 'mime', passed: false, expected: 'text/html' })
  })

  test('minBytes fails naming the check when the snapshot is too small', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: true, metadata: { filename: 'x.html', mimeType: 'text/html;charset=utf-8', bytes: 50 } })
    const state = await startSavePageRun(makeSavePageDoc({ expect: { minBytes: 100 } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('minBytes')
    expect(state.failure?.message).toContain('(expected "100")')
  })

  test('maxBytes fails naming the check when the snapshot is too big', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: true, metadata: { filename: 'x.html', mimeType: 'text/html;charset=utf-8', bytes: 50_000 } })
    const state = await startSavePageRun(makeSavePageDoc({ expect: { maxBytes: 1000 } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('maxBytes')
  })

  test('all declared checks are recorded even when the first fails', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: true, metadata: { filename: 'x.html', mimeType: 'text/plain;charset=utf-8', bytes: 5 } })
    const state = await startSavePageRun(makeSavePageDoc({ expect: { mime: 'text/html', minBytes: 100 } }), adapter)

    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.checkResults).toEqual([
      { check: 'mime', passed: false, expected: 'text/html' },
      { check: 'minBytes', passed: false, expected: '100' },
    ])
  })
})

/* ------------------------------------------------------------------ */
/* Capture stats in the step log (fix-save-page-visible-text)          */
/* ------------------------------------------------------------------ */

describe('the step log reports what the capture left out', () => {
  test('non-zero capture stats append the exclusion counts to the save note', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({
      ok: true,
      metadata: {
        filename: 'page.txt',
        mimeType: 'text/plain;charset=utf-8',
        bytes: 300,
        captureStats: { scriptsRemoved: 4, hiddenSkipped: 3, framesSkipped: 1 },
      },
    })
    // The note carries the STEP's save name (02/2026-statement.html from the
    // interpolated saveAs), not the adapter-reported metadata filename — the
    // same discipline as the mime-failure test above.
    const state = await startSavePageRun(makeSavePageDoc({ expect: { mime: 'text/plain' } }), adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.status).toBe('passed')
    expect(entry?.warnings).toContain(
      'page saved: 02/2026-statement.html — 4 script/style elements removed, 3 hidden elements skipped, 1 frame skipped',
    )
  })

  test('singular counters, and zero counters are omitted from the note', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({
      ok: true,
      metadata: {
        filename: 'page.txt',
        mimeType: 'text/plain;charset=utf-8',
        bytes: 300,
        captureStats: { scriptsRemoved: 1, hiddenSkipped: 0, framesSkipped: 1 },
      },
    })
    const state = await startSavePageRun(makeSavePageDoc({ expect: { mime: 'text/plain' } }), adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.warnings).toContain(
      'page saved: 02/2026-statement.html — 1 script/style element removed, 1 frame skipped',
    )
  })

  test('an outcome without capture stats leaves the note exactly as before', async () => {
    const { adapter } = makeAdapterWithDownloads()
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'archive')
    expect(entry?.warnings).toEqual(['page saved: 02/2026-statement.html'])
  })
})

/* ------------------------------------------------------------------ */
/* Failure outcomes + refusal                                          */
/* ------------------------------------------------------------------ */

describe('save_page executor: failure outcomes', () => {
  test('interrupted fails the step and never reports a file', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: false, reason: 'interrupted', message: 'the tab navigated mid-capture' })
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('interrupted')
    expect(state.failure?.message).toContain('no file is reported')
    expect(state.failure?.stepId).toBe('archive')
  })

  test('cancelled fails the step naming the reason', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: false, reason: 'cancelled' })
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('cancelled')
  })

  test('a capture deadline fails with STEP_DEADLINE', async () => {
    const { adapter } = makeAdapterWithDownloads()
    adapter.armCaptureOutcome({ ok: false, reason: 'deadline' })
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.STEP_DEADLINE)
    expect(state.failure?.message).toContain('time limit')
  })

  test('no download hooks fails DOWNLOADS_UNAVAILABLE naming the permission', async () => {
    // A null downloads slot on the port refuses the save_page step exactly
    // like a download step: the save primitive rides the downloads stack
    // (decision 11). Plain makeAdapter — no hooks attached.
    const { adapter } = makeAdapter([STATEMENTS_PAGE])
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.DOWNLOADS_UNAVAILABLE)
    expect(state.failure?.message).toContain('"downloads"')
    expect(state.failure?.stepId).toBe('archive')
    expect(adapter.captureRequests).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Derivation helpers (pure)                                           */
/* ------------------------------------------------------------------ */

describe('the on-site check still gates save_page', () => {
  test('a session that drifted off-site fails OFF_SITE before any capture', async () => {
    const { adapter } = makeAdapterWithDownloads([{ urlPrefix: LIST_URL, redirectsTo: 'https://login.provider.example/signin' }])
    const state = await startSavePageRun(makeSavePageDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.OFF_SITE)
    expect(adapter.captureRequests).toEqual([])
  })
})
