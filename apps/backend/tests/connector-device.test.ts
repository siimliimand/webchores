import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, workflowDoc, type Account } from './helpers/sync-fixtures.js'
import { connectorDrafts, sharedRecordings } from '../src/db/schema.js'
import { heartbeatReplySchema } from '../src/routes/schemas.js'

/**
 * The connector's device endpoints (add-chat-connector task 2.4) against the
 * PINNED wire contract with the extension's client
 * (apps/extension/src/lib/backend.ts — shareRecording / listConnectorDrafts /
 * ackConnectorDrafts / deleteSharedRecording / the heartbeat `pendingDrafts`
 * count):
 *
 * - upload: 201 shape, one live recording per (account, workflowClientId)
 *   (re-share REPLACES — the old row is HARD-deleted and its drafts
 *   cascade), the nullable workflow resolution, the 1 M-char cap,
 *   strictObject drift, 401 without a device token;
 * - pull: account-scoped, oldest first, raw jsonb document;
 * - ack: deletes rows, tombstones the recording on the FIRST ack only
 *   (later drafts never extend the window), foreign/unknown ids silently
 *   ignored;
 * - DELETE: hard-deletes + cascades drafts, 404 for unknown / foreign /
 *   already-deleted (the devices.ts convention);
 * - heartbeat: `pendingDrafts` 0 → N with every pre-existing field
 *   unchanged (the additive contract, parsed against heartbeatReplySchema).
 */

const UPLOAD = '/api/v1/connector/recordings'
const DRAFTS = '/api/v1/connector/drafts'
const ACK = '/api/v1/connector/drafts/ack'
const HEARTBEAT = '/api/v1/sync/heartbeat'

/** Backs up one workflow (v1) through the pinned sync route. */
async function backupWorkflow(app: TestApp, token: string, clientId: string, name: string): Promise<void> {
  const post = await app.app.inject({
    method: 'POST',
    url: '/api/v1/sync/backup',
    headers: withBearer(token),
    payload: {
      workflows: [
        {
          clientId,
          name,
          versions: { '1': workflowDoc(clientId, 1, name) },
          activeVersion: 1,
          approvals: { '1': { approvedAt: '2026-12-01T08:00:00.000Z' } },
          testCases: [{ name: 'demo', steps: [] }],
        },
      ],
    },
  })
  expect(post.statusCode).toBe(200)
}

describe.skipIf(!hasTestDatabase)('connector device endpoints', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let accountB: Account
  let deviceB: { token: string; deviceId: string }

  beforeAll(async () => {
    db = await createTestDatabase('connector_device')
    app = await createTestApp(db)
    // The device routes come with the app now: the integrator wired
    // registerConnectorDeviceRoutes into buildApp (src/server.ts), so the
    // test exercises the REAL registration — a local duplicate would throw
    // FST_ERR_DUPLICATED_ROUTE at ready().
    accountA = await createVerifiedAccount(app, db, 'connector-a@example.com')
    deviceA = await pairDevice(app, accountA)
    accountB = await createVerifiedAccount(app, db, 'connector-b@example.com')
    deviceB = await pairDevice(app, accountB)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  /** Seeds one recording row directly (route-shaped defaults). */
  async function seedRecording(
    input: { accountId: string; workflowClientId?: string; text?: string; createdAt?: Date; deletedAt?: Date | null } ,
  ): Promise<{ id: string }> {
    const [row] = await db.db
      .insert(sharedRecordings)
      .values({
        accountId: input.accountId,
        workflowClientId: input.workflowClientId ?? 'wf_portal',
        name: 'Portal statements',
        text: input.text ?? 'masked recording text',
        ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
        ...(input.deletedAt !== undefined ? { deletedAt: input.deletedAt } : {}),
      })
      .returning({ id: sharedRecordings.id })
    return row!
  }

  /** Seeds one draft row for a recording, with explicit createdAt (order). */
  async function seedDraft(recordingId: string, accountId: string, createdAt: string, document: unknown = { id: 'wf_portal', version: 1 }): Promise<{ id: string }> {
    const [row] = await db.db
      .insert(connectorDrafts)
      .values({ accountId, recordingId, workflowClientId: 'wf_portal', document, createdAt: new Date(createdAt) })
      .returning({ id: connectorDrafts.id })
    return row!
  }

  const liveRows = (accountId: string, workflowClientId: string) =>
    db.db
      .select()
      .from(sharedRecordings)
      .where(and(eq(sharedRecordings.accountId, accountId), eq(sharedRecordings.workflowClientId, workflowClientId)))

  /** Removes every draft row — the ack tests seed their own (the same
   * local-reset pattern as run-flags.test.ts's clearFlags). */
  async function clearDrafts(): Promise<void> {
    await db.db.delete(connectorDrafts)
  }

  // ---------------------------------------------------------------------------
  // Contract 1 — upload
  // ---------------------------------------------------------------------------

  it('upload: 201 { recordingId, createdAt }, persisted account-scoped; workflow row resolved only when backed up', async () => {
    // No backup push yet → the nullable workflowId stays null (documented:
    // pairing → record → share with no heartbeat between; the 30-day sweep
    // collects such a row all the same).
    const res = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_new', name: 'New workflow', text: 'masked text' },
    })
    expect(res.statusCode).toBe(201)
    const body = res.json() as { recordingId: string; createdAt: string }
    expect(body.recordingId).toBeTruthy()
    expect(Number.isNaN(new Date(body.createdAt).getTime())).toBe(false)
    const [row] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, body.recordingId))
    expect(row).toMatchObject({
      accountId: accountA.userId,
      workflowClientId: 'wf_new',
      workflowId: null,
      name: 'New workflow',
      text: 'masked text',
      deletedAt: null,
    })

    // After the workflow's first backup push, the share resolves its row.
    await backupWorkflow(app, deviceA.token, 'wf_backup', 'Backed up workflow')
    const second = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_backup', name: 'Backed up workflow', text: 'masked text 2' },
    })
    expect(second.statusCode).toBe(201)
    const [row2] = await db.db
      .select()
      .from(sharedRecordings)
      .where(eq(sharedRecordings.id, (second.json() as { recordingId: string }).recordingId))
    expect(row2!.workflowId).not.toBeNull()
  })

  it('re-sharing the same workflowClientId REPLACES the live row: hard delete, old drafts cascade', async () => {
    const first = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_replace', name: 'Replace me', text: 'version one' },
    })
    expect(first.statusCode).toBe(201)
    const firstId = (first.json() as { recordingId: string }).recordingId
    // A pending draft on the OLD recording (as if the chat drafted already).
    await seedDraft(firstId, accountA.userId, '2026-12-09T10:00:00.000Z')

    const second = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_replace', name: 'Replace me', text: 'version two' },
    })
    expect(second.statusCode).toBe(201)
    const secondId = (second.json() as { recordingId: string }).recordingId
    expect(secondId).not.toBe(firstId)

    // Exactly ONE row for the (account, workflowClientId), the NEW one, and
    // it is live (not tombstoned) — the old row is GONE, not tombstoned.
    const rows = await liveRows(accountA.userId, 'wf_replace')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(secondId)
    expect(rows[0]!.text).toBe('version two')
    expect(rows[0]!.deletedAt).toBeNull()
    // The old row's pending draft cascaded with it.
    const drafts = await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.accountId, accountA.userId))
    expect(drafts).toHaveLength(0)
  })

  it('upload refuses overflow (cap + field limits + strictObject) and requires the device token', async () => {
    // text over the 1 M-char cap → 400 validation-error (route-D payloads
    // measure ~285 KB worst case; the cap leaves >3x headroom).
    const tooLong = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_cap', name: 'Cap', text: 'x'.repeat(1_000_001) },
    })
    expect(tooLong.statusCode).toBe(400)
    expect(tooLong.json().error).toBe('validation-error')

    // Exactly at the cap is accepted (the boundary is the contract).
    const atCap = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_cap_ok', name: 'Cap', text: 'x'.repeat(1_000_000) },
    })
    expect(atCap.statusCode).toBe(201)

    // workflowClientId over 200, extra field (strictObject drift).
    const longClientId = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'w'.repeat(201), name: 'Cap', text: 'x' },
    })
    expect(longClientId.statusCode).toBe(400)
    const extra = await app.app.inject({
      method: 'POST',
      url: UPLOAD,
      headers: withBearer(deviceA.token),
      payload: { workflowClientId: 'wf_x', name: 'Cap', text: 'x', placeholderValues: {} },
    })
    expect(extra.statusCode).toBe(400)

    // No bearer at all → the device auth's plain 401.
    const unauthed = await app.app.inject({ method: 'POST', url: UPLOAD, payload: { workflowClientId: 'wf_x', name: 'n', text: 'x' } })
    expect(unauthed.statusCode).toBe(401)
    expect(unauthed.json()).toEqual({ error: 'unauthorized' })
  })

  // ---------------------------------------------------------------------------
  // Contract 2 — pull
  // ---------------------------------------------------------------------------

  it('pull: only this account\'s drafts, oldest first, raw document jsonb', async () => {
    const recA = await seedRecording({ accountId: accountA.userId })
    const recB = await seedRecording({ accountId: accountB.userId })
    const older = await seedDraft(recA.id, accountA.userId, '2026-12-09T10:00:00.000Z', { id: 'wf_portal', version: 1 })
    const newer = await seedDraft(recA.id, accountA.userId, '2026-12-09T11:00:00.000Z', { id: 'wf_portal', version: 2 })
    const foreign = await seedDraft(recB.id, accountB.userId, '2026-12-09T09:00:00.000Z')

    const res = await app.app.inject({ method: 'GET', url: DRAFTS, headers: withBearer(deviceA.token) })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { drafts: Array<{ id: string; recordingId: string; workflowClientId: string; document: unknown; createdAt: string }> }
    // Oldest first, account-scoped: B's older draft never appears for A.
    expect(body.drafts.map((draft) => draft.id)).toEqual([older.id, newer.id])
    expect(body.drafts[0]).toEqual({
      id: older.id,
      recordingId: recA.id,
      workflowClientId: 'wf_portal',
      document: { id: 'wf_portal', version: 1 },
      createdAt: '2026-12-09T10:00:00.000Z',
    })

    const resB = await app.app.inject({ method: 'GET', url: DRAFTS, headers: withBearer(deviceB.token) })
    expect(resB.statusCode).toBe(200)
    expect((resB.json() as { drafts: Array<{ id: string }> }).drafts.map((draft) => draft.id)).toEqual([foreign.id])

    const unauthed = await app.app.inject({ method: 'GET', url: DRAFTS })
    expect(unauthed.statusCode).toBe(401)
  })

  // ---------------------------------------------------------------------------
  // Contract 3 — ack (delete + first-ack-only tombstone)
  // ---------------------------------------------------------------------------

  it('ack deletes the account\'s rows and tombstones the recording on the FIRST ack only', async () => {
    await clearDrafts()
    const rec = await seedRecording({ accountId: accountA.userId })
    const d1 = await seedDraft(rec.id, accountA.userId, '2026-12-09T10:00:00.000Z')
    const d2 = await seedDraft(rec.id, accountA.userId, '2026-12-09T11:00:00.000Z')

    // First ack: deletes d1, tombstones the recording at ~now + 1 h.
    const before = Date.now()
    const res1 = await app.app.inject({ method: 'POST', url: ACK, headers: withBearer(deviceA.token), payload: { ids: [d1.id] } })
    expect(res1.statusCode).toBe(200)
    expect(res1.json()).toEqual({ ok: true })
    const leftAfterFirst = await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.accountId, accountA.userId))
    expect(leftAfterFirst.map((row) => row.id)).toEqual([d2.id])
    const [tombstoned] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, rec.id))
    expect(tombstoned!.deletedAt).not.toBeNull()
    const tombstoneMs = tombstoned!.deletedAt!.getTime()
    const grace = 60 * 60 * 1000
    expect(tombstoneMs).toBeGreaterThanOrEqual(before + grace - 2000)
    expect(tombstoneMs).toBeLessThanOrEqual(Date.now() + grace + 2000)

    // A later ack of another draft for the SAME recording must NOT extend
    // the window: the tombstone instant is unchanged (first ack wins).
    const res2 = await app.app.inject({ method: 'POST', url: ACK, headers: withBearer(deviceA.token), payload: { ids: [d2.id] } })
    expect(res2.statusCode).toBe(200)
    const [afterSecond] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, rec.id))
    expect(afterSecond!.deletedAt!.getTime()).toBe(tombstoneMs)
    const leftAfterSecond = await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.accountId, accountA.userId))
    expect(leftAfterSecond).toHaveLength(0)
  })

  it('ack ignores foreign and unknown ids silently; a multi-recording ack tombstones each once', async () => {
    await clearDrafts()
    const recA1 = await seedRecording({ accountId: accountA.userId })
    const recA2 = await seedRecording({ accountId: accountA.userId, workflowClientId: 'wf_second' })
    const recB = await seedRecording({ accountId: accountB.userId })
    const ownA1 = await seedDraft(recA1.id, accountA.userId, '2026-12-09T10:00:00.000Z')
    const ownA2 = await seedDraft(recA2.id, accountA.userId, '2026-12-09T10:00:00.000Z')
    const foreign = await seedDraft(recB.id, accountB.userId, '2026-12-09T10:00:00.000Z')

    // One call: two own drafts (different recordings) + a foreign id + an
    // unknown uuid. 200, own drafts deleted, both own recordings tombstoned.
    const res = await app.app.inject({
      method: 'POST',
      url: ACK,
      headers: withBearer(deviceA.token),
      payload: { ids: [ownA1.id, ownA2.id, foreign.id, randomUUID()] },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })

    const leftA = await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.accountId, accountA.userId))
    expect(leftA).toHaveLength(0)
    const [tomb1] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, recA1.id))
    const [tomb2] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, recA2.id))
    expect(tomb1!.deletedAt).not.toBeNull()
    expect(tomb2!.deletedAt).not.toBeNull()

    // The foreign draft is untouched; B's recording is NOT tombstoned by
    // A's ack (and a re-ack of B's id under B tombstones it — its own).
    const [foreignRow] = await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.id, foreign.id))
    expect(foreignRow).toBeDefined()
    const [bRec] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, recB.id))
    expect(bRec!.deletedAt).toBeNull()

    // Empty body shape: ack schema requires 1..50 uuids.
    const bad = await app.app.inject({ method: 'POST', url: ACK, headers: withBearer(deviceB.token), payload: { ids: [] } })
    expect(bad.statusCode).toBe(400)
    const notUuid = await app.app.inject({ method: 'POST', url: ACK, headers: withBearer(deviceB.token), payload: { ids: ['nope'] } })
    expect(notUuid.statusCode).toBe(400)
  })

  // ---------------------------------------------------------------------------
  // Contract 4 — user-initiated recording deletion
  // ---------------------------------------------------------------------------

  it('DELETE hard-deletes the recording and cascades its drafts; unknown/foreign/already-deleted answer 404', async () => {
    const rec = await seedRecording({ accountId: accountA.userId })
    const draft = await seedDraft(rec.id, accountA.userId, '2026-12-09T10:00:00.000Z')

    const res = await app.app.inject({ method: 'DELETE', url: `${UPLOAD}/${rec.id}`, headers: withBearer(deviceA.token) })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    // HARD delete (privacy spec "deleted when the user deletes it") — the
    // row is gone entirely, drafts cascaded, no tombstone remains.
    const [gone] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, rec.id))
    expect(gone).toBeUndefined()
    const [draftGone] = await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.id, draft.id))
    expect(draftGone).toBeUndefined()

    // Already-deleted → 404 (devices.ts convention, documented on the route:
    // the extension calls this best-effort after a local workflow deletion).
    const replay = await app.app.inject({ method: 'DELETE', url: `${UPLOAD}/${rec.id}`, headers: withBearer(deviceA.token) })
    expect(replay.statusCode).toBe(404)

    // Foreign id (B's recording, known to exist) → 404, no existence oracle
    // broken for A: B's row survives.
    const recB = await seedRecording({ accountId: accountB.userId })
    const foreign = await app.app.inject({ method: 'DELETE', url: `${UPLOAD}/${recB.id}`, headers: withBearer(deviceA.token) })
    expect(foreign.statusCode).toBe(404)
    const [bStill] = await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, recB.id))
    expect(bStill).toBeDefined()

    // Malformed (non-uuid) id → 404, like devices.ts.
    const malformed = await app.app.inject({ method: 'DELETE', url: `${UPLOAD}/not-a-uuid`, headers: withBearer(deviceA.token) })
    expect(malformed.statusCode).toBe(404)

    // No bearer → 401.
    const unauthed = await app.app.inject({ method: 'DELETE', url: `${UPLOAD}/${recB.id}` })
    expect(unauthed.statusCode).toBe(401)
  })

  // ---------------------------------------------------------------------------
  // Contract 5 — heartbeat announcement
  // ---------------------------------------------------------------------------

  it('heartbeat carries pendingDrafts (0 and >0) with every pre-existing field unchanged', async () => {
    // A fresh account: the clean 0 case (earlier tests seeded A/B drafts).
    const accountC = await createVerifiedAccount(app, db, 'connector-heartbeat@example.com')
    const deviceC = await pairDevice(app, accountC)

    const empty = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(deviceC.token), payload: { nextDue: [] } })
    expect(empty.statusCode).toBe(200)
    const emptyBody = empty.json() as Record<string, unknown>
    // Every OLD field keeps its exact shape (the pinned additive contract).
    expect(emptyBody.withdrawnWorkflows).toEqual([])
    expect(emptyBody.pendingFlags).toEqual([])
    expect(emptyBody.plan).toBe('free')
    expect(emptyBody.entitlements).toEqual({ emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true })
    expect(emptyBody.hostedAiAvailable).toBe(false)
    expect(emptyBody.pendingDrafts).toBe(0)
    // The whole reply still parses against the pinned reply schema.
    expect(() => heartbeatReplySchema.parse(emptyBody)).not.toThrow()

    // Two pending drafts → the count is 2 (one COUNT over the account's
    // connector_drafts rows; acked rows are deleted, so every row counts).
    const rec = await seedRecording({ accountId: accountC.userId })
    await seedDraft(rec.id, accountC.userId, '2026-12-09T10:00:00.000Z')
    await seedDraft(rec.id, accountC.userId, '2026-12-09T11:00:00.000Z')
    const nonEmpty = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(deviceC.token), payload: { nextDue: [] } })
    expect(nonEmpty.statusCode).toBe(200)
    const nonEmptyBody = nonEmpty.json() as Record<string, unknown>
    expect(nonEmptyBody.pendingDrafts).toBe(2)
    // And none of the old fields moved.
    expect(nonEmptyBody.withdrawnWorkflows).toEqual([])
    expect(nonEmptyBody.pendingFlags).toEqual([])
    expect(() => heartbeatReplySchema.parse(nonEmptyBody)).not.toThrow()
  })
})
