import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { getOfflineAlertAfterDays, setOfflineAlertAfterDays } from '../settings.js'
import { loadEntitlements } from '../billing/resolve.js'
import { parsedBody, requireUser, validateBody } from './helpers.js'

export interface SettingsRoutesDeps {
  db: Db
  auth: Auth
}

const putSettingsBodySchema = z.strictObject({
  offlineAlertAfterDays: z.number().int().min(1).max(14),
})

type PutSettingsBody = z.infer<typeof putSettingsBodySchema>

/**
 * Account settings routes (design decision 4 of add-offline-aware-scheduling):
 * the offline-alert threshold, edited from the web app's settings page.
 * Session auth (requireUser); the account edge is the session user id.
 * GET answers the stored value or the default when nothing was saved yet, so
 * the page always has a concrete value to show.
 */
export function registerSettingsRoutes(app: FastifyInstance, deps: SettingsRoutesDeps): void {
  app.get('/api/v1/settings', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const accountId = request.account!.id
    const offlineAlertAfterDays = await getOfflineAlertAfterDays(deps.db, accountId)
    // The plan is REPORTED here regardless of enforcement (add-billing task
    // 3.1: the web app's Settings plan line and Billing page), same contract
    // as the device heartbeat reply — the web session has no other way to
    // learn it. Free/no-row accounts answer plan 'free'.
    const { plan, entitlements } = await loadEntitlements(deps.db, accountId)
    return reply.code(200).send({ offlineAlertAfterDays, plan, entitlements })
  })

  app.put(
    '/api/v1/settings',
    { preValidation: [requireUser(deps), validateBody(putSettingsBodySchema)] },
    async (request, reply) => {
      const body = parsedBody<PutSettingsBody>(request)
      const accountId = request.account!.id
      const offlineAlertAfterDays = await setOfflineAlertAfterDays(deps.db, accountId, body.offlineAlertAfterDays)
      const { plan, entitlements } = await loadEntitlements(deps.db, accountId)
      return reply.code(200).send({ offlineAlertAfterDays, plan, entitlements })
    },
  )
}
