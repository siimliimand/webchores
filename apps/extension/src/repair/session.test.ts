/**
 * The repair session service's unit tests (add-repair-flow tasks 3.1–3.4),
 * mirroring drafting/service.test.ts's discipline: route B scripted through
 * `ScriptedDraftingProvider`, route D manual with no provider constructed,
 * the attempt limits (the session counter + the SHARED per-workflow-per-day
 * drafting budget), the questions round, the scope-widened draft, the
 * canSelfApply wiring (live stub + the run-history role/name), the
 * self-apply effects (version active, autonomy demoted `repair-self-applied`,
 * change log, notice, restart seam), the approval hook, the hand-over
 * capture and the chronic limit — all in plain Node over the MemoryDriver.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ScriptedDraftingProvider } from '@bwa/drafting'
import type { PageSession, ReadResult, RunState } from '@bwa/interpreter'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  addWaitingRun,
  appendRunRecord,
  importWorkflow,
  loadAutonomyState,
  loadDeviceNotices,
  loadSchedules,
  loadWorkflowRecord,
  recordApproval,
  retireTestCase,
  saveSchedule,
  saveTestCase,
  setActiveVersion,
} from '../lib/stores'
import { recordAttempt } from '../drafting/attempts'
import { saveDraftingKey } from '../drafting/keys'
import { makeDoc, portalDomain } from '../host/fakes'
import { pauseForRepairExhausted } from '../host/scheduler'
import { saveRepairRunContext } from './runs'
import { saveRepairSnapshot } from './snapshots'
import { createRepairService, type RepairServiceDeps, type RepairSessionState } from './session'

const NOW = 1_900_000_000_000
const PORTAL = portalDomain()
const ISO = new Date(NOW).toISOString()

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const STATEMENTS = `https://${PORTAL}/statements`

/** The active doc: navigate, then a click whose target the page no longer has. */
function makeActiveDoc(id = 'wf_repair', opts: { locators?: string[] } = {}): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Fetch ${id}`,
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: STATEMENTS, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      {
        id: 's2',
        type: 'click',
        effect: 'read',
        target: { locators: opts.locators ?? ['role=button[name="Export"]'] },
        expect: { textVisible: 'Exported' },
      },
    ],
  })
}

/** The repaired answer doc: the SAME workflow, version + 1, ONLY s2's locators changed. */
function repairedDoc(old: WorkflowDocument, locators: string[]): Record<string, unknown> {
  return {
    ...old,
    version: old.version + 1,
    changeNote: 'The Export button moved into a new container class.',
    steps: old.steps.map((step) =>
      step.id === 's2' ? { ...step, target: { locators } } : step,
    ),
  }
}

function answer(workflow: unknown): string {
  return ['```json', JSON.stringify({ workflow, questions: [] }), '```'].join('\n')
}

function questionsAnswer(questions: string[]): string {
  return ['```json', JSON.stringify({ questions }), '```'].join('\n')
}

/** A waiting page-changed run (task 1.3's shape). */
function waitingRun(workflowId: string, runId = 'run-1'): RunState {
  return {
    runId,
    workflowId,
    occurrence: null,
    trigger: 'on-demand',
    status: 'ask-human',
    stepIndex: 1,
    vars: {},
    restartCount: 0,
    resolvedInputs: {},
    startedAtDueRef: `${workflowId}@on-demand:${ISO}`,
    log: [
      { stepId: 's1', type: 'navigate', status: 'passed', startedAt: ISO, endedAt: ISO },
      { stepId: 's2', type: 'click', status: 'failed', outcome: 'page-changed', startedAt: ISO, endedAt: ISO },
    ],
    failure: { code: 'LOCATOR_MISS', stepId: 's2', message: 'no locator matched any visible element', pageChanged: 'not-found' },
    waiting: { reason: 'page-changed', stepId: 's2', sinceIso: ISO },
  }
}

/** The live page the self-apply gate probes (a tiny PageSession stub). */
function liveSessionStub(opts: { read?: Partial<ReadResult>; waitMet?: boolean } = {}): PageSession {
  return {
    currentUrl: async () => STATEMENTS,
    readItemIdentities: async () => ({ matched: false, items: [] }),
    probeNextPage: async () => ({ pagerSeen: false, nextFound: false }),
    openNextPage: async () => {},
    dispatch: async () => {},
    readLinkAddress: async () => null,
    read: async () => ({
      matched: true,
      locatorIndex: 0,
      matchedLocator: 'css=.export-btn-v2',
      text: '',
      matchCount: 1,
      matchedRole: 'button',
      matchedName: 'Export',
      ...opts.read,
    }),
    waitFor: async () => ({ met: opts.waitMet ?? true }),
    readRows: async () => ({ matched: false, locatorIndex: null, matchedLocator: null, rows: [] }),
    isCaptchaPresent: async () => false,
    hasSignInSignal: async () => ({ present: false }),
    capturePage: async () => ({ ok: false, reason: 'cancelled', message: 'stub' }),
    close: async () => {},
  }
}

let driver: MemoryDriver
let scripted: ScriptedDraftingProvider

function makeService(overrides: Partial<RepairServiceDeps> = {}) {
  return createRepairService({
    now: () => NOW,
    createProvider: async () => scripted,
    liveSession: async () => liveSessionStub(),
    ...overrides,
  })
}

beforeEach(async () => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  scripted = new ScriptedDraftingProvider([])
})

/** Seeds the waiting run + snapshot + the active doc; returns the pieces. */
async function seedWaitingRun(opts: { workflowId?: string; runId?: string; locators?: string[] } = {}) {
  const workflowId = opts.workflowId ?? 'wf_repair'
  const runId = opts.runId ?? 'run-1'
  const doc = makeActiveDoc(workflowId, { locators: opts.locators })
  await importWorkflow(doc)
  await setActiveVersion(workflowId, 1)
  await addWaitingRun(waitingRun(workflowId, runId))
  await saveRepairSnapshot(runId, {
    workflowId,
    stepId: 's2',
    kind: 'not-found',
    url: STATEMENTS,
    snapshot: 'Statements for February 2026\nExport\nDownload',
    capturedAt: ISO,
  })
  await saveRepairRunContext({
    runId,
    workflowId,
    stepId: 's2',
    kind: 'not-found',
    occurrence: null,
    resolvedInputs: { month: '2026-02' },
    trigger: 'on-demand',
    versionAtFailure: 1,
  })
  return { doc, runId, workflowId }
}

/* ------------------------------------------------------------------ */
/* Route D (manual)                                                    */
/* ------------------------------------------------------------------ */

describe('route D — start parks the copy text; a pasted answer becomes the proposal', () => {
  test('start refuses runs that are gone or not page-changed', async () => {
    const { runId } = await seedWaitingRun()
    const service = makeService()
    const gone = await service.startRepair({ runId: 'run-other', provider: 'manual' })
    expect(gone.outcome).toMatchObject({ kind: 'no_run' })
    // A sign-in wait is not repairable.
    const run = waitingRun('wf_repair')
    await addWaitingRun({ ...run, runId: 'run-signin', status: 'sign-in-requested' as never, waiting: { reason: 'sign-in', stepId: 's1', sinceIso: ISO } })
    const signin = await service.startRepair({ runId: 'run-signin', provider: 'manual' })
    expect(signin.outcome).toMatchObject({ kind: 'not_repairable' })
    void runId
  })

  test('route D parks the exact copy text and a pasted valid answer stores the proposal', async () => {
    const { doc, runId } = await seedWaitingRun()
    const service = makeService()
    const started = await service.startRepair({ runId, provider: 'manual', notes: 'the button moved' })

    expect(started.outcome).toEqual({ kind: 'pending_paste' })
    expect(started.status?.provider).toBe('manual')
    expect(started.status?.attemptsUsed).toBe(0) // route D: nothing sent yet, no attempt consumed at start
    const copy = await service.copyText(runId)
    expect(copy).toContain('=== SCHEMA GUIDE ===')
    expect(copy).toContain('role=button[name="Export"]')
    expect(copy).toContain('Statements for February 2026')
    expect(copy).toContain('the button moved')

    // The pasted answer is the model's reply: attempt 1, proposal stored.
    const submitted = await service.submitAnswer(runId, answer(repairedDoc(doc, ['css=.export-btn-v2'])))
    expect(submitted.outcome).toMatchObject({ kind: 'proposal_stored', version: 2, scopeWidened: false })
    expect(submitted.status?.attemptsUsed).toBe(1)
    expect(submitted.status?.status).toBe('proposing')

    const record = await loadWorkflowRecord('wf_repair')
    // The gate said yes, but the stamp only lands on the APPLY click: the
    // proposal imports as plain `repair` provenance (an approved or
    // abandoned proposal must never count as self-applied — task 4.3).
    expect(record?.versions[2]?.provenance).toEqual({ source: 'repair' })
    expect(record?.activeVersion).toBe(1) // ...and the version is NOT active yet
    expect(submitted.status?.lastProposal?.selfApply).toEqual({ ok: true })
    expect(submitted.status?.lastProposal?.baselineVersion).toBe(1)
  })

  test('an invalid paste becomes the feedback copy text; the day budget is untouched by cancel', async () => {
    const { doc, runId } = await seedWaitingRun()
    const service = makeService()
    await service.startRepair({ runId, provider: 'manual' })
    const bad = await service.submitAnswer(runId, answer({ ...doc, version: 7 })) // wrong version
    expect(bad.outcome).toEqual({ kind: 'pending_paste' })
    const feedback = await service.copyText(runId)
    expect(feedback).toContain('must be exactly 2')
    await service.cancel(runId)
    expect(await service.copyText(runId)).toBeNull()
    expect(await service.state(runId)).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Route B (scripted provider)                                         */
/* ------------------------------------------------------------------ */

describe('route B — send, questions, invalid loop, limits', () => {
  beforeEach(async () => {
    await saveDraftingKey('anthropic', { apiKey: 'sk-ant-repair-test', model: 'claude-sonnet-5-5' })
  })

  test('a scripted valid answer stores the proposal in one attempt', async () => {
    const { doc, runId } = await seedWaitingRun()
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const service = makeService()
    const result = await service.startRepair({ runId, provider: 'anthropic' })
    expect(result.outcome).toMatchObject({ kind: 'proposal_stored', version: 2 })
    expect(result.status?.attemptsUsed).toBe(1)
    // The attempt is recorded on the SHARED per-workflow-per-day budget.
    expect(result.status?.attemptsRemaining).toEqual({ session: 2, day: 9 })
  })

  test('a questions-only reply opens the questions round; the answers relay as the next user turn', async () => {
    const { doc, runId } = await seedWaitingRun()
    scripted = new ScriptedDraftingProvider([
      questionsAnswer(['What does the button say now?']),
      answer(repairedDoc(doc, ['css=.export-btn-v2'])),
    ])
    const service = makeService()
    const first = await service.startRepair({ runId, provider: 'anthropic' })
    expect(first.outcome).toEqual({ kind: 'needs_answers', questions: ['What does the button say now?'], questionsTruncated: false })
    expect(first.status?.copyText).toBeNull() // route B sends itself

    const second = await service.submitAnswer(runId, 'It says Download now.')
    expect(second.outcome).toMatchObject({ kind: 'proposal_stored', version: 2 })
    // The relay turn carried the questions AND the user's answers.
    const secondSend = scripted.sentTurns[1]
    expect(secondSend?.at(-1)?.role).toBe('user')
    expect(secondSend?.at(-1)?.content).toContain('What does the button say now?')
    expect(secondSend?.at(-1)?.content).toContain('It says Download now.')
    expect(second.status?.attemptsUsed).toBe(2)
  })

  test('the hosted relay gets a UUID session id (never the run id), the same one on every turn', async () => {
    const { doc, runId } = await seedWaitingRun({ runId: 'run-mjx3k2-1' })
    scripted = new ScriptedDraftingProvider([
      questionsAnswer(['What does the button say now?']),
      answer(repairedDoc(doc, ['css=.export-btn-v2'])),
    ])
    const seen: string[] = []
    const service = makeService({
      createProvider: async (_provider, context) => {
        seen.push(context.sessionId)
        return scripted
      },
    })
    await service.startRepair({ runId, provider: 'hosted' })
    await service.submitAnswer(runId, 'It says Download now.')
    expect(seen).toHaveLength(2)
    expect(seen[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(seen[0]).not.toBe(runId)
    expect(seen[1]).toBe(seen[0])
  })

  test('an invalid answer auto-sends its feedback turn (each send an attempt)', async () => {
    const { doc, runId } = await seedWaitingRun()
    scripted = new ScriptedDraftingProvider([answer({ ...doc, version: 7 }), answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const service = makeService()
    const first = await service.startRepair({ runId, provider: 'anthropic' })
    expect(first.outcome).toMatchObject({ kind: 'proposal_stored', version: 2 })
    expect(first.status?.attemptsUsed).toBe(2)
    const lastUser = scripted.sentTurns[1]?.at(-1)
    expect(lastUser?.content).toContain('must be exactly 2')
  })

  test('the SESSION budget (3) ends the loop with limit_reached and the chronic counter counts it (no proposal)', async () => {
    const { runId } = await seedWaitingRun()
    await saveSchedule('wf_repair', { version: 1, enabledAt: ISO }) // something to pause at the threshold
    const invalid = answer({ steps: [] }) // steps: [] fails validation every round
    scripted = new ScriptedDraftingProvider([invalid, invalid, invalid, invalid, invalid, invalid])
    const alarmsStub = { create: () => ({}), clear: async () => true, get: async () => undefined }
    const service = makeService({
      pauseRepairExhausted: (workflowId) => pauseForRepairExhausted(workflowId, alarmsStub, new Date(NOW)),
    })
    const result = await service.startRepair({ runId, provider: 'anthropic' })
    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status?.attemptsUsed).toBe(3)
    expect(result.status?.status).toBe('limit_reached')
    // Task 3.4b: a limit with NO valid proposal is a failed repair...
    const record = await loadWorkflowRecord('wf_repair')
    expect(record?.repairFailures).toBe(1)
    expect(record?.changeLog.some((entry) => entry.kind === 'repair' && entry.detail?.includes('attempt limit'))).toBe(true)
    // ...and ONE failure does not pause (the pause fires only at 2).
    expect((await loadSchedules())['wf_repair']?.paused).toBeUndefined()
    // The SECOND one pauses (design decision 8: at 2). The shared day
    // budget (10) has room for the second session's three attempts.
    const runId2 = 'run-2'
    await addWaitingRun(waitingRun('wf_repair', runId2))
    const second = await service.startRepair({ runId: runId2, provider: 'anthropic' })
    expect(second.outcome).toEqual({ kind: 'limit_reached' })
    const schedule = (await loadSchedules())['wf_repair']
    expect(schedule?.paused).toBe(true)
    expect(schedule?.pausedReason).toBe('repair-exhausted')
    const notices = await loadDeviceNotices()
    expect(notices.some((notice) => notice.kind === 'repair-exhausted' && notice.workflowId === 'wf_repair')).toBe(true)
    expect(
      (await loadWorkflowRecord('wf_repair'))?.changeLog.filter((entry) => entry.kind === 'repair'),
    ).toHaveLength(3) // both increments logged + the pause entry naming it
    void runId
  })

  test('the SHARED day budget is spent with drafting: a full day refuses the repair before any session', async () => {
    const { runId } = await seedWaitingRun()
    for (let index = 0; index < 10; index++) await recordAttempt('wf_repair', NOW - index * 1000)
    const service = makeService()
    const result = await service.startRepair({ runId, provider: 'anthropic' })
    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status).toBeNull() // refused before a session was created
  })

  test('route B without a key is refused honestly', async () => {
    const { runId } = await seedWaitingRun()
    const service = makeService()
    const result = await service.startRepair({ runId, provider: 'google' })
    expect(result.outcome).toMatchObject({ kind: 'no_key', provider: 'google' })
  })
})

/* ------------------------------------------------------------------ */
/* The self-apply gate wiring                                          */
/* ------------------------------------------------------------------ */

describe('the self-apply gate (canSelfApply wiring)', () => {
  beforeEach(async () => {
    await saveDraftingKey('anthropic', { apiKey: 'sk-ant-repair-test', model: 'claude-sonnet-5-5' })
  })

  test('active cases replay against a STORED version and a passing replay self-applies', async () => {
    const { doc, runId } = await seedWaitingRun({ locators: ['css=.export-btn'] })
    await appendRunRecord({
      runId: 'run-past',
      workflowId: 'wf_repair',
      recordedAt: ISO,
      state: {
        ...waitingRun('wf_repair', 'run-past'),
        status: 'succeeded',
        failure: undefined,
        waiting: undefined,
        log: [{ stepId: 's2', type: 'click', status: 'passed', locatorMatched: 'css=.export-btn', matchedRole: 'button', matchedName: 'Export', startedAt: ISO, endedAt: ISO }],
      },
    })
    await saveTestCase({
      id: 'run-1:failed-run',
      workflowId: 'wf_repair',
      runId: 'run-1',
      version: 1,
      createdAt: ISO,
      dueTimeIso: null,
      origin: 'failed-run',
      problem: 'Run run-1 failed: the page changed.',
      inputs: {},
      outcome: { status: 'failed-and-notified' },
      expect: { mustSucceed: true },
      active: true,
    })
    let storedAtReplay = false
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const service = makeService({
      runCaseReplays: async (workflowId, version) => {
        storedAtReplay = (await loadWorkflowRecord(workflowId))?.versions[version]?.doc !== undefined
        return true
      },
    })
    const result = await service.startRepair({ runId, provider: 'anthropic' })
    expect(storedAtReplay).toBe(true)
    expect(result.status?.lastProposal?.selfApply).toEqual({ ok: true })
    expect((await loadWorkflowRecord('wf_repair'))?.versions[2]?.provenance).toEqual({ source: 'repair' })
  })

  test('the run history role/name substitutes when the doc has no role locator (design decision 4)', async () => {
    // The active doc's s2 carries NO role= locator; the last passed run's
    // step log records role/name — that pair is what the gate compares.
    const { doc, runId } = await seedWaitingRun({ locators: ['css=.export-btn'] })
    const past: RunState = {
      ...waitingRun('wf_repair', 'run-past'),
      status: 'succeeded',
      failure: undefined,
      waiting: undefined,
      log: [
        { stepId: 's2', type: 'click', status: 'passed', locatorMatched: 'css=.export-btn', matchedRole: 'button', matchedName: 'Export', startedAt: ISO, endedAt: ISO },
      ],
    }
    await appendRunRecord({ runId: 'run-past', workflowId: 'wf_repair', recordedAt: ISO, state: past })
    // The repaired doc's new locator resolves on the live stub to
    // role=button name="Export" — the SAME identity the log recorded (the
    // OLD locator has no role/name pair in it, so only the log can vouch).
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const withLog = makeService()
    const result = await withLog.startRepair({ runId, provider: 'anthropic' })
    expect(result.outcome).toMatchObject({ kind: 'proposal_stored', version: 2 })
    expect(result.status?.lastProposal?.selfApply).toEqual({ ok: true })
    // Provenance: the gate said yes → still a plain `repair` import; the
    // autoApplied stamp waits for the apply click (task 4.3 ordering).
    const record = await loadWorkflowRecord('wf_repair')
    expect(record?.versions[2]?.provenance).toEqual({ source: 'repair' })
  })

  test('without a recorded role/name anywhere the repair can never self-apply', async () => {
    const { doc, runId } = await seedWaitingRun({ locators: ['css=.export-btn'] })
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const noLog = makeService()
    const refused = await noLog.startRepair({ runId, provider: 'anthropic' })
    expect(refused.outcome).toMatchObject({ kind: 'proposal_stored' })
    expect(refused.status?.lastProposal?.selfApply).toMatchObject({ ok: false })
    expect((refused.status?.lastProposal?.selfApply as { ok: false; reason: string }).reason).toContain('old role and name are unknown')
    expect((await loadWorkflowRecord('wf_repair'))?.versions[2]?.provenance).toEqual({ source: 'repair' })
  })

  test('a live page that answers ambiguously or not at all refuses the self-apply', async () => {
    const { doc, runId } = await seedWaitingRun()
    const ambiguous = makeService({ liveSession: async () => liveSessionStub({ read: { matchCount: 2 } }) })
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const a = await ambiguous.startRepair({ runId, provider: 'anthropic' })
    expect(a.status?.lastProposal?.selfApply).toMatchObject({ ok: false })
    expect((a.status?.lastProposal?.selfApply as { ok: false; reason: string }).reason).toContain('2 elements')

    const runId2 = 'run-2'
    await addWaitingRun(waitingRun('wf_repair', runId2))
    const missing = makeService({ liveSession: async () => liveSessionStub({ read: { matched: false, matchedRole: undefined, matchedName: undefined } }) })
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const b = await missing.startRepair({ runId: runId2, provider: 'anthropic' })
    expect(b.status?.lastProposal?.selfApply).toMatchObject({ ok: false })
    expect((b.status?.lastProposal?.selfApply as { ok: false; reason: string }).reason).toContain('does not match any element')

    // A failing expect dry-check refuses too.
    const runId3 = 'run-3'
    await addWaitingRun(waitingRun('wf_repair', runId3))
    const failing = makeService({ liveSession: async () => liveSessionStub({ waitMet: false }) })
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const c = await failing.startRepair({ runId: runId3, provider: 'anthropic' })
    expect(c.status?.lastProposal?.selfApply).toMatchObject({ ok: false })
    expect((c.status?.lastProposal?.selfApply as { ok: false; reason: string }).reason).toContain('expect failed')

    // A GONE tab refuses honestly (the service cannot check the live page).
    const runId4 = 'run-4'
    await addWaitingRun(waitingRun('wf_repair', runId4))
    const tabGone = makeService({ liveSession: async () => null })
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const d = await tabGone.startRepair({ runId: runId4, provider: 'anthropic' })
    expect(d.status?.lastProposal?.selfApply).toMatchObject({ ok: false })
    expect((d.status?.lastProposal?.selfApply as { ok: false; reason: string }).reason).toContain('automation tab is gone')
  })

  test('a scope-widened answer is flagged in its change note and never self-applies', async () => {
    const { doc, runId } = await seedWaitingRun()
    const widened = {
      ...repairedDoc(doc, ['css=.export-btn-v2']),
      permissions: { domains: [PORTAL, 'other.provider.example'], writes: false },
    }
    const validation = validateWorkflow(widened)
    expect(validation.ok).toBe(true)
    scripted = new ScriptedDraftingProvider([answer(widened)])
    const service = makeService()
    const result = await service.startRepair({ runId, provider: 'anthropic' })
    expect(result.outcome).toMatchObject({ kind: 'proposal_stored', scopeWidened: true })
    expect(result.status?.lastProposal?.selfApply.ok).toBe(false)
    const stored = (await loadWorkflowRecord('wf_repair'))?.versions[2]?.doc as WorkflowDocument
    expect(stored.changeNote).toContain('Scope widened by the repair')
    expect(stored.changeNote?.length).toBeLessThanOrEqual(500)
    // The model's own note is kept.
    expect(stored.changeNote).toContain('The Export button moved into a new container class.')
    expect((await loadWorkflowRecord('wf_repair'))?.versions[2]?.provenance).toEqual({ source: 'repair' })
  })

  test('active test cases are replayed through the seam; a failing case forces a draft', async () => {
    const { doc, runId } = await seedWaitingRun()
    // One ACTIVE case: the gate replays it against the new version.
    await saveTestCase({
      id: 'run-1:failed-run',
      workflowId: 'wf_repair',
      runId: 'run-1',
      version: 1,
      createdAt: ISO,
      dueTimeIso: null,
      origin: 'failed-run',
      problem: 'Run run-1 failed: the page changed.',
      inputs: {},
      outcome: { status: 'failed-and-notified' },
      expect: { mustSucceed: true },
      active: true,
    })
    const replays: Array<[string, number]> = []
    const service = makeService({
      runCaseReplays: async (workflowId, version) => {
        replays.push([workflowId, version])
        // The gate's queue entries read the workflow STORE: the version must
        // already be there (a missing doc is rejected pre-start).
        expect((await loadWorkflowRecord(workflowId))?.versions[version]?.doc).toBeDefined()
        return false
      },
    })
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const result = await service.startRepair({ runId, provider: 'anthropic' })
    expect(replays).toEqual([['wf_repair', 2]])
    expect(result.status?.lastProposal?.selfApply).toMatchObject({ ok: false, reason: 'a saved test case failed on replay' })
    expect((await loadWorkflowRecord('wf_repair'))?.versions[2]?.provenance).toEqual({ source: 'repair' })

    // Imported exactly once (provenance write-once, not re-imported).
    expect(Object.keys((await loadWorkflowRecord('wf_repair'))?.versions ?? {}).sort()).toEqual(['1', '2'])

    // Without the seam at all, active cases refuse the self-apply honestly.
    const runId2 = 'run-2'
    await addWaitingRun(waitingRun('wf_repair', runId2))
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const noSeam = makeService()
    const refused = await noSeam.startRepair({ runId: runId2, provider: 'anthropic' })
    expect(refused.status?.lastProposal?.selfApply).toMatchObject({ ok: false })
    expect((refused.status?.lastProposal?.selfApply as { ok: false; reason: string }).reason).toContain('replay seam is unavailable')

    // With no ACTIVE cases the replay seam is never consulted.
    const runId3 = 'run-3'
    await addWaitingRun(waitingRun('wf_repair', runId3))
    await retireTestCase('wf_repair', 'run-1:failed-run', 'the case passed on the real page')
    scripted = new ScriptedDraftingProvider([answer(repairedDoc(doc, ['css=.export-btn-v2']))])
    const noCases = makeService({
      runCaseReplays: async () => {
        throw new Error('the replay seam must not be consulted without active cases')
      },
    })
    const passing = await noCases.startRepair({ runId: runId3, provider: 'anthropic' })
    expect(passing.status?.lastProposal?.selfApply).toEqual({ ok: true })
  })
})

/* ------------------------------------------------------------------ */
/* Accept: self-apply + the approval hook                              */
/* ------------------------------------------------------------------ */

describe('applyProposal (task 3.2 — self-apply, demotion, notice, restart)', () => {
  test('a gate-passing proposal applies itself: version active, autonomy demoted, logged, noticed, restarted', async () => {
    const { doc, runId } = await seedWaitingRun()
    // The stored proposal carries NO change note (the model sent none) —
    // the self-apply generates one.
    const stored = workflowDocumentSchema.parse(repairedDoc(doc, ['css=.export-btn-v2']))
    delete (stored as { changeNote?: string }).changeNote
    await importWorkflow(stored, { source: 'repair' })
    const restarts: string[] = []
    let session: RepairSessionState | undefined = {
      runId,
      workflowId: 'wf_repair',
      stepId: 's2',
      kind: 'not-found' as const,
      provider: 'manual' as const,
      turns: [{ role: 'user', content: 'x' }],
      startedAt: ISO,
      sessionAttempts: 1,
      status: 'proposing' as const,
      pendingTurn: null,
      lastProposal: {
        version: 2,
        doc: stored,
        baselineVersion: 1,
        scopeWidened: false,
        selfApply: { ok: true } as const,
      },
    }
    const service = createRepairService({
      now: () => NOW,
      liveSession: async () => liveSessionStub(),
      sessions: {
        // The proposal session, held in a local (the shim keeps mutations).
        async create() {},
        async get() {
          return session
        },
        async update(_runId, mutate) {
          const outcome = await mutate(session)
          session = outcome.next ?? undefined
          return outcome.result
        },
        async cancel() {
          session = undefined
        },
      },
      restart: async (id) => {
        restarts.push(id)
        return { ok: true, runId: 'run-restarted' }
      },
    })
    const applied = await service.applyProposal(runId)
    expect(applied).toEqual({ ok: true, version: 2, restartedRunId: 'run-restarted' })
    expect(restarts).toEqual([runId])

    const record = await loadWorkflowRecord('wf_repair')
    expect(record?.activeVersion).toBe(2)
    // The stamp landed at the APPLY click (task 4.3): the version actually
    // applied itself — not at proposal time, where an approval or an
    // abandoned draft would count wrongly in the self-applied split.
    expect(record?.versions[2]?.provenance).toEqual({ source: 'repair', autoApplied: true })
    // The change note is generated when the doc had none, logged as `repair`.
    expect(record?.versions[2]?.doc.changeNote).toContain('applied automatically')
    expect(record?.changeLog.some((entry) => entry.kind === 'repair' && entry.version === 2)).toBe(true)
    // Autonomy demoted ONE rung with the distinct reason.
    const autonomy = await loadAutonomyState('wf_repair')
    expect(autonomy.level).toBe(0) // the default 2 demoted once
    expect(autonomy.reason).toBe('repair-self-applied')
    // The device notice names the healing.
    const notices = await loadDeviceNotices()
    expect(notices.some((notice) => notice.kind === 'repair-applied' && notice.text.includes('healed itself') && notice.text.includes('version 2'))).toBe(true)
    // The chronic detector's reference is recorded.
    expect(driver.dump()['repairFixed']).toMatchObject({ wf_repair: { stepId: 's2', version: 2 } })
    expect((await service.state(runId))?.status).toBe('complete')
  })

  test('a gate-refused proposal refuses to self-apply (approve it instead)', async () => {
    const { doc, runId } = await seedWaitingRun()
    await importWorkflow({ ...repairedDoc(doc, ['css=.export-btn-v2']) } as WorkflowDocument, { source: 'repair' })
    const refusingSession: RepairSessionState = {
      runId,
      workflowId: 'wf_repair',
      stepId: 's2',
      kind: 'not-found',
      provider: 'manual',
      turns: [],
      startedAt: ISO,
      sessionAttempts: 1,
      status: 'proposing',
      pendingTurn: null,
      lastProposal: {
        version: 2,
        doc: workflowDocumentSchema.parse(repairedDoc(doc, ['css=.export-btn-v2'])),
        baselineVersion: 1,
        scopeWidened: false,
        selfApply: { ok: false, reason: 'the old role and name are unknown' },
      },
    }
    const service = createRepairService({
      now: () => NOW,
      sessions: {
        async create() {},
        async get() {
          return refusingSession
        },
        async update(_runId, mutate) {
          return (await mutate(refusingSession)).result
        },
        async cancel() {},
      },
      restart: async () => ({ ok: true, runId: 'x' }),
    })
    const applied = await service.applyProposal(runId)
    expect(applied.ok).toBe(false)
    expect((applied as { error: string }).error).toContain('cannot apply itself')
    expect((await loadWorkflowRecord('wf_repair'))?.activeVersion).toBe(1)
  })
})

describe('notifyVersionApproved (the approval hook)', () => {
  test('approving a repair-provenance version while its run waits restarts the occurrence', async () => {
    const { doc, runId } = await seedWaitingRun()
    const v2 = workflowDocumentSchema.parse(repairedDoc(doc, ['css=.export-btn-v2']))
    await importWorkflow(v2, { source: 'repair' })
    await recordApproval('wf_repair', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    const restarts: string[] = []
    const service = makeService({ restart: async (id) => (restarts.push(id), { ok: true, runId: 'run-new' }) })
    expect(await service.notifyVersionApproved('wf_repair', 2)).toBe(true)
    expect(restarts).toEqual([runId])
    expect(driver.dump()['repairFixed']).toMatchObject({ wf_repair: { stepId: 's2', version: 2 } })
  })

  test('a non-repair version (or nothing waiting) is a no-op', async () => {
    const { doc } = await seedWaitingRun()
    const v2 = workflowDocumentSchema.parse(repairedDoc(doc, ['css=.export-btn-v2']))
    await importWorkflow(v2, { source: 'ai', route: 'own-key' })
    const restarts: string[] = []
    const service = makeService({ restart: async (id) => (restarts.push(id), { ok: true, runId: 'run-new' }) })
    expect(await service.notifyVersionApproved('wf_repair', 2)).toBe(false)
    expect(restarts).toEqual([])
    expect(await service.notifyVersionApproved('wf_other', 2)).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* Hand-over (task 3.3)                                                */
/* ------------------------------------------------------------------ */

describe('the hand-over capture', () => {
  function handoverSeeds() {
    const seams = {
      tabForRun: async () => 42 as number | null,
      raiseWindow: async () => true,
      focusTab: async () => {},
      injectCapture: async () => {},
      stopCapture: async () => {},
    }
    return seams
  }

  test('a role+name capture becomes a DRAFT (role locator first, pos dropped, never self-applied)', async () => {
    const { runId } = await seedWaitingRun()
    const service = makeService({ handover: { ...handoverSeeds() } })
    await service.startRepair({ runId, provider: 'manual' })
    const armed = service.startHandover(runId)
    await vi.waitFor(() => expect(service.handoverArmed()).toBe(true))
    const delivered = service.handleRecorderFrame(
      {
        type: 'recorder-capture',
        action: {
          kind: 'click',
          url: STATEMENTS,
          mainFrame: true,
          locators: [
            { locator: 'css=#export-42', matches: 1 },
            { locator: 'pos=120,30', matches: 1 },
          ],
          a11y: { role: 'button', name: 'Export', nearbyText: ['Export the statement'] },
          sensitive: false,
          dataSent: false,
          at: ISO,
        },
      },
      { tab: { id: 42 } },
    )
    expect(delivered).toBe(true)
    const outcome = await armed
    expect(outcome).toMatchObject({ kind: 'draft_stored', version: 2 })
    const record = await loadWorkflowRecord('wf_repair')
    const step = record?.versions[2]?.doc.steps.find((candidate) => candidate.id === 's2') as { target: { locators: string[] } }
    expect(step.target.locators[0]).toBe('role=button[name="Export"]')
    expect(step.target.locators).toContain('css=#export-42')
    expect(step.target.locators.some((locator) => locator.startsWith('pos='))).toBe(false)
    expect(record?.versions[2]?.doc.changeNote).toContain('re-recorded on the page')
    expect(record?.versions[2]?.provenance).toEqual({ source: 'repair' })
    expect(record?.activeVersion).toBe(1) // a draft — the approval screen activates it
    expect((await service.state(runId))?.status).toBe('proposing')
    expect((await service.state(runId))?.lastProposal?.selfApply).toEqual({
      ok: false,
      reason: 'the user did this step by hand — a hand-over is always a draft for approval',
    })
  })

  test('a capture without role/name returns masked evidence for the notes', async () => {
    const { runId } = await seedWaitingRun()
    // A recorded value the mapping store knows is masked to its placeholder.
    await driver.set('recorderMappings', { wf_repair: { v1: { value: 'SECRET-NEARBY', type: 'text' } } })
    const service = makeService({ handover: { ...handoverSeeds() } })
    await service.startRepair({ runId, provider: 'manual' })
    const armed = service.startHandover(runId)
    await vi.waitFor(() => expect(service.handoverArmed()).toBe(true))
    service.handleRecorderFrame(
      {
        type: 'recorder-capture',
        action: {
          kind: 'click',
          url: STATEMENTS,
          mainFrame: true,
          locators: [{ locator: 'css=div.row', matches: 3 }],
          a11y: { nearbyText: ['SECRET-NEARBY row'] },
          sensitive: false,
          dataSent: false,
          at: ISO,
        },
      },
      { tab: { id: 42 } },
    )
    const outcome = await armed
    expect(outcome).toMatchObject({ kind: 'evidence' })
    expect((outcome as { evidence: string }).evidence).toContain('css=div.row (matches 3)')
    expect((outcome as { evidence: string }).evidence).toContain('{{v1}} row')
    expect((outcome as { evidence: string }).evidence).not.toContain('SECRET-NEARBY')
    expect((await service.state(runId))?.status).toBe('active') // the session stays open
  })

  test('a sensitive-field capture is dropped whole; cancel and timeout disarm', async () => {
    const { runId } = await seedWaitingRun()
    const stoppedTabs: number[] = []
    const service = makeService({
      handover: {
        ...handoverSeeds(),
        stopCapture: async (tabId) => {
          stoppedTabs.push(tabId)
        },
        timeoutMs: 300,
      },
    })
    await service.startRepair({ runId, provider: 'manual' })

    const sensitive = service.startHandover(runId)
    await vi.waitFor(() => expect(service.handoverArmed()).toBe(true), { interval: 5 })
    service.handleRecorderFrame(
      {
        type: 'recorder-capture',
        action: { kind: 'type', url: STATEMENTS, mainFrame: true, locators: [{ locator: 'css=#pw', matches: 1 }], sensitive: true, dataSent: false, at: ISO },
      },
      { tab: { id: 42 } },
    )
    expect(await sensitive).toMatchObject({ kind: 'sensitive' })
    expect(stoppedTabs).toEqual([42])

    // Cancel: the armed capture resolves cancelled and stops the controller.
    const cancelled = service.startHandover(runId)
    await vi.waitFor(() => expect(service.handoverArmed()).toBe(true), { interval: 5 })
    await service.cancelHandover(runId)
    expect(await cancelled).toMatchObject({ kind: 'cancelled' })

    // Timeout: the fixed window disarms (tests shrink it to 300ms).
    const timedOut = service.startHandover(runId)
    expect(await timedOut).toMatchObject({ kind: 'timeout' })
    // Every stop targeted the run's tab (the cancel path stops twice — the
    // cancel's own stop and the settle's; both are caught no-ops page-side).
    expect(new Set(stoppedTabs)).toEqual(new Set([42]))
  })

  test('a hand-over without a session (or with a dead tab) is refused honestly', async () => {
    const { runId } = await seedWaitingRun()
    const service = makeService({ handover: { ...handoverSeeds(), tabForRun: async () => null } })
    expect(await service.startHandover(runId)).toMatchObject({ kind: 'no_session' })
    await service.startRepair({ runId, provider: 'manual' })
    expect(await service.startHandover(runId)).toMatchObject({ kind: 'no_tab' })
  })
})
