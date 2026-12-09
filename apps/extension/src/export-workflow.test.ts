/**
 * Export/import round-trip tests (task 1.3 of add-store-thin-build,
 * workflow-schema spec scenario "Export and import round-trip").
 *
 * Two layers are pinned here:
 *
 * 1. STORE ROUND-TRIP: export = read the stored version doc from the
 *    record (`loadWorkflowRecord` + `resolveExportVersion`, exactly what
 *    the background's `export-workflow` handler does); import = the same
 *    path the UI uses (`validateWorkflow` + `importWorkflow` in lib/stores).
 *    The spec requires the document to survive unchanged AND arrive as a
 *    draft: an upserted version with NO approvals entry and `activeVersion`
 *    unset (WorkflowRecord in lib/stores.ts) — nothing may run until the
 *    next device approves it.
 *
 * 2. THE PURE PANEL PIECES: the `<workflow-id>.v<n>.json` filename
 *    derivation and the blob-anchor download sequence in ExportControl.tsx
 *    (that module deliberately avoids `#imports`/api.ts so it stays
 *    importable in plain Node).
 *
 * Runs against the MemoryDriver like stores.test.ts (pure Node).
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { exportFilename, saveTextAs, SAMPLE_WORKFLOW_FILENAME, type SaveTextDeps } from './entrypoints/sidepanel/components/ExportControl'
import { MemoryDriver, setStorageDriver } from './lib/storage'
import { importWorkflow, loadWorkflowRecord, newestVersionOf, resolveExportVersion, STORAGE_KEYS, type WorkflowRecord } from './lib/stores'

function rawDoc(id: string): Record<string, unknown> {
  return {
    id,
    schema: '1.0',
    version: 1,
    name: `Workflow ${id}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: 'https://portal.supplier.example/statements',
        expect: { textVisible: 'Statements' },
      },
    ],
  }
}

function makeDoc(id: string): WorkflowDocument {
  const raw = rawDoc(id)
  const result = validateWorkflow(raw)
  expect(result.ok, `fixture doc must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return workflowDocumentSchema.parse(raw)
}

/** The export half of the background's `export-workflow` handler, verbatim. */
function exportDoc(record: WorkflowRecord, requested?: number): WorkflowDocument | undefined {
  const version = resolveExportVersion(record, requested)
  return version === undefined ? undefined : record.versions[version]?.doc
}

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('export → import round-trip (spec scenario)', () => {
  test('the document survives unchanged and arrives as a draft (no approvals entry, activeVersion unset)', async () => {
    const doc = makeDoc('rfc_fetch_sample')

    // First import: the version exists but is UNAPPROVED (no activeVersion).
    const imported = await importWorkflow(doc)
    expect(imported.activeVersion).toBeUndefined()

    // EXPORT: the background resolves the version (nothing active → the
    // newest) and replies with the stored document verbatim.
    const record = await loadWorkflowRecord(doc.id)
    expect(record).toBeDefined()
    const exported = exportDoc(record as WorkflowRecord)
    expect(exported).toEqual(doc)

    // The file bytes the panel writes are the document, exactly — parsing
    // them back adds nothing and drops nothing (byte-stable at the
    // JSON-data level).
    const fileText = JSON.stringify(exported, null, 2)
    const fromFile = JSON.parse(fileText) as unknown
    expect(fromFile).toEqual(doc)

    // IMPORT: the same path the UI uses — the panel sends the parsed doc
    // untrusted, the background validates it, then the store imports it.
    const validation = validateWorkflow(fromFile)
    expect(validation.ok).toBe(true)
    expect(validation.ok && validation.doc).toEqual(doc)
    const reimported = await importWorkflow((validation as { ok: true; doc: WorkflowDocument }).doc)

    // Draft arrival: version upserted, doc unchanged, NO approvals entry,
    // activeVersion still unset — nothing runs until this device approves.
    expect(reimported.versions[doc.version]?.doc).toEqual(doc)
    expect(reimported.approvals).toEqual({})
    expect(reimported.activeVersion).toBeUndefined()
    expect(reimported.changeLog.at(-1)?.kind).toBe('imported')
  })

  test('an APPROVED workflow exports its active version and re-imports as a fresh draft', async () => {
    const doc = makeDoc('wf_approved')

    // Build an approved + active record through the real store functions.
    await importWorkflow(doc)
    await importWorkflow({ ...doc, version: 2, steps: doc.steps })
    const withTwo = await loadWorkflowRecord(doc.id)
    // Approval bookkeeping directly through the store seam the approval
    // flow uses (recordApproval is exercised elsewhere; the export side
    // only reads).
    const record = withTwo as WorkflowRecord
    record.approvals[2] = { approvedAt: '2026-12-09T10:00:00.000Z', requestedOrigins: [], requestedOptionalPermissions: [] }
    record.activeVersion = 2
    await driver.set(STORAGE_KEYS.workflows, { [doc.id]: record })

    // No explicit version requested → the ACTIVE one (v2) exports.
    const after = await loadWorkflowRecord(doc.id)
    const exported = exportDoc(after as WorkflowRecord)
    expect(exported?.version).toBe(2)

    // Re-importing the file upserts version 2 again WITHOUT touching the
    // approval bookkeeping's meaning: the new arrival itself is a draft —
    // the previous approvals record stays but activeVersion is untouched
    // by import (only the approval flow sets it).
    const validation = validateWorkflow(JSON.parse(JSON.stringify(exported)) as unknown)
    expect(validation.ok).toBe(true)
    const reimported = await importWorkflow((validation as { ok: true; doc: WorkflowDocument }).doc)
    expect(reimported.versions[2]?.doc).toEqual(exported)
    expect(reimported.changeLog.at(-1)?.kind).toBe('imported')
    // Import never flips activeVersion or adds approvals — that is the
    // approval screen's job on the importing device.
    expect(reimported.activeVersion).toBe(2)
    expect(reimported.approvals[1]).toBeUndefined()
  })
})

describe('version resolution (the export handler pick)', () => {
  test('newestVersionOf: highest key wins regardless of insertion order and string keys', () => {
    const record = { versions: { '2': { doc: makeDoc('wf_a') }, '11': { doc: makeDoc('wf_a') }, '1': { doc: makeDoc('wf_a') } } } as unknown as WorkflowRecord
    expect(newestVersionOf(record)).toBe(11)
    expect(newestVersionOf({ versions: {} } as unknown as WorkflowRecord)).toBeUndefined()
  })

  test('resolveExportVersion: explicit request wins, then active, then newest', async () => {
    const doc = makeDoc('wf_pick')
    await importWorkflow(doc)
    const record = (await loadWorkflowRecord(doc.id)) as WorkflowRecord

    // Fresh import: nothing active → the newest (and only) version.
    expect(resolveExportVersion(record)).toBe(1)
    // Explicit request passes through even when nothing is active.
    expect(resolveExportVersion(record, 1)).toBe(1)
    // Unknown record → nothing to resolve.
    expect(resolveExportVersion({ id: 'wf_x', name: 'X', versions: {}, approvals: {}, changeLog: [] })).toBeUndefined()

    // Once active, the active version is the default export target.
    record.activeVersion = 1
    expect(resolveExportVersion(record)).toBe(1)
    expect(resolveExportVersion(record, 7)).toBe(7)
  })
})

/* ------------------------------------------------------------------ */
/* Pure panel pieces (ExportControl.tsx)                               */
/* ------------------------------------------------------------------ */

/** Records the download sequence instead of touching the DOM. */
class FakeSaveDeps implements SaveTextDeps {
  readonly urls: string[] = []
  readonly revoked: string[] = []
  readonly downloads: Array<{ url: string; filename: string }> = []
  /** The wrapped blobs' byte sizes (proves a Blob was really created). */
  readonly blobSizes: number[] = []
  private next = 0

  createObjectUrl(blob: Blob): string {
    this.blobSizes.push(blob.size)
    this.urls.push(`blob:fake/${this.next++}`)
    return this.urls[this.urls.length - 1] ?? ''
  }

  triggerDownload(url: string, filename: string): void {
    this.downloads.push({ url, filename })
  }

  revokeObjectUrl(url: string): void {
    this.revoked.push(url)
  }
}

describe('exportFilename', () => {
  test('builds <workflow-id>.v<n>.json', () => {
    expect(exportFilename('rfc_fetch_sample', 1)).toBe('rfc_fetch_sample.v1.json')
    expect(exportFilename('e2e_golden_path', 12)).toBe('e2e_golden_path.v12.json')
  })
})

describe('saveTextAs (the blob + anchor download)', () => {
  test('saves the text under the filename and always revokes the blob URL', () => {
    const deps = new FakeSaveDeps()
    saveTextAs('{"id":"wf_a"}', 'wf_a.v1.json', deps)
    expect(deps.downloads).toEqual([{ url: deps.urls[0], filename: 'wf_a.v1.json' }])
    expect(deps.blobSizes).toEqual([Buffer.byteLength('{"id":"wf_a"}')])
    // The URL is revoked even though the "click" succeeded — no blob leak.
    expect(deps.revoked).toEqual(deps.urls)
  })

  test('revokes the URL when the download throws', () => {
    const deps = new FakeSaveDeps()
    deps.triggerDownload = () => {
      throw new Error('download refused')
    }
    expect(() => saveTextAs('x', 'x.json', deps)).toThrow('download refused')
    expect(deps.revoked).toEqual(deps.urls)
  })

  test('the payload is a JSON blob (Node Blob reads it back)', async () => {
    const deps = new FakeSaveDeps()
    const blobs: Blob[] = []
    deps.createObjectUrl = (blob) => {
      blobs.push(blob)
      return 'blob:fake'
    }
    saveTextAs('{"id":"wf_a"}', 'wf_a.v1.json', deps)
    expect(blobs).toHaveLength(1)
    expect(blobs[0]?.type).toBe('application/json')
    expect(await blobs[0]?.text()).toBe('{"id":"wf_a"}')
  })

  test('the sample file keeps its package filename (task 1.2)', () => {
    expect(SAMPLE_WORKFLOW_FILENAME).toBe('sample-workflow.json')
  })
})
