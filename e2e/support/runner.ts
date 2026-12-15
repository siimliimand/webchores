import type { BrowserContext, Locator, Page } from 'playwright'

import type { WorkflowDocument } from '@bwa/workflow-schema'
import { validateWorkflow } from '@bwa/workflow-schema'

import { E2E_PORTAL_HOSTNAME, getBackground } from './harness.js'

/**
 * Helpers for the extension-runner specs. Everything extension-internal is
 * reached through an open extension page (the side panel opened as a TAB):
 * `chrome.storage` and `chrome.runtime.sendMessage` live in every extension
 * page, so reads and protocol requests do not depend on the background
 * service worker being awake — the panel's own poll keeps the worker warm,
 * and dead workers break `background.evaluate` polls.
 */

/* ------------------------------------------------------------------ */
/* Storage keys                                                        */
/* ------------------------------------------------------------------ */

/**
 * The chrome.storage.local keys, mirroring STORAGE_KEYS in
 * apps/extension/src/lib/stores.ts (not importable from here — the
 * extension is an app, not a library — so the keys are pinned by use:
 * every helper below round-trips a value it or the panel just wrote).
 */
export const STORAGE_KEYS = {
  workflows: 'workflows',
  runQueue: 'runQueue',
  activeRun: 'activeRun',
  waitingRuns: 'waitingRuns',
  runHistory: 'runHistory',
  succeededKeys: 'succeededKeys',
  resultOutbox: 'resultOutbox',
  killSwitch: 'killSwitch',
  signInRequests: 'signInRequests',
} as const

/* ------------------------------------------------------------------ */
/* Shapes (structural mirrors of lib/stores.ts + lib/protocol.ts)      */
/* ------------------------------------------------------------------ */

export interface RunLogEntry {
  stepId: string
  status: 'passed' | 'failed' | 'warned' | 'skipped'
  locatorMatched?: string
  /** Warnings/notes recorded by the step (e.g. "download method: fetch"). */
  warnings?: string[]
  checkResults?: Array<{ check: string; passed: boolean; expected?: string }>
}

export interface RunHistoryRecord {
  runId: string
  workflowId: string
  /** The scheduled occurrence identity (absent on on-demand runs). */
  occurrenceId?: string
  state: {
    runId: string
    workflowId: string
    status: string
    log: RunLogEntry[]
    occurrence?: { id: string; dueTimeIso: string } | null
    failure?: { code: string; stepId?: string; message: string }
    waiting?: { reason: string; stepId: string; sinceIso: string } | null
    /** The input values the run used (workflow memory specs read the page it started from). */
    resolvedInputs?: Record<string, string>
  }
  recordedAt: string
}

export interface QueueEntryMirror {
  runId: string
  workflowId: string
  version: number
  trigger: string
}

export interface OutboxEntryMirror {
  id: string
  runId: string
  workflowId: string
  /** Absent on legacy run-result entries; 'sign-in-email' on the sign-in flow's entries. */
  kind?: string
  occurrenceId?: string
  summary: {
    status: string
    failure?: { code: string; stepId?: string; message: string }
  }
}

/** The `sign-in-email` outbox entries' full shape (task 6.2). */
export interface SignInEmailOutboxMirror {
  kind: 'sign-in-email'
  id: string
  attempts?: number
  queuedAt?: string
  payload: {
    sites: string[]
    reason: 'run' | 'early-check'
    raisedAt: string
  }
}

/** Narrows an outbox mirror entry to the sign-in flow's email entries. */
export function isSignInEmailEntry(entry: OutboxEntryMirror): entry is OutboxEntryMirror & SignInEmailOutboxMirror {
  return entry.kind === 'sign-in-email'
}

/** One open sign-in request (structural mirror of SignInRequestRecord). */
export interface SignInRequestMirror {
  site: string
  openedAt: string
  source: 'run' | 'early-check'
  joinedRunIds: string[]
  lastGroupedEmailDate?: string
}

/** The slice of a waiting RunState the sign-in specs assert on. */
export interface WaitingRunMirror {
  runId: string
  workflowId: string
  status: string
  waiting?: { reason: string; stepId: string; sinceIso: string }
  occurrence?: { id: string; dueTimeIso: string } | null
  startedAtDueRef?: string
}

/** One chrome.alarms entry as read back through an extension page. */
export interface AlarmMirror {
  name: string
  scheduledTime: number
}

export interface WorkflowRecordMirror {
  id: string
  name: string
  activeVersion?: number
  approvals: Record<string, unknown>
}

export type WorkflowStoreMirror = Record<string, WorkflowRecordMirror>

/* ------------------------------------------------------------------ */
/* Storage access over an extension page                               */
/* ------------------------------------------------------------------ */

/** Reads one chrome.storage.local key through an extension page. */
export async function readStorage<T>(page: Page, key: string): Promise<T | undefined> {
  return page.evaluate(async (storageKey) => {
    const result = await chrome.storage.local.get([storageKey])
    return result[storageKey] as unknown
  }, key) as Promise<T | undefined>
}

/** Writes one chrome.storage.local key through an extension page. */
export async function writeStorage(page: Page, key: string, value: unknown): Promise<void> {
  await page.evaluate(
    async ({ storageKey, stored }) => {
      await chrome.storage.local.set({ [storageKey]: stored })
    },
    { storageKey: key, stored: value },
  )
}

/**
 * Runs an expression in the CURRENT background service worker, re-acquiring
 * the worker first: Chrome discards idle MV3 workers, and a captured Worker
 * handle goes stale across a recycle (evaluate would fail forever).
 */
export async function backgroundEvaluate<T>(context: BrowserContext, fn: () => Promise<T>): Promise<T> {
  const worker = await getBackground(context)
  try {
    return await worker.evaluate(fn)
  } catch (error) {
    // Surface WHY (a stale list entry, a worker still starting) — callers
    // poll through this helper, so a swallowed error hides real breakage.
    console.warn('[e2e] backgroundEvaluate failed:', error instanceof Error ? error.message : error)
    throw error
  }
}

/**
 * The toolbar badge text. The built worker's `chrome` is a polyfill-style
 * shim whose promise resolves to the raw string; the native API returns
 * `{text}` — unwrap both.
 */
export async function readBadgeText(context: BrowserContext): Promise<string> {
  return backgroundEvaluate(context, async () => {
    const badge = await chrome.action.getBadgeText({})
    return typeof badge === 'string' ? badge : (badge.text ?? '')
  })
}

/** The toolbar badge title (unwrapped, see readBadgeText). */
export async function readBadgeTitle(context: BrowserContext): Promise<string> {
  return backgroundEvaluate(context, async () => {
    const title = await chrome.action.getTitle({})
    return typeof title === 'string' ? title : (title.title ?? '')
  })
}

/**
 * The chrome.alarms entries as the CURRENT service worker sees them (the
 * expiry spec asserts the armed `signin-expire:<runId>` and the scheduler's
 * `workflow:<id>` alarm).
 */
export async function readAlarms(context: BrowserContext): Promise<AlarmMirror[]> {
  return backgroundEvaluate(context, async () => {
    const alarms = await chrome.alarms.getAll()
    return alarms.map((alarm) => ({ name: alarm.name, scheduledTime: alarm.scheduledTime }))
  })
}

/* ------------------------------------------------------------------ */
/* The e2e build's `__bwa_test` surface (see e2e/README.md)             */
/* ------------------------------------------------------------------ */

/**
 * Invokes one `__bwa_test` handler in the CURRENT service worker and returns
 * its result. The surface exposes the real alarm-dispatcher handlers because
 * time-dependent alarms cannot fire on schedule in a test (the early check
 * is 08:00 local; sign-in late windows are hours long). Only exists in the
 * E2E_AUTO_GRANT build — a missing surface fails loudly here.
 */
export async function callTestSurface<R>(
  context: BrowserContext,
  method: 'handleSignInExpiry' | 'handleEarlyCheck' | 'sendGroupedEarlyCheckEmail',
  arg?: string,
): Promise<R> {
  const worker = await getBackground(context)
  return worker.evaluate(async ({ method, arg }) => {
    const surface = (globalThis as {
      __bwa_test?: Record<string, (a: string | undefined) => Promise<unknown>>
    }).__bwa_test
    if (surface === undefined) {
      throw new Error(
        'globalThis.__bwa_test is missing — the loaded extension build is not the E2E_AUTO_GRANT e2e variant',
      )
    }
    const handler = surface[method]
    if (typeof handler !== 'function') {
      throw new Error(`globalThis.__bwa_test.${method} is not a function`)
    }
    return (await handler(arg)) as R
  }, { method, arg }) as Promise<R>
}

/* ------------------------------------------------------------------ */
/* Polling (extension-internal state is eventually consistent)         */
/* ------------------------------------------------------------------ */

/**
 * Polls `read` until `until` holds. Tolerates transient failures (a service
 * worker restarting mid-read) by retrying; times out loudly with the last
 * observed value so failures say WHERE they got stuck.
 */
export async function pollFor<T>(
  description: string,
  read: () => Promise<T>,
  until: (value: T) => boolean,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value: T
    try {
      value = await read()
    } catch {
      value = undefined as T
    }
    if (until(value)) return value
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${description}; last observed: ${JSON.stringify(value)}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/* ------------------------------------------------------------------ */
/* The side panel as a tab                                             */
/* ------------------------------------------------------------------ */

/** Opens the side panel's page as a regular tab (the e2e pattern). */
export async function openSidePanel(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await context.newPage()
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html`)
  return page
}

/**
 * Opens a page of the panel the way a user does (decision 035): a tab at the
 * bottom, or a row on the Settings tab. Works wherever the tabs show, so not
 * from a task screen such as the approval screen.
 */
export async function openPanelPage(panel: Page, name: 'Workflows' | 'Activity' | 'Settings' | 'Account' | 'Workflow files' | 'Recordings'): Promise<void> {
  const below = name === 'Account' || name === 'Workflow files' || name === 'Recordings'
  await panel.getByRole('navigation', { name: 'Pages' }).getByRole('button', { name: below ? 'Settings' : name }).click()
  if (below) await panel.locator('.menu-row', { hasText: name }).click()
}

/**
 * Opens the stand-alone record form. It is developer tooling since
 * add-guided-builder (task 4.3), so this sets its dev flag first.
 */
export async function openRecordForm(panel: Page): Promise<void> {
  await writeStorage(panel, 'devFlags', { recorderInspect: true })
  await openPanelPage(panel, 'Recordings')
}

/** Opens one workflow's page from its card, and returns the page. */
export async function openWorkflowPage(panel: Page, workflowName: string): Promise<Locator> {
  await openPanelPage(panel, 'Workflows')
  await panel.locator('.workflow-open', { hasText: workflowName }).click()
  return panel.locator('.workflow-details')
}

/**
 * Sends one PanelToBackground protocol message from an extension page and
 * returns the reply (the same channel the panel's api.ts uses).
 */
export async function panelRequest<T = unknown>(page: Page, message: unknown): Promise<T> {
  return (await page.evaluate(async (sent) => chrome.runtime.sendMessage(sent), message)) as T
}

/* ------------------------------------------------------------------ */
/* Panel seeding shortcuts (the UI flow itself is pinned by the         */
/* golden-path spec; later specs drive the same protocol handlers)      */
/* ------------------------------------------------------------------ */

/**
 * Imports a document through the background's real handler (unflagged since
 * add-store-thin-build task 1.3 — validation always runs; the reply carries
 * the named errors when a document fails it).
 */
export async function importViaBackground(page: Page, doc: WorkflowDocument): Promise<void> {
  const reply = await panelRequest<{ ok: boolean; errors?: string[] }>(page, {
    type: 'import-workflow',
    doc,
  })
  if (reply?.ok !== true) {
    throw new Error(`import-workflow failed: ${JSON.stringify(reply)}`)
  }
}

/** Approves a version through the background handler (records + activates + registers inpage). */
export async function approveViaBackground(page: Page, workflowId: string, version: number): Promise<void> {
  const reply = await panelRequest<{ ok: boolean; error?: string }>(page, {
    type: 'approve-version',
    workflowId,
    version,
  })
  if (reply?.ok !== true) {
    throw new Error(`approve-version failed: ${JSON.stringify(reply)}`)
  }
}

/* ------------------------------------------------------------------ */
/* Workflow documents (schema v1)                                      */
/* ------------------------------------------------------------------ */

/** The e2e domain declared by every document (see harness E2E_PORTAL_HOSTNAME). */
export const E2E_DOMAIN = E2E_PORTAL_HOSTNAME

/**
 * Runs the ONE validator over a test-built document and returns it typed.
 * Every runner document passes through here before it reaches the extension,
 * so a document that drifted from schema v1 fails the TEST, not the flow.
 */
export function validateWorkflowAgainstSchema(doc: WorkflowDocument): WorkflowDocument {
  const validation = validateWorkflow(doc)
  if (!validation.ok) {
    throw new Error(`Test workflow "${doc.id}" failed validation: ${JSON.stringify(validation.errors)}`)
  }
  return validation.doc
}

/**
 * Golden path: sign-in page, one text check, one target assert (so the run
 * log carries a matched locator), no downloads step. The idempotency key
 * builds from a time-relative input (harden-run-correctness decision 4 —
 * constant keys no longer validate), so a second run of the same month is a
 * skipped duplicate.
 */
export function goldenWorkflowDoc(portalOrigin: string): WorkflowDocument {
  return {
    id: 'e2e_golden_path',
    schema: '1.0',
    version: 1,
    name: 'Golden path workflow',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: { month: { type: 'month', default: 'previous_month' } },
    idempotencyKey: 'golden:{{month}}',
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `${portalOrigin}/signin`,
        expect: { textVisible: 'Sign in' },
        onFail: 'stop',
      },
      {
        id: 's2',
        type: 'assert',
        target: { locators: ['role=heading[name=Sign in]', 'text=Sign in'] },
        expect: { textVisible: 'Sign in' },
      },
    ],
  }
}

/**
 * Hold target A: reaches the sign-in page quickly, then waits for text that
 * never appears (45s budget) so the run stays ACTIVE while the test engages
 * the hold.
 */
export function slowWorkflowDoc(portalOrigin: string): WorkflowDocument {
  return {
    id: 'e2e_hold_a',
    schema: '1.0',
    version: 1,
    name: 'Hold target A (slow)',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    steps: [
      {
        id: 'n1',
        type: 'navigate',
        url: `${portalOrigin}/signin`,
        expect: { textVisible: 'Sign in' },
      },
      {
        id: 'w1',
        type: 'wait_for',
        expect: { textVisible: 'THIS-TEXT-NEVER-APPEARS', timeoutMs: 45_000 },
      },
    ],
  }
}

/**
 * Hold target B: the fixture captcha page. The interpreter's captcha probe
 * ALWAYS matches this page (id `captcha-checkbox`), so once the hold is
 * released this run pauses as `ask-human` — the correct v1 behaviour, and
 * what this spec pins (see README: "terminal state" is unreachable on a
 * captcha page by design; the pause is the run's recorded end).
 */
export function captchaWorkflowDoc(portalOrigin: string): WorkflowDocument {
  return {
    id: 'e2e_hold_b',
    schema: '1.0',
    version: 1,
    name: 'Hold target B (captcha)',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    steps: [
      {
        id: 'n1',
        type: 'navigate',
        url: `${portalOrigin}/captcha`,
        expect: { textVisible: 'Verify' },
      },
    ],
  }
}

/** Restart survivor: a minimal one-step sign-in check. */
export function restartWorkflowDoc(portalOrigin: string): WorkflowDocument {
  return {
    id: 'e2e_restart_c',
    schema: '1.0',
    version: 1,
    name: 'Restart survivor',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    steps: [
      {
        id: 'n1',
        type: 'navigate',
        url: `${portalOrigin}/signin`,
        expect: { textVisible: 'Sign in' },
      },
    ],
  }
}

/* ------------------------------------------------------------------ */
/* Sign-in flow documents (task group 6.6 specs)                        */
/* ------------------------------------------------------------------ */

/**
 * The sign-in under-test shape (group 6.6): navigate to the portal's
 * EXPECTED page (the statements table) with `onFail: 'request_sign_in'` on
 * that step. A signed-out portal redirects to /signin (password field =
 * sign-in signal) and the run pauses `sign-in-requested`; the golden-path
 * document's `onFail: 'stop'` stays untouched. An optional trigger is for
 * the expiry/early-check specs (its cron arms the schedule when the test
 * sends schedule-version).
 */
export function signInWorkflowDoc(
  portalOrigin: string,
  id: string,
  name: string,
  trigger?: WorkflowDocument['trigger'],
): WorkflowDocument {
  return {
    id,
    schema: '1.0',
    version: 1,
    name,
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    ...(trigger !== undefined ? { trigger } : {}),
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `${portalOrigin}/statements`,
        expect: { textVisible: 'Month' },
        onFail: 'request_sign_in',
      },
    ],
  }
}

/**
 * The broken-page under-test shape: the navigate target is an UNKNOWN portal
 * path — the fixture 404s it with a plain "Not found" body, i.e. no expected
 * page and NO sign-in signal. `request_sign_in` without a signal must end
 * the run `failed-and-notified` with a BROKEN_PAGE report (task 6.1), never
 * raise a sign-in request.
 */
export function brokenPageWorkflowDoc(portalOrigin: string): WorkflowDocument {
  return {
    id: 'e2e_signin_broken',
    schema: '1.0',
    version: 1,
    name: 'Broken page target',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `${portalOrigin}/no-such-page`,
        expect: { textVisible: 'Month' },
        onFail: 'request_sign_in',
      },
    ],
  }
}

/**
 * Signs the fixture user in on a portal page (demo/hunter2 — see
 * fixtures/README.md): fills the semantic form and submits. The POST sets
 * the in-memory session and redirects to /statements.
 */
export async function fillPortalSignIn(page: Page): Promise<void> {
  await page.getByLabel('Username').fill('demo')
  await page.getByLabel('Password').fill('hunter2')
  await page.getByRole('button', { name: 'Sign in' }).click()
}
