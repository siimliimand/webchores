import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { fromNodeHeaders } from 'better-auth/node'
import { and, eq, gt, isNull } from 'drizzle-orm'
import type { Auth, SessionUser } from '../auth/auth.js'
import {
  authenticateDeviceToken,
  hashDeviceToken,
  isPlausibleDeviceToken,
  type AuthenticatedDevice,
} from '../pairing.js'
import { expectedRuns, revokedDeviceTokens } from '../db/schema.js'
import type { Db } from '../db/client.js'

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireUser (Better Auth session). */
    account?: SessionUser
    /** Set by requireDevice (device bearer token). */
    device?: AuthenticatedDevice
  }
}

/** An error that is safe to show to API clients: { error: code } + optional details. */
export class HttpError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly details?: unknown

  constructor(statusCode: number, code: string, details?: unknown) {
    super(code)
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}

export function httpError(statusCode: number, code: string, details?: unknown): HttpError {
  return new HttpError(statusCode, code, details)
}

/**
 * Zod body validation as a preValidation hook: on success the parsed (and
 * therefore schema-coerced) value replaces request.body, on failure the client
 * gets a 400 with per-field issues. Every /api/v1 route validates this way —
 * the contract is enforced before any handler runs.
 *
 * Must be an ASYNC hook: fastify 5.x's inject lifecycle hangs on sync
 * preValidation hooks (wrapThenable receives undefined), so route hooks in
 * this backend are always async functions.
 */
export function validateBody(schema: z.ZodType) {
  return async (request: FastifyRequest): Promise<void> => {
    const result = schema.safeParse(request.body)
    if (!result.success) {
      throw httpError(400, 'validation-error', {
        issues: result.error.issues.map((issue) => ({
          path: issue.path.map(String).join('.'),
          message: issue.message,
        })),
      })
    }
    request.body = result.data
  }
}

/** Handler-side accessor for the validated body (typed once per route). */
export function parsedBody<T>(request: FastifyRequest): T {
  return request.body as T
}

export interface UserAuthDeps {
  auth: Auth
}

/** Better Auth session guard for the web-app routes. 401 without a session. */
export function requireUser(deps: UserAuthDeps) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const session = await deps.auth.api.getSession({ headers: fromNodeHeaders(request.headers) })
    if (!session) {
      await reply.code(401).send({ error: 'unauthorized' })
      return
    }
    request.account = session.user
  }
}

export interface DeviceAuthDeps {
  db: Db
}

/**
 * Device-token guard: Authorization: Bearer <deviceToken> (sha256 lookup).
 *
 * Deleted-account tokens (add-account-data-rights): when the token matches NO
 * device, its sha256 hash is checked against `revoked_device_tokens`
 * (unexpired rows only) — the account-deletion job moves the hashes of the
 * devices it deletes there. A revoked token answers the distinctive
 * `410 account-deleted` so the extension can say "this account was deleted"
 * instead of a bare "unauthorized"; an unknown token keeps the classic
 * `401 unauthorized`. Expiry is part of the lookup: a row past its
 * `expires_at` (purge window, env REVOKED_DEVICE_TOKEN_DAYS) degrades to 401.
 *
 * Also stamps the device's return on its awaiting runs (defect 2 of
 * fix-offline-and-recorder-review, device-sync spec "Expected runs are
 * reconciled against received results"): ONE statement sets
 * `expected_runs.device_returned_at = now` on the device's rows held as
 * 'awaiting-device' whose column is still null — the first contact after the
 * run started awaiting. Reconciliation measures its one-hour stuck rule from
 * that instant and stays quiet while it is null, so "back but never
 * delivering" and "still off" finally look different. The stamp is set ONCE
 * per awaiting row (the IS NULL guard): a device that returns, goes off
 * again and never delivers is still flagged an hour after that first return
 * — it had its chance.
 *
 * Awaited (like the lastSeenAt write inside authenticateDeviceToken, which
 * receives the same `now`) so a reconciliation sweep running right after a
 * contact sees the stamp deterministically instead of racing it.
 */
export function requireDevice(deps: DeviceAuthDeps) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : null
    const now = new Date()
    const device = token ? await authenticateDeviceToken(deps.db, token, { now }) : null
    if (!device) {
      // Deleted-account 410 path: only PLAUSIBLE tokens are worth a revoked
      // lookup (a malformed bearer can never have been a device token, and
      // hashing arbitrary junk buys nothing).
      if (token !== null && isPlausibleDeviceToken(token)) {
        const [revoked] = await deps.db
          .select({ tokenHash: revokedDeviceTokens.tokenHash })
          .from(revokedDeviceTokens)
          .where(and(eq(revokedDeviceTokens.tokenHash, hashDeviceToken(token)), gt(revokedDeviceTokens.expiresAt, now)))
          .limit(1)
        if (revoked) {
          await reply.code(410).send({ error: 'account-deleted' })
          return
        }
      }
      await reply.code(401).send({ error: 'unauthorized' })
      return
    }
    await deps.db
      .update(expectedRuns)
      .set({ deviceReturnedAt: now })
      .where(
        and(
          eq(expectedRuns.deviceId, device.id),
          eq(expectedRuns.state, 'awaiting-device'),
          isNull(expectedRuns.deviceReturnedAt),
        ),
      )
    request.device = device
  }
}
