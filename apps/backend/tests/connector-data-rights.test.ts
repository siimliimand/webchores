import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, type Account } from './helpers/sync-fixtures.js'
import { runAccountDeletion, type AccountDeletionBoss } from '../src/jobs/account-deletion.js'
import {
  connectorDrafts,
  deletionLog,
  oauthClient,
  oauthRefreshToken,
  sharedRecordings,
  user,
} from '../src/db/schema.js'

/**
 * Data rights for the connector's new tables (add-chat-connector task 2.5;
 * privacy-compliance spec "Account export MUST include shared recordings
 * and account deletion MUST remove them"). ADDITIVE to the
 * account-data-rights family — this file only asserts the NEW surfaces:
 *
 * - export: the streamed document carries `sharedRecordings` and
 *   `connectorDrafts` as their own sections, row-shaped as documented;
 * - deletion: runAccountDeletion removes both tables AND the OAuth plugin
 *   rows bound to the account — including a DCR client row (user_id NULL)
 *   that only the grant ties to the account — with per-table counts, while
 *   another account's grant on a shared client keeps its client row.
 */

const PASSWORD = 'password-123456'

describe.skipIf(!hasTestDatabase)('connector data rights (export + account deletion)', () => {
  let db: TestDatabase
  let app: TestApp

  beforeAll(async () => {
    db = await createTestDatabase('connector_data_rights')
    app = await createTestApp(db)
    // The device routes come with the app (buildApp wires them, src/server.ts)
    // — same as connector-device.test.ts after the integrator wiring.
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  /** Shares one recording for the account through the pinned device route. */
  async function shareRecording(account: Account, device: { token: string }, clientId: string, text: string): Promise<string> {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/connector/recordings',
      headers: withBearer(device.token),
      payload: { workflowClientId: clientId, name: 'Portal statements', text },
    })
    expect(res.statusCode).toBe(201)
    return (res.json() as { recordingId: string }).recordingId
  }

  it('export carries the sharedRecordings and connectorDrafts sections (and only this account\'s rows)', async () => {
    const account = await createVerifiedAccount(app, db, 'connector-export@example.com')
    const device = await pairDevice(app, account)
    // A second account whose rows must NOT appear in the export.
    const foreign = await createVerifiedAccount(app, db, 'connector-export-2@example.com')
    const foreignDevice = await pairDevice(app, foreign)

    const recordingId = await shareRecording(account, device, 'wf_export', 'exported masked text')
    const foreignRecording = await shareRecording(foreign, foreignDevice, 'wf_foreign', 'foreign masked text')
    const [draft] = await db.db
      .insert(connectorDrafts)
      .values({ accountId: account.userId, recordingId, workflowClientId: 'wf_export', document: { id: 'wf_export', version: 1 } })
      .returning({ id: connectorDrafts.id })

    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/account/export',
      headers: { cookie: account.sessionCookie },
      payload: { password: PASSWORD },
    })
    expect(res.statusCode).toBe(200)
    const parsed = JSON.parse(res.body) as {
      about: { schema: Record<string, string> }
      sharedRecordings: Array<{ id: string; workflowClientId: string; name: string; text: string; createdAt: string; deletedAt: string | null }>
      connectorDrafts: Array<{ id: string; recordingId: string; workflowClientId: string; document: unknown; createdAt: string }>
    }

    // The sections exist, describe themselves, and hold THIS account's rows
    // with the documented shapes (no internal workflow id, deletedAt null
    // while live).
    expect(parsed.about.schema.sharedRecordings).toBeTruthy()
    expect(parsed.about.schema.connectorDrafts).toBeTruthy()
    expect(parsed.sharedRecordings).toHaveLength(1)
    expect(parsed.sharedRecordings[0]).toEqual({
      id: recordingId,
      workflowClientId: 'wf_export',
      name: 'Portal statements',
      text: 'exported masked text',
      createdAt: parsed.sharedRecordings[0]!.createdAt,
      deletedAt: null,
    })
    expect(parsed.connectorDrafts).toEqual([
      {
        id: draft!.id,
        recordingId,
        workflowClientId: 'wf_export',
        document: { id: 'wf_export', version: 1 },
        createdAt: parsed.connectorDrafts[0]!.createdAt,
      },
    ])
    // The foreign account's recording never leaks into this export.
    const allText = res.body
    expect(allText).not.toContain('foreign masked text')
    expect(allText).not.toContain(foreignRecording)
  })

  it('account deletion removes the connector tables AND the account-bound OAuth plugin rows, with counts', async () => {
    const account = await createVerifiedAccount(app, db, 'connector-delete@example.com')
    const device = await pairDevice(app, account)
    const survivor = await createVerifiedAccount(app, db, 'connector-delete-survivor@example.com')

    // Data to die: one recording (+ its draft), an OWN session-backed
    // client (user_id set, never authorized), and a DCR client (user_id
    // NULL — bound to the account ONLY through its grant rows).
    const recordingId = await shareRecording(account, device, 'wf_delete', 'doomed masked text')
    await db.db
      .insert(connectorDrafts)
      .values({ accountId: account.userId, recordingId, workflowClientId: 'wf_delete', document: { id: 'wf_delete' } })
    await db.db.insert(oauthClient).values({
      id: randomUUID(),
      clientId: 'delete-own-client',
      userId: account.userId,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      scopes: ['drafting', 'offline_access'],
    })
    await db.db.insert(oauthClient).values({
      id: randomUUID(),
      clientId: 'delete-dcr-client',
      userId: null,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      scopes: ['drafting', 'offline_access'],
    })
    await db.db.insert(oauthRefreshToken).values({
      id: randomUUID(),
      token: 'tok-delete-dcr',
      clientId: 'delete-dcr-client',
      userId: account.userId,
      scopes: ['drafting', 'offline_access'],
    })

    // A client BOTH accounts granted to: the account's refresh row dies,
    // the SURVIVOR's stays, so the client row itself must survive (the
    // survivor's grant keeps working).
    await db.db.insert(oauthClient).values({
      id: randomUUID(),
      clientId: 'shared-client',
      userId: null,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      scopes: ['drafting', 'offline_access'],
    })
    await db.db.insert(oauthRefreshToken).values({
      id: randomUUID(),
      token: 'tok-shared-deleted',
      clientId: 'shared-client',
      userId: account.userId,
      scopes: ['drafting', 'offline_access'],
    })
    await db.db.insert(oauthRefreshToken).values({
      id: randomUUID(),
      token: 'tok-shared-survivor',
      clientId: 'shared-client',
      userId: survivor.userId,
      scopes: ['drafting', 'offline_access'],
    })

    const receiptsBefore = (await db.db.select({ id: deletionLog.id }).from(deletionLog).where(eq(deletionLog.kind, 'account'))).length
    const stubBoss: AccountDeletionBoss = {
      async findJobs() {
        return []
      },
      async cancel() {
        return {}
      },
    }
    const result = await runAccountDeletion(
      { db: db.db, boss: stubBoss, cancelAtProvider: async () => {}, log: () => {} },
      { accountId: account.userId, requestedVia: 'self' },
    )
    expect(result.userFound).toBe(true)

    // The receipt counts the new tables honestly.
    expect(result.counts.sharedRecordings).toBe(1)
    expect(result.counts.connectorDrafts).toBe(1)
    expect(result.counts.oauthRefreshTokens).toBe(2) // the DCR + the shared client's rows for THIS account
    expect(result.counts.oauthClients).toBe(2) // the session-backed + the DCR client
    expect(result.counts.users).toBe(1)

    // The connector tables are empty for the deleted account (and the
    // recording's draft went with the explicit delete, not just a cascade).
    expect(await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, recordingId))).toHaveLength(0)
    expect(await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.accountId, account.userId))).toHaveLength(0)

    // The OAuth rows: no grant row of the deleted account remains…
    expect(await db.db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, account.userId))).toHaveLength(0)
    // …the account's OWN client and the DCR client (user_id NULL, bound
    // only through the grant) are GONE — no deleted account retains a
    // working grant…
    expect(await db.db.select({ id: oauthClient.id }).from(oauthClient).where(eq(oauthClient.clientId, 'delete-own-client'))).toHaveLength(0)
    expect(await db.db.select({ id: oauthClient.id }).from(oauthClient).where(eq(oauthClient.clientId, 'delete-dcr-client'))).toHaveLength(0)
    // …while the shared client keeps its row for the surviving account.
    const sharedRows = await db.db.select({ token: oauthRefreshToken.token }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, 'shared-client'))
    expect(sharedRows.map((row) => row.token)).toEqual(['tok-shared-survivor'])
    expect(await db.db.select({ id: oauthClient.id }).from(oauthClient).where(eq(oauthClient.clientId, 'shared-client'))).toHaveLength(1)

    // The survivor is untouched.
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, survivor.userId))).toHaveLength(1)

    // The durable receipt carries the new keys as numbers.
    const receipts = await db.db.select().from(deletionLog).where(eq(deletionLog.kind, 'account')).orderBy(asc(deletionLog.deletedAt))
    expect(receipts.length).toBe(receiptsBefore + 1)
    const counts = receipts.at(-1)!.counts
    expect(counts.sharedRecordings).toBe(1)
    expect(counts.connectorDrafts).toBe(1)
    expect(counts.oauthClients).toBe(2)
    expect(Object.values(counts).every((value) => typeof value === 'number')).toBe(true)
  })
})
