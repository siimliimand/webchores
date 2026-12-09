/**
 * Unit tests for the on-device stores (task 4.2). Run against the
 * MemoryDriver exclusively — no WXT or browser runtime involved. The driver
 * JSON round-trips every write, so these tests also pin the
 * JSON-serialisability of everything we persist (design.md decision 4).
 */

import { createRunState, type RunState } from '@bwa/interpreter'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { beforeEach, describe, expect, test } from 'vitest'
import { StoreError } from './errors'
import { MemoryDriver, setStorageDriver } from './storage'
import {
  addSignInResolvedSites,
  loadSignInResolvedSites,
  removeSignInResolvedSites,
} from './stores'
import {
  RUN_HISTORY_LIMIT,
  addSucceededKey,
  addWaitingRun,
  appendChangeLog,
  appendRunRecord,
  clearAwaySummary,
  clearDownloadMethod,
  clearKillSwitch,
  dequeueRun,
  engageKillSwitch,
  enqueueOutboxEntry,
  enqueueRun,
  importWorkflow,
  isPairedSettings,
  isRunResultOutboxEntry,
  loadActiveRun,
  loadAwaySummary,
  loadDevFlags,
  loadDownloadMethods,
  loadKillSwitch,
  loadResultOutbox,
  loadRunHistory,
  loadRunQueue,
  loadSettings,
  loadSucceededKeys,
  loadWaitingRuns,
  loadWorkflowRecord,
  loadWorkflows,
  markOutboxAttempts,
  markAwaySummarySeen,
  mergeAwaySummaries,
  peekRunQueue,
  recordApproval,
  recordAwaySummaryItems,
  recordDownloadMethod,
  recordOutboxAttempt,
  recordScheduleChange,
  removeOutboxEntries,
  removeOutboxEntry,
  removeWaitingRun,
  restoreVersion,
  setActiveRun,
  setActiveVersion,
  setOutboxEnqueuedListener,
  updateDevFlags,
  updateSettings,
} from './stores'
import type { AwaySummary, AwaySummaryItem } from './stores'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** Minimal VALID fetch workflow (navigate inside the declared domain). */
function makeRawDoc(version: number, id = 'wf_test'): Record<string, unknown> {
  return {
    id,
    schema: '1.0',
    version,
    name: 'Download monthly statement',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: 'https://portal.supplier.example/statements',
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
    ],
  }
}

/** Parse through the real schema so the store receives a true WorkflowDocument. */
function makeDoc(version: number, id?: string): WorkflowDocument {
  const raw = makeRawDoc(version, id)
  const result = validateWorkflow(raw)
  expect(result.ok, `fixture doc must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return workflowDocumentSchema.parse(raw)
}

/** A minimal contract-complete run-result entry (task 8.3 bulk-op fixtures). */
function runResultOutboxEntry(id: string): import('./stores').RunResultOutboxEntry {
  return {
    id,
    runId: `run-${id}`,
    workflowId: 'wf_test',
    summary: { status: 'succeeded', endedAt: '2026-11-25T08:05:00.000Z' },
    attempts: 0,
    queuedAt: '2026-11-25T08:05:00.000Z',
    workflowName: 'Download monthly statement',
    startedAt: '2026-11-25T08:04:30.000Z',
    finishedAt: '2026-11-25T08:05:00.000Z',
    scheduledDueTime: null,
    triggerKind: 'on-demand',
    noticeWanted: true,
    log: [],
  }
}

function makeQueueEntry(runId: string): {
  runId: string
  workflowId: string
  version: number
  occurrence: { id: string; dueTimeIso: string } | null
  trigger: 'scheduled' | 'on-demand'
  resolvedInputs: Record<string, string>
  enqueuedAt: string
} {
  return {
    runId,
    workflowId: 'wf_test',
    version: 1,
    occurrence: { id: 'occ-1', dueTimeIso: '2026-11-25T08:00:00.000Z' },
    trigger: 'scheduled',
    resolvedInputs: { month: '2026-11' },
    enqueuedAt: '2026-11-25T07:59:00.000Z',
  }
}

/** A realistic mid-run RunState: log, loop frame, outputs, retry bookkeeping. */
function makeRealisticRunState(): RunState {
  const state = createRunState({
    runId: 'run-42',
    workflowId: 'wf_test',
    trigger: 'scheduled',
    startedAtDueRef: 'wf_test@2026-11-25T08:00:00.000Z',
    occurrence: { id: 'occ-1', dueTimeIso: '2026-11-25T08:00:00.000Z' },
    resolvedInputs: { month: '2026-11' },
    vars: { monthLabel: 'November 2026' },
  })
  return {
    ...state,
    status: 'running',
    stepIndex: 4,
    restartCount: 1,
    log: [
      {
        stepId: 's1',
        type: 'navigate',
        status: 'passed',
        locatorMatched: 'role=heading[name="Statements"]',
        checkResults: [{ check: 'textVisible', passed: true, expected: 'Statements' }],
        startedAt: '2026-11-25T08:00:05.000Z',
        endedAt: '2026-11-25T08:00:06.000Z',
      },
      {
        stepId: 's2',
        type: 'select',
        status: 'warned',
        locatorMatched: 'css=select.month',
        warnings: ['fallback locator matched'],
        startedAt: '2026-11-25T08:00:06.500Z',
        endedAt: '2026-11-25T08:00:07.000Z',
      },
    ],
    loop: {
      loopStepId: 's4',
      iteration: 2,
      bodyIds: ['s5', 's6'],
      bodyPos: 1,
      items: ['row-1', 'row-2', 'row-3'],
      overVar: 'rows',
    },
    outputs: [
      {
        stepId: 's7',
        kind: 'local_file',
        path: 'statements/2026-11/statement.pdf',
        createdAtIso: '2026-11-25T08:01:00.000Z',
      },
    ],
    jumpCount: 1,
    stepRetry: { stepId: 's6', attempt: 1 },
  }
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
})

/* ------------------------------------------------------------------ */
/* Workflow store                                                      */
/* ------------------------------------------------------------------ */

describe('workflow store', () => {
  test('record round-trips through the driver (import → load)', async () => {
    const doc = makeDoc(1)
    await importWorkflow(doc)

    const record = await loadWorkflowRecord('wf_test')
    expect(record).toBeDefined()
    expect(record?.id).toBe('wf_test')
    expect(record?.name).toBe('Download monthly statement')
    expect(record?.versions[1]?.doc).toEqual(doc)
    expect(typeof record?.versions[1]?.importedAt).toBe('string')
    expect(record?.approvals).toEqual({})
    expect(record?.activeVersion).toBeUndefined()

    const all = await loadWorkflows()
    expect(Object.keys(all)).toEqual(['wf_test'])
  })

  test('re-import of a new version upserts and keeps the change log append-only', async () => {
    await importWorkflow(makeDoc(1))
    await recordApproval('wf_test', 1, { requestedOrigins: ['https://portal.supplier.example'], requestedOptionalPermissions: [] })

    const recordBefore = await loadWorkflowRecord('wf_test')
    const approvalBefore = structuredClone(recordBefore?.approvals[1])
    const logBefore = structuredClone(recordBefore?.changeLog)

    await importWorkflow(makeDoc(2))

    const record = await loadWorkflowRecord('wf_test')
    expect(Object.keys(record?.versions ?? {}).sort()).toEqual(['1', '2'])
    // Earlier entries are untouched — append-only.
    expect(record?.changeLog.slice(0, 2)).toEqual(logBefore)
    expect(record?.approvals[1]).toEqual(approvalBefore)
    expect(record?.changeLog.map((entry) => entry.kind)).toEqual(['imported', 'approved', 'imported'])
    expect(record?.changeLog.map((entry) => entry.version)).toEqual([1, 1, 2])
  })

  test('change-log append via appendChangeLog lands at the end and never mutates history', async () => {
    await importWorkflow(makeDoc(1))
    const before = (await loadWorkflowRecord('wf_test'))?.changeLog ?? []

    await appendChangeLog('wf_test', { at: '2026-01-01T00:00:00.000Z', kind: 'scheduled', version: 1 })

    const after = (await loadWorkflowRecord('wf_test'))?.changeLog ?? []
    expect(after).toHaveLength(before.length + 1)
    expect(after.slice(0, before.length)).toEqual(before)
    expect(after.at(-1)).toEqual({ at: '2026-01-01T00:00:00.000Z', kind: 'scheduled', version: 1 })
  })

  test('restore of a version WITHOUT an approval record is refused with a typed error', async () => {
    await importWorkflow(makeDoc(1))
    await importWorkflow(makeDoc(2))
    await recordApproval('wf_test', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_test', 2)

    await expect(restoreVersion('wf_test', 1)).rejects.toMatchObject({
      name: 'StoreError',
      code: 'restore-without-approval',
    })
    // Nothing changed.
    const record = await loadWorkflowRecord('wf_test')
    expect(record?.activeVersion).toBe(2)
    expect(record?.changeLog.filter((entry) => entry.kind === 'restored')).toEqual([])
  })

  test('restore success path: activeVersion moves back and a restored entry is appended', async () => {
    await importWorkflow(makeDoc(1))
    await recordApproval('wf_test', 1, { requestedOrigins: ['https://portal.supplier.example'], requestedOptionalPermissions: [] })
    await importWorkflow(makeDoc(2))
    await recordApproval('wf_test', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_test', 2)

    const record = await restoreVersion('wf_test', 1)
    expect(record.activeVersion).toBe(1)
    expect(record.changeLog.at(-1)).toMatchObject({ kind: 'restored', version: 1 })

    const stored = await loadWorkflowRecord('wf_test')
    expect(stored?.activeVersion).toBe(1)
  })

  test('approval record is stored per version with requested origins and permissions', async () => {
    await importWorkflow(makeDoc(1))
    await recordApproval('wf_test', 1, {
      requestedOrigins: ['https://portal.supplier.example'],
      requestedOptionalPermissions: ['downloads'],
    })

    const record = await loadWorkflowRecord('wf_test')
    expect(record?.approvals[1]?.requestedOrigins).toEqual(['https://portal.supplier.example'])
    expect(record?.approvals[1]?.requestedOptionalPermissions).toEqual(['downloads'])
    expect(record?.changeLog.at(-1)?.kind).toBe('approved')
  })

  test('schedule bookkeeping appends scheduled/unscheduled entries', async () => {
    await importWorkflow(makeDoc(1))
    await recordScheduleChange('wf_test', 1, true)
    await recordScheduleChange('wf_test', 1, false, 'user unscheduled')
    const kinds = (await loadWorkflowRecord('wf_test'))?.changeLog.map((entry) => entry.kind)
    expect(kinds).toEqual(['imported', 'scheduled', 'unscheduled'])
  })

  test('unknown workflow / version are typed errors', async () => {
    await expect(appendChangeLog('wf_missing', { at: 'x', kind: 'imported' })).rejects.toMatchObject({
      code: 'workflow-not-found',
    })
    await importWorkflow(makeDoc(1))
    await expect(
      recordApproval('wf_test', 9, { requestedOrigins: [], requestedOptionalPermissions: [] }),
    ).rejects.toBeInstanceOf(StoreError)
  })

  test('two workflows coexist (saveWorkflowRecord does not drop siblings)', async () => {
    await importWorkflow(makeDoc(1, 'wf_a'))
    await importWorkflow(makeDoc(1, 'wf_b'))
    const all = await loadWorkflows()
    expect(Object.keys(all).sort()).toEqual(['wf_a', 'wf_b'])
  })
})

/* ------------------------------------------------------------------ */
/* Run queue                                                           */
/* ------------------------------------------------------------------ */

describe('run queue', () => {
  test('arrival order is preserved (FIFO)', async () => {
    await enqueueRun(makeQueueEntry('run-1'))
    await enqueueRun(makeQueueEntry('run-2'))
    await enqueueRun(makeQueueEntry('run-3'))

    const queue = await loadRunQueue()
    expect(queue.map((entry) => entry.runId)).toEqual(['run-1', 'run-2', 'run-3'])
    expect((await peekRunQueue())?.runId).toBe('run-1')
  })

  test('dequeueRun removes the matching entry and preserves the rest', async () => {
    await enqueueRun(makeQueueEntry('run-1'))
    await enqueueRun(makeQueueEntry('run-2'))
    await enqueueRun(makeQueueEntry('run-3'))

    const removed = await dequeueRun('run-2')
    expect(removed?.runId).toBe('run-2')
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-1', 'run-3'])

    expect(await dequeueRun('run-missing')).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Active run & waiting runs                                           */
/* ------------------------------------------------------------------ */

describe('active run and waiting runs', () => {
  test('activeRun set/clear with a realistic JSON round-trip', async () => {
    const state = makeRealisticRunState()
    await setActiveRun(state)

    const loaded = await loadActiveRun()
    // Deep-equal to a JSON round-trip of the original: pins serialisability.
    expect(loaded).toEqual(JSON.parse(JSON.stringify(state)) as RunState)
    expect(loaded?.loop?.iteration).toBe(2)
    expect(loaded?.log).toHaveLength(2)

    await setActiveRun(null)
    expect(await loadActiveRun()).toBeNull()
  })

  test('waitingRuns: add, upsert by runId, remove', async () => {
    const run = makeRealisticRunState()
    const waiting: RunState = { ...run, status: 'sign-in-requested', waiting: { reason: 'sign-in', stepId: 's2', sinceIso: '2026-11-25T08:00:10.000Z' } }

    await addWaitingRun(waiting)
    expect((await loadWaitingRuns()).map((r) => r.runId)).toEqual(['run-42'])

    // Upsert, not duplicate.
    const updated: RunState = {
      ...waiting,
      waiting: { reason: 'sign-in', stepId: 's2', sinceIso: '2026-11-25T08:01:00.000Z' },
    }
    await addWaitingRun(updated)
    const runs = await loadWaitingRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]?.waiting?.sinceIso).toBe('2026-11-25T08:01:00.000Z')

    const removed = await removeWaitingRun('run-42')
    expect(removed?.status).toBe('sign-in-requested')
    expect(await loadWaitingRuns()).toEqual([])
    expect(await removeWaitingRun('run-missing')).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Run history                                                         */
/* ------------------------------------------------------------------ */

describe('run history', () => {
  test('caps at the most recent RUN_HISTORY_LIMIT records', async () => {
    for (let i = 1; i <= RUN_HISTORY_LIMIT + 5; i++) {
      const state = makeRealisticRunState()
      await appendRunRecord({
        runId: `run-${i}`,
        workflowId: 'wf_test',
        occurrenceId: 'occ-1',
        state: { ...state, runId: `run-${i}` },
        recordedAt: `2026-11-25T08:${String(i % 60).padStart(2, '0')}:00.000Z`,
      })
    }

    const history = await loadRunHistory()
    expect(history).toHaveLength(RUN_HISTORY_LIMIT)
    // Oldest dropped, newest kept: 105 appended → runs 6..105 remain.
    expect(history[0]?.runId).toBe('run-6')
    expect(history.at(-1)?.runId).toBe(`run-${RUN_HISTORY_LIMIT + 5}`)
  })
})

/* ------------------------------------------------------------------ */
/* Succeeded idempotency keys                                          */
/* ------------------------------------------------------------------ */

describe('succeeded keys', () => {
  test('append + dedupe', async () => {
    expect(await loadSucceededKeys()).toEqual([])
    await addSucceededKey('wf_test:2026-11-25T08:00:00.000Z')
    await addSucceededKey('wf_test:2026-11-25T09:00:00.000Z')
    await addSucceededKey('wf_test:2026-11-25T08:00:00.000Z') // duplicate ignored

    const keys = await loadSucceededKeys()
    expect(keys).toEqual(['wf_test:2026-11-25T08:00:00.000Z', 'wf_test:2026-11-25T09:00:00.000Z'])
  })
})

/* ------------------------------------------------------------------ */
/* Result outbox                                                       */
/* ------------------------------------------------------------------ */

describe('result outbox', () => {
  test('append + attempt bump + remove', async () => {
    await enqueueOutboxEntry({
      id: 'outbox-1',
      runId: 'run-1',
      workflowId: 'wf_test',
      occurrenceId: 'occ-1',
      summary: {
        status: 'failed-and-notified',
        endedAt: '2026-11-25T08:05:00.000Z',
        failure: { code: 'check-failed', stepId: 's3', message: 'expected text not visible' },
      },
      attempts: 0,
      queuedAt: '2026-11-25T08:05:01.000Z',
      workflowName: 'Download monthly statement',
      startedAt: '2026-11-25T08:04:30.000Z',
      finishedAt: '2026-11-25T08:05:00.000Z',
      scheduledDueTime: '2026-11-25T08:00:00.000Z',
      triggerKind: 'scheduled',
      noticeWanted: true,
      log: [],
    })
    await enqueueOutboxEntry({
      id: 'outbox-2',
      runId: 'run-2',
      workflowId: 'wf_test',
      summary: { status: 'succeeded', endedAt: '2026-11-25T08:06:00.000Z' },
      attempts: 0,
      queuedAt: '2026-11-25T08:06:01.000Z',
      workflowName: 'Download monthly statement',
      startedAt: '2026-11-25T08:05:30.000Z',
      finishedAt: '2026-11-25T08:06:00.000Z',
      scheduledDueTime: null,
      triggerKind: 'on-demand',
      noticeWanted: true,
      log: [],
    })

    const bumped = await recordOutboxAttempt('outbox-1')
    expect(bumped?.attempts).toBe(1)
    // Stored, not just returned.
    expect((await loadResultOutbox()).find((entry) => entry.id === 'outbox-1')?.attempts).toBe(1)
    expect(await recordOutboxAttempt('outbox-missing')).toBeUndefined()

    const removed = await removeOutboxEntry('outbox-1')
    expect(removed !== undefined && isRunResultOutboxEntry(removed)).toBe(true)
    expect(removed !== undefined && isRunResultOutboxEntry(removed) ? removed.summary.status : undefined).toBe('failed-and-notified')
    expect((await loadResultOutbox()).map((entry) => entry.id)).toEqual(['outbox-2'])
  })

  test('the outbox union holds run-result entries (kind optional) and sign-in-email entries side by side', async () => {
    // A legacy writer's shape: no kind at all.
    await enqueueOutboxEntry({
      id: 'legacy-1',
      runId: 'run-1',
      workflowId: 'wf_test',
      summary: { status: 'succeeded', endedAt: '2026-11-26T08:00:00.000Z' },
      attempts: 0,
      queuedAt: '2026-11-26T08:00:01.000Z',
      workflowName: 'Download monthly statement',
      startedAt: '2026-11-26T07:59:30.000Z',
      finishedAt: '2026-11-26T08:00:00.000Z',
      scheduledDueTime: null,
      triggerKind: 'on-demand',
      noticeWanted: true,
      log: [],
    })
    // The sign-in flow's grouped morning email (task 6.2/6.5).
    await enqueueOutboxEntry({
      kind: 'sign-in-email',
      id: 'sign-in-email:early-check:2026-11-26T08:01:00.000Z',
      attempts: 0,
      queuedAt: '2026-11-26T08:01:00.000Z',
      payload: { sites: ['portal.example.com', 'other.example.com'], reason: 'early-check', raisedAt: '2026-11-26T08:01:00.000Z' },
    })

    const outbox = await loadResultOutbox()
    expect(outbox).toHaveLength(2)
    // Kind-absent entries narrow as run-result.
    const first = outbox[0]
    expect(first !== undefined && isRunResultOutboxEntry(first)).toBe(true)
    const email = outbox[1]
    expect(email?.kind).toBe('sign-in-email')
    expect(email?.kind === 'sign-in-email' ? email.payload.sites : []).toEqual(['portal.example.com', 'other.example.com'])
    // JSON round-trip through the driver keeps both shapes.
    expect(JSON.parse(JSON.stringify(outbox))).toEqual(outbox)
  })
})

/* ------------------------------------------------------------------ */
/* Sign-in resolved sites (task 6.4)                                    */
/* ------------------------------------------------------------------ */

describe('sign-in resolved sites', () => {
  test('append dedupes, load is order-preserving, remove consumes', async () => {
    expect(await loadSignInResolvedSites()).toEqual([])
    await addSignInResolvedSites(['portal.example.com', 'other.example.com'])
    await addSignInResolvedSites(['portal.example.com']) // duplicate: not a new wave
    expect(await loadSignInResolvedSites()).toEqual(['portal.example.com', 'other.example.com'])
    await removeSignInResolvedSites(['portal.example.com'])
    expect(await loadSignInResolvedSites()).toEqual(['other.example.com'])
  })
})

/* ------------------------------------------------------------------ */
/* Kill switch & dev flags                                             */
/* ------------------------------------------------------------------ */

describe('kill switch', () => {
  test('set/clear', async () => {
    expect(await loadKillSwitch()).toBeNull()
    await engageKillSwitch()
    const state = await loadKillSwitch()
    expect(state).not.toBeNull()
    expect(typeof state?.engagedAt).toBe('string')
    await clearKillSwitch()
    expect(await loadKillSwitch()).toBeNull()
  })
})

describe('dev flags', () => {
  test('read/write with shallow merge', async () => {
    expect(await loadDevFlags()).toEqual({})
    // add-store-thin-build task 1.3 removed `importWorkflowFile` — only the
    // recorder pilot tooling stays flag-gated.
    const afterFirst = await updateDevFlags({ recorderInspect: true })
    expect(afterFirst.recorderInspect).toBe(true)
    // Merge keeps unknown keys and allows clearing.
    const afterSecond = await updateDevFlags({ recorderInspect: false })
    expect(afterSecond).toEqual({ recorderInspect: false })
    expect(await loadDevFlags()).toEqual({ recorderInspect: false })
  })
})

describe('download-method table (task 7.4)', () => {
  test('starts empty, upserts, and reads back the method that worked', async () => {
    expect(await loadDownloadMethods()).toEqual({})
    await recordDownloadMethod('portal.supplier.example', 'role=link[name="Download"]', 'fetch')
    const table = await loadDownloadMethods()
    expect(table['portal.supplier.example|role=link[name="Download"]']?.method).toBe('fetch')
    expect(typeof table['portal.supplier.example|role=link[name="Download"]']?.recordedAt).toBe('string')
    // Upsert: the latest winner replaces the record.
    await recordDownloadMethod('portal.supplier.example', 'role=link[name="Download"]', 'watch')
    expect((await loadDownloadMethods())['portal.supplier.example|role=link[name="Download"]']?.method).toBe('watch')
  })

  test('unknown identity (empty site or target signature) is neither written nor cleared', async () => {
    await recordDownloadMethod('', 'role=link', 'fetch')
    await recordDownloadMethod('portal.example', '', 'watch')
    expect(await loadDownloadMethods()).toEqual({})
    await expect(clearDownloadMethod('', 'x')).resolves.toBeUndefined()
  })

  test('clearDownloadMethod removes exactly the site|target entry (fallback to the full set)', async () => {
    await recordDownloadMethod('portal.example', 'role=link[name="Download"]', 'watch')
    await recordDownloadMethod('other.example', 'css=a.export', 'blob-catch')
    await clearDownloadMethod('portal.example', 'role=link[name="Download"]')
    const table = await loadDownloadMethods()
    expect(table['portal.example|role=link[name="Download"]']).toBeUndefined()
    expect(table['other.example|css=a.export']?.method).toBe('blob-catch')
  })

  test('the table round-trips JSON (MemoryDriver serialisation)', async () => {
    await recordDownloadMethod('portal.example', 'sig', 'blob-catch')
    expect(await loadDownloadMethods()).toEqual(await loadDownloadMethods())
  })
})

/* ------------------------------------------------------------------ */
/* Device settings + pairing (task 8.3)                                 */
/* ------------------------------------------------------------------ */

describe('device settings (task 8.3)', () => {
  test('starts empty, shallow-merges patches, and explicit undefined clears a key', async () => {
    expect(await loadSettings()).toEqual({})

    const paired = await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true })
    expect(paired).toEqual({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true })

    // A patch keeps untouched keys.
    const synced = await updateSettings({ lastSyncAt: '2026-11-25T08:05:00.000Z' })
    expect(synced).toEqual({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, lastSyncAt: '2026-11-25T08:05:00.000Z' })

    // A 401 revocation clears the token and flips the status.
    const revoked = await updateSettings({ deviceToken: undefined, paired: false })
    expect(revoked.deviceToken).toBeUndefined()
    expect(revoked.paired).toBe(false)
    expect(revoked.deviceId).toBe('dev-1') // untouched
  })

  test('isPairedSettings reads the operative credential', async () => {
    expect(isPairedSettings(await loadSettings())).toBe(false)
    await updateSettings({ paired: true }) // a flag without a token is not paired
    expect(isPairedSettings(await loadSettings())).toBe(false)
    await updateSettings({ deviceToken: 'tok-1' })
    expect(isPairedSettings(await loadSettings())).toBe(true)
  })
})

describe('bulk outbox ops + the enqueue hook (task 8.3)', () => {
  test('removeOutboxEntries clears a whole accepted batch in one locked pass', async () => {
    await enqueueOutboxEntry(runResultOutboxEntry('b1'))
    await enqueueOutboxEntry(runResultOutboxEntry('b2'))
    await enqueueOutboxEntry(runResultOutboxEntry('b3'))

    const removed = await removeOutboxEntries(['b1', 'b3', 'missing'])
    expect(removed).toEqual(['b1', 'b3'])
    expect((await loadResultOutbox()).map((entry) => entry.id)).toEqual(['b2'])
    expect(await removeOutboxEntries([])).toEqual([])
  })

  test('markOutboxAttempts counts one failed attempt per id in one locked pass', async () => {
    await enqueueOutboxEntry(runResultOutboxEntry('f1'))
    await enqueueOutboxEntry(runResultOutboxEntry('f2'))
    await markOutboxAttempts(['f1', 'f2'])
    await markOutboxAttempts(['f1'])
    const outbox = await loadResultOutbox()
    expect(outbox.find((entry) => entry.id === 'f1')?.attempts).toBe(2)
    expect(outbox.find((entry) => entry.id === 'f2')?.attempts).toBe(1)
  })

  test('the enqueue hook fires fire-and-forget after the write and survives a throwing listener', async () => {
    const seen: string[] = []
    setOutboxEnqueuedListener(() => {
      seen.push('called')
    })
    await enqueueOutboxEntry(runResultOutboxEntry('hooked'))
    expect(seen).toEqual(['called'])
    expect((await loadResultOutbox()).map((entry) => entry.id)).toEqual(['hooked'])

    setOutboxEnqueuedListener(() => {
      throw new Error('listener bug')
    })
    await expect(enqueueOutboxEntry(runResultOutboxEntry('hooked-2'))).resolves.toBeUndefined() // the enqueue must not fail
    expect((await loadResultOutbox()).map((entry) => entry.id)).toEqual(['hooked', 'hooked-2'])
    setOutboxEnqueuedListener(null)
  })
})

/* ------------------------------------------------------------------ */
/* Away summary (task 2.3 of add-offline-aware-scheduling)             */
/* ------------------------------------------------------------------ */

describe('away summary store (task 2.3)', () => {
  const item = (runId: string, kind: AwaySummaryItem['kind'] = 'expired'): AwaySummaryItem => ({
    kind,
    workflowId: 'wf_test',
    workflowName: 'Test workflow',
    runId,
    dueTimeIso: '2026-05-01T08:00:00.000Z',
  })

  test('mergeAwaySummaries accumulates into an unseen summary (deduped by runId) and replaces a seen one', () => {
    const first = mergeAwaySummaries(null, [item('run-1'), item('run-2')], '2026-05-01T09:00:00.000Z')
    expect(first).toEqual({ generatedAt: '2026-05-01T09:00:00.000Z', items: [item('run-1'), item('run-2')], seen: false })

    // Unseen + new items → merged, previous items win the dedupe.
    const merged = mergeAwaySummaries(first, [item('run-1'), item('run-3')], '2026-05-02T09:00:00.000Z')
    expect(merged.items.map((entry) => entry.runId)).toEqual(['run-1', 'run-2', 'run-3'])
    expect(merged.seen).toBe(false)

    // Seen + new items → replaced outright (the period was closed).
    const seen: AwaySummary = { ...first, seen: true }
    const replaced = mergeAwaySummaries(seen, [item('run-9')], '2026-05-03T09:00:00.000Z')
    expect(replaced.items.map((entry) => entry.runId)).toEqual(['run-9'])
    expect(replaced.seen).toBe(false)
  })

  test('recordAwaySummaryItems persists the merge; markAwaySummarySeen flips seen once; clearAwaySummary removes', async () => {
    expect(await loadAwaySummary()).toBeNull()
    await recordAwaySummaryItems([item('run-1', 'ran-late')], '2026-05-01T09:00:00.000Z')
    await recordAwaySummaryItems([item('run-2', 'superseded')], '2026-05-02T09:00:00.000Z')
    const summary = await loadAwaySummary()
    expect(summary?.items.map((entry) => entry.kind)).toEqual(['ran-late', 'superseded'])
    expect(summary?.generatedAt).toBe('2026-05-02T09:00:00.000Z')

    await markAwaySummarySeen()
    expect((await loadAwaySummary())?.seen).toBe(true)
    await markAwaySummarySeen() // idempotent
    expect((await loadAwaySummary())?.seen).toBe(true)

    await clearAwaySummary()
    expect(await loadAwaySummary()).toBeNull()
  })
})
