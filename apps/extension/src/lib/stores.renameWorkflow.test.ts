/*
 * Tests for the guided builder's two additive workflow-store helpers
 * (add-guided-builder session/protocol task, Gaps 1 + 4):
 *
 * - `renameWorkflow` — the DIRECT settings control (no AI anywhere):
 *   trims, refuses empty/over-long names, mutates only the record's display
 *   name, refuses an unknown workflow honestly;
 * - `loadLatestApprovedWorkflowDoc` — the EDIT session's baseline: the
 *   latest APPROVED version's doc + the next free version (newest + 1, so
 *   the edit draft never overwrites an existing unapproved draft).
 *
 * Run against the MemoryDriver exclusively, like stores.test.ts.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from './storage'
import { importWorkflow, loadLatestApprovedWorkflowDoc, loadWorkflowRecord, renameWorkflow, WORKFLOW_NAME_MAX_LENGTH } from './stores'

function rawDoc(id: string, version: number): Record<string, unknown> {
  return {
    id,
    schema: '1.0',
    version,
    name: `Workflow ${id}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      {
        id: `s${version}`,
        type: 'navigate',
        url: 'https://portal.supplier.example/statements',
        expect: { textVisible: 'Statements' },
      },
    ],
  }
}

function makeDoc(id: string, version: number): WorkflowDocument {
  const raw = rawDoc(id, version)
  const result = validateWorkflow(raw)
  expect(result.ok, `fixture doc must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return workflowDocumentSchema.parse(raw)
}

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('renameWorkflow (the direct rename control, no AI)', () => {
  test('trims the name and mutates only the record display name', async () => {
    await importWorkflow(makeDoc('wf_a', 1))
    const result = await renameWorkflow('wf_a', '  Monthly statements  ')
    expect(result).toEqual({ ok: true })
    const record = await loadWorkflowRecord('wf_a')
    expect(record?.name).toBe('Monthly statements')
    // The version documents keep their own names (history stays untouched).
    expect(record?.versions[1]?.doc.name).toBe('Workflow wf_a')
  })

  test('refuses an empty or whitespace-only name', async () => {
    await importWorkflow(makeDoc('wf_a', 1))
    expect(await renameWorkflow('wf_a', '')).toEqual({ ok: false, error: 'Give the workflow a name.' })
    expect(await renameWorkflow('wf_a', '   ')).toEqual({ ok: false, error: 'Give the workflow a name.' })
    expect((await loadWorkflowRecord('wf_a'))?.name).toBe('Workflow wf_a')
  })

  test('refuses a name over the 120-character cap', async () => {
    await importWorkflow(makeDoc('wf_a', 1))
    const result = await renameWorkflow('wf_a', 'x'.repeat(WORKFLOW_NAME_MAX_LENGTH + 1))
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('120')
    // The cap itself is accepted.
    expect((await renameWorkflow('wf_a', 'x'.repeat(WORKFLOW_NAME_MAX_LENGTH))).ok).toBe(true)
  })

  test('refuses an unknown workflow honestly', async () => {
    const result = await renameWorkflow('wf_missing', 'Whatever')
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('wf_missing')
  })
})

describe('loadLatestApprovedWorkflowDoc (the edit session baseline)', () => {
  test('picks the LATEST approved version and computes nextVersion from the newest', async () => {
    await importWorkflow(makeDoc('wf_a', 1))
    await importWorkflow(makeDoc('wf_a', 2)) // an unapproved draft above the approved one
    const { recordApproval } = await import('./stores')
    await recordApproval('wf_a', 1, { requestedOrigins: ['https://portal.supplier.example/*'], requestedOptionalPermissions: [] })
    const baseline = await loadLatestApprovedWorkflowDoc('wf_a')
    expect(baseline).not.toBeNull()
    expect(baseline?.doc.version).toBe(1)
    expect(baseline?.doc.id).toBe('wf_a')
    // The next free version skips the unapproved draft: newest (2) + 1.
    expect(baseline?.nextVersion).toBe(3)
  })

  test('prefers the HIGHEST approved version when several are approved', async () => {
    await importWorkflow(makeDoc('wf_a', 1))
    await importWorkflow(makeDoc('wf_a', 2))
    const { recordApproval } = await import('./stores')
    await recordApproval('wf_a', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await recordApproval('wf_a', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    const baseline = await loadLatestApprovedWorkflowDoc('wf_a')
    expect(baseline?.doc.version).toBe(2)
    expect(baseline?.nextVersion).toBe(3)
  })

  test('null when the workflow is unknown or nothing was ever approved', async () => {
    expect(await loadLatestApprovedWorkflowDoc('wf_missing')).toBeNull()
    await importWorkflow(makeDoc('wf_a', 1)) // imported, never approved
    expect(await loadLatestApprovedWorkflowDoc('wf_a')).toBeNull()
  })
})
