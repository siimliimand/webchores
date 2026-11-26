import { desc, eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { issuePairingCode, redeemPairingCode } from '../pairing.js'
import type { FailureRateLimiter } from '../rate-limit.js'
import { devices } from '../db/schema.js'
import { findDeviceByToken, removeDeviceAndWithdraw } from '../device-removal.js'
import { httpError, parsedBody, requireDevice, requireUser, validateBody } from './helpers.js'
import { pairRequestBodySchema, type PairRequestBody } from './schemas.js'

export interface DeviceRoutesDeps {
  db: Db
  auth: Auth
  authSecret: string
  pairingLimiter: FailureRateLimiter
}

/**
 * The uninstall capability page (task 9.12): plain text, never JSON, so the
 * browser tab Chrome opens at uninstall time shows a human sentence.
 */
function uninstallPage(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(200).type('text/plain; charset=utf-8').send(message)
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
 * - GET  /api/v1/devices/uninstall     — capability URL (task 9.12): the
 *                                        device TOKEN itself in the query
 *                                        authorizes. At uninstall time the
 *                                        service worker (and its bearer-token
 *                                        plumbing) is already gone, so nothing
 *                                        else can call — the token in the URL
 *                                        is the only remaining credential.
 *                                        Chrome opens it after removal; the
 *                                        route deregisters the device server-
 *                                        side and answers a tiny plain-text
 *                                        page. Rate limited like pairing
 *                                        (bad tokens count as failures).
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
  // missed-run detector must never email for an unpaired device). The removal
  // semantics live in device-removal.ts — shared verbatim with the uninstall
  // capability route below.
  app.delete(
    '/api/v1/devices/:id',
    { preValidation: [requireUser(deps)] },
    async (request, reply) => {
      const id = z.uuid().safeParse((request.params as { id: string }).id)
      if (!id.success) throw httpError(404, 'device-not-found')

      const removed = await removeDeviceAndWithdraw(
        deps.db,
        { id: id.data, accountId: request.account!.id },
        new Date(),
      )
      // Unknown, foreign or already-removed → 404, idempotent-ish.
      if (!removed) throw httpError(404, 'device-not-found')

      return reply.code(200).send({ ok: true })
    },
  )

  // Added capability route (task 9.12): GET /api/v1/devices/uninstall?token=…
  // The device token itself authorizes — at uninstall time Chrome has already
  // torn the service worker down, so no session, no bearer plumbing and no
  // panel exists to call anything; the token embedded in the uninstall URL is
  // the only credential left. It is a 256-bit secret that is never logged and
  // only ever travels over https in production. Unknown token → 401 (rate
  // limited like pairing, failures only); a known but ALREADY-removed device
  // answers the same confirmation page again (idempotent re-click).
  app.get('/api/v1/devices/uninstall', async (request, reply) => {
    const token = (request.query as { token?: string | undefined }).token ?? ''

    const ip = request.ip
    const limit = deps.pairingLimiter.check(ip)
    if (limit.blocked) {
      reply.header('retry-after', String(limit.retryAfterSeconds))
      throw httpError(429, 'too-many-attempts')
    }

    const device = await findDeviceByToken(deps.db, token)
    if (!device) {
      deps.pairingLimiter.recordFailure(ip)
      throw httpError(401, 'unauthorized')
    }

    if (device.status === 'active') {
      await removeDeviceAndWithdraw(deps.db, { id: device.id }, new Date())
      return uninstallPage(
        reply,
        'This device has been removed from your Browser Workflow Automation account.\n\n' +
          'Its schedules were withdrawn server-side — no more run or missed-run emails from this device.\n' +
          'You can close this page.',
      )
    }

    // Idempotent: the confirmation page may be opened twice (Chrome reopens
    // it, the user refreshes) — a removed device just re-answers politely.
    return uninstallPage(
      reply,
      'This device was already removed from your Browser Workflow Automation account.\n\nYou can close this page.',
    )
  })
}
