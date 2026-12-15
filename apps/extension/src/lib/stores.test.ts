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
  SAMPLE_WORKFLOW_ID,
  STORAGE_KEYS,
  addSucceededKey,
  addWaitingRun,
  appendChangeLog,
  appendRunRecord,
  clearAwaySummary,
  clearDownloadMethod,
  clearKillSwitch,
  clearPlanCache,
  clearPlanUpgradeNotice,
  dequeueRun,
  engageKillSwitch,
  enqueueOutboxEntry,
  enqueueRun,
  importWorkflow,
  setNoOtherItems,
  setWorkflowTrigger,
  isPairedSettings,
  isRunResultOutboxEntry,
  loadActiveRun,
  loadAwaySummary,
  loadDevFlags,
  loadDownloadMethods,
  loadKillSwitch,
  loadPlan,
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
  NO_ENTITLEMENTS,
  patchPlanEntitlement,
  peekRunQueue,
  recordApproval,
  recordAwaySummaryItems,
  recordDownloadMethod,
  recordOutboxAttempt,
  recordPlanUpgradeNotice,
  recordScheduleChange,
  removeOutboxEntries,
  removeOutboxEntry,
  removeWaitingRun,
  restoreVersion,
  resolvePlan,
  savePlanCache,
  setActiveRun,
  setActiveVersion,
  setOutboxEnqueuedListener,
  setVersionProvenance,
  stampRepairAutoApplied,
  updateDevFlags,
  updateSettings,
  workflowOrigin,
} from './stores'
import type { AwaySummary, AwaySummaryItem } from './stores'
import {
  ACTIVE_TEST_CASE_CAP,
  AUTO_RETIRE_REASON,
  AUTONOMY_EVENT_LIMIT,
  applyAutonomy,
  captureTestCasesFromRun,
  caseResultKey,
  clearCaseReplayResultsForVersion,
  deleteWorkflowRecord,
  loadActiveTestCasesFor,
  loadAutonomyEvents,
  loadAutonomyState,
  loadAutonomyStates,
  loadCaseReplayResult,
  loadCaseReplayResults,
  loadCaseReplayResultsForCase,
  loadRatingForRun,
  loadRatings,
  loadRatingsFor,
  loadRunFlag,
  loadRunFlags,
  loadTestCasesFor,
  recordStoredAttachment,
  retireTestCase,
  saveAutonomyState,
  saveCaseReplayResult,
  saveRating,
  saveTestCase,
  setRunFlag,
} from './stores'
import type { AutonomyEvent, RatingRecord, TestCaseRecord } from './stores'
import { applyCleanRun } from '../host/autonomy'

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

  test('a schedule is a setting: every version gets it, nothing else changes (decision 034)', async () => {
    await importWorkflow(makeDoc(1))
    await importWorkflow(makeDoc(2))
    const id = makeDoc(1).id
    await setWorkflowTrigger(id, undefined)
    await setNoOtherItems(id, 1)
    const before = await loadWorkflowRecord(id)
    const trigger = { type: 'schedule' as const, cron: '0 9 1 * *', timezone: 'UTC' }
    await setWorkflowTrigger(id, trigger)
    const after = await loadWorkflowRecord(id)
    expect(Object.values(after?.versions ?? {}).map((entry) => entry.doc.trigger)).toEqual([trigger, trigger])
    expect(after?.versions[1]?.evidence?.noOtherItems).toBeDefined()
    expect(after?.changeLog).toEqual(before?.changeLog)
    await setWorkflowTrigger(id, undefined)
    expect(await loadWorkflowRecord(id)).toEqual(before)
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
/* Workflow origin (add-readiness-check task 3.1, design decision 6)   */
/* ------------------------------------------------------------------ */

describe('workflow origin', () => {
  test('a fresh record takes the route of its first version: import by default, recording via the draft handler, sample for the bundled id', async () => {
    const imported = await importWorkflow(makeDoc(1, 'wf_a'))
    expect(imported.origin).toBe('import')
    expect(workflowOrigin(imported)).toBe('import')

    // The recorder's create-draft handler passes the recording provenance.
    const recorded = await importWorkflow(makeDoc(1, 'wf_rec'), { source: 'recording' })
    expect(recorded.origin).toBe('recording')

    // The bundled sample file arrives through the ordinary import path —
    // its well-known id is what marks it 'sample' ('ai' stays reserved for
    // the drafting change; nothing sets it yet).
    const sample = await importWorkflow(makeDoc(1, SAMPLE_WORKFLOW_ID))
    expect(sample.origin).toBe('sample')
  })

  test('origin never changes on later version upserts (decision 6)', async () => {
    await importWorkflow(makeDoc(1, 'wf_rec'), { source: 'recording' })
    // A later file import / backup restore of the same workflow passes no
    // origin; even an explicit different route must not flip the field.
    await importWorkflow(makeDoc(2, 'wf_rec'))
    await importWorkflow(makeDoc(3, 'wf_rec'), { source: 'import' })

    const record = await loadWorkflowRecord('wf_rec')
    expect(record?.origin).toBe('recording')
  })

  test('a legacy record stored without origin migrates on load: import, sample for the bundled sample', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const doc = makeDoc(1, 'wf_old')
    const sampleDoc = makeDoc(1, SAMPLE_WORKFLOW_ID)
    // Seed the raw pre-field shape exactly as old JSON storage holds it
    // (numeric version keys serialised to strings, no `origin`).
    await driver.set(STORAGE_KEYS.workflows, {
      wf_old: {
        id: 'wf_old',
        name: doc.name,
        versions: { '1': { doc, importedAt: '2026-01-01T00:00:00.000Z' } },
        approvals: {},
        changeLog: [],
      },
      [SAMPLE_WORKFLOW_ID]: {
        id: SAMPLE_WORKFLOW_ID,
        name: sampleDoc.name,
        versions: { '1': { doc: sampleDoc, importedAt: '2026-01-01T00:00:00.000Z' } },
        approvals: {},
        changeLog: [],
      },
    })

    expect((await loadWorkflowRecord('wf_old'))?.origin).toBe('import')
    expect((await loadWorkflowRecord(SAMPLE_WORKFLOW_ID))?.origin).toBe('sample')

    // The total accessor fills the legacy value in for hand-built records too.
    expect(workflowOrigin({ id: 'wf_old', name: '', versions: {}, approvals: {}, changeLog: [] })).toBe('import')
    expect(workflowOrigin({ id: SAMPLE_WORKFLOW_ID, name: '', versions: {}, approvals: {}, changeLog: [] })).toBe('sample')
  })
})

/* ------------------------------------------------------------------ */
/* Version provenance (add-launch-metrics task 1.1, design decision 1) */
/* ------------------------------------------------------------------ */

describe('version provenance', () => {
  test('each call site stamps its provenance on the version entry: recording, ai+own-key, ai+paste, import, sample', async () => {
    await importWorkflow(makeDoc(1, 'wf_rec'), { source: 'recording' })
    await importWorkflow(makeDoc(1, 'wf_own'), { source: 'ai', route: 'own-key' })
    await importWorkflow(makeDoc(1, 'wf_paste'), { source: 'ai', route: 'paste' })
    await importWorkflow(makeDoc(1, 'wf_imp'), { source: 'import' })
    // The bundled sample rides the ordinary import path; its well-known id
    // overrides what the path supplies — the rule the record origin has
    // always applied.
    await importWorkflow(makeDoc(1, SAMPLE_WORKFLOW_ID), { source: 'import' })

    const workflows = await loadWorkflows()
    expect(workflows['wf_rec']?.versions[1]?.provenance).toEqual({ source: 'recording' })
    expect(workflows['wf_own']?.versions[1]?.provenance).toEqual({ source: 'ai', route: 'own-key' })
    expect(workflows['wf_paste']?.versions[1]?.provenance).toEqual({ source: 'ai', route: 'paste' })
    expect(workflows['wf_imp']?.versions[1]?.provenance).toEqual({ source: 'import' })
    expect(workflows[SAMPLE_WORKFLOW_ID]?.versions[1]?.provenance).toEqual({ source: 'sample' })
  })

  test('a plain caller passing no provenance leaves the entry unstamped; the read-time migration answers', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    await importWorkflow(makeDoc(1, 'wf_plain'))

    // RAW storage holds the entry WITHOUT provenance — the store does not
    // invent one at write time (the migration is the single source of the
    // inferred value, exactly like the record origin).
    const stored = await driver.get<Record<string, import('./stores').WorkflowRecord>>(STORAGE_KEYS.workflows)
    expect(stored?.['wf_plain']?.versions['1']?.provenance).toBeUndefined()

    // The next read migrates in place: version 1 from the record origin.
    expect((await loadWorkflowRecord('wf_plain'))?.versions[1]?.provenance).toEqual({ source: 'import' })
  })

  test('write-once: a re-imported version keeps its provenance, even against an explicit different route', async () => {
    await importWorkflow(makeDoc(1, 'wf_rec'), { source: 'recording' })
    await importWorkflow(makeDoc(1, 'wf_rec'), { source: 'ai', route: 'paste' }) // same version re-imported

    const record = await loadWorkflowRecord('wf_rec')
    expect(record?.versions[1]?.provenance).toEqual({ source: 'recording' })
    // The upsert itself still ran — the change log records the re-import —
    // only the provenance stayed.
    expect(record?.changeLog.filter((entry) => entry.kind === 'imported')).toHaveLength(2)
  })

  test('creating the first version keeps record.origin in sync from the provenance source; restore/repair fall back to import', async () => {
    const hosted = await importWorkflow(makeDoc(1, 'wf_hosted'), { source: 'ai', route: 'hosted' })
    expect(hosted.origin).toBe('ai')
    expect(workflowOrigin(hosted)).toBe('ai')

    // `restore` and `repair` are outside the WorkflowOrigin vocabulary: the
    // record keeps the plain-import origin (the route a backup restore has
    // always produced), the VERSION still carries the true provenance.
    const restored = await importWorkflow(makeDoc(1, 'wf_restored'), { source: 'restore' })
    expect(restored.origin).toBe('import')
    expect(workflowOrigin(restored)).toBe('import')
    expect((await loadWorkflowRecord('wf_restored'))?.versions[1]?.provenance).toEqual({ source: 'restore' })
  })

  test('setVersionProvenance is write-once: it fills an unstamped entry and refuses to overwrite', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const doc = makeDoc(1, 'wf_legacy')
    // Seed the raw pre-field shape (the state a restore creates between the
    // import and the setter): a version entry with no provenance.
    await driver.set(STORAGE_KEYS.workflows, {
      wf_legacy: {
        id: 'wf_legacy',
        name: doc.name,
        versions: { '1': { doc, importedAt: '2026-01-01T00:00:00.000Z' } },
        approvals: {},
        changeLog: [],
      },
    })

    await setVersionProvenance('wf_legacy', 1, { source: 'ai', route: 'hosted' })
    expect((await loadWorkflowRecord('wf_legacy'))?.versions[1]?.provenance).toEqual({ source: 'ai', route: 'hosted' })

    // A second writer (a re-delivered restore) is refused: the first
    // provenance stands, no error — the honest no-op.
    await setVersionProvenance('wf_legacy', 1, { source: 'restore' })
    expect((await loadWorkflowRecord('wf_legacy'))?.versions[1]?.provenance).toEqual({ source: 'ai', route: 'hosted' })

    // Unknown workflow / version are the typed errors.
    await expect(setVersionProvenance('wf_missing', 1, { source: 'restore' })).rejects.toMatchObject({
      name: 'StoreError',
      code: 'workflow-not-found',
    })
    await expect(setVersionProvenance('wf_legacy', 9, { source: 'restore' })).rejects.toMatchObject({
      name: 'StoreError',
      code: 'version-not-found',
    })
  })

  test('stampRepairAutoApplied stamps a repair version once and nothing else', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const doc = makeDoc(1, 'wf_stamp')
    await importWorkflow(doc, { source: 'repair' })
    await importWorkflow(makeDoc(2, 'wf_stamp'), { source: 'ai', route: 'own-key' })

    // The apply click: one-way stamp on the repair-sourced version.
    await stampRepairAutoApplied('wf_stamp', 1)
    expect((await loadWorkflowRecord('wf_stamp'))?.versions[1]?.provenance).toEqual({
      source: 'repair',
      autoApplied: true,
    })

    // Idempotent (already stamped) and a no-op on any other source.
    await stampRepairAutoApplied('wf_stamp', 1)
    await stampRepairAutoApplied('wf_stamp', 2)
    const record = await loadWorkflowRecord('wf_stamp')
    expect(record?.versions[1]?.provenance).toEqual({ source: 'repair', autoApplied: true })
    expect(record?.versions[2]?.provenance).toEqual({ source: 'ai', route: 'own-key' })
  })

  test('read-time migration: a legacy record gets version 1 from its origin and later versions import', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const doc1 = makeDoc(1, 'wf_old')
    // Seed the raw pre-field shape exactly as old JSON storage holds it
    // (numeric version keys serialised to strings, no `provenance`).
    await driver.set(STORAGE_KEYS.workflows, {
      wf_old: {
        id: 'wf_old',
        name: doc1.name,
        versions: {
          '1': { doc: doc1, importedAt: '2026-01-01T00:00:00.000Z' },
          '2': { doc: makeDoc(2, 'wf_old'), importedAt: '2026-01-02T00:00:00.000Z' },
        },
        approvals: {},
        changeLog: [],
        origin: 'recording',
      },
    })

    const record = await loadWorkflowRecord('wf_old')
    expect(record?.versions[1]?.provenance).toEqual({ source: 'recording' })
    expect(record?.versions[2]?.provenance).toEqual({ source: 'import' })
  })

  test('a legacy ai origin yields source ai with NO route (the route wave did not exist yet)', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const doc = makeDoc(1, 'wf_ai_legacy')
    await driver.set(STORAGE_KEYS.workflows, {
      wf_ai_legacy: {
        id: 'wf_ai_legacy',
        name: doc.name,
        versions: { '1': { doc, importedAt: '2026-01-01T00:00:00.000Z' } },
        approvals: {},
        changeLog: [],
        origin: 'ai',
      },
    })

    expect((await loadWorkflowRecord('wf_ai_legacy'))?.versions[1]?.provenance).toEqual({ source: 'ai' })
  })

  test('a legacy record without origin migrates version 1 through the total accessor: import, sample for the bundled id', async () => {
    const driver = new MemoryDriver()
    setStorageDriver(driver)
    const doc = makeDoc(1, 'wf_old')
    const sampleDoc = makeDoc(1, SAMPLE_WORKFLOW_ID)
    await driver.set(STORAGE_KEYS.workflows, {
      wf_old: {
        id: 'wf_old',
        name: doc.name,
        versions: { '1': { doc, importedAt: '2026-01-01T00:00:00.000Z' } },
        approvals: {},
        changeLog: [],
      },
      [SAMPLE_WORKFLOW_ID]: {
        id: SAMPLE_WORKFLOW_ID,
        name: sampleDoc.name,
        versions: { '1': { doc: sampleDoc, importedAt: '2026-01-01T00:00:00.000Z' } },
        approvals: {},
        changeLog: [],
      },
    })

    expect((await loadWorkflowRecord('wf_old'))?.versions[1]?.provenance).toEqual({ source: 'import' })
    expect((await loadWorkflowRecord(SAMPLE_WORKFLOW_ID))?.versions[1]?.provenance).toEqual({ source: 'sample' })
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

describe('the plan cache (add-billing tasks 4.1/4.2)', () => {
  const ENTITLEMENTS = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
  const PAIRED = { deviceToken: 'tok-1', deviceId: 'dev-1', paired: true }

  test('unpaired: paired false and the defaults never show — local-only mode has no plan', async () => {
    // No pairing, no cache, and even a leftover cache from a previous
    // pairing: the resolution is inert (no prompts, no plan line).
    expect(await loadPlan()).toEqual({ paired: false, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
    await savePlanCache('dev-1', 'solo', ENTITLEMENTS, '2026-11-25T08:00:00.000Z')
    expect(await loadPlan()).toEqual({ paired: false, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
  })

  test('paired but never heartbeated: the honest free/all-off default (local runs are never gated)', async () => {
    await updateSettings(PAIRED)
    expect(await loadPlan()).toEqual({ paired: true, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
  })

  test('a contact answer persists and resolves; a foreign deviceId cache is ignored (re-pair hygiene)', async () => {
    await updateSettings(PAIRED)
    await savePlanCache('dev-1', 'solo', ENTITLEMENTS, '2026-11-25T08:00:00.000Z')
    expect(await loadPlan()).toEqual({ paired: true, known: true, plan: 'solo', entitlements: ENTITLEMENTS, hostedAiAvailable: true })

    // The limits hold offline — nothing but the cache is consulted.
    await updateSettings({ lastSyncAt: undefined })
    expect((await loadPlan()).entitlements).toEqual(ENTITLEMENTS)

    // A re-pair on another device: the stale cache never shows for the new
    // pairing (honest defaults until the first contact refreshes it).
    await updateSettings({ deviceId: 'dev-2' })
    expect(await loadPlan()).toEqual({ paired: true, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
    // resolvePlan is the pure half of that decision.
    expect(resolvePlan({ ...PAIRED, deviceId: 'dev-2' }, { deviceId: 'dev-1', plan: 'solo', entitlements: ENTITLEMENTS, at: 'x' })).toEqual({
      paired: true,
      known: false,
      plan: 'free',
      entitlements: NO_ENTITLEMENTS,
      // The hosted-route flag: a foreign cache never decides → visible.
      hostedAiAvailable: true,
    })
    expect(resolvePlan({ ...PAIRED }, undefined)).toEqual({ paired: true, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
    expect(resolvePlan({}, { deviceId: 'dev-1', plan: 'solo', entitlements: ENTITLEMENTS, at: 'x' }).paired).toBe(false)
  })

  test('clearPlanCache removes the record (the loops call it on a pairing teardown)', async () => {
    await updateSettings(PAIRED)
    await savePlanCache('dev-1', 'pilot', ENTITLEMENTS, '2026-11-25T08:00:00.000Z')
    await clearPlanCache()
    expect(await loadPlan()).toEqual({ paired: true, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
  })

  test('the trial snapshot rides the cache (add-guided-builder 4.4); an omission keeps the previous one', async () => {
    await updateSettings(PAIRED)
    // The contact carried the snapshot: it resolves for THIS pairing.
    await savePlanCache('dev-1', 'free', { ...ENTITLEMENTS, hostedAi: false }, '2026-12-11T08:00:00.000Z', {
      trial: { state: 'in-progress', costUsd: 0.0135 },
    })
    expect(await loadPlan()).toEqual({
      paired: true,
      known: true,
      plan: 'free',
      entitlements: { ...ENTITLEMENTS, hostedAi: false },
      hostedAiAvailable: true,
      trial: { state: 'in-progress', costUsd: 0.0135 },
    })

    // A lagging backend's next contact omits trial: the cached snapshot is
    // kept as is (never blanked into a guessed "unused").
    await savePlanCache('dev-1', 'free', { ...ENTITLEMENTS, hostedAi: false }, '2026-12-11T09:00:00.000Z')
    expect((await loadPlan()).trial).toEqual({ state: 'in-progress', costUsd: 0.0135 })

    // The next contact updates it (the trial got used): the fresh value wins.
    await savePlanCache('dev-1', 'free', { ...ENTITLEMENTS, hostedAi: false }, '2026-12-11T10:00:00.000Z', {
      trial: { state: 'used', costUsd: 0.19 },
    })
    expect((await loadPlan()).trial).toEqual({ state: 'used', costUsd: 0.19 })

    // A re-pair: the stale trial never shows for the new pairing.
    await updateSettings({ deviceId: 'dev-2' })
    expect((await loadPlan()).trial).toBeUndefined()
  })

  test('patchPlanEntitlement flips ONE flag of a matching cache; it never invents one', async () => {
    await updateSettings(PAIRED)
    // No cache yet: a runtime 402 cannot conjure entitlements from one answer.
    await patchPlanEntitlement('watchEmails', false)
    expect(await loadPlan()).toEqual({ paired: true, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })

    await savePlanCache('dev-1', 'solo', ENTITLEMENTS, '2026-11-25T08:00:00.000Z')
    await patchPlanEntitlement('watchEmails', false)
    expect(await loadPlan()).toEqual({ paired: true, known: true, plan: 'solo', entitlements: { ...ENTITLEMENTS, watchEmails: false }, hostedAiAvailable: true })
    // Idempotent; siblings untouched.
    await patchPlanEntitlement('watchEmails', false)
    expect((await loadPlan()).entitlements.backup).toBe(true)
    // A mismatching pairing is left alone.
    await updateSettings({ deviceId: 'dev-9' })
    await patchPlanEntitlement('backup', false)
    expect(await loadPlan()).toEqual({ paired: true, known: false, plan: 'free', entitlements: NO_ENTITLEMENTS, hostedAiAvailable: true })
  })

  test('the upgrade notice records once per entitlement and clears when a contact grants it', async () => {
    await recordPlanUpgradeNotice('watchEmails', '2026-11-25T08:00:00.000Z')
    await recordPlanUpgradeNotice('watchEmails', '2026-11-25T09:00:00.000Z') // re-surface once: same entitlement → no rewrite
    expect((await loadSettings()).planUpgradeNotice).toEqual({ entitlement: 'watchEmails', at: '2026-11-25T08:00:00.000Z' })
    await recordPlanUpgradeNotice('attachments', '2026-11-25T10:00:00.000Z') // a different answer replaces
    expect((await loadSettings()).planUpgradeNotice).toEqual({ entitlement: 'attachments', at: '2026-11-25T10:00:00.000Z' })

    // A later contact granting the entitlement clears the notice ("Upgrade
    // reaches the device" — the prompt disappears at the same contact).
    await updateSettings(PAIRED)
    await savePlanCache('dev-1', 'solo', { ...ENTITLEMENTS, attachments: true }, '2026-11-25T11:00:00.000Z')
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined()

    // A notice for an entitlement the contact did NOT grant stays.
    await recordPlanUpgradeNotice('watchEmails', '2026-11-25T12:00:00.000Z')
    await savePlanCache('dev-1', 'solo', ENTITLEMENTS, '2026-11-25T13:00:00.000Z')
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined() // ENTITLEMENTS grants watchEmails too

    await recordPlanUpgradeNotice('watchEmails', '2026-11-25T14:00:00.000Z')
    await savePlanCache('dev-1', 'free', { ...ENTITLEMENTS, watchEmails: false, emailNotices: false, backup: false, attachments: false, hostedAi: false }, '2026-11-25T15:00:00.000Z')
    expect((await loadSettings()).planUpgradeNotice).toEqual({ entitlement: 'watchEmails', at: '2026-11-25T14:00:00.000Z' }) // still false → stays
    await clearPlanUpgradeNotice()
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined()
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

/* ------------------------------------------------------------------ */
/* Autonomy store (add-ratings-and-autonomy tasks 1.1–1.3)             */
/* ------------------------------------------------------------------ */

describe('autonomy store (task 1.1: existing workflows start at level 2, streak 0)', () => {
  test('a missing entry IS the default — level 2, clean streak 0, not materialised', async () => {
    const state = await loadAutonomyState('wf_absent')
    expect(state.level).toBe(2)
    expect(state.cleanStreak).toBe(0)
    expect(state.pending).toBeUndefined()
    // The default was not written behind the reader's back.
    expect(await loadAutonomyStates()).toEqual({})
  })

  test('saveAutonomyState persists; the version-history view reads the event log', async () => {
    await importWorkflow(makeDoc(1))
    const now = new Date().toISOString()
    const applied = await applyAutonomy('wf_test', (current) => {
      // A missing entry applies on the task-1.1 default.
      expect(current.level).toBe(2)
      expect(current.cleanStreak).toBe(0)
      return {
        state: { ...current, level: 0, cleanStreak: 0, since: now, reason: 'first approval' },
        event: { at: now, kind: 'reset', from: current.level, to: 0, reason: 'first approval' } satisfies AutonomyEvent,
      }
    }, now)
    expect(applied.level).toBe(0)
    expect((await loadAutonomyEvents())['wf_test']).toEqual([{ at: now, kind: 'reset', from: 2, to: 0, reason: 'first approval' }])
    // No event → no log entry.
    await applyAutonomy('wf_test', (current) => ({ state: { ...current, cleanStreak: 4 } }), now)
    expect((await loadAutonomyEvents())['wf_test']).toHaveLength(1)
  })

  test('the history log caps at the oldest-dropped 50 events', async () => {
    await importWorkflow(makeDoc(1))
    const now = '2026-11-25T08:00:00.000Z'
    for (let index = 0; index < AUTONOMY_EVENT_LIMIT + 5; index++) {
      await applyAutonomy('wf_test', (current) => ({
        state: { ...current, cleanStreak: index },
        event: { at: now, kind: 'promote', from: 0, to: 2, reason: `event ${index}` },
      }), now)
    }
    const log = (await loadAutonomyEvents())['wf_test'] ?? []
    expect(log).toHaveLength(AUTONOMY_EVENT_LIMIT)
    expect(log[0]?.reason).toBe('event 5') // the five oldest dropped
    expect(log.at(-1)?.reason).toBe(`event ${AUTONOMY_EVENT_LIMIT + 4}`)
  })
})

describe('approval autonomy rules through recordApproval (design decisions 1–2)', () => {
  test('a FIRST approval starts the workflow at level 0 with a reset event', async () => {
    await importWorkflow(makeDoc(1))
    await recordApproval('wf_test', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    expect(await loadAutonomyState('wf_test')).toMatchObject({ level: 0, cleanStreak: 0, reason: 'first approval' })
    expect((await loadAutonomyEvents())['wf_test']).toEqual([
      expect.objectContaining({ kind: 'reset', from: 2, to: 0, reason: 'first approval' }),
    ])
  })

  test('approving a DIFFERENT version than the active one drops one rung; the same version changes nothing', async () => {
    await importWorkflow(makeDoc(1))
    await importWorkflow(makeDoc(2))
    await recordApproval('wf_test', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_test', 1)
    // Park the workflow at level 3 (as if it had earned quiet).
    await saveAutonomyState('wf_test', { level: 3, cleanStreak: 5, since: '2026-11-25T08:00:00.000Z' })
    await recordApproval('wf_test', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    expect(await loadAutonomyState('wf_test')).toMatchObject({ level: 2, cleanStreak: 0, reason: 'version 2 approved' })
    await setActiveVersion('wf_test', 2) // the background's approve flow activates right after recording

    // Re-approving the ACTIVE version (2 again) changes nothing.
    const before = await loadAutonomyState('wf_test')
    await recordApproval('wf_test', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    expect(await loadAutonomyState('wf_test')).toEqual(before)
  })

  test('a version that ADDS a site returns the workflow to level 0 (spec: new-site scenario)', async () => {
    await importWorkflow(makeDoc(1))
    await recordApproval('wf_test', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_test', 1)
    await saveAutonomyState('wf_test', { level: 3, cleanStreak: 5, since: '2026-11-25T08:00:00.000Z' })
    // Version 2 declares an extra site.
    const raw = makeRawDoc(2)
    const permissions = raw.permissions as { domains: string[]; writes: boolean }
    permissions.domains = [...permissions.domains, 'reports.supplier.example']
    const result = validateWorkflow(raw)
    expect(result.ok).toBe(true)
    await importWorkflow(workflowDocumentSchema.parse(raw))
    await recordApproval('wf_test', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    expect(await loadAutonomyState('wf_test')).toMatchObject({
      level: 0,
      cleanStreak: 0,
      reason: 'version 2 added site(s): reports.supplier.example',
    })
    expect((await loadAutonomyEvents())['wf_test']?.at(-1)).toMatchObject({ kind: 'site-added', from: 3, to: 0 })
  })
})

/* ------------------------------------------------------------------ */
/* Ratings + run flags (tasks 3.1 / design decision 7)                 */
/* ------------------------------------------------------------------ */

describe('ratings store (task 3.1) and its engine feed', () => {
  const rating = (runId: string, verdict: RatingRecord['verdict'], at = '2026-11-25T08:00:00.000Z'): RatingRecord => ({
    runId,
    workflowId: 'wf_rate',
    version: 1,
    verdict,
    at,
  })

  test('saveRating appends per workflow, capped at the 100 newest; the run lookups read it back', async () => {
    await importWorkflow(makeDoc(1, 'wf_rate'))
    for (let index = 0; index < 105; index++) {
      await saveRating(rating(`run-${index}`, 'good', new Date(Date.parse('2026-11-25T00:00:00.000Z') + index * 1000).toISOString()))
    }
    const list = await loadRatingsFor('wf_rate')
    expect(list).toHaveLength(100)
    expect(list[0]?.runId).toBe('run-5') // the five oldest dropped
    expect(list.at(-1)?.runId).toBe('run-104')
    expect((await loadRatings())['wf_other']).toBeUndefined()
    expect((await loadRatingForRun('wf_rate', 'run-104'))?.runId).toBe('run-104')
    expect(await loadRatingForRun('wf_rate', 'run-missing')).toBeUndefined()
  })

  test('a needs-fix rating demotes one rung + resets the streak + records a demote event naming the run', async () => {
    await importWorkflow(makeDoc(1, 'wf_rate'))
    await saveAutonomyState('wf_rate', { level: 3, cleanStreak: 4, since: '2026-11-25T00:00:00.000Z' })
    await saveRating(rating('run-bad', 'needs-fix'))
    expect(await loadAutonomyState('wf_rate')).toMatchObject({ level: 2, cleanStreak: 0, reason: 'run run-bad rated needs-fix' })
    expect((await loadAutonomyEvents())['wf_rate']?.at(-1)).toMatchObject({ kind: 'demote', from: 3, to: 2 })
  })

  test('a wrong rating at level 2 lands at 0; a good rating converts the pending candidate at once', async () => {
    await importWorkflow(makeDoc(1, 'wf_rate'))
    await saveAutonomyState('wf_rate', { level: 2, cleanStreak: 0, since: '2026-11-25T00:00:00.000Z' })
    await saveRating(rating('run-wrong', 'wrong'))
    expect((await loadAutonomyState('wf_rate')).level).toBe(0)

    // Park a clean candidate, then rate it good: the streak counts immediately
    // (design decision 4 — silence needs the 24-hour grace, a verdict does not).
    const now = new Date().toISOString()
    await applyAutonomy('wf_rate', (current) => applyCleanRun(current, { runId: 'run-good', endedAt: now }, now), now)
    await saveRating(rating('run-good', 'good'))
    const converted = await loadAutonomyState('wf_rate')
    expect(converted.level).toBe(0)
    expect(converted.cleanStreak).toBe(1)
    expect(converted.pending).toBeUndefined()
  })
})

describe('run flag store (design decision 7: a flag can only demote)', () => {
  test('setRunFlag records the flag and demotes one rung; a server flag records a server-flag event', async () => {
    await importWorkflow(makeDoc(1, 'wf_flag'))
    await saveAutonomyState('wf_flag', { level: 3, cleanStreak: 2, since: '2026-11-25T00:00:00.000Z' })

    const stored = await setRunFlag('run-flag-1', { workflowId: 'wf_flag', source: 'device', reason: 'wrong month' })
    expect(stored.at).toBeTruthy()
    expect(await loadRunFlag('run-flag-1')).toMatchObject({ workflowId: 'wf_flag', source: 'device', reason: 'wrong month' })
    expect(await loadAutonomyState('wf_flag')).toMatchObject({ level: 2, cleanStreak: 0, reason: 'run run-flag-1 flagged (device): wrong month' })
    expect((await loadAutonomyEvents())['wf_flag']?.at(-1)).toMatchObject({ kind: 'flag-demote', from: 3, to: 2 })

    await setRunFlag('run-flag-2', { workflowId: 'wf_flag', source: 'server' })
    expect((await loadAutonomyState('wf_flag')).level).toBe(0) // one MORE rung down
    expect((await loadAutonomyEvents())['wf_flag']?.at(-1)).toMatchObject({ kind: 'server-flag', from: 2, to: 0 })
    expect(Object.keys(await loadRunFlags()).sort()).toEqual(['run-flag-1', 'run-flag-2'])
  })

  test('a flag at level 0 stays at 0 (never promotes, never goes below draft) and is still recorded', async () => {
    await importWorkflow(makeDoc(1, 'wf_flag0'))
    await setRunFlag('run-flag-3', { workflowId: 'wf_flag0', source: 'server' })
    expect(await loadAutonomyState('wf_flag0')).toMatchObject({ level: 0, cleanStreak: 0 })
    expect((await loadAutonomyEvents())['wf_flag0']?.at(-1)).toMatchObject({ kind: 'server-flag', from: 2, to: 0 }) // from the DEFAULT level 2
  })
})

/* ------------------------------------------------------------------ */
/* Test cases (task 3.2, design decision 5) + the replay-result cache  */
/* ------------------------------------------------------------------ */

/** A failed RunState with facts worth capturing (inputs, due time, failure, extracted values). */
function failedRunState(runId: string, opts?: { occurrence?: { id: string; dueTimeIso: string } | null }): RunState {
  return {
    ...createRunState({
      runId,
      workflowId: 'wf_case',
      trigger: opts?.occurrence ? 'scheduled' : 'on-demand',
      startedAtDueRef: `wf_case@${opts?.occurrence?.dueTimeIso ?? 'on-demand'}`,
      occurrence: opts?.occurrence ?? null,
      resolvedInputs: { month: '2026-10' },
      vars: { row: 'October 2026' },
    }),
    status: 'failed-and-notified',
    failure: { code: 'check-failed', stepId: 's2', message: 'the October row is missing' },
  }
}

/** One kept-attachment ref (as the download hooks record it). */
function attachmentRef(runId: string): import('./stores').StoredAttachmentRef {
  return { runId, stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234 }
}

/** A minimal active test-case record for the cap fixtures. */
function caseRecord(id: string, runId: string, createdAt: string): TestCaseRecord {
  return {
    id,
    workflowId: 'wf_case',
    runId,
    version: 1,
    createdAt,
    dueTimeIso: null,
    origin: 'failed-run',
    problem: `problem ${runId}`,
    inputs: {},
    outcome: { status: 'failed-and-notified' },
    expect: { mustSucceed: true },
    active: true,
  }
}

describe('test-case capture (task 3.2, design decision 5)', () => {
  const NOW = new Date('2026-11-25T08:05:00.000Z')
  const occurrence = { id: 'wf_case@2026-11-01T08:00:00.000Z', dueTimeIso: '2026-11-01T08:00:00.000Z' }

  test('a FAILED run captures a case expecting the new version to SUCCEED on the same inputs and due time', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    const record = await captureTestCasesFromRun(failedRunState('run-f1', { occurrence }), {
      origin: 'failed-run',
      problem: 'the October row is missing',
      now: NOW,
    })
    expect(record).toMatchObject({
      id: 'run-f1:failed-run',
      workflowId: 'wf_case',
      runId: 'run-f1',
      version: 1,
      dueTimeIso: occurrence.dueTimeIso,
      origin: 'failed-run',
      problem: 'the October row is missing',
      inputs: { month: '2026-10' },
      outcome: {
        status: 'failed-and-notified',
        failingStepId: 's2',
        failureCode: 'check-failed',
        failureMessage: 'the October row is missing',
        extractedValues: { row: 'October 2026' },
      },
      expect: { mustSucceed: true },
      active: true,
    })
    expect(record.expect.mustNotReproduce).toBeUndefined() // nothing flagged on an automatic failed-run capture
    expect((await loadActiveTestCasesFor('wf_case')).map((entry) => entry.id)).toEqual(['run-f1:failed-run'])
  })

  test('a needs-fix capture bans the flagged file and values; sha256 only when the caller had the bytes', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    await recordStoredAttachment(attachmentRef('run-f2'))
    const record = await captureTestCasesFromRun(failedRunState('run-f2'), {
      origin: 'needs-fix',
      problem: 'the file is the wrong month',
      now: NOW,
      flaggedValueKeys: ['row'],
      // NO fileSha256ByStepId: the bytes were not available on-device, so the
      // honest fingerprint (filename + size) is recorded — never an invented hash.
    })
    expect(record.expect.mustNotReproduce).toEqual([
      { kind: 'file-fingerprint', stepId: 's2', filename: 'statement.pdf', sizeBytes: 1234 },
      { kind: 'extracted-value', key: 'row', value: 'October 2026' },
    ])
    expect(record.outcome.files?.[0]?.sha256).toBeUndefined()
    expect(record.expect.mustSucceed).toBe(true) // the replay must still work

    // With the bytes available (the caller hashed them), the sha256 is recorded AND banned.
    await recordStoredAttachment(attachmentRef('run-f3'))
    const hashed = await captureTestCasesFromRun(failedRunState('run-f3'), {
      origin: 'wrong',
      problem: 'wrong file entirely',
      now: NOW,
      fileSha256ByStepId: { s2: 'abc123' },
    })
    expect(hashed.outcome.files?.[0]).toMatchObject({ stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234, sha256: 'abc123' })
    expect(hashed.expect.mustNotReproduce).toEqual([{ kind: 'file-sha256', stepId: 's2', sha256: 'abc123' }])
  })

  test('"it should have stopped" flips the case to mustNotSucceed and drops mustSucceed', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    const record = await captureTestCasesFromRun(failedRunState('run-f4'), {
      origin: 'wrong',
      problem: 'this run should never have gone through',
      now: NOW,
      mustNotSucceed: true,
    })
    expect(record.expect.mustSucceed).toBe(false)
    expect(record.expect.mustNotSucceed).toBe(true)
  })

  test('re-capturing the same run with the same origin is a no-op (recovery re-records terminal states)', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    await captureTestCasesFromRun(failedRunState('run-f5'), { origin: 'failed-run', problem: 'p', now: NOW })
    await captureTestCasesFromRun(failedRunState('run-f5'), { origin: 'failed-run', problem: 'p again', now: NOW })
    expect(await loadTestCasesFor('wf_case')).toHaveLength(1)
    // A DIFFERENT origin is a different case (different expectations).
    await captureTestCasesFromRun(failedRunState('run-f5'), { origin: 'wrong', problem: 'rated', now: NOW })
    expect((await loadTestCasesFor('wf_case')).map((entry) => entry.id)).toEqual(['run-f5:failed-run', 'run-f5:wrong'])
  })

  test('the 10-active-case cap auto-retires the OLDEST ACTIVE case KNOWN TO PASS, recorded (design decision 5)', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    for (let index = 0; index < ACTIVE_TEST_CASE_CAP; index++) {
      await saveTestCase(caseRecord(`run-cap-${index}:failed-run`, `run-cap-${index}`, new Date(Date.parse('2026-11-01T00:00:00.000Z') + index * 1000).toISOString()))
    }
    // The OLDEST case (run-cap-0) is the only one with a passing replay verdict.
    await saveCaseReplayResult({ caseId: 'run-cap-0:failed-run', version: 1, status: 'pass', at: '2026-11-02T00:00:00.000Z' })
    // A FAILING verdict on another case must not make it the retirement target.
    await saveCaseReplayResult({ caseId: 'run-cap-1:failed-run', version: 1, status: 'fail', at: '2026-11-02T00:00:00.000Z' })

    // The 11th case arrives → run-cap-0 (oldest, KNOWN to pass) is auto-retired.
    await saveTestCase(caseRecord('run-cap-10:failed-run', 'run-cap-10', '2026-11-25T08:00:00.000Z'))

    const cases = await loadTestCasesFor('wf_case')
    expect(cases).toHaveLength(ACTIVE_TEST_CASE_CAP + 1)
    const retired = cases.find((entry) => entry.id === 'run-cap-0:failed-run')
    expect(retired).toMatchObject({ active: false, retiredReason: AUTO_RETIRE_REASON, retiredAt: '2026-11-25T08:00:00.000Z' })
    expect(cases.find((entry) => entry.id === 'run-cap-1:failed-run')?.active).toBe(true) // failing: never auto-retired
    expect((await loadActiveTestCasesFor('wf_case')).map((entry) => entry.id)).not.toContain('run-cap-0:failed-run')
    expect(await loadActiveTestCasesFor('wf_case')).toHaveLength(ACTIVE_TEST_CASE_CAP)
  })

  test('with NO case known to pass, the cap is exceeded honestly rather than dropping a failing blocker', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    for (let index = 0; index < ACTIVE_TEST_CASE_CAP; index++) {
      await saveTestCase(caseRecord(`run-nocap-${index}:failed-run`, `run-nocap-${index}`, new Date(Date.parse('2026-11-01T00:00:00.000Z') + index * 1000).toISOString()))
    }
    await saveTestCase(caseRecord('run-nocap-10:failed-run', 'run-nocap-10', '2026-11-25T08:00:00.000Z'))
    // 11 active: nothing was silently retired (a failing case blocks on purpose).
    expect(await loadActiveTestCasesFor('wf_case')).toHaveLength(ACTIVE_TEST_CASE_CAP + 1)
    expect((await loadTestCasesFor('wf_case')).every((entry) => entry.retiredReason === undefined)).toBe(true)
  })

  test('retireTestCase records the user retirement and its reason; unknown ids are undefined', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    await saveTestCase(caseRecord('run-ret:failed-run', 'run-ret', '2026-11-01T00:00:00.000Z'))
    const retired = await retireTestCase('wf_case', 'run-ret:failed-run', 'site no longer lists 2024', '2026-12-01T00:00:00.000Z')
    expect(retired).toMatchObject({ active: false, retiredAt: '2026-12-01T00:00:00.000Z', retiredReason: 'site no longer lists 2024' })
    expect(await loadActiveTestCasesFor('wf_case')).toEqual([])
    expect(await retireTestCase('wf_case', 'run-ret:failed-run', 'again')).toBeUndefined() // already retired
    expect(await retireTestCase('wf_case', 'run-unknown:failed-run', 'x')).toBeUndefined()
  })
})

describe('case replay result cache (task 3.3)', () => {
  test('save/load round-trips per (version, caseId); per-case lookups gather versions; clear-for-version clears only that version', async () => {
    expect(caseResultKey(2, 'c1')).toBe('2:c1')
    await saveCaseReplayResult({ caseId: 'c1', version: 1, status: 'pass', at: '2026-11-02T00:00:00.000Z' })
    await saveCaseReplayResult({ caseId: 'c1', version: 2, status: 'fail', detail: 'the October row reproduced', at: '2026-11-03T00:00:00.000Z' })
    await saveCaseReplayResult({ caseId: 'c2', version: 2, status: 'pass', at: '2026-11-03T00:00:00.000Z' })

    expect(await loadCaseReplayResult(1, 'c1')).toMatchObject({ status: 'pass' })
    expect(await loadCaseReplayResult(2, 'c1')).toMatchObject({ status: 'fail', detail: 'the October row reproduced' })
    expect(await loadCaseReplayResult(3, 'c1')).toBeUndefined()

    const forCase = await loadCaseReplayResultsForCase('c1')
    expect(forCase.map((result) => result.version).sort()).toEqual([1, 2])

    await clearCaseReplayResultsForVersion(2)
    expect(await loadCaseReplayResult(2, 'c1')).toBeUndefined()
    expect(await loadCaseReplayResult(2, 'c2')).toBeUndefined()
    expect(await loadCaseReplayResult(1, 'c1')).toMatchObject({ status: 'pass' }) // other versions untouched
    expect(Object.keys(await loadCaseReplayResults())).toHaveLength(1)
  })

  test('deleting a workflow purges its cases AND their cached results (a delete is a delete)', async () => {
    await importWorkflow(makeDoc(1, 'wf_case'))
    await importWorkflow(makeDoc(1, 'wf_keep'))
    await saveTestCase({
      id: 'run-del:failed-run',
      workflowId: 'wf_case',
      runId: 'run-del',
      version: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      dueTimeIso: null,
      origin: 'failed-run',
      problem: 'p',
      inputs: {},
      outcome: { status: 'failed-and-notified' },
      expect: { mustSucceed: true },
      active: true,
    })
    await saveTestCase({
      id: 'run-keep:failed-run',
      workflowId: 'wf_keep',
      runId: 'run-keep',
      version: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      dueTimeIso: null,
      origin: 'failed-run',
      problem: 'p',
      inputs: {},
      outcome: { status: 'failed-and-notified' },
      expect: { mustSucceed: true },
      active: true,
    })
    await saveCaseReplayResult({ caseId: 'run-del:failed-run', version: 1, status: 'fail', at: '2026-11-02T00:00:00.000Z' })
    await saveCaseReplayResult({ caseId: 'run-keep:failed-run', version: 1, status: 'pass', at: '2026-11-02T00:00:00.000Z' })
    await setRunFlag('run-del', { workflowId: 'wf_case', source: 'device' })
    await setRunFlag('run-keep', { workflowId: 'wf_keep', source: 'device' })

    await deleteWorkflowRecord('wf_case')

    expect(await loadTestCasesFor('wf_case')).toEqual([])
    expect((await loadTestCasesFor('wf_keep')).map((entry) => entry.id)).toEqual(['run-keep:failed-run'])
    expect(await loadCaseReplayResultsForCase('run-del:failed-run')).toEqual([])
    expect(await loadCaseReplayResultsForCase('run-keep:failed-run')).toHaveLength(1)
    expect(await loadRunFlag('run-del')).toBeUndefined()
    expect(await loadRunFlag('run-keep')).toBeDefined()
    expect((await loadAutonomyStates())['wf_case']).toBeUndefined() // its flag demotion never happened → no entry materialised
    expect((await loadAutonomyStates())['wf_keep']).toBeDefined()
  })
})
