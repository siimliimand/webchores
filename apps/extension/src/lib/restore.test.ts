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
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { importWorkflow, loadWorkflows, recordApproval, type WorkflowRecord } from '../lib/stores'
import type { BackupRestorePayload } from './backend'
import { planRestore, restoreSummary } from './restore'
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
