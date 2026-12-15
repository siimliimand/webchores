import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import type { BrowserContext, Page } from 'playwright'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  STORAGE_KEYS,
  approveViaBackground,
  brokenPageWorkflowDoc,
  callTestSurface,
  fillPortalSignIn,
  importViaBackground,
  isSignInEmailEntry,
  openSidePanel,
  panelRequest,
  pollFor,
  readAlarms,
  readBadgeText,
  readBadgeTitle,
  readStorage,
  signInWorkflowDoc,
  validateWorkflowAgainstSchema,
  type AlarmMirror,
  type OutboxEntryMirror,
  type RunHistoryRecord,
  type SignInEmailOutboxMirror,
  type SignInRequestMirror,
  type WaitingRunMirror,
} from '../support/runner.js'

/** The outbox's `sign-in-email` entries, narrowed by their `kind`. */
type SignInEmailEntry = OutboxEntryMirror & SignInEmailOutboxMirror

/**
 * The sign-in flow end to end in a real headless Chromium with the REAL
 * apps/extension build (e2e auto-grant variant) — the group-6.6 scenarios
 * against the fixture portal. Every test boots its OWN portal (fresh
 * in-memory sessions: the device is signed out unless the test itself signs
 * in) and its own extension profile, so the tests are independent.
 *
 * Time-dependent handlers cannot fire on schedule in a test (the early
 * check is 08:00 local; sign-in late windows are hours long), so the e2e
 * build installs the alarm dispatcher's handlers on the service worker
 * global (`globalThis.__bwa_test`, define-gated — see e2e/README.md) and
 * these specs invoke them directly.
 */
test.describe('extension sign-in flow', () => {
  test.setTimeout(120_000)

  /** Import + approve a document through the background's real handlers. */
  async function importAndApprove(panel: Page, doc: WorkflowDocument): Promise<void> {
    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, 1)
  }

  /** Run a workflow on demand through the real protocol handler. */
  async function runNow(panel: Page, workflowId: string): Promise<string> {
    const accepted = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId,
    })
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true)
    expect(accepted.runId, JSON.stringify(accepted)).toBeTruthy()
    return accepted.runId ?? ''
  }

  /** The outbox's `sign-in-email` entries. */
  async function signInEmailEntries(panel: Page): Promise<SignInEmailEntry[]> {
    const outbox = (await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []
    return outbox.filter(isSignInEmailEntry)
  }

  /** The portal pages currently open in the test browser. */
  function portalPages(extension: { context: BrowserContext }, origin: string): Page[] {
    return extension.context.pages().filter((page) => page.url().startsWith(origin))
  }

  /** Signs the fixture user in on EVERY portal tab currently showing /signin. */
  async function signInOnAutomationTabs(extension: { context: BrowserContext }, origin: string): Promise<void> {
    const tabs = await pollFor<Page[]>(
      'the automation tab(s) parked on the sign-in page',
      () => Promise.resolve(portalPages(extension, origin).filter((page) => page.url().includes('/signin'))),
      (pages) => pages.length > 0,
    )
    expect(tabs.length).toBeGreaterThanOrEqual(1)
    for (const tab of tabs) await fillPortalSignIn(tab)
  }

  test('sign-in pause: signed-out run raises one request, the user signs in on the kept tab, the run resumes to succeeded', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = validateWorkflowAgainstSchema(signInWorkflowDoc(origin, 'e2e_signin_pause', 'Sign-in pause target'))
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    // The run lands on the signed-out portal's /signin (password field =
    // sign-in signal) and pauses `sign-in-requested`.
    const runId = await runNow(panel, doc.id)
    await pollFor<RunHistoryRecord[]>(
      'the sign-in-requested history entry',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.runId === runId && r.state.status === 'sign-in-requested'),
    )

    // ONE open request for the site, naming this run.
    const requests = await pollFor<SignInRequestMirror[]>(
      'the open sign-in request',
      async () => (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? [],
      (list) => list.length === 1 && list[0]?.joinedRunIds.includes(runId) === true,
    )
    expect(requests[0]?.site).toBe('portal.e2e.test')
    expect(requests[0]?.source).toBe('run')

    // Exactly ONE `sign-in-email` outbox entry (group 8 delivers it).
    const emails = await pollFor<SignInEmailEntry[]>(
      'the sign-in-email outbox entry',
      () => signInEmailEntries(panel),
      (entries) => entries.length === 1,
    )
    expect(emails[0]?.payload.sites).toEqual(['portal.e2e.test'])
    expect(emails[0]?.payload.reason).toBe('run')

    // The badge raises needs-sign-in.
    await pollFor<string>(
      'the needs-sign-in badge title',
      () => readBadgeTitle(extension.context),
      (title) => title === 'A site needs you to sign in',
    )

    // The waiting run KEPT its automation tab, parked on /signin. The user
    // signs in there (demo/hunter2): the POST sets the session and redirects
    // to /statements. That load is the page-ready observation that resolves
    // the request and resumes the run from the paused step.
    await signInOnAutomationTabs(extension, origin)

    const history = await pollFor<RunHistoryRecord[]>(
      'the resumed run reaching succeeded',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.runId === runId && r.state.status === 'succeeded'),
    )
    expect(history.filter((r) => r.runId === runId).map((r) => r.state.status)).toEqual([
      'sign-in-requested',
      'succeeded',
    ])

    // The request RESOLVED (removed, not merely emptied).
    await pollFor<SignInRequestMirror[]>(
      'the sign-in request resolving',
      async () => (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? [],
      (list) => list.length === 0,
    )
    // The run-result outbox entry records the success; still ONE email.
    const outbox = (await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []
    expect(
      outbox.some((entry) => entry.runId === runId && !isSignInEmailEntry(entry) && entry.summary.status === 'succeeded'),
    ).toBe(true)
    expect(await signInEmailEntries(panel)).toHaveLength(1)
    // Queue empty, badge back to idle.
    expect((await readStorage<{ pending: unknown[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? []).toEqual([])
    await pollFor<string>(
      'the badge returning to idle',
      () => readBadgeText(extension.context),
      (text) => text === '',
    )
  })

  test('two workflows on one portal: one sign-in resumes both, one after the other, one request and one email', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const docA = validateWorkflowAgainstSchema(signInWorkflowDoc(origin, 'e2e_signin_two_a', 'Portal workflow A'))
    const docB = validateWorkflowAgainstSchema(signInWorkflowDoc(origin, 'e2e_signin_two_b', 'Portal workflow B'))
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, docA)
    await importAndApprove(panel, docB)

    // A runs first and waits on the signed-out portal.
    const runIdA = await runNow(panel, docA.id)
    await pollFor<WaitingRunMirror[]>(
      'workflow A waiting on its sign-in request',
      async () => (await readStorage<WaitingRunMirror[]>(panel, STORAGE_KEYS.waitingRuns)) ?? [],
      (runs) => runs.some((run) => run.runId === runIdA && run.status === 'sign-in-requested'),
    )

    // B runs behind it and JOINS the same open request.
    const runIdB = await runNow(panel, docB.id)
    await pollFor<WaitingRunMirror[]>(
      'workflow B waiting on the joined request',
      async () => (await readStorage<WaitingRunMirror[]>(panel, STORAGE_KEYS.waitingRuns)) ?? [],
      (runs) => runs.some((run) => run.runId === runIdB && run.status === 'sign-in-requested'),
    )

    // ONE request (both runs joined), ONE email total.
    const joined = await pollFor<SignInRequestMirror[]>(
      'both runs joined to one request',
      async () => (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? [],
      (list) => list.length === 1 && list[0]?.joinedRunIds.includes(runIdA) === true && list[0]?.joinedRunIds.includes(runIdB) === true,
    )
    expect(joined[0]?.source).toBe('run')
    const emails = await pollFor<SignInEmailEntry[]>(
      'exactly one sign-in-email entry',
      () => signInEmailEntries(panel),
      (entries) => entries.length === 1,
    )
    expect(emails[0]?.payload.reason).toBe('run')

    // ONE sign-in, on ONE of the two tabs (each run keeps its own). Sampling guard: while A holds
    // the slot after the resume, B must never appear as the active run (the
    // runs resume one after the other).
    let bWasActiveDuringA = false
    const parked = portalPages(extension, origin).filter((page) => page.url().includes('/signin'))
    expect(parked).toHaveLength(2)
    await fillPortalSignIn(parked[0] as Page)
    await pollFor<RunHistoryRecord[]>(
      'workflow A resuming to succeeded after the sign-in',
      async () => {
        const active = await readStorage<{ workflowId: string } | null>(panel, STORAGE_KEYS.activeRun)
        if (active !== null && active !== undefined && active.workflowId === docB.id) {
          // Read AFTER B was seen active: A may have finished just before.
          const records = (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []
          if (!records.some((r) => r.runId === runIdA && r.state.status === 'succeeded')) bWasActiveDuringA = true
        }
        return (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []
      },
      (records) => records.some((r) => r.runId === runIdA && r.state.status === 'succeeded'),
    )
    expect(bWasActiveDuringA).toBe(false)

    // Only then B resumes and completes.
    const history = await pollFor<RunHistoryRecord[]>(
      'workflow B resuming to succeeded after A',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.runId === runIdB && r.state.status === 'succeeded'),
    )
    const succeededA = history.find((r) => r.runId === runIdA && r.state.status === 'succeeded')
    const succeededB = history.find((r) => r.runId === runIdB && r.state.status === 'succeeded')
    expect((succeededA?.recordedAt ?? '') < (succeededB?.recordedAt ?? '')).toBe(true)

    // Still ONE request (resolved), ONE email, idle badge, empty queue.
    await pollFor<SignInRequestMirror[]>(
      'the sign-in request resolving',
      async () => (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? [],
      (list) => list.length === 0,
    )
    expect(await signInEmailEntries(panel)).toHaveLength(1)
    expect((await readStorage<{ pending: unknown[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? []).toEqual([])
    await pollFor<string>(
      'the badge returning to idle',
      () => readBadgeText(extension.context),
      (text) => text === '',
    )
  })

  test('broken page: a 404 target ends failed-and-notified with BROKEN_PAGE and never raises a sign-in request', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = validateWorkflowAgainstSchema(brokenPageWorkflowDoc(origin))
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    const runId = await runNow(panel, doc.id)
    const history = await pollFor<RunHistoryRecord[]>(
      'the failed-and-notified history entry',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.runId === runId && r.state.status === 'failed-and-notified'),
    )
    const failed = history.find((r) => r.runId === runId)
    // `request_sign_in` WITHOUT a sign-in signal reports the broken page
    // instead of asking the user to sign in.
    expect(failed?.state.failure?.code).toBe('BROKEN_PAGE')

    // The outbox carries the same report; nothing sign-in-shaped exists.
    const outbox = (await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []
    const entry = outbox.find((candidate) => candidate.runId === runId && !isSignInEmailEntry(candidate))
    expect(entry?.summary.status).toBe('failed-and-notified')
    expect(entry?.summary.failure?.code).toBe('BROKEN_PAGE')
    expect((await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? []).toEqual([])
    expect(await signInEmailEntries(panel)).toEqual([])

    // The badge ended idle (the run never asked for a sign-in).
    await pollFor<string>(
      'the badge returning to idle',
      () => readBadgeText(extension.context),
      (text) => text === '',
    )
    await pollFor<string>(
      'the badge title back to the default',
      () => readBadgeTitle(extension.context),
      (title) => title === 'WebChores: Browser Workflow Automation',
    )
  })

  test('sign-in expiry: the late-window alarm ends the waiting run expired-missed, closes its tab and clears the badge', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    // An expiry needs an OCCURRENCE: an on-demand run has no occurrence and
    // no late-run window — by design (fix-offline-and-recorder-review task
    // 4.2) it never expires, so this spec runs a SCHEDULED occurrence. The
    // cron targets the next UTC minute (65s out), so the REAL workflow alarm
    // fires mid-test and the catch-up enqueues the occurrence's run; the
    // expected expiry (due + lateRunHours) is then computable from the
    // occurrence the waiting run carries. `earlyCheck: false` keeps the
    // morning probe out of the assertions at every test hour — the reason a
    // scheduled variant once failed (see e2e/README.md, "Deviations").
    const lateRunHours = 6
    // The alarm fire + catch-up can straddle a minute boundary; give the
    // wait its own budget.
    test.setTimeout(240_000)
    const fireAt = new Date(Date.now() + 65_000)
    const cron = `${fireAt.getUTCMinutes()} ${fireAt.getUTCHours()} * * *`
    const doc = validateWorkflowAgainstSchema(
      signInWorkflowDoc(origin, 'e2e_signin_expiry', 'Expiry target', {
        type: 'schedule',
        cron,
        timezone: 'UTC',
        lateRunHours,
        earlyCheck: false,
      }),
    )
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)
    const scheduled = await panelRequest(panel, { type: 'schedule-version', workflowId: doc.id, version: 1 })
    expect((scheduled as { ok?: boolean }).ok, JSON.stringify(scheduled)).toBe(true)

    // The REAL `workflow:<id>` alarm fires at its occurrence (up to ~2 min
    // out — the cron targets the next minute, Chrome delivers within a
    // minute of `when`); the catch-up enqueues the run, it lands on the
    // signed-out portal's /signin and pauses `sign-in-requested` WITH its
    // occurrence.
    const waiting = await pollFor<WaitingRunMirror[]>(
      'the scheduled run waiting on its sign-in request',
      async () => (await readStorage<WaitingRunMirror[]>(panel, STORAGE_KEYS.waitingRuns)) ?? [],
      (runs) => runs.some((run) => run.workflowId === doc.id && run.status === 'sign-in-requested'),
      180_000,
    )
    const waitingRun = waiting.find((run) => run.workflowId === doc.id)!
    const runId = waitingRun.runId
    // A scheduled run carries its occurrence: identity + due instant.
    expect(waitingRun.occurrence?.dueTimeIso ?? '').toBeTruthy()

    // The wait armed `signin-expire:<runId>` at the late window's end:
    // occurrence due + lateRunHours (exactly — the window comes from the
    // doc's trigger).
    const expectedWhen = Date.parse(waitingRun.occurrence!.dueTimeIso) + lateRunHours * 60 * 60 * 1000
    const expiryAlarms = await pollFor<AlarmMirror[]>(
      'the armed signin-expire alarm',
      () => readAlarms(extension.context),
      (list) => list.some((alarm) => alarm.name === `signin-expire:${runId}`),
    )
    const when = expiryAlarms.find((alarm) => alarm.name === `signin-expire:${runId}`)?.scheduledTime
    expect(Math.abs((when as number) - expectedWhen)).toBeLessThanOrEqual(1000)

    // Fire the late-window expiry through the e2e test surface — the REAL
    // handler the onAlarm dispatcher routes `signin-expire:<runId>` to.
    await callTestSurface<void>(extension.context, 'handleSignInExpiry', runId)

    const history = await pollFor<RunHistoryRecord[]>(
      'the expired-missed history entry',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.runId === runId && r.state.status === 'expired-missed'),
    )
    const expiredRecord = history.find((r) => r.runId === runId && r.state.status === 'expired-missed')
    // The scheduled occurrence rides along; the waiting payload is gone.
    expect(expiredRecord?.workflowId).toBe(doc.id)
    expect(expiredRecord?.occurrenceId).toBe(waitingRun.occurrence!.id)
    expect(expiredRecord?.state.occurrence?.dueTimeIso).toBe(waitingRun.occurrence!.dueTimeIso)
    expect(expiredRecord?.state.waiting ?? null).toBeNull()
    const outbox = (await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []
    const expiredEntry = outbox.find(
      (candidate) => candidate.runId === runId && !isSignInEmailEntry(candidate) && candidate.summary.status === 'expired-missed',
    )
    expect(expiredEntry?.workflowId).toBe(doc.id)
    expect(expiredEntry?.occurrenceId).toBe(waitingRun.occurrence!.id)

    // The automation tab is CLOSED, the waiting set is empty, the run-sourced
    // request closed with its last run, and the badge is back to idle.
    await pollFor<Page[]>(
      'the expired run tab to be closed',
      () => Promise.resolve(portalPages(extension, origin)),
      (pages) => pages.length === 0,
    )
    expect((await readStorage<WaitingRunMirror[]>(panel, STORAGE_KEYS.waitingRuns)) ?? []).toEqual([])
    expect((await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? []).toEqual([])

    // The badge shows the away dot, not idle: the REAL alarm fired about a
    // minute after the occurrence's due time, so the catch-up honestly
    // recorded the run as "ran late" in the away summary — it stays marked
    // (a dot) until the user opens it (design decision 5). Opening it —
    // the mark-away-summary-seen message the panel sends on view — returns
    // the badge to idle.
    await pollFor<string>('the away dot after the ran-late catch-up', () => readBadgeText(extension.context), (text) => text === '•')
    await panelRequest(panel, { type: 'mark-away-summary-seen' })
    await pollFor<string>(
      'the badge returning to idle',
      () => readBadgeText(extension.context),
      (text) => text === '',
    )
  })

  test('early check: the probe raises one request, one grouped email covers it, the run joins and resumes after sign-in', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = validateWorkflowAgainstSchema(
      signInWorkflowDoc(origin, 'e2e_signin_early', 'Early check target', earlyCheckSchedule()),
    )
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)
    // handleEarlyCheck reads the schedules store — the schedule must exist.
    const scheduled = await panelRequest(panel, { type: 'schedule-version', workflowId: doc.id, version: 1 })
    expect((scheduled as { ok?: boolean }).ok, JSON.stringify(scheduled)).toBe(true)

    // The 08:00 check cannot fire on schedule in a test: invoke the REAL
    // handler through the e2e surface. The throwaway probe tab opens,
    // finds the signed-out sign-in page, raises the request and is closed.
    await callTestSurface<void>(extension.context, 'handleEarlyCheck', doc.id)

    const requests = await pollFor<SignInRequestMirror[]>(
      'the early-check sign-in request',
      async () => (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? [],
      (list) => list.length === 1,
    )
    expect(requests[0]?.source).toBe('early-check')
    expect(requests[0]?.site).toBe('portal.e2e.test')
    expect(requests[0]?.joinedRunIds).toEqual([])
    // The probe tab was a throwaway: no portal page remains.
    expect(portalPages(extension, origin)).toEqual([])

    // ONE grouped morning email covers the request (early checks never
    // email per raise).
    const covered = await callTestSurface<string[]>(extension.context, 'sendGroupedEarlyCheckEmail')
    expect(covered).toEqual(['portal.e2e.test'])
    const emails = await pollFor<SignInEmailEntry[]>(
      'the grouped sign-in-email entry',
      () => signInEmailEntries(panel),
      (entries) => entries.length === 1,
    )
    expect(emails[0]?.payload.reason).toBe('early-check')
    expect(emails[0]?.payload.sites).toEqual(['portal.e2e.test'])

    // Now the run itself — the portal is still signed out. It JOINS the
    // open request instead of raising a second one.
    const runId = await runNow(panel, doc.id)
    await pollFor<WaitingRunMirror[]>(
      'the run waiting on the joined request',
      async () => (await readStorage<WaitingRunMirror[]>(panel, STORAGE_KEYS.waitingRuns)) ?? [],
      (runs) => runs.some((run) => run.runId === runId && run.status === 'sign-in-requested'),
    )
    const joined = (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? []
    expect(joined).toHaveLength(1)
    expect(joined[0]?.source).toBe('early-check') // the ORIGINAL source stays
    expect(joined[0]?.joinedRunIds).toEqual([runId])
    // No second email for the join.
    expect(await signInEmailEntries(panel)).toHaveLength(1)
    expect(await readBadgeTitle(extension.context)).toBe('A site needs you to sign in')

    // The user signs in on the run's kept automation tab: the page-ready
    // observation resolves the request and the run resumes to succeeded.
    await signInOnAutomationTabs(extension, origin)

    await pollFor<RunHistoryRecord[]>(
      'the joined run resuming to succeeded',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.runId === runId && r.state.status === 'succeeded'),
    )
    await pollFor<SignInRequestMirror[]>(
      'the sign-in request resolving',
      async () => (await readStorage<SignInRequestMirror[]>(panel, STORAGE_KEYS.signInRequests)) ?? [],
      (list) => list.length === 0,
    )
    expect(await signInEmailEntries(panel)).toHaveLength(1)
    expect((await readStorage<{ pending: unknown[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? []).toEqual([])
    await pollFor<string>(
      'the badge returning to idle',
      () => readBadgeText(extension.context),
      (text) => text === '',
    )
  })
})

/**
 * A schedule due TODAY at 23:59 local, in a fixed-offset timezone whose
 * local wall clock at test start is past the 06:00 early-check floor and
 * before 23:00 (task 4.1's gates: the forced `handleEarlyCheck` probe only
 * runs when the workflow's next due day is today, the local clock is at or
 * past 06:00, and the due time has not come first). The offsets +14…−12
 * cover every wall-clock hour, so one of them always qualifies.
 */
function earlyCheckSchedule(): { type: 'schedule'; cron: string; timezone: string } {
  for (let offset = 14; offset >= -12; offset--) {
    const timezone = offset === 0 ? 'UTC' : offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`
    // Reading the UTC fields of the shifted instant gives the local wall time.
    const local = new Date(Date.now() + offset * 60 * 60 * 1000)
    const hour = local.getUTCHours()
    if (hour >= 6 && hour <= 22) {
      return { type: 'schedule', cron: `59 23 ${local.getUTCDate()} * *`, timezone }
    }
  }
  throw new Error('no fixed-offset timezone qualifies — the offset ladder has a gap')
}
