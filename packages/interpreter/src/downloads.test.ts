/**
 * Download-step engine tests (tasks 7.1–7.6) against the fake adapter and
 * fake DownloadHooks: the three methods' outcomes, whichever-fires-first
 * shapes, the deadline/interrupted/cancelled failure paths, the
 * mime/minBytes/maxBytes assertions naming the failed check (including the
 * content-level MIME check on captured bytes — the broken.pdf scenario),
 * the DOWNLOADS_UNAVAILABLE refusal, arm-option plumbing (saveName
 * interpolation, site key, target signature) and the no-click shape of the
 * fetch method.
 */

import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import type { ArmToken, DownloadArmOptions, DownloadHooks, DownloadMethod, DownloadOutcome } from './adapter'
import { FAILURE_CODES, advance, startRun } from './machine'
import { FakeClock, FakePageAdapter, type FakePageScript } from './fakeAdapter'
import { bytesMatchMime, mimeMatchesDeclared, normalizeMime } from './downloadChecks'
import { LIST_URL, SITE, makeAdapter, makeDoc, makeState, makeSteps } from './testSupport'
import type { RunState } from './runState'

const OK_INPUTS = { month_input: '2026-02' }

const DOWNLOAD_LOCATOR = 'role=link[name="Statement PDF"]'

const DOWNLOAD_PAGE: FakePageScript = {
  urlPrefix: LIST_URL,
  elements: [
    { text: 'Statements for February 2026', tag: 'h1' },
    // A click would navigate (the goto reaction) — observable proof of
    // whether the engine dispatched the click.
    { matchLocatorIndex: 0, locators: [DOWNLOAD_LOCATOR], text: 'Download', onEvent: { goto: `${LIST_URL}/post-click` } },
  ],
}

const NO_LINK_PAGE: FakePageScript = {
  urlPrefix: LIST_URL,
  elements: [{ text: 'Statements for February 2026', tag: 'h1' }],
}

function downloadStep(overrides: Partial<Extract<WorkflowStep, { type: 'download' }>> = {}): Extract<WorkflowStep, { type: 'download' }> {
  return {
    id: 'pull',
    type: 'download',
    effect: 'read',
    target: { locators: [DOWNLOAD_LOCATOR] },
    saveAs: '{{month}}.pdf',
    expect: { mime: 'application/pdf' },
    ...overrides,
  }
}

function makeDownloadDoc(stepOverrides: Partial<Extract<WorkflowStep, { type: 'download' }>> = {}, docOverrides: Partial<WorkflowDocument> = {}): WorkflowDocument {
  return makeDoc(makeSteps([downloadStep(stepOverrides)]), docOverrides)
}

/* ------------------------------------------------------------------ */
/* Fake hooks                                                          */
/* ------------------------------------------------------------------ */

interface FakeHooks extends DownloadHooks {
  armedMethods: DownloadMethod[][]
  armedOptions: (DownloadArmOptions | undefined)[]
}

/** Scripted hooks with a controllable requiresClick verdict (the fetch method's shape). */
function fakeHooks(outcome: DownloadOutcome, token: Omit<ArmToken, 'id'> = {}): FakeHooks {
  const armedMethods: DownloadMethod[][] = []
  const armedOptions: (DownloadArmOptions | undefined)[] = []
  return {
    armedMethods,
    armedOptions,
    armDownload: async (methods, opts) => {
      armedMethods.push([...methods])
      armedOptions.push(opts)
      return { id: 'arm-1', ...token }
    },
    awaitDownload: async () => outcome,
  }
}

function makeAdapterWithHooks(hooks: DownloadHooks, pages: FakePageScript[] = [DOWNLOAD_PAGE]): { adapter: FakePageAdapter; clock: FakeClock } {
  const made = makeAdapter(pages)
  made.adapter.downloads = hooks
  // capabilities mirror the constructor's opinion of the port
  return made
}

function opts(adapter: FakePageAdapter) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

/** Drives the machine until the run settles (the download step is the last one). */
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

async function startDownloadRun(doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  return runAll(makeState(), doc, adapter)
}

const FETCH_OK: DownloadOutcome = {
  ok: true,
  method: 'fetch',
  bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), // "%PDF-"
  metadata: { filename: '/Downloads/BrowserWorkflowAutomation/02-2026.pdf', mimeType: 'application/pdf', bytes: 5 },
}

/* ------------------------------------------------------------------ */
/* The three methods + assertions                                      */
/* ------------------------------------------------------------------ */

describe('download executor: ok outcomes', () => {
  test('fetch path: bytes arrive, no click is dispatched, the log names the method', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    expect(state.status).toBe('succeeded')
    // The fetch method transfers the href itself: NO click was dispatched
    // (a click would have run the element's goto reaction).
    expect(adapter.liveSessionUrls()).toEqual([LIST_URL])
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('passed')
    expect(entry?.warnings).toContain('download method: fetch')
    // add-soak-evidence-report (task 1.1): the method ALSO rides the entry
    // structured — the backend's per-site method table reads this field.
    expect(entry?.captureMethod).toBe('fetch')
    expect(entry?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'application/pdf' })
  })

  test('the acting methods click between arm and await', async () => {
    const hooks = fakeHooks({ ok: true, method: 'blob-catch', bytes: new Uint8Array([1, 2, 3]), metadata: { mimeType: 'text/csv', bytes: 3 } })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc({ expect: { mime: 'text/csv' } }), adapter)

    expect(state.status).toBe('succeeded')
    // The engine clicked: the element's goto reaction moved the page.
    expect(adapter.liveSessionUrls()).toEqual([`${LIST_URL}/post-click`])
  })

  test('watch metadata passes mime/size checks and the log names the watch method', async () => {
    const hooks = fakeHooks({
      ok: true,
      method: 'watch',
      metadata: { filename: '/Downloads/BrowserWorkflowAutomation/report.pdf', mimeType: 'application/pdf', bytes: 4096 },
    })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc({ expect: { mime: 'application/pdf', minBytes: 100, maxBytes: 10_000 } }), adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.warnings).toContain('download method: watch')
    // add-soak-evidence-report (task 1.1): the structured method — the wire
    // spec's "Watched download" scenario (the stored step log names watch).
    expect(entry?.captureMethod).toBe('watch')
    expect(entry?.checkResults).toEqual([
      { check: 'mime', passed: true, expected: 'application/pdf' },
      { check: 'minBytes', passed: true, expected: '100' },
      { check: 'maxBytes', passed: true, expected: '10000' },
    ])
  })

  test('arm receives the full preference order plus saveName/siteKey/targetSignature', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    await startDownloadRun(makeDownloadDoc(), adapter)

    expect(hooks.armedMethods).toEqual([['fetch', 'blob-catch', 'watch']])
    const armOpts = hooks.armedOptions[0]
    expect(armOpts?.saveName).toBe('02/2026.pdf') // interpolated with the run's vars (the transform's month)
    expect(armOpts?.siteKey).toBe(SITE)
    expect(armOpts?.targetSignature).toBe(DOWNLOAD_LOCATOR)
    expect(armOpts?.targetLocators).toEqual([DOWNLOAD_LOCATOR])
  })
})

describe('download executor: assertions (task 7.6)', () => {
  test('a wrong content type fails the mime check, naming it', async () => {
    // broken.pdf scenario: the header claims application/pdf, the bytes are HTML.
    const hooks = fakeHooks({
      ok: true,
      method: 'fetch',
      bytes: new TextEncoder().encode('<html><body><h1>Error</h1></body></html>'),
      metadata: { mimeType: 'application/pdf', bytes: 40 },
    })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.failure?.message).toContain('mime')
    expect(state.failure?.message).toContain('(expected "application/pdf")')
  })

  test('minBytes fails naming the check when the file is too small', async () => {
    const hooks = fakeHooks({ ok: true, method: 'blob-catch', bytes: new Uint8Array([1, 2, 3]), metadata: { mimeType: 'text/csv', bytes: 3 } })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc({ expect: { minBytes: 100 } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('minBytes')
    expect(state.failure?.message).toContain('(expected "100")')
  })

  test('maxBytes fails naming the check when the file is too big', async () => {
    const hooks = fakeHooks({ ok: true, method: 'watch', metadata: { mimeType: 'application/pdf', bytes: 50_000 } })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc({ expect: { maxBytes: 1000 } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('maxBytes')
  })

  test('all declared checks are recorded even when the first fails', async () => {
    const hooks = fakeHooks({ ok: true, method: 'watch', metadata: { mimeType: 'text/html', bytes: 5 } })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc({ expect: { mime: 'application/pdf', minBytes: 100 } }), adapter)

    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.checkResults).toEqual([
      { check: 'mime', passed: false, expected: 'application/pdf' },
      { check: 'minBytes', passed: false, expected: '100' },
    ])
  })

  test('a declared page-level expectation is still checked after a successful transfer', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc({ expect: { mime: 'application/pdf', textVisible: 'Download complete toast' } }), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('textVisible')
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.checkResults).toContainEqual({ check: 'textVisible', passed: false, expected: 'Download complete toast' })
  })

  test('a retried read-only download re-runs within the workflow policy (semantics left to the machine)', async () => {
    const hooks = fakeHooks({ ok: true, method: 'watch', metadata: { mimeType: 'text/html', bytes: 1 } })
    const { adapter } = makeAdapterWithHooks(hooks)
    const doc = makeDownloadDoc({ expect: { mime: 'application/pdf' } }, { onFailure: { retry: 1, then: 'stop' } })
    const state = await startDownloadRun(doc, adapter)
    // The mime mismatch is retryable on a read-only step: one policy retry ran,
    // each attempt logging its own entry, then the run failed for good.
    expect(state.status).toBe('failed-and-notified')
    const pullEntries = state.log.filter((e) => e.stepId === 'pull')
    expect(pullEntries).toHaveLength(2)
    expect(pullEntries[1]?.warnings).toContain('retry attempt 1 of 1 after a retryable failure')
  })
})

describe('download executor: failure outcomes', () => {
  test('interrupted fails the step and never reports a file', async () => {
    const hooks = fakeHooks({ ok: false, reason: 'interrupted', message: 'network error mid-transfer' })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('interrupted')
    expect(state.failure?.message).toContain('no file is reported')
    // No file, no method — the structured captureMethod stays unset
    // (add-soak-evidence-report task 1.1: only a SUCCESSFUL download sets it).
    expect(state.log.find((e) => e.stepId === 'pull')?.captureMethod).toBeUndefined()
  })

  test('cancelled fails the step naming the reason', async () => {
    const hooks = fakeHooks({ ok: false, reason: 'cancelled' })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('cancelled')
  })

  test('a hook deadline fails with STEP_DEADLINE', async () => {
    const hooks = fakeHooks({ ok: false, reason: 'deadline' })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.STEP_DEADLINE)
    expect(state.failure?.message).toContain('time limit')
  })
})

describe('download executor: refusals', () => {
  test('no download hooks fails DOWNLOADS_UNAVAILABLE naming the permission', async () => {
    const { adapter } = makeAdapter([DOWNLOAD_PAGE]) // adapter.downloads stays null
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.DOWNLOADS_UNAVAILABLE)
    expect(state.failure?.message).toContain('"downloads"')
    expect(state.failure?.stepId).toBe('pull')
  })

  test('an unresolvable saveAs placeholder fails the step before arming', async () => {
    // An OPTIONAL input that resolves to no value passes validation (its name
    // is declared) but has no entry in the run's values — the executor's
    // interpolation fails at run time.
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    const doc = makeDownloadDoc(
      { saveAs: '{{report_name}}.pdf' },
      { inputs: { month_input: { type: 'month', required: true }, report_name: { type: 'text' } } },
    )
    const state = await startDownloadRun(doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('saveAs')
    expect(hooks.armedMethods).toEqual([]) // refused before the arm
  })

  test('a target matching nothing waits page-changed before arming', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks, [NO_LINK_PAGE])
    const state = await startDownloadRun(makeDownloadDoc(), adapter)

    // add-repair-flow (task 1.2): the target miss is the page having changed
    // — the run waits for repair; nothing was armed.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(hooks.armedMethods).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Attachment notes + arm plumbing (add-email-file-attachments 3.1)     */
/* ------------------------------------------------------------------ */

/**
 * A doc whose email output attaches the download step (`pull`) — the
 * attach-source shape; `withOutput: false` is the control doc. The output
 * lands AFTER the download step so the validator accepts the reference.
 */
function attachDoc(downloadOverrides: Partial<Extract<WorkflowStep, { type: 'download' }>> = {}, withOutput = true): WorkflowDocument {
  const steps: WorkflowStep[] = [downloadStep(downloadOverrides)]
  if (withOutput) steps.push({ id: 'send', type: 'output', kind: 'email_notice', to: 'owner', attach: 'pull' })
  return makeDoc([...makeSteps(), ...steps])
}

const WATCH_OK: DownloadOutcome = {
  ok: true,
  method: 'watch',
  metadata: { filename: '/Downloads/BrowserWorkflowAutomation/02-2026.pdf', mimeType: 'application/pdf', bytes: 1024 },
}

describe('attachment skip notes (add-email-file-attachments task 3.1)', () => {
  test('a watch-method attach source notes the skip and names the saved file', async () => {
    const hooks = fakeHooks(WATCH_OK)
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await runAll(makeState(), attachDoc(), adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((candidate) => candidate.stepId === 'pull')
    expect(entry?.warnings).toContain('attachment skipped: watch method — saved as /Downloads/BrowserWorkflowAutomation/02-2026.pdf')
  })

  test('a watch method with no known filename notes "(unknown)"', async () => {
    const hooks = fakeHooks({ ok: true, method: 'watch' }) // metadata absent entirely
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await runAll(makeState(), attachDoc(), adapter)

    const entry = state.log.find((candidate) => candidate.stepId === 'pull')
    expect(entry?.warnings).toContain('attachment skipped: watch method — saved as (unknown)')
  })

  test('a byte method over the cap notes the size in MB with one decimal and the saved name', async () => {
    // 12,000,001 bytes → 12.000001 MB → "12.0" (bytes/1e6, one decimal).
    const tooBig: DownloadOutcome = {
      ok: true,
      method: 'fetch',
      bytes: new Uint8Array(12_000_001),
      metadata: { filename: '/Downloads/BrowserWorkflowAutomation/02-2026.pdf', mimeType: 'application/pdf', bytes: 12_000_001 },
    }
    const hooks = fakeHooks(tooBig, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    // `minBytes` only (no mime check): the zero-filled oversized buffer would
    // fail a PDF content assertion — this test is about the ATTACHMENT cap,
    // not the download assertions (and a too-large file still PASSES its
    // step: only the attachment is skipped).
    const state = await runAll(makeState(), attachDoc({ expect: { minBytes: 1 } }), adapter)

    expect(state.status).toBe('succeeded') // the download itself passed; only the attachment is skipped
    const entry = state.log.find((candidate) => candidate.stepId === 'pull')
    expect(entry?.warnings).toContain('attachment skipped: too large (12.0 MB) — saved as /Downloads/BrowserWorkflowAutomation/02-2026.pdf')
  })

  test('a byte method within the cap stays silent (the upload is the happy path)', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    const state = await runAll(makeState(), attachDoc(), adapter)

    const entry = state.log.find((candidate) => candidate.stepId === 'pull')
    expect(entry?.warnings?.filter((warning) => warning.startsWith('attachment skipped'))).toEqual([])
  })

  test('non-attach-source steps log no attachment notes, byte-identical to before', async () => {
    const hooks = fakeHooks(WATCH_OK)
    const { adapter } = makeAdapterWithHooks(hooks)
    // Same outcome shape, but the doc carries NO attaching output.
    const state = await runAll(makeState(), attachDoc({}, false), adapter)

    const entry = state.log.find((candidate) => candidate.stepId === 'pull')
    expect(entry?.warnings?.filter((warning) => warning.startsWith('attachment skipped'))).toEqual([])
    expect(entry?.warnings).toContain('download method: watch') // the pre-existing note is untouched
  })
})

describe('attach arm plumbing (add-email-file-attachments task 3.1)', () => {
  test('an attach-source download hands `attach` (with its step id) to the hook', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    await runAll(makeState(), attachDoc(), adapter)

    expect(hooks.armedOptions[0]?.attach).toEqual({ stepId: 'pull' })
  })

  test('a download no output attaches arms WITHOUT the attach field', async () => {
    const hooks = fakeHooks(FETCH_OK, { requiresClick: false })
    const { adapter } = makeAdapterWithHooks(hooks)
    await runAll(makeState(), attachDoc({}, false), adapter)

    expect(hooks.armedOptions[0]?.attach).toBeUndefined()
  })
})

describe('pure MIME helpers', () => {
  test('mime comparison ignores parameters and case', () => {
    expect(mimeMatchesDeclared('application/pdf;charset=utf-8', 'Application/PDF')).toBe(true)
    expect(mimeMatchesDeclared('text/html', 'application/pdf')).toBe(false)
    expect(mimeMatchesDeclared(undefined, 'application/pdf')).toBe(false)
    expect(normalizeMime('Text/CSV; charset=UTF-8')).toBe('text/csv')
  })

  test('bytesMatchMime verifies known signatures and passes unknown ones', () => {
    expect(bytesMatchMime(new TextEncoder().encode('%PDF-1.4 body'), 'application/pdf')).toBe(true)
    expect(bytesMatchMime(new TextEncoder().encode('<html>not a pdf</html>'), 'application/pdf')).toBe(false)
    expect(bytesMatchMime(new Uint8Array([0x25]), 'application/pdf')).toBe(false) // too short
    expect(bytesMatchMime(new TextEncoder().encode('anything'), 'text/csv')).toBe(true)
  })
})
