/**
 * The store-review restore test (add-store-thin-build task 1.6, design
 * decision 10; privacy-compliance spec "The review covers documents
 * delivered by the server").
 *
 * It replays EXACTLY what the reviewer's pair → restore → approve session
 * does against the seeded test account: a `GET /api/v1/sync/backup` payload
 * carrying the bundled sample document (the same file the walkthrough
 * imports, src/public/sample-workflow.json) plus one deliberately invalid
 * hand-edited version. Pinned here, end to end over the real store:
 *
 * 1. the invalid version is skipped with a NAMED validator error,
 * 2. the valid version lands as an UNAPPROVED DRAFT (the payload's
 *    `approvals`/`activeVersion` metadata is ignored),
 * 3. NOTHING runs before on-device approval — no run on demand, no
 *    schedule, and even the activation shortcut (`restoreVersion`) is
 *    refused until the approval flow has recorded a grant.
 *
 * The background's `restore-from-backup` executor itself (entrypoints/
 * background.ts ~434) is a thin loop of `fetchBackup → planRestore →
 * importWorkflow` and is NOT unit-testable in plain Node (it imports WXT's
 * `#imports`), so these tests pin the plan + store composition it runs —
 * the same three modules, wired the same way the handler wires them.
 */

import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, test } from 'vitest'
import { validateWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from './lib/storage'
import { importWorkflow, loadRunHistory, loadRunQueue, loadSchedules, loadWorkflows, recordApproval, restoreVersion, setActiveVersion, setVersionProvenance } from './lib/stores'
import { computeApprovalRequest } from './lib/approval'
import type { BackupRestorePayload } from './lib/backend'
import { planRestore, restoreSummary } from './lib/restore'
import { makeHarness } from './host/fakes'

/** The reviewer restores the SAME document the walkthrough imports. */
const SAMPLE_CLIENT_ID = 'rfc_fetch_sample'

function loadSampleDoc(): WorkflowDocument {
  const raw = JSON.parse(readFileSync(new URL('./public/sample-workflow.json', import.meta.url), 'utf8')) as unknown
  const result = validateWorkflow(raw)
  if (!result.ok) {
    throw new Error(`the bundled sample must validate: ${result.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`).join('; ')}`)
  }
  return result.doc
}

/** A raw (unvalidated, as the wire carries it) backup payload entry. */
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

/**
 * The seeded test-account backup: the sample document as version 1, plus a
 * second workflow corrupted the way a hand-edited backup can be (`writes:
 * true` — the build's steps never write). The `approvals` and
 * `activeVersion` entries are the SEEDING device's metadata: on a real
 * account they would say the other device approved v1 — the restoring
 * device must ignore both.
 */
function reviewPayload(): BackupRestorePayload {
  const sampleDoc = loadSampleDoc()
  return {
    workflows: [
      wireWorkflow({
        clientId: SAMPLE_CLIENT_ID,
        name: sampleDoc.name,
        versions: { '1': sampleDoc },
        // The seeding device's metadata — report fidelity, never a grant.
        approvals: { '1': { approvedAt: '2026-01-01T00:00:00.000Z' } },
        activeVersion: 1,
      }),
      wireWorkflow({
        clientId: 'wf_hand_edited',
        name: 'Hand-edited (invalid on purpose)',
        versions: {
          '1': { ...structuredClone(sampleDoc), id: 'wf_hand_edited', version: 1, permissions: { domains: ['www.rfc-editor.org'], writes: true } },
        },
      }),
    ],
  }
}

/** The background handler's exact composition: plan, then import every op and attach its provenance write-once (add-launch-metrics task 1.1). */
async function restoreLikeTheBackgroundDoes(payload: BackupRestorePayload): Promise<ReturnType<typeof planRestore>> {
  const plan = planRestore(payload)
  for (const op of plan.ops) {
    await importWorkflow(op.doc)
    await setVersionProvenance(op.clientId, op.version, op.provenance ?? { source: 'restore' })
  }
  return plan
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
})

describe('the reviewer restores the test account (task 1.6)', () => {
  test('the invalid version is skipped with a NAMED error; the sample still plans', () => {
    const plan = planRestore(reviewPayload())

    expect(plan.workflowIds).toEqual([SAMPLE_CLIENT_ID])
    expect(plan.ops).toHaveLength(1)
    expect(plan.ops[0]).toMatchObject({ clientId: SAMPLE_CLIENT_ID, version: 1 })

    // The skip names the workflow, the version, and the validator issue
    // (`code at path: message` — the format the reply's messages quote).
    expect(plan.invalid).toHaveLength(1)
    expect(plan.invalid[0]).toMatchObject({ clientId: 'wf_hand_edited', version: 1 })
    expect(plan.invalid[0]?.message).toContain('WRITES_FORBIDDEN')
    expect(plan.invalid[0]?.message).toMatch(/ at /)

    // The same summary line the panel renders — honest about the skip.
    expect(restoreSummary(plan)).toBe(
      'Restored 1 workflow (1 version) as unapproved drafts — approve to schedule. 1 version(s) failed validation and were skipped.',
    )
  })

  test('the restored sample lands as an UNAPPROVED DRAFT: approvals metadata ignored, no active version', async () => {
    await restoreLikeTheBackgroundDoes(reviewPayload())

    const record = (await loadWorkflows())[SAMPLE_CLIENT_ID]
    expect(record).toBeDefined()
    expect(record?.versions[1]?.doc).toEqual(loadSampleDoc()) // byte-honest verbatim upsert
    expect(record?.approvals).toEqual({}) // the payload's approvals metadata is IGNORED
    expect(record?.activeVersion).toBeUndefined() // the payload's activeVersion: 1 is IGNORED

    // The change log kind a restore actually produces is `imported`
    // (importWorkflow, the store path the executor uses) — `restored` is a
    // DIFFERENT action: rolling back to an earlier already-approved version.
    expect(record?.changeLog.at(-1)).toMatchObject({ kind: 'imported', version: 1 })

    // add-launch-metrics task 1.1: the payload carries NO provenance map,
    // and the sample's well-known id overrides the executor's `restore`
    // fallback inside the store — the same rule the record origin applies
    // (an ordinary workflow would land as `{ source: 'restore' }`).
    expect(record?.versions[1]?.provenance).toEqual({ source: 'sample' })
  })

  test('the invalid version never reaches the store: validation gates the only import path', async () => {
    const payload = reviewPayload()
    // The one validator (the import path's gate) refuses the corrupted doc.
    const invalidRaw = payload.workflows[1]!.versions['1']
    const gate = validateWorkflow(invalidRaw)
    expect(gate.ok).toBe(false)

    await restoreLikeTheBackgroundDoes(payload)
    // Only the plannable workflow exists — the executor never sees the bad doc.
    expect(Object.keys(await loadWorkflows())).toEqual([SAMPLE_CLIENT_ID])
  })

  test('nothing runs before approval: no run on demand, no schedule, no activation shortcut', async () => {
    // The harness first: it installs the MemoryDriver the restore writes to.
    const h = await makeHarness()
    await restoreLikeTheBackgroundDoes(reviewPayload())

    // On-demand run: refused — the restored record has no active version
    // (runner.ts: `has no active version to run.`).
    const demand = await h.host.runOnDemand(SAMPLE_CLIENT_ID)
    expect(demand.ok).toBe(false)
    if (!demand.ok) expect(demand.error).toContain('no active version')
    expect(await loadRunQueue()).toHaveLength(0)

    // No schedule exists for the restored workflow (restore plans none; the
    // background's `schedule-version` gate additionally refuses any schedule
    // click: approvals[1] is undefined and activeVersion is unset — the two
    // facts that handler reads; the handler itself is not unit-testable
    // because background.ts imports WXT's `#imports`).
    expect(await loadSchedules()).toEqual({})
    const record = (await loadWorkflows())[SAMPLE_CLIENT_ID]
    expect(record?.approvals[1]).toBeUndefined()
    expect(record?.activeVersion).toBeUndefined()

    // The store-level activation shortcut is refused too: restoring an
    // unapproved version as active throws `restore-without-approval`.
    await expect(restoreVersion(SAMPLE_CLIENT_ID, 1)).rejects.toMatchObject({
      name: 'StoreError',
      code: 'restore-without-approval',
    })
    expect((await loadWorkflows())[SAMPLE_CLIENT_ID]?.activeVersion).toBeUndefined()
  })

  test('after the reviewer approves on the device, the version runs — the full review loop', async () => {
    // The approval click asks Chrome for exactly computeApprovalRequest(doc):
    // the sample's per-scheme origin pair + `downloads` (its save_page step).
    const request = computeApprovalRequest(loadSampleDoc())
    // The harness first (it owns the storage), granted what approval grants.
    const h = await makeHarness({ grantedOrigins: request.origins, grantedPermissions: request.optionalPermissions })
    await restoreLikeTheBackgroundDoes(reviewPayload())
    // The same composition the approve click drives (background
    // `approve-version`: computeApprovalRequest → recordApproval →
    // setActiveVersion).
    await recordApproval(SAMPLE_CLIENT_ID, 1, {
      requestedOrigins: request.origins,
      requestedOptionalPermissions: request.optionalPermissions,
    })
    await setActiveVersion(SAMPLE_CLIENT_ID, 1)

    // The gates now PASS (approval recorded, version active): an on-demand
    // run is accepted and reaches the engine — the reviewer sees the same
    // approval screen → run → file arc as with the imported sample.
    const demand = await h.host.runOnDemand(SAMPLE_CLIENT_ID)
    expect(demand.ok).toBe(true)
    if (demand.ok) expect(demand.runId).toMatch(/^run-/)
    expect((await loadRunHistory()).some((record) => record.workflowId === SAMPLE_CLIENT_ID && record.state.trigger === 'on-demand')).toBe(true)
    expect((await loadWorkflows())[SAMPLE_CLIENT_ID]?.changeLog.some((entry) => entry.kind === 'approved' && entry.version === 1)).toBe(true)
  })
})
