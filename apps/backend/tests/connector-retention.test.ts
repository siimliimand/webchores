import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { insertBareUser } from './helpers/sync-fixtures.js'
import { runConnectorRetention } from '../src/connector/retention.js'
import {
  connectorDrafts,
  oauthAccessToken,
  oauthClient,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
  oauthResource,
  sharedRecordings,
  user,
} from '../src/db/schema.js'

/**
 * The connector retention sweep (add-chat-connector task 2.5, design
 * decision 6): tombstone past the ack+1h grace, the 30-day recording/draft
 * expiry, and the unused-OAuth-client purge (the DCR-spam design risk) —
 * with the purge's two hard rules pinned: a client whose age cannot be
 * established is never purged, and a client holding any un-revoked refresh
 * row (a live grant, expired or not) is NEVER purged. Re-runs are
 * idempotent (second run deletes nothing).
 */

const MCP_RESOURCE = 'http://localhost:3000/mcp'
const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

describe.skipIf(!hasTestDatabase)('connector retention sweep', () => {
  let db: TestDatabase

  beforeAll(async () => {
    db = await createTestDatabase('connector_retention')
    // The RFC 8707 resource row the client↔resource links reference (TTLs
    // are SECONDS, int32 — the plugin's convention).
    await db.db
      .insert(oauthResource)
      .values({ id: 'res-mcp', identifier: MCP_RESOURCE, name: 'BWA MCP', accessTokenTtl: 3600, refreshTokenTtl: 30 * 86400 })
      .onConflictDoNothing()
  })

  afterAll(async () => {
    await db.teardown()
  })

  const run = (now: Date) => runConnectorRetention({ db: db.db, log: () => {} }, { now })

  async function seedRecording(input: { accountId: string; createdAt?: Date; deletedAt?: Date | null; workflowClientId?: string }): Promise<{ id: string }> {
    const [row] = await db.db
      .insert(sharedRecordings)
      .values({
        accountId: input.accountId,
        workflowClientId: input.workflowClientId ?? 'wf_portal',
        name: 'Portal statements',
        text: 'masked recording text',
        ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
        ...(input.deletedAt !== undefined ? { deletedAt: input.deletedAt } : {}),
      })
      .returning({ id: sharedRecordings.id })
    return row!
  }

  async function seedDraft(input: { accountId: string; recordingId: string; createdAt: Date }): Promise<{ id: string }> {
    const [row] = await db.db
      .insert(connectorDrafts)
      .values({ accountId: input.accountId, recordingId: input.recordingId, workflowClientId: 'wf_portal', document: { id: 'wf_portal' }, createdAt: input.createdAt })
      .returning({ id: connectorDrafts.id })
    return row!
  }

  interface ClientSeed {
    clientId: string
    userId?: string | null
    createdAt?: Date | null
    lastUsedAt?: Date | null
    /** Seeds one refresh row; `live` (un-revoked) keeps the client alive. */
    refresh?: { userId: string; revoked?: Date | null; expiresAt?: Date | null }
    /** Extra plugin rows (all tied to this client) to exercise the FK order. */
    withConsent?: { userId: string }
    withResourceLink?: boolean
    withAccessToken?: { userId: string }
  }

  async function seedClient(seed: ClientSeed): Promise<string> {
    const clientId = seed.clientId
    await db.db.insert(oauthClient).values({
      id: randomUUID(),
      clientId,
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      scopes: ['drafting', 'offline_access'],
      ...(seed.userId !== undefined ? { userId: seed.userId } : {}),
      ...(seed.createdAt !== undefined ? { createdAt: seed.createdAt } : {}),
      ...(seed.lastUsedAt !== undefined ? { lastUsedAt: seed.lastUsedAt } : {}),
    })
    if (seed.refresh) {
      await db.db.insert(oauthRefreshToken).values({
        id: randomUUID(),
        token: `tok-${clientId}`,
        clientId,
        userId: seed.refresh.userId,
        scopes: ['drafting', 'offline_access'],
        ...(seed.refresh.revoked !== undefined ? { revoked: seed.refresh.revoked } : {}),
        ...(seed.refresh.expiresAt !== undefined ? { expiresAt: seed.refresh.expiresAt } : {}),
      })
    }
    if (seed.withConsent) {
      await db.db.insert(oauthConsent).values({
        id: randomUUID(),
        clientId,
        userId: seed.withConsent.userId,
        scopes: ['drafting'],
      })
    }
    if (seed.withResourceLink) {
      await db.db.insert(oauthClientResource).values({
        id: randomUUID(),
        clientId,
        resourceId: MCP_RESOURCE,
      })
    }
    if (seed.withAccessToken) {
      await db.db.insert(oauthAccessToken).values({
        id: randomUUID(),
        clientId,
        userId: seed.withAccessToken.userId,
        scopes: ['drafting'],
      })
    }
    return clientId
  }

  it('tombstone sweep: hard-deletes past the ack+1h grace, keeps not-yet-due and live rows', async () => {
    const userRow = await insertBareUser(db, 'tombstone@example.com')
    const now = new Date()
    // Past the grace → swept (its pending draft cascades with it).
    const past = await seedRecording({ accountId: userRow, deletedAt: new Date(now.getTime() - HOUR_MS) })
    const pastDraft = await seedDraft({ accountId: userRow, recordingId: past.id, createdAt: new Date(now.getTime() - 2 * HOUR_MS) })
    // Tombstoned but inside the grace → kept, tombstone untouched.
    const future = await seedRecording({ accountId: userRow, deletedAt: new Date(now.getTime() + 30 * 60 * 1000) })
    // Live (never tombstoned) → kept by this pass.
    const live = await seedRecording({ accountId: userRow })

    const result = await run(now)
    expect(result.deletedTombstonedRecordings).toBe(1)

    expect(await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, past.id))).toHaveLength(0)
    expect(await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.id, pastDraft.id))).toHaveLength(0)
    const [futureRow] = await db.db.select().from(sharedRecordings).where(eq(sharedRecordings.id, future.id))
    expect(futureRow).toBeDefined()
    expect(futureRow!.deletedAt!.getTime()).toBe(now.getTime() + 30 * 60 * 1000)
    expect(await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, live.id))).toHaveLength(1)
  })

  it('30-day sweep: expired recordings (tombstoned or not) and unacknowledged drafts expire; recent ones stay', async () => {
    const userRow = await insertBareUser(db, 'expiry@example.com')
    const now = new Date()
    const cutoff = new Date(now.getTime() - 30 * DAY_MS)

    const expiredLive = await seedRecording({ accountId: userRow, createdAt: new Date(cutoff.getTime() - DAY_MS) })
    // Already old but tombstoned INSIDE the grace (future deletedAt): the
    // 30-day rule applies to tombstoned rows too and wins NOW.
    const expiredTombstoned = await seedRecording({
      accountId: userRow,
      workflowClientId: 'wf_old_tombstoned',
      createdAt: new Date(cutoff.getTime() - DAY_MS),
      deletedAt: new Date(now.getTime() + HOUR_MS),
    })
    const recent = await seedRecording({ accountId: userRow, workflowClientId: 'wf_recent', createdAt: new Date(cutoff.getTime() + DAY_MS) })

    // Drafts: an expired unacked draft dies; a fresh one survives even
    // though it references an already-expired recording's sibling.
    const staleRecording = await seedRecording({ accountId: userRow, workflowClientId: 'wf_drafts', createdAt: new Date(now.getTime() - 5 * DAY_MS) })
    const expiredDraft = await seedDraft({ accountId: userRow, recordingId: staleRecording.id, createdAt: new Date(cutoff.getTime() - DAY_MS) })
    const freshDraft = await seedDraft({ accountId: userRow, recordingId: staleRecording.id, createdAt: new Date(now.getTime() - HOUR_MS) })

    const result = await run(now)
    expect(result.deletedExpiredRecordings).toBe(2)
    expect(result.deletedExpiredDrafts).toBe(1)

    expect(await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, expiredLive.id))).toHaveLength(0)
    expect(await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, expiredTombstoned.id))).toHaveLength(0)
    expect(await db.db.select({ id: sharedRecordings.id }).from(sharedRecordings).where(eq(sharedRecordings.id, recent.id))).toHaveLength(1)
    expect(await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.id, expiredDraft.id))).toHaveLength(0)
    expect(await db.db.select({ id: connectorDrafts.id }).from(connectorDrafts).where(eq(connectorDrafts.id, freshDraft.id))).toHaveLength(1)
  })

  it('client purge: unused purged, a live grant NEVER purged, recently-used kept, revoked-only grant purged', async () => {
    const owner = await insertBareUser(db, 'purge-owner@example.com')
    const other = await insertBareUser(db, 'purge-other@example.com')
    const now = new Date()
    const cutoff = new Date(now.getTime() - 30 * DAY_MS)

    // Registered + never used + old → purged.
    const staleNeverUsed = await seedClient({ clientId: 'purge-never', userId: owner, createdAt: new Date(cutoff.getTime() - DAY_MS), lastUsedAt: null })
    // Last used long ago, its grant only REVOKED rows → purged.
    const staleRevoked = await seedClient({
      clientId: 'purge-revoked',
      userId: null, // DCR: unauthenticated registration, no owner column
      createdAt: new Date(cutoff.getTime() - DAY_MS),
      lastUsedAt: new Date(cutoff.getTime() - DAY_MS),
      refresh: { userId: owner, revoked: new Date(cutoff.getTime() - 2 * DAY_MS) },
    })
    // Last used long ago BUT an un-revoked refresh row (an EXPIRED one —
    // the Settings listing's liveness rule: un-revoked IS a live grant) →
    // NEVER purged.
    const staleLiveGrant = await seedClient({
      clientId: 'keep-live-grant',
      userId: null,
      createdAt: new Date(cutoff.getTime() - DAY_MS),
      lastUsedAt: new Date(cutoff.getTime() - DAY_MS),
      refresh: { userId: owner, revoked: null, expiresAt: new Date(now.getTime() - DAY_MS) },
    })
    // Registered recently, never used → kept (age under the window).
    const recentNeverUsed = await seedClient({ clientId: 'keep-recent', userId: owner, createdAt: new Date(now.getTime() - 10 * DAY_MS), lastUsedAt: null })
    // Age CANNOT be established (createdAt NULL in the plugin schema) →
    // never purged, conservative by design.
    const unknownAge = await seedClient({ clientId: 'keep-unknown-age', userId: owner, createdAt: null, lastUsedAt: null })

    const result = await run(now)
    expect(result.purgedClients).toBe(2)

    const surviving = await db.db.select({ clientId: oauthClient.clientId }).from(oauthClient)
    const survivingIds = surviving.map((row) => row.clientId)
    expect(survivingIds).not.toContain(staleNeverUsed)
    expect(survivingIds).not.toContain(staleRevoked)
    for (const kept of [staleLiveGrant, recentNeverUsed, unknownAge]) {
      expect(survivingIds).toContain(kept)
    }
    // The revoked-only grant's rows died with their client.
    expect(await db.db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, staleRevoked))).toHaveLength(0)
    // The live grant's rows are untouched.
    expect(await db.db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, staleLiveGrant))).toHaveLength(1)

    // Idempotent re-run: nothing left to delete anywhere.
    const second = await run(now)
    expect(second).toEqual({
      deletedTombstonedRecordings: 0,
      deletedExpiredRecordings: 0,
      deletedExpiredDrafts: 0,
      purgedClients: 0,
      purgedTokenRows: 0,
      purgedGrantRows: 0,
    })
    expect(await db.db.select({ id: user.id }).from(user).where(eq(user.id, other))).toHaveLength(1)
  })

  it('purge walks the plugin FK order: a client with token/consent/link rows dies with all of them', async () => {
    const owner = await insertBareUser(db, 'purge-fk@example.com')
    const now = new Date()
    const cutoff = new Date(now.getTime() - 30 * DAY_MS)

    const doomed = await seedClient({
      clientId: 'purge-with-rows',
      userId: owner,
      createdAt: new Date(cutoff.getTime() - DAY_MS),
      lastUsedAt: new Date(cutoff.getTime() - DAY_MS),
      refresh: { userId: owner, revoked: new Date(now.getTime() - HOUR_MS) },
      withConsent: { userId: owner },
      withResourceLink: true,
      withAccessToken: { userId: owner },
    })

    const result = await run(now)
    expect(result.purgedClients).toBe(1)
    expect(result.purgedTokenRows).toBe(2) // 1 refresh + 1 access
    expect(result.purgedGrantRows).toBe(2) // 1 consent + 1 client↔resource link

    expect(await db.db.select({ id: oauthClient.id }).from(oauthClient).where(eq(oauthClient.clientId, doomed))).toHaveLength(0)
    expect(await db.db.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, doomed))).toHaveLength(0)
    expect(await db.db.select({ id: oauthAccessToken.id }).from(oauthAccessToken).where(eq(oauthAccessToken.clientId, doomed))).toHaveLength(0)
    expect(await db.db.select({ id: oauthConsent.id }).from(oauthConsent).where(eq(oauthConsent.clientId, doomed))).toHaveLength(0)
    expect(await db.db.select({ id: oauthClientResource.id }).from(oauthClientResource).where(eq(oauthClientResource.clientId, doomed))).toHaveLength(0)
  })
})
