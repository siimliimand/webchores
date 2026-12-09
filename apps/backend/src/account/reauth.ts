import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, isNotNull } from 'drizzle-orm'
import { symmetricDecrypt, verifyPassword } from 'better-auth/crypto'
import type { Db } from '../db/client.js'
import { account, twoFactor } from '../db/schema.js'
import { httpError } from '../routes/helpers.js'

/**
 * Step-up re-authentication for the sensitive account routes
 * (add-account-data-rights task 1.2): exporting the account and deleting it
 * require a fresh password (and the TOTP code when 2FA is enrolled) even
 * alongside a valid session cookie. Any missing or invalid proof throws
 * `403 reauth-failed` — never a distinguishable "wrong password" vs "wrong
 * code" oracle.
 *
 * What the installed better-auth (^1.7.28) offers, and why this module does
 * NOT go through `auth.api.*`:
 *
 * - Password: better-auth's own credential check
 *   (dist/utils/password.mjs `checkPassword`/`validatePassword`) reads the
 *   `account` row with `providerId: 'credential'` and verifies the stored
 *   hash with `verifyPassword({ hash, password })` from `better-auth/crypto`
 *   (scrypt via @better-auth/utils/password). We do exactly that with a
 *   read-only query — `auth.api.verifyPassword` does not exist as a standalone
 *   endpoint (the sensitive-session flows wrap it in their own session
 *   middleware), and sign-in would create a session + rate-limit state, which
 *   a re-auth proof must not.
 * - TOTP: `auth.api.verifyTOTP` mutates state (failed-attempt counters,
 *   session creation/rotation while the enrollment is still unverified), so it
 *   is unsuitable for a read-only proof check. Instead we decrypt the stored
 *   `two_factor.secret` and verify the 6-digit RFC 6238 code locally:
 *   - the plugin stores `symmetricEncrypt({ key: ctx.context.secretConfig,
 *     data: secret })`; with a plain `secret` option (this backend) better-auth
 *     sets `secretConfig` to the RAW STRING, so the ciphertext is hex
 *     XChaCha20-Poly1305 keyed with sha256(AUTH_SECRET) — exactly what
 *     `symmetricDecrypt({ key: <AUTH_SECRET string>, data })` reverses;
 *   - after decryption we mirror the plugin's `decryptTOTPSecret`: strip a
 *     `base32:` prefix (secrets imported from other providers) and decode to
 *     raw bytes; generated secrets are used as UTF-8 bytes verbatim;
 *   - verification is the plugin's own algorithm (@better-auth/utils/otp
 *     `verifyTOTP`): HMAC-SHA-1, 30 s step, 6 digits, window ±1, constant-time
 *     compare. `@better-auth/utils/otp` itself is not importable from this
 *     package under pnpm's strict layout, so the ~20-line RFC 6238 check lives
 *     below, byte-for-byte compatible (tests/helpers/totp.ts uses the same
 *     construction for the "authenticator app" side).
 *
 * Both checks are strictly read-only: no session is created, no counter moves,
 * nothing is written.
 */

/** The step-up proof a sensitive route requires. `account` is the session user. */
export interface ReauthCheck {
  db: Db
  /** The backend's Better Auth secret — the TOTP secret was encrypted with it. */
  authSecret: string
  account: { id: string }
  password: string
  /** Required (and checked) only when the user has TOTP enrolled. */
  totpCode?: string
}

/** The auth-table rows this module reads (see schema/auth.ts ownership note). */
interface CredentialRow {
  password: string | null
}

/**
 * True when the user has TOTP enrolled: a `two_factor` row whose secret is
 * present. Read-only query against a Better Auth-owned table — normally
 * feature code goes through `auth.api.*`, but the available TOTP endpoints
 * all mutate state (see module doc), and an enrollment check is exactly the
 * read this table's `secret` column can answer directly.
 */
async function isTotpEnrolled(db: Db, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ secret: twoFactor.secret })
    .from(twoFactor)
    .where(and(eq(twoFactor.userId, userId), isNotNull(twoFactor.secret)))
    .limit(1)
  return row !== undefined
}

/** Constant-time string equality (same byte counts → timing-safe compare). */
function constantTimeEqualStrings(a: string, b: string): boolean {
  const aBytes = Buffer.from(a, 'utf8')
  const bBytes = Buffer.from(b, 'utf8')
  if (aBytes.length !== bBytes.length) return false
  return timingSafeEqual(aBytes, bBytes)
}

/** One RFC 6238 HOTP value: HMAC-SHA-1 over the 8-byte big-endian counter. */
function hotp(keyBytes: Buffer, counter: number): string {
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0)
  buf.writeUInt32BE(counter % 2 ** 32, 4)
  const hmac = createHmac('sha1', keyBytes).update(buf).digest()
  const offset = hmac[hmac.length - 1]! & 0x0f
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** 6
  return code.toString().padStart(6, '0')
}

/**
 * The plugin's verify: current counter ± window (default 1), constant-time.
 * Code alphabet is decimal digits only, so length mismatches fall through to
 * `false` without leaking which part disagreed.
 */
function totpMatches(code: string, keyBytes: Buffer, at: number, stepSeconds = 30, window = 1): boolean {
  const counter = Math.floor(at / 1000 / stepSeconds)
  for (let offset = -window; offset <= window; offset++) {
    if (constantTimeEqualStrings(code, hotp(keyBytes, counter + offset))) return true
  }
  return false
}

/** Base32 (RFC 4648, no padding required) decode — same alphabet as the plugin. */
function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const char of input.replace(/=+$/, '').toUpperCase()) {
    const idx = alphabet.indexOf(char)
    if (idx === -1) throw new Error('invalid base32 character in TOTP secret')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

/**
 * The raw HMAC key for the stored secret, mirroring the plugin's
 * `decryptTOTPSecret` + `createOTP(secret)`: decrypt, strip an imported
 * `base32:` prefix (uppercase, decoded to bytes), else use the plaintext's
 * UTF-8 bytes (generated secrets are plain strings; @better-auth/utils treats
 * string keys as UTF-8 bytes).
 */
async function totpKeyBytes(storedSecret: string, authSecret: string): Promise<Buffer> {
  const plaintext = await symmetricDecrypt({ key: authSecret, data: storedSecret })
  if (!plaintext.startsWith('base32:')) return Buffer.from(plaintext, 'utf8')
  return base32Decode(plaintext.slice('base32:'.length))
}

/**
 * Throws `403 reauth-failed` unless the password verifies against the
 * account's credential row AND — when the user has TOTP enrolled — the
 * current TOTP code verifies. Read-only (see module doc).
 */
export async function verifyReauth(check: ReauthCheck): Promise<void> {
  const fail = (): never => {
    throw httpError(403, 'reauth-failed')
  }

  // --- password proof -------------------------------------------------------
  const credentials: CredentialRow[] = await check.db
    .select({ password: account.password })
    .from(account)
    .where(and(eq(account.userId, check.account.id), eq(account.providerId, 'credential'), isNotNull(account.password)))
  let passwordOk = false
  for (const row of credentials) {
    if (row.password === null) continue
    if (await verifyPassword({ hash: row.password, password: check.password })) {
      passwordOk = true
      break
    }
  }
  if (!passwordOk) fail()

  // --- TOTP proof (only when enrolled) --------------------------------------
  if (!(await isTotpEnrolled(check.db, check.account.id))) return
  if (check.totpCode === undefined || check.totpCode === '') fail()
  const [row] = await check.db
    .select({ secret: twoFactor.secret })
    .from(twoFactor)
    .where(eq(twoFactor.userId, check.account.id))
    .limit(1)
  if (!row) fail()
  try {
    const keyBytes = await totpKeyBytes(row!.secret, check.authSecret)
    if (!totpMatches(check.totpCode!, keyBytes, Date.now())) fail()
  } catch {
    // Undecryptable/invalid stored secret (e.g. a key rotation the plugin has
    // not migrated): fail CLOSED — a broken TOTP enrollment must not disable
    // the proof.
    fail()
  }
}
