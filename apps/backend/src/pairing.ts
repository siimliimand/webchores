import { createHash, createHmac, randomBytes } from 'node:crypto'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import type { Db } from './db/client.js'
import { devices, pairingCodes } from './db/schema.js'

/**
 * Device pairing (task 9.3): the signed-in web app shows a one-time code, the
 * extension exchanges it for a long-lived device token.
 *
 * - Pairing code: 'XXXX-XXXX' from an unambiguous alphabet, 10-minute expiry,
 *   single use, stored HMAC-hashed (short secret material, so it is keyed with
 *   AUTH_SECRET — never store short human codes with a bare fast hash).
 * - Device token: 32 random bytes, base64url (43 chars), issued ONCE, stored
 *   sha256-hashed with a unique index; lookup is always by hash.
 */

/** Digits + uppercase minus 0/O/1/I/L — nothing that reads like its neighbour. */
const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const PAIRING_CODE_GROUPS = 4
export const PAIRING_CODE_TTL_MS = 10 * 60_000

export const DEVICE_TOKEN_BYTES = 32

/** True when this device token was minted by this module (43-char base64url). */
export const isPlausibleDeviceToken = (token: string): boolean =>
  /^[A-Za-z0-9_-]{43}$/.test(token)

function randomCodeChars(count: number): string {
  const bytes = randomBytes(count)
  let out = ''
  for (const byte of bytes) {
    // Rejection-free modulo: 256 % 31 = 8, bias is negligible for a 10-minute
    // single-use code that is additionally rate limited at redeem time.
    out += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length]
  }
  return out
}

/** 'XXXX-XXXX' — no ambiguous characters. */
export function generatePairingCode(): string {
  const chars = randomCodeChars(PAIRING_CODE_GROUPS * 2)
  return `${chars.slice(0, PAIRING_CODE_GROUPS)}-${chars.slice(PAIRING_CODE_GROUPS)}`
}

/** Normalizes user input: trim, uppercase, any separator stripped ('abcd 2345' works too). */
export function normalizePairingCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^2-9A-Z]/g, '')
}

export function hashPairingCode(code: string, authSecret: string): string {
  return createHmac('sha256', authSecret).update(normalizePairingCode(code)).digest('hex')
}

/** 32 random bytes, base64url — exactly 43 characters. */
export function generateDeviceToken(): string {
  return randomBytes(DEVICE_TOKEN_BYTES).toString('base64url')
}

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export interface IssuedPairingCode {
  code: string
  expiresAt: Date
}

export interface IssuePairingOptions {
  authSecret: string
  now?: Date
  ttlMs?: number
}

/** Creates a single-use code bound to the account. Old codes simply lapse. */
export async function issuePairingCode(
  db: Db,
  accountId: string,
  opts: IssuePairingOptions,
): Promise<IssuedPairingCode> {
  const now = opts.now ?? new Date()
  const code = generatePairingCode()
  await db.insert(pairingCodes).values({
    accountId,
    codeHash: hashPairingCode(code, opts.authSecret),
    expiresAt: new Date(now.getTime() + (opts.ttlMs ?? PAIRING_CODE_TTL_MS)),
  })
  return { code, expiresAt: new Date(now.getTime() + (opts.ttlMs ?? PAIRING_CODE_TTL_MS)) }
}

export interface RedeemedPairing {
  deviceId: string
  deviceToken: string
}

export interface RedeemPairingOptions {
  authSecret: string
  now?: Date
}

/**
 * Exchanges a pairing code for a device token. Atomic single-use: the used_at
 * stamp is set with a conditional UPDATE inside a transaction, so a code can
 * never be redeemed twice even under concurrent requests.
 *
 * Returns null when the code is unknown, expired, already used, or from the
 * wrong account — the caller answers 401 in every case (no oracle).
 */
export async function redeemPairingCode(
  db: Db,
  code: string,
  opts: RedeemPairingOptions,
): Promise<RedeemedPairing | null> {
  const now = opts.now ?? new Date()
  const codeHash = hashPairingCode(code, opts.authSecret)

  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ id: pairingCodes.id, accountId: pairingCodes.accountId })
      .from(pairingCodes)
      .where(
        and(
          eq(pairingCodes.codeHash, codeHash),
          isNull(pairingCodes.usedAt),
          gt(pairingCodes.expiresAt, now),
        ),
      )
      .orderBy(desc(pairingCodes.createdAt))
      .limit(1)
    if (!candidate) return null

    // Conditional update: wins exactly once even with concurrent redeems.
    const claimed = await tx
      .update(pairingCodes)
      .set({ usedAt: now })
      .where(and(eq(pairingCodes.id, candidate.id), isNull(pairingCodes.usedAt)))
      .returning({ id: pairingCodes.id })
    if (claimed.length === 0) return null

    const deviceToken = generateDeviceToken()
    const [device] = await tx
      .insert(devices)
      .values({
        // The pairing row knows the account; the device inherits it. Name is a
        // constant for now — the pairing table pins no name column (README).
        accountId: candidate.accountId,
        name: 'Browser extension',
        tokenHash: hashDeviceToken(deviceToken),
        lastSeenAt: now,
      })
      .returning({ id: devices.id })
    return { deviceId: device!.id, deviceToken }
  })
}

export interface AuthenticatedDevice {
  id: string
  accountId: string
  name: string
}

/**
 * Device-token lookup by sha256 hash. Removed devices are rejected here so
 * unpairing revokes access immediately, everywhere.
 */
export async function authenticateDeviceToken(
  db: Db,
  token: string,
  opts: { now?: Date } = {},
): Promise<AuthenticatedDevice | null> {
  if (!isPlausibleDeviceToken(token)) return null
  const tokenHash = hashDeviceToken(token)
  const [device] = await db
    .select({ id: devices.id, accountId: devices.accountId, name: devices.name })
    .from(devices)
    .where(and(eq(devices.tokenHash, tokenHash), eq(devices.status, 'active')))
    .limit(1)
  if (!device) return null

  // Presence tracking (design decision 1 of add-offline-aware-scheduling):
  // the detector classifies missed runs with this instant ("seen after the
  // due time → email, else hold as awaiting device"), so the write is AWAITED
  // rather than fire-and-forget — a request that returned before the write
  // landed could leave an online device wrongly offline-classified for the
  // whole late window. One UPDATE by primary key: a single cheap indexed
  // write on the device-auth path (ingest, sync, heartbeat, ping).
  const now = opts.now ?? new Date()
  await db.update(devices).set({ lastSeenAt: now }).where(eq(devices.id, device.id))

  return device
}
