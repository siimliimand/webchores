/**
 * The connector-draft pull's unit tests (add-chat-connector task 4.2 —
 * design decision 5 "the pull path reuses restore"): validate → import as
 * an unapproved draft → ack, the invalid-draft path (ack + visible reason,
 * NO import), the (id, version) no-op dedupe, the new-workflow-record case,
 * and the wire failures. A scripted fake backend (the backend.test.ts fake
 * style) + the REAL stores over MemoryDriver — the heartbeat.test.ts
 * harness pattern.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { BackendError, type ConnectorDraftWire } from '../lib/backend'
import { importWorkflow, loadDeviceNotices, loadWorkflows } from '../lib/stores'
import { pullConnectorDrafts, connectorDraftInvalidReason, CONNECTOR_DRAFT_PROVENANCE } from './connector-pull'

/* ------------------------------------------------------------------ */
/* Fakes + fixtures                                                     */
/* ------------------------------------------------------------------ */

/** Scripted backend: records every call, answers from the test's queues. */
class FakeConnectorBackend {
  readonly ackCalls: string[][] = []
  listError: BackendError | null = null
  ackError: BackendError | null = null
  drafts: ConnectorDraftWire[] = []

  readonly backend = {
    listConnectorDrafts: async (): Promise<{ drafts: ConnectorDraftWire[] }> => {
      if (this.listError !== null) throw this.listError
      return { drafts: this.drafts }
    },
    ackConnectorDrafts: async (ids: string[]): Promise<{ ok: boolean }> => {
      if (this.ackError !== null) throw this.ackError
      this.ackCalls.push(ids)
      return { ok: true }
    },
  } as unknown as import('../lib/backend').BackendClient
}

function draft(id: string, document: unknown, workflowClientId = 'wf_portal'): ConnectorDraftWire {
  return { id, recordingId: `rec_${id}`, workflowClientId, document, createdAt: '2026-12-10T08:00:00.000Z' }
}

function rawDoc(id: string, version: number, name: string): Record<string, unknown> {
  return {
    id,
    schema: '1.0',
    version,
    name,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' } },
    ],
  }
}

function makeDoc(id: string, version: number, name: string): WorkflowDocument {
  const raw = rawDoc(id, version, name)
  const result = validateWorkflow(raw)
  expect(result.ok, `fixture doc must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return workflowDocumentSchema.parse(raw)
}

/** A page step without an expected result — the teaching-loop spec's own invalid-draft scenario; the error names the step. */
const INVALID_RAW: Record<string, unknown> = {
  id: 'wf_portal',
  schema: '1.0',
  version: 3,
  name: 'From chat',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [{ id: 's_bad', type: 'navigate', url: 'https://portal.supplier.example/statements' }],
}

let backend: FakeConnectorBackend

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  backend = new FakeConnectorBackend()
})

/* ------------------------------------------------------------------ */
/* The happy path: validate → import → ack                              */
/* ------------------------------------------------------------------ */

describe('pullConnectorDrafts', () => {
  test('a valid draft is imported as an UNAPPROVED version with connector provenance and acked', async () => {
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    backend.drafts = [draft('d1', makeDoc('wf_portal', 2, 'Portal — from chat'))]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date('2026-12-10T08:01:00.000Z') })

    expect(outcome).toEqual({ pulled: 1, imported: 1, skipped: 0, mismatched: 0, versionTaken: 0, invalid: 0 })
    const workflows = await loadWorkflows()
    const record = workflows['wf_portal']
    expect(record?.versions[2]?.doc.name).toBe('Portal — from chat')
    // Task 4.3: the SAME provenance shape route B stamps, with route 'connector'.
    expect(record?.versions[2]?.provenance).toEqual({ source: 'ai', route: 'connector' })
    // Unapproved: no approval record, nothing active — the approval screen is the user's step.
    expect(record?.approvals[2]).toBeUndefined()
    expect(record?.activeVersion).toBeUndefined()
    // Exactly one ack with the draft's id (contract 3 — the server deletes it).
    expect(backend.ackCalls).toEqual([['d1']])
  })

  test('a draft whose id matches no local workflow becomes a NEW workflow record, still unapproved', async () => {
    backend.drafts = [draft('d_new', makeDoc('wf_fresh', 1, 'Fresh from chat'), 'wf_fresh')]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })

    expect(outcome).toEqual({ pulled: 1, imported: 1, skipped: 0, mismatched: 0, versionTaken: 0, invalid: 0 })
    const record = (await loadWorkflows())['wf_fresh']
    expect(record).toBeDefined()
    expect(record?.name).toBe('Fresh from chat')
    // Falls out of the same import path: the record's origin is the
    // provenance source ('ai') and NOTHING is approved or active.
    expect(record?.origin).toBe('ai')
    expect(record?.approvals).toEqual({})
    expect(record?.activeVersion).toBeUndefined()
    expect(record?.versions[1]?.provenance).toEqual(CONNECTOR_DRAFT_PROVENANCE)
    expect(backend.ackCalls).toEqual([['d_new']])
  })

  test('an invalid draft is acked, NOT imported, and named in a device notice with the reason', async () => {
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    const validation = validateWorkflow(INVALID_RAW)
    if (validation.ok) throw new Error('fixture doc must NOT validate')
    backend.drafts = [draft('d_bad', INVALID_RAW)]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date('2026-12-10T08:01:00.000Z') })

    expect(outcome).toEqual({ pulled: 1, imported: 0, skipped: 0, mismatched: 0, versionTaken: 0, invalid: 1 })
    // Acked anyway: the server must stop holding a draft the device refused.
    expect(backend.ackCalls).toEqual([['d_bad']])
    // Nothing was stored.
    const record = (await loadWorkflows())['wf_portal']
    expect(Object.keys(record?.versions ?? {})).toEqual(['1'])
    // The visible reason (device-sync spec): workflow name/step context + the named error.
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'connector-draft-invalid', workflowId: 'wf_portal', workflowName: 'Portal' })
    const expectedReason = connectorDraftInvalidReason('Portal', validation.errors[0]!)
    expect(notices[0]?.text).toBe(expectedReason)
    expect(notices[0]?.text).toContain('not imported')
    // The workflow name and the step context are IN the sentence (the
    // notices card renders only the text).
    expect(notices[0]?.text).toContain('Portal')
    expect(notices[0]?.text).toContain('s_bad')
  })

  test('the (id, version) dedupe: an already-stored version is a NO-OP import, still acked (soak finding 5)', async () => {
    const stored = makeDoc('wf_portal', 2, 'Portal — already here')
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    await importWorkflow(stored, { source: 'ai', route: 'own-key' })
    const before = (await loadWorkflows())['wf_portal']?.versions[2]
    backend.drafts = [draft('d_dup', stored)]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date('2026-12-10T09:00:00.000Z') })

    expect(outcome).toEqual({ pulled: 1, imported: 0, skipped: 1, mismatched: 0, versionTaken: 0, invalid: 0 })
    expect(backend.ackCalls).toEqual([['d_dup']])
    // Nothing changed: the write-once provenance keeps the route that
    // created the version, `importedAt` is untouched, no change-log churn.
    const after = (await loadWorkflows())['wf_portal']?.versions[2]
    expect(after?.importedAt).toBe(before?.importedAt)
    expect(after?.provenance).toEqual({ source: 'ai', route: 'own-key' })
  })

  test('a draft whose document id differs from the shared recording is NOT imported: notice + ack, unrelated workflow untouched', async () => {
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    await importWorkflow(makeDoc('wf_other', 1, 'Other'))
    backend.drafts = [draft('d_mis', makeDoc('wf_other', 2, 'Hijack'), 'wf_portal')]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date('2026-12-10T08:01:00.000Z') })

    expect(outcome).toEqual({ pulled: 1, imported: 0, skipped: 0, mismatched: 1, versionTaken: 0, invalid: 0 })
    expect(backend.ackCalls).toEqual([['d_mis']])
    const workflows = await loadWorkflows()
    expect(workflows['wf_other']?.versions[2]).toBeUndefined()
    expect(workflows['wf_portal']?.versions[2]).toBeUndefined()
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.kind).toBe('connector-draft-invalid')
    expect(notices[0]?.workflowId).toBe('wf_portal')
    expect(notices[0]?.text).toContain('does not match')
  })

  test('a DIFFERENT document at an existing version is not dropped silently: notice + ack, stored version untouched', async () => {
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    await importWorkflow(makeDoc('wf_portal', 2, 'Portal v2'), { source: 'ai', route: 'own-key' })
    backend.drafts = [draft('d_clash', makeDoc('wf_portal', 2, 'Portal — chat version'))]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date('2026-12-10T08:01:00.000Z') })

    expect(outcome).toEqual({ pulled: 1, imported: 0, skipped: 0, mismatched: 0, versionTaken: 1, invalid: 0 })
    expect(backend.ackCalls).toEqual([['d_clash']])
    expect((await loadWorkflows())['wf_portal']?.versions[2]?.doc.name).toBe('Portal v2')
    const notices = await loadDeviceNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.kind).toBe('connector-draft-invalid')
    expect(notices[0]?.text).toContain('version 2 already exists')
    expect(notices[0]?.text).toContain('higher version')
  })

  test('a mixed batch imports/skips/rejects each draft and acks every id in ONE call', async () => {
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    await importWorkflow(makeDoc('wf_other', 1, 'Other'))
    await importWorkflow(makeDoc('wf_other', 2, 'Other v2'))
    backend.drafts = [
      draft('d_new', makeDoc('wf_portal', 2, 'Portal — from chat')),
      draft('d_dup', makeDoc('wf_other', 2, 'Other v2'), 'wf_other'),
      draft('d_bad', INVALID_RAW),
    ]

    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })

    expect(outcome).toEqual({ pulled: 3, imported: 1, skipped: 1, mismatched: 0, versionTaken: 0, invalid: 1 })
    expect(backend.ackCalls).toEqual([['d_new', 'd_dup', 'd_bad']])
  })

  test('an empty draft list acks nothing and touches nothing', async () => {
    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })
    expect(outcome).toEqual({ pulled: 0, imported: 0, skipped: 0, mismatched: 0, versionTaken: 0, invalid: 0 })
    expect(backend.ackCalls).toEqual([])
    expect(await loadDeviceNotices()).toEqual([])
  })

  /* ---------------------------------------------------------------- */
  /* Wire failures: the heartbeat decides what each kind means         */
  /* ---------------------------------------------------------------- */

  test('a failed GET propagates (network → the heartbeat retries next beat) and acks nothing', async () => {
    backend.listError = new BackendError('network', null, 'The backend could not be reached: offline')
    backend.drafts = [draft('d1', makeDoc('wf_portal', 2, 'Portal — from chat'))]

    await expect(pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })).rejects.toMatchObject({
      name: 'BackendError',
      kind: 'network',
    })
    expect(backend.ackCalls).toEqual([])
    expect(await loadDeviceNotices()).toEqual([])
  })

  test('a failed ack propagates: the drafts stay unacked and the next pull is a no-op re-run', async () => {
    await importWorkflow(makeDoc('wf_portal', 1, 'Portal'))
    backend.drafts = [draft('d1', makeDoc('wf_portal', 2, 'Portal — from chat'))]
    backend.ackError = new BackendError('network', null, 'The backend could not be reached: offline')

    await expect(pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })).rejects.toMatchObject({
      name: 'BackendError',
      kind: 'network',
    })

    // The import DID happen (the ack is the only thing owed) — the retry
    // then hits the (id, version) dedupe and only re-acks.
    backend.ackError = null
    const outcome = await pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })
    expect(outcome).toEqual({ pulled: 1, imported: 0, skipped: 1, mismatched: 0, versionTaken: 0, invalid: 0 })
    expect(backend.ackCalls).toEqual([['d1']])
  })

  test('401/410 propagate untouched for the heartbeat\'s unpair paths', async () => {
    backend.listError = new BackendError('unauthorized', 401, 'Backend responded 401')
    await expect(pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })).rejects.toMatchObject({ kind: 'unauthorized' })
    backend.listError = new BackendError('account-deleted', 410, 'Backend responded 410')
    await expect(pullConnectorDrafts({ backend: backend.backend, now: () => new Date() })).rejects.toMatchObject({ kind: 'account-deleted' })
  })
})
