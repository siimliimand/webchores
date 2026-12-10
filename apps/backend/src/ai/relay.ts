import { and, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { aiUsage, workflows, type AiUsagePurpose, type AiVendorId } from '../db/schema.js'
import type { AiPrices } from './pricing.js'
import { computeCostMicroUsd, nextMonthStart, priceMicroUsdPerMtok } from './pricing.js'
import type { AiUsageReport } from './vendor.js'

/**
 * The server-side caps (add-hosted-ai-drafting design decision 4 + the
 * teaching-loop spec "Hosted AI caps are enforced on the server"): the
 * account's monthly cost cap and the per-workflow daily attempt cap, both
 * enforced WHATEVER the device reports (a modified client cannot bypass the
 * device's own 10-a-day by skipping its counter — the server counts the
 * same number, decision-log 016).
 *
 * CHECKS AND RESERVATION IN ONE TRANSACTION (design decision 4): a
 * per-account Postgres advisory lock serialises concurrent calls of one
 * account, the month-to-date cost plus the request's worst-case estimate
 * must fit the monthly cap, the workflow's rolling-day attempts must be
 * under the daily cap, and the row is INSERTED at the worst case (the
 * reservation) before the lock releases. The vendor call happens OUTSIDE
 * the transaction (it is slow); afterwards the route settles the row with
 * the actual usage — or, on vendor failure, settles it to zeros (the
 * attempt still counted, no cost was incurred). A parallel call therefore
 * sees the reservation and cannot push the account past the cap by more
 * than the requests in flight.
 */

/** A cap refusal: which cap, and when it lifts (the 429 `ai-cap` body). */
export type AiCapRefusal =
  | { kind: 'month'; resetsAt: Date }
  | { kind: 'workflow'; resetsAt: Date }

export interface CapCheckInput {
  accountId: string
  workflowId: string
  purpose: AiUsagePurpose
  sessionId: string
  vendor: AiVendorId
  model: string
  prices: AiPrices
  /** Monthly cap, micro-USD. */
  monthlyCapMicroUsd: number
  /** Daily attempts per workflow. */
  workflowDailyAttempts: number
  /** The request's worst-case cost, micro-USD (pricing.ts estimate). */
  worstCaseMicroUsd: number
  now: Date
}

export type CapCheckOutcome =
  | { ok: true; reservationId: string }
  | { ok: false; refusal: AiCapRefusal }

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Runs the locked cap check and inserts the worst-case reservation row.
 * The advisory lock keys on the account id (hashtextextended), so calls
 * for DIFFERENT accounts never serialise against each other.
 */
export async function checkCapsAndReserve(db: Db, input: CapCheckInput): Promise<CapCheckOutcome> {
  return db.transaction(async (tx) => {
    // One account at a time: both checks and the insert see a stable ledger.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.accountId}, 0))`)

    // Monthly cost cap: month-to-date (settled AND still-open reservations)
    // plus this request's worst case must fit under the cap.
    const monthRows = await tx.execute(sql`
      select coalesce(sum(cost_micro_usd), 0)::int as month_micro
      from ai_usage
      where account_id = ${input.accountId}
        and created_at >= date_trunc('month', ${input.now.toISOString()}::timestamptz)
    `)
    const monthMicro = Number((monthRows.rows[0] as { month_micro?: unknown } | undefined)?.month_micro ?? 0)
    if (monthMicro + input.worstCaseMicroUsd > input.monthlyCapMicroUsd) {
      return { ok: false, refusal: { kind: 'month', resetsAt: nextMonthStart(input.now) } }
    }

    // Daily attempt cap: the workflow's rows in the rolling 24h window
    // (reserved or settled — an attempt is an attempt, design decision 6).
    const windowStart = new Date(input.now.getTime() - DAY_MS)
    const attemptRows = await tx.execute(sql`
      select count(*)::int as attempts, min(created_at) as oldest
      from ai_usage
      where account_id = ${input.accountId}
        and workflow_id = ${input.workflowId}
        and created_at > ${windowStart.toISOString()}::timestamptz
    `)
    const attempts = Number((attemptRows.rows[0] as { attempts?: unknown } | undefined)?.attempts ?? 0)
    if (attempts >= input.workflowDailyAttempts) {
      const oldestRaw = (attemptRows.rows[0] as { oldest?: unknown } | undefined)?.oldest
      // The refusal lifts when the OLDEST counted attempt ages out of the
      // window (now + 24h is the honest fallback for a malformed read).
      const oldest = oldestRaw instanceof Date ? oldestRaw : new Date(input.now)
      return { ok: false, refusal: { kind: 'workflow', resetsAt: new Date(oldest.getTime() + DAY_MS) } }
    }

    // The reservation: the row exists from this instant, carrying the worst
    // case until the route settles it with the vendor's actual usage.
    const [reserved] = await tx
      .insert(aiUsage)
      .values({
        accountId: input.accountId,
        workflowId: input.workflowId,
        purpose: input.purpose,
        sessionId: input.sessionId,
        vendor: input.vendor,
        model: input.model,
        inputTokens: Math.ceil(input.worstCaseMicroUsd / 2),
        outputTokens: Math.ceil(input.worstCaseMicroUsd / 2),
        inputPriceMicroUsdPerMtok: priceMicroUsdPerMtok(input.prices.inputUsdPerMtok),
        outputPriceMicroUsdPerMtok: priceMicroUsdPerMtok(input.prices.outputUsdPerMtok),
        costMicroUsd: input.worstCaseMicroUsd,
      })
      .returning({ id: aiUsage.id })
    if (reserved === undefined) {
      throw new Error('checkCapsAndReserve: the reservation insert returned no row')
    }
    return { ok: true, reservationId: reserved.id }
  })
}

/** Writes the vendor's ACTUAL usage over the reservation (design decision 4: "the actual usage is written"). */
export async function settleReservation(db: Db, reservationId: string, usage: AiUsageReport, prices: AiPrices, now: Date): Promise<void> {
  await db
    .update(aiUsage)
    .set({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      inputPriceMicroUsdPerMtok: priceMicroUsdPerMtok(prices.inputUsdPerMtok),
      outputPriceMicroUsdPerMtok: priceMicroUsdPerMtok(prices.outputUsdPerMtok),
      costMicroUsd: computeCostMicroUsd(usage.inputTokens, usage.outputTokens, prices),
      settledAt: now,
    })
    .where(eq(aiUsage.id, reservationId))
}

/** Settles a failed vendor call: the attempt counted, no cost was incurred. */
export async function failReservation(db: Db, reservationId: string, prices: AiPrices, now: Date): Promise<void> {
  await settleReservation(db, reservationId, { inputTokens: 0, outputTokens: 0 }, prices, now)
}

/**
 * Resolves the device's workflow client id to THIS account's workflows row,
 * creating the row when the device never backed the workflow up (a hosted
 * first draft can precede the first backup push). Resolve-or-create keeps
 * `ai_usage.workflow_id` NOT-NULL-in-practice, so the daily attempt cap
 * counts every request — a rogue client cannot dodge it by inventing
 * unknown client ids. The created row's name is the client id until the
 * account's next full backup push replaces it with the real name.
 */
export async function resolveOrCreateWorkflow(db: Db, accountId: string, workflowClientId: string): Promise<string> {
  const [existing] = await db
    .select({ id: workflows.id })
    .from(workflows)
    .where(and(eq(workflows.accountId, accountId), eq(workflows.clientId, workflowClientId)))
    .limit(1)
  if (existing !== undefined) return existing.id
  const inserted = await db
    .insert(workflows)
    .values({ accountId, clientId: workflowClientId, name: workflowClientId })
    .onConflictDoNothing({ target: [workflows.accountId, workflows.clientId] })
    .returning({ id: workflows.id })
  if (inserted[0] !== undefined) return inserted[0].id
  // A parallel request created it between the insert and the conflict.
  const [raced] = await db
    .select({ id: workflows.id })
    .from(workflows)
    .where(and(eq(workflows.accountId, accountId), eq(workflows.clientId, workflowClientId)))
    .limit(1)
  if (raced === undefined) throw new Error(`resolveOrCreateWorkflow: workflow row vanished for ${workflowClientId}`)
  return raced.id
}
