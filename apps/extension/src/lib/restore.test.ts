/**
 * The backup-restore planning tests (task 9.13/A4): the pure mapping from a
 * GET /sync/backup payload to import operations. Covered: drafts arrive
 * UNAPPROVED (the payload's approval metadata is ignored — no plan output
 * carries it), schedules are never planned, a clientId CONFLICT upserts
 * versions while the store-level apply leaves the existing approval state
 * untouched, an empty backup is an honest no-op, and invalid versions are
 * skipped by name.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { validateWorkflow } from '@bwa/workflow-schema'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver, getStorageDriver } from './storage'
import {
  importWorkflow,
  loadAutonomyStates,
  loadRatings,
  loadRatingsFor,
  loadTestCasesFor,
  loadWorkflows,
  recordApproval,
  saveAutonomyState,
  saveTestCase,
  setVersionProvenance,
  STORAGE_KEYS,
  RATINGS_LIMIT,
  type RatingRecord,
  type TestCaseRecord,
  type WorkflowRecord,
} from './stores'
import type { BackupRestorePayload } from './backend'
import { mergeRestoredRatings, planRestore, restoredAutonomyState, restoredRatingRecords, restoreSummary } from './restore'
import { makeDoc } from '../host/fakes'

function fetchDoc(id: string, version: number, name?: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version,
    name: name ?? `Fetch ${id} v${version}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' }, onFail: 'stop' },
    ],
  })
}

/** A raw (unvalidated, e.g. hand-edited backup) payload entry. */
function wireWorkflow(overrides: Partial<BackupRestorePayload['workflows'][number]> & { clientId: string }): BackupRestorePayload['workflows'][number] {
  return {
    name: `WF ${overrides.clientId}`,
    versions: {},
    activeVersion: null,
    approvals: {},
    testCases: [],
    ...overrides,
  }
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
})

describe('planRestore', () => {
  test('every payload version becomes an import op; approvals metadata is IGNORED (drafts arrive unapproved)', () => {
    const v1 = fetchDoc('wf_restore', 1)
    const v2 = makeDoc({ ...structuredClone(v1), version: 2, name: 'Fetch wf_restore v2' })
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_restore',
          versions: { '1': v1, '2': v2 },
          // The backend's aggregated approval METADATA — report fidelity only.
          approvals: { '1': { approvedAt: '2026-01-01T00:00:00.000Z' }, '2': { approvedAt: '2026-02-02T00:00:00.000Z' } },
          activeVersion: 2,
        }),
      ],
    })

    expect(plan.workflowIds).toEqual(['wf_restore'])
    expect(plan.ops.map((op) => op.version)).toEqual([1, 2])
    expect(plan.ops.every((op) => op.clientId === 'wf_restore')).toBe(true)
    expect(plan.ops[0]?.doc).toEqual(v1)
    expect(plan.ops[1]?.doc).toEqual(v2)
    expect(plan.invalid).toEqual([])
    // The plan carries NO approval application: applying it must leave every
    // version without a local approval record (asserted at store level below).
  })

  test('schedules are never planned: the plan is import operations only', () => {
    const plan = planRestore({
      workflows: [wireWorkflow({ clientId: 'wf_scheduled', versions: { '1': fetchDoc('wf_scheduled', 1) } })],
    })
    // The op shape has no trigger/schedule surface at all — importWorkflow
    // (the executor) never touches the schedules store.
    expect(plan.ops).toHaveLength(1)
    expect(Object.keys(plan.ops[0] ?? {}).sort()).toEqual(['clientId', 'doc', 'version'])
  })

  test('applying the plan lands unapproved drafts (the store keeps no approval, no active version)', async () => {
    const doc = fetchDoc('wf_fresh', 3)
    const plan = planRestore({ workflows: [wireWorkflow({ clientId: 'wf_fresh', versions: { '3': doc }, activeVersion: 3, approvals: { '3': { approvedAt: '2026-01-01T00:00:00.000Z' } } })] })
    for (const op of plan.ops) await importWorkflow(op.doc)

    const record = (await loadWorkflows())['wf_fresh']
    expect(record).toBeDefined()
    expect(record?.approvals).toEqual({}) // restored versions arrive UNAPPROVED
    expect(record?.activeVersion).toBeUndefined() // activation stays a user action
    expect(record?.versions[3]?.doc).toEqual(doc)
    expect(record?.name).toBe('Fetch wf_fresh v3')
    expect(record?.changeLog.some((entry) => entry.kind === 'imported' && entry.version === 3)).toBe(true)
  })

  test('the backed-up per-version provenance rides each op (a hosted-drafted version plans as ai/hosted)', () => {
    const v1 = fetchDoc('wf_hosted', 1)
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_hosted',
          versions: { '1': v1 },
          // A version key without a doc is simply never looked up.
          provenance: { '1': { source: 'ai', route: 'hosted' }, '9': { source: 'recording' } },
        }),
      ],
    })
    expect(plan.ops[0]?.provenance).toEqual({ source: 'ai', route: 'hosted' })
  })

  test('a version without a map entry (or with a malformed one) plans WITHOUT provenance', () => {
    const v1 = fetchDoc('wf_plain', 1)
    const v2 = makeDoc({ ...structuredClone(v1), version: 2, name: 'Fetch wf_plain v2' })
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_plain',
          versions: { '1': v1, '2': v2 },
          // A null (the contract says the device never sends nulls, but a
          // hand-edited backup can) and an out-of-vocabulary source are
          // both honest absences — never coerced.
          provenance: { '1': null, '2': { source: 'nope' } } as unknown as BackupRestorePayload['workflows'][number]['provenance'],
        }),
      ],
    })
    expect(plan.ops[0]?.provenance).toBeUndefined()
    expect(plan.ops[1]?.provenance).toBeUndefined()
  })

  test('the executor composition keeps the backup provenance; a version with no map entry becomes restore', async () => {
    const v1 = fetchDoc('wf_hosted2', 1)
    const v2 = makeDoc({ ...structuredClone(v1), version: 2, name: 'Fetch wf_hosted2 v2' })
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_hosted2',
          versions: { '1': v1, '2': v2 },
          // The spec scenario: the hosted-drafted version is restored on a
          // NEW device and still says source ai, route hosted.
          provenance: { '1': { source: 'ai', route: 'hosted' } },
        }),
      ],
    })
    // The background handler's exact composition: import the doc, then the
    // WRITE-ONCE setter with the `restore` fallback (add-launch-metrics
    // design decision 1).
    for (const op of plan.ops) {
      await importWorkflow(op.doc)
      await setVersionProvenance(op.clientId, op.version, op.provenance ?? { source: 'restore' })
    }

    const record = (await loadWorkflows())['wf_hosted2']
    expect(record?.versions[1]?.provenance).toEqual({ source: 'ai', route: 'hosted' })
    expect(record?.versions[2]?.provenance).toEqual({ source: 'restore' })
  })

  test('restoring a version the device already stores never flips its provenance (write-once)', async () => {
    // The device already knows wf_conflict v1, recorded from a capture.
    await importWorkflow(fetchDoc('wf_conflict', 1), { source: 'recording' })
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_conflict',
          versions: { '1': fetchDoc('wf_conflict', 1) },
          provenance: { '1': { source: 'ai', route: 'hosted' } },
        }),
      ],
    })
    for (const op of plan.ops) {
      await importWorkflow(op.doc)
      await setVersionProvenance(op.clientId, op.version, op.provenance ?? { source: 'restore' })
    }

    // The local version's provenance stands — the setter refuses.
    expect(((await loadWorkflows())['wf_conflict'])?.versions[1]?.provenance).toEqual({ source: 'recording' })
  })

  test('a clientId conflict upserts versions and leaves the existing approval state untouched', async () => {
    // The device already knows wf_conflict v1 — approved and active.
    const localV1 = fetchDoc('wf_conflict', 1)
    await importWorkflow(localV1)
    await recordApproval('wf_conflict', 1, { requestedOrigins: ['*://*.portal.supplier.example/*'], requestedOptionalPermissions: [] })
    const { setActiveVersion } = await import('../lib/stores')
    await setActiveVersion('wf_conflict', 1)

    // The backup carries v1 (identical) + a NEW v2, with the OTHER device's
    // approval metadata attached to both.
    const backupV2 = makeDoc({ ...structuredClone(localV1), version: 2, name: 'Fetch wf_conflict v2' })
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_conflict',
          versions: { '1': localV1, '2': backupV2 },
          approvals: { '1': { approvedAt: '2025-06-01T00:00:00.000Z' }, '2': { approvedAt: '2025-07-01T00:00:00.000Z' } },
        }),
      ],
    })
    for (const op of plan.ops) await importWorkflow(op.doc)

    const record = (await loadWorkflows())['wf_conflict']
    expect(record?.approvals).toEqual({
      // The LOCAL approval record survives untouched — the backup's metadata
      // (a different device's approvedAt) never overwrites it.
      1: expect.objectContaining({ approvedAt: expect.not.stringMatching('2025-06-01') }),
    })
    expect(record?.approvals[2]).toBeUndefined() // v2 arrives unapproved
    expect(Object.keys(record?.versions ?? {}).map(Number).sort()).toEqual([1, 2]) // versions upserted (server semantics)
    expect(record?.activeVersion).toBe(1) // activation untouched
  })

  test('an empty backup is an honest no-op with an empty-store summary', () => {
    const plan = planRestore({ workflows: [] })
    expect(plan.ops).toEqual([])
    expect(plan.workflowIds).toEqual([])
    expect(restoreSummary(plan)).toBe('The backup is empty — nothing to restore.')
  })

  test('an invalid version is skipped BY NAME; the valid versions still plan', () => {
    const good = fetchDoc('wf_mixed', 1)
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_mixed',
          versions: {
            '1': good,
            '2': { ...structuredClone(good), version: 2, permissions: { domains: ['portal.supplier.example'], writes: true } },
          },
        }),
      ],
    })
    expect(plan.ops.map((op) => op.version)).toEqual([1])
    expect(plan.invalid).toHaveLength(1)
    expect(plan.invalid[0]).toMatchObject({ clientId: 'wf_mixed', version: 2 })
    expect(plan.invalid[0]?.message).toContain('WRITES_FORBIDDEN')
    expect(restoreSummary(plan)).toContain('1 version(s) failed validation')
  })

  test('an entirely invalid backup plans nothing and says so', () => {
    const broken = { id: 'wf_broken', schema: '0.9', version: 1, steps: [] }
    const plan = planRestore({ workflows: [wireWorkflow({ clientId: 'wf_broken', versions: { '1': broken } })] })
    expect(plan.ops).toEqual([])
    expect(plan.workflowIds).toEqual([])
    expect(restoreSummary(plan)).toContain('Nothing could be restored')
    expect(restoreSummary(plan)).toContain('failed validation')
  })

  test('the success summary names the count and the approve-to-schedule next step', () => {
    const plan = planRestore({
      workflows: [
        wireWorkflow({ clientId: 'wf_a', versions: { '1': fetchDoc('wf_a', 1), '2': makeDoc({ ...structuredClone(fetchDoc('wf_a', 1)), version: 2 }) } }),
        wireWorkflow({ clientId: 'wf_b', versions: { '4': fetchDoc('wf_b', 4) } }),
      ],
    })
    expect(restoreSummary(plan)).toBe('Restored 2 workflows (3 versions) as unapproved drafts — approve to schedule.')
  })

  test('unsortable version keys never crash the plan', () => {
    const plan = planRestore({
      workflows: [wireWorkflow({ clientId: 'wf_keys', versions: { '10': fetchDoc('wf_keys', 10), '2': fetchDoc('wf_keys', 2) } })],
    })
    // Numeric ordering, not lexicographic ("10" before "2" lexicographically).
    expect(plan.ops.map((op) => op.version)).toEqual([2, 10])
  })
})

/* ------------------------------------------------------------------ */
/* Autonomy data (add-ratings-and-autonomy task 5.1)                    */
/* ------------------------------------------------------------------ */

describe('planRestore autonomy data', () => {
  test('a workflow with three active cases at level 3 plans all of them with its ratings and level', () => {
    const cases: unknown[] = [1, 2, 3].map((n) => ({
      id: `run-${n}:failed-run`,
      workflowId: 'wf_cases',
      runId: `run-${n}`,
      version: 3,
      createdAt: '2026-01-0' + n + 'T00:00:00.000Z',
      dueTimeIso: null,
      origin: 'failed-run',
      problem: `Run failed (${n})`,
      inputs: { account: 'AC-1' },
      outcome: { status: 'failed-and-notified', failureCode: 'text-visible' },
      expect: { mustSucceed: true },
      active: true,
    }))
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_cases',
          versions: { '3': fetchDoc('wf_cases', 3) },
          testCases: cases,
          ratings: [
            { runId: 'run-1', version: 3, verdict: 'good', at: '2026-01-05T00:00:00.000Z' },
            { runId: 'run-2', version: 3, verdict: 'needs-fix', note: 'wrong column', at: '2026-01-06T00:00:00.000Z' },
          ],
          autonomy: { level: 3 },
        }),
      ],
    })
    expect(plan.workflowIds).toEqual(['wf_cases'])
    expect(plan.workflows).toHaveLength(1)
    expect(plan.workflows[0]?.testCases).toHaveLength(3)
    expect(plan.workflows[0]?.ratings).toHaveLength(2)
    expect(plan.workflows[0]?.autonomy).toEqual({ level: 3 })
    // The case records keep their ids verbatim (the replay-result cache's key half).
    expect(plan.workflows[0]?.testCases.map((testCase) => testCase.id)).toEqual(['run-1:failed-run', 'run-2:failed-run', 'run-3:failed-run'])
  })

  test('a case restored WITH its retired state stays retired; garbage records are skipped honestly', () => {
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_mixed',
          versions: { '1': fetchDoc('wf_mixed', 1) },
          testCases: [
            {
              id: 'run-ok:failed-run',
              workflowId: 'wf_OTHER_DEVICE_ID',
              runId: 'run-ok',
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              dueTimeIso: null,
              origin: 'needs-fix',
              problem: 'user said: needs a fix',
              inputs: {},
              outcome: { status: 'succeeded' },
              expect: { mustSucceed: true },
              active: false,
              retiredAt: '2026-02-01T00:00:00.000Z',
              retiredReason: 'site no longer lists 2024',
            },
            { not: 'a case record' },
            null,
          ],
        }),
      ],
    })
    const restored = plan.workflows[0]?.testCases ?? []
    expect(restored).toHaveLength(1)
    expect(restored[0]?.active).toBe(false) // retired state rides along
    expect(restored[0]?.retiredReason).toBe('site no longer lists 2024')
    expect(restored[0]?.workflowId).toBe('wf_mixed') // re-pointed at THIS clientId
  })

  test('an unknown autonomy level (or none) plans no autonomy — the store default applies on restore', () => {
    const legacy = planRestore({ workflows: [wireWorkflow({ clientId: 'wf_legacy', versions: { '1': fetchDoc('wf_legacy', 1) } })] })
    expect(legacy.workflows[0]?.autonomy).toBeUndefined()

    const lying = planRestore({
      workflows: [wireWorkflow({ clientId: 'wf_lying', versions: { '1': fetchDoc('wf_lying', 1) }, autonomy: { level: 1 as 0 | 2 | 3 } })],
    })
    // 1 has no meaning on the read-only ladder — not a level a device could have stored.
    expect(lying.workflows[0]?.autonomy).toBeUndefined()
  })

  test('restoredRatingRecords re-attaches the workflow id; mergeRestoredRatings keeps local verdicts and appends new runs', () => {
    const wireRatings = [
      { runId: 'run-a', version: 1, verdict: 'wrong' as const, note: 'it should have stopped', at: '2026-01-01T00:00:00.000Z' },
      { runId: 'run-b', version: 1, verdict: 'good' as const, at: '2026-01-02T00:00:00.000Z' },
    ]
    const restored = restoredRatingRecords('wf_x', wireRatings)
    expect(restored).toHaveLength(2)
    expect(restored.every((rating) => rating.workflowId === 'wf_x')).toBe(true)

    const local: RatingRecord[] = [
      { runId: 'run-a', workflowId: 'wf_x', version: 1, verdict: 'good', at: '2026-01-03T00:00:00.000Z' },
    ]
    const merged = mergeRestoredRatings(local, restored)
    // run-a keeps the LOCAL record; run-b is appended.
    expect(merged.map((rating) => rating.runId)).toEqual(['run-a', 'run-b'])
    expect(merged[0]?.verdict).toBe('good')
  })

  test('restoredAutonomyState sets exactly the backed-up level (never higher) and explains itself', () => {
    const state = restoredAutonomyState(3, '2026-01-01T00:00:00.000Z')
    expect(state).toEqual({ level: 3, cleanStreak: 0, since: '2026-01-01T00:00:00.000Z', reason: 'restored from backup' })
    expect(restoredAutonomyState(0, '2026-01-01T00:00:00.000Z').level).toBe(0)
  })
})

describe('the restored autonomy data lands in the stores (the executor round trip)', () => {
  test('cases, ratings and the level come back with the workflow; the level is exactly the backed-up one', async () => {
    const caseRecord: TestCaseRecord = {
      id: 'run-r:failed-run',
      workflowId: 'wf_back',
      runId: 'run-r',
      version: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
      dueTimeIso: null,
      origin: 'failed-run',
      problem: 'Run failed',
      inputs: { account: 'AC-9' },
      outcome: { status: 'failed-and-notified' },
      expect: { mustSucceed: true },
      active: true,
    }
    const plan = planRestore({
      workflows: [
        wireWorkflow({
          clientId: 'wf_back',
          versions: { '3': fetchDoc('wf_back', 3) },
          testCases: [caseRecord],
          ratings: [{ runId: 'run-r', version: 3, verdict: 'needs-fix', at: '2026-01-02T00:00:00.000Z' }],
          autonomy: { level: 3 },
        }),
      ],
    })
    // The background executor's shape: import, then saveTestCase per record,
    // merge ratings (capped at the store's newest-100 rule), and the direct
    // autonomy-state save with the restored level.
    for (const op of plan.ops) await importWorkflow(op.doc)
    const extras = plan.workflows[0]
    for (const record of extras?.testCases ?? []) await saveTestCase(record)
    await saveAutonomyState('wf_back', restoredAutonomyState(extras?.autonomy?.level ?? 2, '2026-01-01T00:00:00.000Z'))
    const existing = await loadRatings()
    existing['wf_back'] = mergeRestoredRatings(existing['wf_back'] ?? [], restoredRatingRecords('wf_back', extras?.ratings ?? [])).slice(-RATINGS_LIMIT)
    await getStorageDriver().set(STORAGE_KEYS.ratings, existing)

    const cases = await loadTestCasesFor('wf_back')
    expect(cases).toHaveLength(1)
    expect(cases[0]?.id).toBe('run-r:failed-run')
    const ratings = await loadRatingsFor('wf_back')
    expect(ratings).toHaveLength(1)
    expect(ratings[0]?.workflowId).toBe('wf_back')
    const states = await loadAutonomyStates()
    expect(states['wf_back']?.level).toBe(3)
  })
})

/* ------------------------------------------------------------------ */
/* Store-level sanity for the summary workflow                          */
/* ------------------------------------------------------------------ */

describe('the full restore round trip (plan → import → record shape)', () => {
  test('a restored record is byte-honest about what arrived', async () => {
    const doc = fetchDoc('wf_round', 5, 'Round trip')
    const plan = planRestore({ workflows: [wireWorkflow({ clientId: 'wf_round', name: 'Round trip', versions: { '5': doc } })] })
    for (const op of plan.ops) await importWorkflow(op.doc)
    const workflows = await loadWorkflows()
    const record: WorkflowRecord | undefined = workflows['wf_round']
    expect(record?.versions[5]?.doc).toEqual(doc)
    expect(validateWorkflow(doc).ok).toBe(true)
  })
})
