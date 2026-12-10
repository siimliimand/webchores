import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, lt } from 'drizzle-orm'
import { revokedDeviceTokens } from '../src/db/schema.js'
import { runAccountDeletion } from '../src/jobs/account-deletion.js'
import { runRetention } from '../src/jobs/retention.js'
import { hashDeviceToken, isPlausibleDeviceToken } from '../src/pairing.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice } from './helpers/sync-fixtures.js'

/**
 * Revoked device tokens (add-account-data-rights): after an account
 * deletion, its paired device tokens answer the distinctive
 * `410 account-deleted` from the device-auth path, unknown tokens keep the
 * plain `401 unauthorized`, expired revocations degrade back to 401, and the
 * retention sweep purges expired rows while keeping unexpired ones. Live
 * devices of OTHER accounts are untouched.
 */
describe.skipIf(!hasTestDatabase)('revoked device tokens', () => {
  let db: TestDatabase
  let app: TestApp

  beforeAll(async () => {
    db = await createTestDatabase('revoked_tokens')
    app = await createTestApp(db)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('a deleted account\'s paired token answers 410 account-deleted; unknown and expired tokens stay 401; other devices keep working', async () => {
    const doomed = await createVerifiedAccount(app, db, 'doomed@example.com')
    const doomedDevice = await pairDevice(app, doomed)
    const survivor = await createVerifiedAccount(app, db, 'token-survivor@example.com')
    const survivorDevice = await pairDevice(app, survivor)

    // Both devices authenticate normally before the deletion.
    const beforeDoomed = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(doomedDevice.token) })
    expect(beforeDoomed.statusCode).toBe(200)
    const beforeSurvivor = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(survivorDevice.token) })
    expect(beforeSurvivor.statusCode).toBe(200)

    const result = await runAccountDeletion(
      { db: db.db, boss: null, log: () => {}, cancelAtProvider: async () => {} },
      { accountId: doomed.userId, requestedVia: 'self' },
    )
    expect(result.userFound).toBe(true)
    expect(result.revokedTokens).toBe(1)

    // The deleted account's paired token: 410 with the pinned error code.
    const revokedReply = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(doomedDevice.token) })
    expect(revokedReply.statusCode).toBe(410)
    expect(revokedReply.json()).toEqual({ error: 'account-deleted' })

    // The survivor's token still works (the revocation is per deleted account).
    const survivorAfter = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(survivorDevice.token) })
    expect(survivorAfter.statusCode).toBe(200)

    // A syntactically plausible (43-char base64url) UNKNOWN token: plain 401.
    const plausibleUnknown = 'x'.repeat(43)
    expect(isPlausibleDeviceToken(plausibleUnknown)).toBe(true)
    const unknownReply = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(plausibleUnknown) })
    expect(unknownReply.statusCode).toBe(401)
    expect(unknownReply.json()).toEqual({ error: 'unauthorized' })

    // Expiry path: an expired revocation row degrades to the plain 401.
    const expiredToken = 'y'.repeat(43)
    await db.db.insert(revokedDeviceTokens).values({
      tokenHash: hashDeviceToken(expiredToken),
      expiresAt: new Date(Date.now() - 1000),
    })
    const expiredReply = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(expiredToken) })
    expect(expiredReply.statusCode).toBe(401)
    expect(expiredReply.json()).toEqual({ error: 'unauthorized' })

    // …while an UNEXPIRED row still answers 410 (expiry is part of the lookup).
    const liveRevokedToken = 'z'.repeat(43)
    await db.db.insert(revokedDeviceTokens).values({
      tokenHash: hashDeviceToken(liveRevokedToken),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
    const liveReply = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer(liveRevokedToken) })
    expect(liveReply.statusCode).toBe(410)
    expect(liveReply.json()).toEqual({ error: 'account-deleted' })

    // Implausible bearers never even reach the revoked lookup: plain 401.
    const junkReply = await app.app.inject({ method: 'GET', url: '/api/v1/sync/backup', headers: withBearer('nope') })
    expect(junkReply.statusCode).toBe(401)
  })

  it('the retention sweep purges expired revoked-token rows and keeps unexpired ones', async () => {
    // Absolute counts: the previous test intentionally planted an expired row,
    // so this test starts from an empty revocation table.
    await db.db.delete(revokedDeviceTokens)
    const expired = 'expired'.padEnd(43, 'a')
    const unexpired = 'unexpired'.padEnd(43, 'b')
    await db.db.insert(revokedDeviceTokens).values([
      { tokenHash: hashDeviceToken(expired), expiresAt: new Date(Date.now() - 5000) },
      { tokenHash: hashDeviceToken(unexpired), expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
    ])

    const result = await runRetention({ db: db.db, log: () => {} }, { days: 30 })
    expect(result.purgedRevokedTokens).toBe(1)

    const hashes = (await db.db.select({ tokenHash: revokedDeviceTokens.tokenHash }).from(revokedDeviceTokens)).map((row) => row.tokenHash)
    expect(hashes).toContain(hashDeviceToken(unexpired))
    expect(hashes).not.toContain(hashDeviceToken(expired))
    expect(await db.db.select({ tokenHash: revokedDeviceTokens.tokenHash }).from(revokedDeviceTokens).where(lt(revokedDeviceTokens.expiresAt, new Date()))).toHaveLength(0)
    expect(await db.db.select({ tokenHash: revokedDeviceTokens.tokenHash }).from(revokedDeviceTokens).where(eq(revokedDeviceTokens.tokenHash, hashDeviceToken(unexpired)))).toHaveLength(1)
  })
})
