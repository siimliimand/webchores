import { and, desc, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { issuePairingCode, redeemPairingCode } from '../pairing.js'
import type { FailureRateLimiter } from '../rate-limit.js'
import { devices, expectedRuns, scheduleRegistrations } from '../db/schema.js'
import { httpError, parsedBody, requireDevice, requireUser, validateBody } from './helpers.js'
import { pairRequestBodySchema, type PairRequestBody } from './schemas.js'

export interface DeviceRoutesDeps {
  db: Db
  auth: Auth
  authSecret: string
  pairingLimiter: FailureRateLimiter
}

/**
 * Device pairing and management routes (task 9.3), the pinned contract:
 *
 * - POST /api/v1/devices/pair          — NO auth, one-time code → device token
 * - POST /api/v1/devices/pairing-code  — session auth, issues a code
 * - GET  /api/v1/devices               — session auth, list this account's devices
 * - DELETE /api/v1/devices/:id         — session auth, unpair + withdraw schedules
 * - GET  /api/v1/devices/ping          — device auth (added diagnostic route,
 *                                        not part of the pinned contract; gives
 *                                        the extension a canonical token check)
 */
export function registerDeviceRoutes(app: FastifyInstance, deps: DeviceRoutesDeps): void {
  // 1. Pair: NO auth. 401 on invalid/expired/used code, 429 after repeated
  // failures from one IP. This is the only route that mints device tokens.
  app.post(
    '/api/v1/devices/pair',
    {
      preValidation: [validateBody(pairRequestBodySchema)],
    },
    async (request, reply) => {
      const ip = request.ip
      const limit = deps.pairingLimiter.check(ip)
      if (limit.blocked) {
        reply.header('retry-after', String(limit.retryAfterSeconds))
        throw httpError(429, 'too-many-attempts')
      }
      const body = parsedBody<PairRequestBody>(request)
      const redeemed = await redeemPairingCode(deps.db, body.code, {
        authSecret: deps.authSecret,
      })
      if (!redeemed) {
        deps.pairingLimiter.recordFailure(ip)
        throw httpError(401, 'invalid-or-expired-code')
      }
      return reply.code(200).send({ deviceToken: redeemed.deviceToken, deviceId: redeemed.deviceId })
    },
  )

  // 2. Pairing code: session auth. Single use, 10-minute expiry, stored hashed.
  app.post(
    '/api/v1/devices/pairing-code',
    { preValidation: [requireUser(deps)] },
    async (request, reply) => {
      const issued = await issuePairingCode(deps.db, request.account!.id, {
        authSecret: deps.authSecret,
      })
      return reply.code(200).send({ code: issued.code, expiresAt: issued.expiresAt.toISOString() })
    },
  )

  // 3. Device list: session auth, scoped to the caller's account.
  app.get('/api/v1/devices', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const rows = await deps.db
      .select({
        id: devices.id,
        name: devices.name,
        createdAt: devices.createdAt,
        lastSeenAt: devices.lastSeenAt,
        status: devices.status,
      })
      .from(devices)
      .where(eq(devices.accountId, request.account!.id))
      .orderBy(desc(devices.createdAt))
    return reply.code(200).send({
      devices: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.createdAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
        status: row.status,
      })),
    })
  })

  // Added diagnostic route (device auth): proves the bearer token and refreshes
  // lastSeenAt. The extension can use it as a connectivity check.
  app.get('/api/v1/devices/ping', { preValidation: [requireDevice(deps)] }, async (request, reply) => {
    return reply.code(200).send({
      deviceId: request.device!.id,
      accountId: request.device!.accountId,
      name: request.device!.name,
      lastSeenAt: new Date().toISOString(),
    })
  })

  // 4. Unpair: session auth, ownership required. Marks the device removed AND
  // withdraws its schedule registrations + still-open expected runs (the
  // missed-run detector must never email for an unpaired device).
  app.delete(
    '/api/v1/devices/:id',
    { preValidation: [requireUser(deps)] },
    async (request, reply) => {
      const id = z.uuid().safeParse((request.params as { id: string }).id)
      if (!id.success) throw httpError(404, 'device-not-found')

      const now = new Date()
      await deps.db.transaction(async (tx) => {
        const [device] = await tx
          .select({ id: devices.id })
          .from(devices)
          .where(
            and(
              eq(devices.id, id.data),
              eq(devices.accountId, request.account!.id),
              // An already-removed device is simply gone: 404, idempotent-ish.
              eq(devices.status, 'active'),
            ),
          )
          .limit(1)
        if (!device) throw httpError(404, 'device-not-found')

        // Token stops working everywhere: authenticateDeviceToken filters removed.
        await tx
          .update(devices)
          .set({ status: 'removed', removedAt: now })
          .where(eq(devices.id, id.data))

        await tx
          .update(scheduleRegistrations)
          .set({ withdrawnAt: now })
          .where(
            and(
              eq(scheduleRegistrations.deviceId, id.data),
              isNull(scheduleRegistrations.withdrawnAt),
            ),
          )

        await tx
          .update(expectedRuns)
          .set({ withdrawnAt: now })
          .where(
            and(
              eq(expectedRuns.deviceId, id.data),
              eq(expectedRuns.state, 'expected'),
              isNull(expectedRuns.withdrawnAt),
            ),
          )
      })

      return reply.code(200).send({ ok: true })
    },
  )
}
