import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/client.js'
import type { Alerts } from '../jobs/alerts.js'
import { checkCapsAndReserve, failReservation, resolveOrCreateWorkflow, settleReservation } from '../ai/relay.js'
import { estimateWorstCaseMicroUsd } from '../ai/pricing.js'
import { AiVendorError } from '../ai/errors.js'
import type { AiRouteConfig } from '../ai/config.js'
import { loadEntitlements, planRequiredReply } from '../billing/resolve.js'
import { requireDevice, validateBody } from './helpers.js'
import { draftingTurnBodySchema, type DraftingTurnBody } from './schemas.js'

export interface DraftingRoutesDeps {
  db: Db
  /** Alert channel for the missing-usage report (the same instance the workers use). */
  alerts: Alerts
  /**
   * The route-A configuration (vendor + prices + caps) — null when the
   * route is OFF (`AI_VENDOR` unset, the default until the vendor contract
   * is signed): the relay answers `503 hosted-ai-off` and the heartbeat
   * reports the route unavailable so the picker entry hides.
   */
  ai: AiRouteConfig | null
}

export const DRAFTING_BODY_LIMIT_BYTES = 512 * 1024

/**
 * The hosted drafting relay (add-hosted-ai-drafting task 2.3, design
 * decision 1 — "relay, not agent"): the device keeps the turn loop, the
 * parsing, the validation and the self-test; the server forwards ONE turn
 * list to the vendor and returns ONE raw answer.
 *
 * Refusal vocabulary (every shape pinned by tests):
 * - `401` — no/unknown device token (requireDevice);
 * - `402 { error: 'plan-required', entitlement: 'hostedAi' }` — the plan
 *   gate (enforcement on, free plan);
 * - `413` — body over the 512 KB limit (Fastify bodyLimit; design risk:
 *   turn lists carry large snapshots);
 * - `429 { error: 'ai-cap', scope, resetsAt }` — a server-enforced cap;
 * - `503 { error: 'hosted-ai-off' }` — the route is switched off
 *   (`AI_VENDOR` unset);
 * - `502 { error: 'ai-vendor', kind, message }` — the vendor call failed
 *   (kind: network | quota | provider — the drafting error vocabulary;
 *   auth failures surface as provider: they are OUR misconfiguration, and
 *   the device's honest text covers it).
 *
 * PRIVACY (privacy-compliance spec "Drafting content never rests on our
 * server"): the request/response bodies are NEVER logged and NEVER stored
 * — the ledger row (`ai_usage`) carries ids and token counts only, the log
 * lines name ids only, and the request-log serializer drops bodies for
 * every route (see src/logging/redact.ts and the marker-string test).
 */
export function registerDraftingRoutes(app: FastifyInstance, deps: DraftingRoutesDeps): void {
  app.post(
    '/api/v1/drafting/turn',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(draftingTurnBodySchema)],
      bodyLimit: DRAFTING_BODY_LIMIT_BYTES,
    },
    async (request, reply) => {
      const device = request.device!
      // Route off (AI_VENDOR unset): the honest, permanent answer — the
      // device hides the picker entry from the heartbeat's
      // hostedAiAvailable flag, so reaching this is a stale client.
      if (deps.ai === null) {
        request.log.info(`[drafting] route off — refusing turn device=${device.id}`)
        return reply.code(503).send({ error: 'hosted-ai-off' })
      }
      const body = request.body as DraftingTurnBody
      const ai = deps.ai

      // The hostedAi entitlement gate (add-billing's ENTITLEMENT finally has
      // its feature): enforcement off keeps today's behaviour — every plan
      // may draft (entitlements() reports the full set) — and pilots always
      // may. A refusal is the 402 feature answer: never an unpair trigger.
      const billing = await loadEntitlements(deps.db, device.accountId)
      if (billing.enforced && !billing.entitlements.hostedAi) {
        request.log.info(`[drafting] plan-required account=${device.accountId}`)
        return planRequiredReply(reply, 'hostedAi')
      }

      // Attribution: resolve the device's workflow client id to this
      // account's workflows row (resolve-or-create — the daily cap counts
      // ai_usage rows, so EVERY request must have one).
      const workflowId = await resolveOrCreateWorkflow(deps.db, device.accountId, body.workflowClientId)
      const requestChars = body.turns.reduce((sum, turn) => sum + turn.content.length, 0)
      const worstCaseMicroUsd = estimateWorstCaseMicroUsd(requestChars, ai.prices)

      // The locked cap check + worst-case reservation (design decision 4).
      const check = await checkCapsAndReserve(deps.db, {
        accountId: device.accountId,
        workflowId,
        purpose: body.purpose,
        sessionId: body.sessionId,
        vendor: ai.vendor.id,
        model: ai.vendor.model,
        prices: ai.prices,
        monthlyCapMicroUsd: ai.monthlyCapMicroUsd,
        workflowDailyAttempts: ai.workflowDailyAttempts,
        worstCaseMicroUsd,
        now: new Date(),
      })
      if (!check.ok) {
        const resetsAt = check.refusal.resetsAt.toISOString()
        request.log.info(
          `[drafting] ai-cap scope=${check.refusal.kind} account=${device.accountId} workflow=${workflowId} resetsAt=${resetsAt}`,
        )
        return reply.code(429).send({
          error: 'ai-cap',
          scope: check.refusal.kind,
          resetsAt,
        })
      }

      // The vendor call (one server-side retry on 5xx lives in the vendor).
      // NO body content in any log line below — ids only.
      try {
        const completion = await ai.vendor.complete(body.turns)
        if (completion.usage === null) {
          // Design decision 3: no usage reported → the reservation's worst
          // case STANDS (the row is already at it) and an alert fires, so
          // the caps keep meaning something while someone checks the vendor.
          request.log.warn(`[drafting] usage missing vendor=${ai.vendor.id} account=${device.accountId} workflow=${workflowId}`)
          await deps.alerts.alert({
            kind: 'ai-usage-missing',
            message: `Hosted AI vendor ${ai.vendor.id} answered a ${body.purpose} turn without usage data — the request was billed at the worst case; check the vendor's usage reporting`,
            details: { vendor: ai.vendor.id, model: ai.vendor.model, accountId: device.accountId, workflowId },
          })
        } else {
          await settleReservation(deps.db, check.reservationId, completion.usage, ai.prices, new Date())
        }
        request.log.info(
          `[drafting] turn ok account=${device.accountId} workflow=${workflowId} purpose=${body.purpose} vendor=${ai.vendor.id} bytes=${completion.text.length}`,
        )
        return reply.code(200).send({ text: completion.text })
      } catch (error) {
        // The attempt counted (the reservation stands, settled to zeros) but
        // no cost was incurred — and the device gets the honest mapped kind.
        await failReservation(deps.db, check.reservationId, ai.prices, new Date())
        const kind = error instanceof AiVendorError ? error.kind : 'provider'
        const message = error instanceof Error ? error.message : String(error)
        request.log.warn(
          `[drafting] vendor error kind=${kind} account=${device.accountId} workflow=${workflowId} vendor=${ai.vendor.id}`,
        )
        return reply.code(502).send({ error: 'ai-vendor', kind, message })
      }
    },
  )
}
