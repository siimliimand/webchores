import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, workflowDoc, type Account } from './helpers/sync-fixtures.js'
import { workflowVersions, workflows } from '../src/db/schema.js'

/**
 * Backup/restore round trip (task 9.4): POST = full-state replace of the
 * ACCOUNT's workflows (all versions, testCases, THIS device's approvals),
 * GET = restore payload mirrored with the POST shape; approvals come back as
 * metadata only (the restoring device decides approval — restored versions
 * arrive unapproved on the new device).
 *
 * Version provenance (add-launch-metrics, task 1.2): the push may carry a
 * per-workflow `provenance` map stored on the workflow_versions rows; GET
 * returns it back per workflow with entries only for non-null versions. The
 * validation is defensive — malformed values store null and never fail the
 * push — and legacy payloads without the map keep working (rows stay null,
 * the GET item reads exactly as before).
 */

const BACKUP = '/api/v1/sync/backup'

function backupBody(workflows: unknown[]): { workflows: unknown[] } {
  return { workflows }
}

describe.skipIf(!hasTestDatabase)('sync backup/restore', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let deviceA2: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }

  const docV2 = workflowDoc('wf-1', 2, 'Monthly statements')
  const docV3 = workflowDoc('wf-1', 3, 'Monthly statements v3')
  const docWf2 = workflowDoc('wf-2', 1, 'Weekly digest')

  beforeAll(async () => {
    db = await createTestDatabase('sync_backup')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'alice@example.com')
    deviceA = await pairDevice(app, accountA)
    deviceA2 = await pairDevice(app, accountA) // second device of the SAME account
    const accountB = await createVerifiedAccount(app, db, 'bob@example.com')
    deviceB = await pairDevice(app, accountB)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('stores versions + testCases + device approvals and returns them on GET (round trip)', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-1',
          name: 'Monthly statements',
          versions: { '2': docV2, '3': docV3 },
          activeVersion: 3,
          approvals: { '3': { approvedAt: '2026-11-26T08:00:00.000Z' } },
          testCases: [{ name: 'demo', steps: [{ id: 't1', type: 'navigate', url: 'https://example.com' }] }],
        },
        {
          clientId: 'wf-2',
          name: 'Weekly digest',
          versions: { '1': docWf2 },
          activeVersion: 1,
          approvals: {},
          testCases: [],
        },
      ]),
    })
    expect(post.statusCode).toBe(200)
    expect(post.json()).toEqual({ ok: true })

    // Envelope internals: doc verbatim + testCases + active marker on v3 only.
    const versionRows = await db.db
      .select()
      .from(workflowVersions)
      .where(eq(workflowVersions.version, 3))
    const envelope = versionRows.find((row) => (row.doc as { doc?: unknown }).doc !== undefined)?.doc as
      | { doc: unknown; testCases: unknown[]; active?: true }
      | undefined
    expect(envelope).toBeDefined()
    expect(envelope!.doc).toEqual(docV3)
    expect(envelope!.testCases).toHaveLength(1)
    expect(envelope!.active).toBe(true)

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    expect(get.statusCode).toBe(200)
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    expect(payload.workflows).toHaveLength(2)

    const wf1 = payload.workflows.find((w) => w.clientId === 'wf-1')!
    expect(wf1.name).toBe('Monthly statements')
    expect(wf1.activeVersion).toBe(3)
    expect(wf1.versions).toEqual({ '2': docV2, '3': docV3 })
    expect(wf1.testCases).toEqual([
      { name: 'demo', steps: [{ id: 't1', type: 'navigate', url: 'https://example.com' }] },
    ])
    // Approvals: METADATA only — { approvedAt }, no approval action on the server.
    expect(wf1.approvals).toEqual({ '3': { approvedAt: '2026-11-26T08:00:00.000Z' } })

    const wf2 = payload.workflows.find((w) => w.clientId === 'wf-2')!
    expect(wf2.activeVersion).toBe(1)
    expect(wf2.approvals).toEqual({})
    expect(wf2.testCases).toEqual([])
  })

  it('stores and returns a document with conditions, a page address row and result pages unchanged', async () => {
    const doc = {
      id: 'wf-cp',
      schema: '1.0',
      version: 1,
      name: 'Part-time ads',
      kind: 'fetch',
      permissions: { domains: ['jobs.example'], writes: false },
      inputs: {},
      steps: [
        { id: 'list', type: 'navigate', url: 'https://jobs.example/ads', expect: {} },
        { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 30, pages: { by: 'number', target: ['css=ul.pager'], max: 41 }, steps: ['open', 'kind', 'cond', 'row', 'back'] },
        { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: {} },
        { id: 'kind', type: 'extract', set: 'cond_1', optional: true, target: { locators: ['beside=Töö tüüp'] }, expect: {} },
        { id: 'cond', type: 'branch', left: '{{cond_1}}', op: 'contains', right: 'osaline', ignoreCase: true, thenStep: 'row', elseStep: 'back' },
        { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
        { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: {} },
      ],
    }
    const accountC = await createVerifiedAccount(app, db, 'carol@example.com')
    const deviceC = await pairDevice(app, accountC)
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceC.token),
      payload: backupBody([{ clientId: 'wf-cp', name: 'Part-time ads', versions: { '1': doc }, activeVersion: 1, approvals: {}, testCases: [] }]),
    })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceC.token) })
    const restored = (get.json() as { workflows: Array<{ clientId: string; versions: Record<string, unknown> }> }).workflows.find((w) => w.clientId === 'wf-cp')
    expect(restored?.versions['1']).toEqual(doc)
  })

  it('stores and returns a document with a read inside the current item of a list unchanged', async () => {
    const doc = {
      id: 'wf-item',
      schema: '1.0',
      version: 1,
      name: 'Prices',
      kind: 'fetch',
      permissions: { domains: ['shop.example'], writes: false },
      inputs: {},
      steps: [
        { id: 'list', type: 'navigate', url: 'https://shop.example/items', expect: {} },
        { id: 'each', type: 'loop', each: ['css=li.product'], maxIterations: 20, steps: ['title', 'price', 'row'] },
        { id: 'title', type: 'extract', set: 'title', optional: true, target: { locators: ['css=h3'], item: 'each' }, expect: {} },
        { id: 'price', type: 'extract', set: 'price', optional: true, target: { locators: ['css=.price'], item: 'each' }, expect: {} },
        { id: 'row', type: 'collect', values: { title: '{{title}}', price: '{{price}}' }, mode: 'per_run', saveAs: 'prices.csv' },
      ],
    }
    const accountD = await createVerifiedAccount(app, db, 'dora@example.com')
    const deviceD = await pairDevice(app, accountD)
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceD.token),
      payload: backupBody([{ clientId: 'wf-item', name: 'Prices', versions: { '1': doc }, activeVersion: 1, approvals: {}, testCases: [] }]),
    })
    expect(post.statusCode).toBe(200)
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceD.token) })
    const restored = (get.json() as { workflows: Array<{ clientId: string; versions: Record<string, unknown> }> }).workflows.find((w) => w.clientId === 'wf-item')
    expect(restored?.versions['1']).toEqual(doc)
  })

  it('keeps the device-reported active version through the envelope (not just max version)', async () => {
    // wf-1 has versions 2 and 3 with active=3; a workflow whose reported
    // active version is NOT the highest proves the marker is honored.
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-1',
          name: 'Monthly statements',
          versions: { '2': docV2, '3': docV3 },
          activeVersion: 2, // deliberately not the highest version
          approvals: {},
          testCases: [{ name: 'kept', steps: [] }],
        },
      ]),
    })
    expect(post.statusCode).toBe(200)

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    const wf1 = payload.workflows.find((w) => w.clientId === 'wf-1')!
    expect(wf1.activeVersion).toBe(2)
    expect(wf1.versions).toEqual({ '2': docV2, '3': docV3 })
    expect(wf1.testCases).toEqual([{ name: 'kept', steps: [] }])
  })

  it('is a full-state replace: absent workflows soft-delete, absent versions vanish, reappearing revives', async () => {
    // Second POST without wf-2 and without wf-1's version 2.
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-1',
          name: 'Monthly statements',
          versions: { '3': docV3 },
          activeVersion: 3,
          approvals: {},
          testCases: [],
        },
      ]),
    })
    expect(post.statusCode).toBe(200)

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    expect(payload.workflows.map((w) => w.clientId)).toEqual(['wf-1']) // wf-2 soft-deleted
    const wf1 = payload.workflows[0]!
    expect(Object.keys(wf1.versions as Record<string, unknown>)).toEqual(['3']) // version 2 row replaced away

    // Reappearing revives: POST wf-2 again → GET lists both again.
    const revive = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-1',
          name: 'Monthly statements',
          versions: { '3': docV3 },
          activeVersion: 3,
          approvals: {},
          testCases: [],
        },
        { clientId: 'wf-2', name: 'Weekly digest', versions: { '1': docWf2 }, activeVersion: 1, approvals: {}, testCases: [] },
      ]),
    })
    expect(revive.statusCode).toBe(200)
    const get2 = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payload2 = get2.json() as { workflows: Array<Record<string, unknown>> }
    expect(payload2.workflows.map((w) => w.clientId).sort()).toEqual(['wf-1', 'wf-2'])
  })

  it('approvals are device-scoped: the second device of the account stores its own; other devices survive', async () => {
    // Device A2 approves version 3 (same account, different device).
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA2.token),
      payload: backupBody([
        {
          clientId: 'wf-1',
          name: 'Monthly statements',
          versions: { '3': docV3 },
          activeVersion: 3,
          approvals: { '3': { approvedAt: '2026-11-26T10:00:00.000Z' } },
          testCases: [],
        },
      ]),
    })
    expect(post.statusCode).toBe(200)

    // GET from device A (metadata aggregated across the account's devices):
    // both approvals visible as metadata, later timestamp wins per version.
    const getA = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payloadA = getA.json() as { workflows: Array<Record<string, unknown>> }
    const wfA = payloadA.workflows.find((w) => w.clientId === 'wf-1')!
    // A's earlier approval for v3 was replaced away when it re-posted without
    // approvals — only A2's remains for v3.
    expect(wfA.approvals).toEqual({ '3': { approvedAt: '2026-11-26T10:00:00.000Z' } })

    // Now A re-adds its approval with an EARLIER timestamp — aggregation must
    // keep the LATEST approvedAt per version.
    const repost = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-1',
          name: 'Monthly statements',
          versions: { '3': docV3 },
          activeVersion: 3,
          approvals: { '3': { approvedAt: '2026-11-26T09:00:00.000Z' } },
          testCases: [],
        },
      ]),
    })
    expect(repost.statusCode).toBe(200)
    const getA2 = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payloadA2 = getA2.json() as { workflows: Array<Record<string, unknown>> }
    const wfA2 = payloadA2.workflows.find((w) => w.clientId === 'wf-1')!
    expect(wfA2.approvals).toEqual({ '3': { approvedAt: '2026-11-26T10:00:00.000Z' } })

    // Device B (other account) sees none of this.
    const getB = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceB.token) })
    const payloadB = getB.json() as { workflows: unknown[] }
    expect(payloadB.workflows).toEqual([])
  })

  it('a restore response can be POSTed back unchanged (GET → POST round trip is stable)', async () => {
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    expect(get.statusCode).toBe(200)
    const body = get.json() as { workflows: Array<Record<string, unknown>>; scheduleOwnerByWorkflow: Record<string, unknown> }
    expect(body.workflows.length).toBeGreaterThan(0)
    // The read-only schedule-owner map (design decision 8) is present but
    // empty here: nothing is scheduled in this file.
    expect(body.scheduleOwnerByWorkflow).toEqual({})

    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      // The workflows ARRAY is the POSTable body (mirrored item shape); the
      // owner map is a server-derived sibling the client never echoes.
      payload: { workflows: body.workflows },
    })
    expect(post.statusCode).toBe(200)

    const getAgain = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    expect(getAgain.json()).toEqual(body)
  })

  it('rejects malformed version/approval keys with the standard validation error', async () => {
    const badVersion = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        { clientId: 'wf-1', name: 'x', versions: { latest: docV3 }, activeVersion: null, approvals: {}, testCases: [] },
      ]),
    })
    expect(badVersion.statusCode).toBe(400)
    expect(badVersion.json().error).toBe('validation-error')

    const badApproval = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        { clientId: 'wf-1', name: 'x', versions: { '3': docV3 }, activeVersion: 3, approvals: { v3: { approvedAt: '2026-11-26T08:00:00.000Z' } }, testCases: [] },
      ]),
    })
    expect(badApproval.statusCode).toBe(400)

    const unauthed = await app.app.inject({ method: 'GET', url: BACKUP })
    expect(unauthed.statusCode).toBe(401)
  })

  // ---------------------------------------------------------------------------
  // Version provenance (add-launch-metrics, task 1.2)
  // ---------------------------------------------------------------------------

  it('stores the provenance map per version row and returns it on GET (round trip)', async () => {
    const doc1 = workflowDoc('wf-prov', 1, 'Provenance full')
    const doc2 = workflowDoc('wf-prov', 2, 'Provenance full v2')
    const recording = { source: 'recording' }
    const aiHosted = { source: 'ai', route: 'hosted', autoApplied: true }
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-prov',
          name: 'Provenance full',
          versions: { '1': doc1, '2': doc2 },
          activeVersion: 2,
          approvals: {},
          testCases: [],
          provenance: { '1': recording, '2': aiHosted },
        },
      ]),
    })
    expect(post.statusCode).toBe(200)

    // Rows store the exact JSON on the workflow_versions row (metadata next
    // to the document, never inside it — the envelope stays untouched).
    const [workflow] = await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.clientId, 'wf-prov')).limit(1)
    const rows = await db.db
      .select({ version: workflowVersions.version, provenance: workflowVersions.provenance })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, workflow!.id))
      .orderBy(workflowVersions.version)
    expect(rows.map((r) => [r.version, r.provenance])).toEqual([
      [1, recording],
      [2, aiHosted],
    ])

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    expect(get.statusCode).toBe(200)
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    const wf = payload.workflows.find((w) => w.clientId === 'wf-prov')!
    expect(wf.provenance).toEqual({ '1': recording, '2': aiHosted })

    // A restore response can still be POSTed back unchanged (the map is part
    // of the mirrored item shape).
    const repost = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([wf]),
    })
    expect(repost.statusCode).toBe(200)
    const getAgain = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payloadAgain = getAgain.json() as { workflows: Array<Record<string, unknown>> }
    expect(payloadAgain.workflows.find((w) => w.clientId === 'wf-prov')!.provenance).toEqual({
      '1': recording,
      '2': aiHosted,
    })
  })

  it('legacy payload without the map stores null provenance and the GET item reads as before', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-legacy',
          name: 'Provenance legacy',
          versions: { '1': workflowDoc('wf-legacy', 1, 'Provenance legacy') },
          activeVersion: 1,
          approvals: {},
          testCases: [],
        },
      ]),
    })
    expect(post.statusCode).toBe(200)

    const rows = await db.db
      .select({ provenance: workflowVersions.provenance })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, (
        await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.clientId, 'wf-legacy')).limit(1)
      )[0]!.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.provenance).toBeNull()

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    const wf = payload.workflows.find((w) => w.clientId === 'wf-legacy')!
    // Omitted entirely, so legacy rows read as absent (the device falls back
    // to source 'restore' for those versions).
    expect('provenance' in wf).toBe(false)
  })

  it('malformed provenance values store null per version and never fail the push', async () => {
    const doc = (v: number): Record<string, unknown> => workflowDoc('wf-bad', v, `Provenance bad v${v}`)
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-bad',
          name: 'Provenance bad',
          versions: { '1': doc(1), '2': doc(2), '3': doc(3), '4': doc(4), '5': doc(5) },
          activeVersion: 5,
          approvals: {},
          testCases: [],
          provenance: {
            '1': { source: 'nope' }, // unknown source
            '2': 'garbage', // not an object
            '3': { source: 'recording', route: 'carrier-pigeon' }, // unknown route
            '4': { source: 'recording', autoApplied: 'yes' }, // non-boolean autoApplied
            '5': { source: 'import' }, // the ONE valid entry
            '99': { source: 'recording' }, // no such version — ignored, harmless
          },
        },
      ]),
    })
    // A metrics field never 400s a backup.
    expect(post.statusCode).toBe(200)

    const [workflow] = await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.clientId, 'wf-bad')).limit(1)
    const rows = await db.db
      .select({ version: workflowVersions.version, provenance: workflowVersions.provenance })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, workflow!.id))
      .orderBy(workflowVersions.version)
    expect(rows.map((r) => [r.version, r.provenance])).toEqual([
      [1, null],
      [2, null],
      [3, null],
      [4, null],
      [5, { source: 'import' }],
    ])

    // GET mirrors the same defensive read: only the valid entry comes back.
    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    expect(payload.workflows.find((w) => w.clientId === 'wf-bad')!.provenance).toEqual({ '5': { source: 'import' } })
  })

  it('a version removed from a later push loses its row and provenance with it', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-shrink',
          name: 'Provenance shrink',
          versions: { '1': workflowDoc('wf-shrink', 1), '2': workflowDoc('wf-shrink', 2) },
          activeVersion: 2,
          approvals: {},
          testCases: [],
          provenance: { '1': { source: 'sample' }, '2': { source: 'recording' } },
        },
      ]),
    })
    expect(post.statusCode).toBe(200)

    // Later full-state push carries only version 1: version 2's row (and its
    // provenance) is gone; version 1 keeps its stored provenance.
    const shrink = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(deviceA.token),
      payload: backupBody([
        {
          clientId: 'wf-shrink',
          name: 'Provenance shrink',
          versions: { '1': workflowDoc('wf-shrink', 1) },
          activeVersion: 1,
          approvals: {},
          testCases: [],
          provenance: { '1': { source: 'sample' } },
        },
      ]),
    })
    expect(shrink.statusCode).toBe(200)

    const [workflow] = await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.clientId, 'wf-shrink')).limit(1)
    const rows = await db.db
      .select({ version: workflowVersions.version, provenance: workflowVersions.provenance })
      .from(workflowVersions)
      .where(eq(workflowVersions.workflowId, workflow!.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.version).toBe(1)
    expect(rows[0]!.provenance).toEqual({ source: 'sample' })

    const get = await app.app.inject({ method: 'GET', url: BACKUP, headers: withBearer(deviceA.token) })
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    expect(payload.workflows.find((w) => w.clientId === 'wf-shrink')!.provenance).toEqual({ '1': { source: 'sample' } })
  })
})
