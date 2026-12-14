import { and, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { aiUsage, workflows, type AiUsagePurpose, type AiVendorId } from '../db/schema.js'
import type { AiPrices } from './pricing.js'
import { computeCostMicroUsd, nextMonthStart, priceMicroUsdPerMtok } from './pricing.js'
import { checkTrialRules, flipTrialToInProgress, type TrialCheckInput } from './trial.js'
import type { AiUsageReport } from './vendor.js'

/**
 * The server-side caps (add-hosted-ai-drafting design decision 4 + the
 * teaching-loop spec "Hosted AI caps are enforced on the server"): the
 * account's monthly cost cap and the per-workflow daily attempt cap, both
 * enforced WHATEVER the device reports (a modified client cannot bypass the
 * device's own 10-a-day by skipping its counter — the server counts the
 * same number, decision-log 016).
 *
 * add-guided-builder task 5.2 extends the same transaction with the TRIAL
 * rules (design decision 9 of decision-log 024): trial-account requests skip
 * the monthly entitlement cap (the trial cost cap replaces it) and run the
 * trial checks — account trial cost, global daily trial spend, trial-repair
 * count — under the same advisory lock, and their reservations carry the
 * `trial` ledger flag. The per-workflow daily attempt cap applies to EVERY
 * request, trial or not.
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

/**
 * A cap refusal: which cap, and when it lifts (the 429 `ai-cap` body for
 * month/workflow). The trial kinds (add-guided-builder) map differently in
 * the route: `trial-exhausted` is the 402 plan-required answer (the trial
 * does not renew — no honest reset instant exists, so the upgrade path is
 * the continuation), and `trial-capacity` is the 429 `trial-capacity` body
 * (the GLOBAL daily cap lifts at the next UTC midnight).
 */
export type AiCapRefusal =
  | { kind: 'month'; resetsAt: Date }
  | { kind: 'workflow'; resetsAt: Date }
  | { kind: 'session'; resetsAt: Date }
  | { kind: 'trial-exhausted' }
  | { kind: 'trial-capacity'; resetsAt: Date }

export interface CapCheckInput {
  accountId: string
  workflowId: string
  purpose: AiUsagePurpose
  sessionId: string
  vendor: AiVendorId
  model: string
  prices: AiPrices
  /**
   * Monthly cap, micro-USD — null only for enforced trial-account requests,
   * where the trial rules REPLACE the entitlement cap (design decision 9:
   * the trial cost cap is that account's budget; an entitled deploy's
   * monthly cap must not double-refuse it). Every other request checks it.
   */
  monthlyCapMicroUsd: number | null
  /** Daily attempts per workflow (applies to entitled AND trial requests; not to guided turns). */
  workflowDailyAttempts: number
  /** Guided turns (build-step/edit) per session (default 60). */
  guidedSessionMaxTurns?: number
  /** Guided turns per workflow per rolling day — the backstop (default 200). */
  guidedWorkflowDailyTurns?: number
  /** The request's worst-case cost, micro-USD (pricing.ts estimate). */
  worstCaseMicroUsd: number
  now: Date
  /**
   * Present for trial-account requests only (add-guided-builder task 5.2):
   * runs the trial rules in-transaction and flags the reservation row
   * `trial`. Absent for entitled requests — their rows stay unflagged.
   */
  trial?: TrialCheckInput
}

export type CapCheckOutcome =
  | { ok: true; reservationId: string }
  | { ok: false; refusal: AiCapRefusal }

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The guided-session purposes (add-guided-builder): one AI turn per step,
 * question or outline follow-up — a session of N steps needs well over N
 * turns, so the per-workflow DAILY ATTEMPT cap (sized for whole-draft
 * attempts) would stop a build after a handful of steps. Their bound is a
 * per-session turn cap instead; money stays bounded by the monthly/trial
 * cost caps either way. (Owner decision 2026-12-14, decision-log 027.)
 */
const GUIDED_PURPOSES: readonly AiUsagePurpose[] = ['build-step', 'edit']

export function isGuidedPurpose(purpose: AiUsagePurpose): boolean {
  return GUIDED_PURPOSES.includes(purpose)
}

/**
 * Runs the locked cap check and inserts the worst-case reservation row.
 * The advisory lock keys on the account id (hashtextextended), so calls
 * for DIFFERENT accounts never serialise against each other.
 */
export async function checkCapsAndReserve(db: Db, input: CapCheckInput): Promise<CapCheckOutcome> {
  return db.transaction(async (tx) => {
    // One account at a time: both checks and the insert see a stable ledger.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.accountId}, 0))`)

    // TRIAL RULES (add-guided-builder task 5.2) run under the same lock, so
    // parallel calls of one account serialise over the state read, the
    // repair count and the two trial cost sums. Record-only mode (enforcement
    // off) reaches the same code with refusals disabled.
    let trialFlagged = false
    if (input.trial !== undefined) {
      trialFlagged = true
      const outcome = await checkTrialRules(tx, {
        accountId: input.accountId,
        workflowId: input.workflowId,
        trial: input.trial,
        worstCaseMicroUsd: input.worstCaseMicroUsd,
        now: input.now,
      })
      if (!outcome.ok) return { ok: false, refusal: outcome.refusal }
      if (outcome.flipToInProgress) {
        await flipTrialToInProgress(tx, input.accountId, input.now)
      }
    }

    // Monthly cost cap: month-to-date (settled AND still-open reservations)
    // plus this request's worst case must fit under the cap. Trial requests
    // skip it — their budget is the trial cost cap checked above.
    if (input.monthlyCapMicroUsd !== null) {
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
    }

    // Guided turns: the per-SESSION turn cap replaces the daily attempt cap,
    // with a loose per-workflow daily backstop (a client minting a fresh
    // session id per call still meets it).
    if (isGuidedPurpose(input.purpose)) {
      const sessionRows = await tx.execute(sql`
        select count(*)::int as turns
        from ai_usage
        where account_id = ${input.accountId}
          and session_id = ${input.sessionId}
      `)
      const turns = Number((sessionRows.rows[0] as { turns?: unknown } | undefined)?.turns ?? 0)
      if (turns >= (input.guidedSessionMaxTurns ?? 60)) {
        // No reset: a new session starts a new count.
        return { ok: false, refusal: { kind: 'session', resetsAt: input.now } }
      }
      const guidedWindowStart = new Date(input.now.getTime() - DAY_MS)
      const guidedRows = await tx.execute(sql`
        select count(*)::int as turns, min(created_at) as oldest
        from ai_usage
        where account_id = ${input.accountId}
          and workflow_id = ${input.workflowId}
          and created_at > ${guidedWindowStart.toISOString()}::timestamptz
          and purpose in ('build-step', 'edit')
      `)
      const guidedTurns = Number((guidedRows.rows[0] as { turns?: unknown } | undefined)?.turns ?? 0)
      if (guidedTurns >= (input.guidedWorkflowDailyTurns ?? 200)) {
        const oldestRaw = (guidedRows.rows[0] as { oldest?: unknown } | undefined)?.oldest
        const oldest = oldestRaw instanceof Date ? oldestRaw : new Date(input.now)
        return { ok: false, refusal: { kind: 'workflow', resetsAt: new Date(oldest.getTime() + DAY_MS) } }
      }
    }

    // Daily attempt cap: the workflow's rows in the rolling 24h window
    // (reserved or settled — an attempt is an attempt, design decision 6).
    // Guided-session turns are not attempts (see GUIDED_PURPOSES): they
    // neither count toward nor are refused by it.
    const windowStart = new Date(input.now.getTime() - DAY_MS)
    const attemptRows = await tx.execute(sql`
      select count(*)::int as attempts, min(created_at) as oldest
      from ai_usage
      where account_id = ${input.accountId}
        and workflow_id = ${input.workflowId}
        and created_at > ${windowStart.toISOString()}::timestamptz
        and purpose not in ('build-step', 'edit')
    `)
    const attempts = Number((attemptRows.rows[0] as { attempts?: unknown } | undefined)?.attempts ?? 0)
    if (!isGuidedPurpose(input.purpose) && attempts >= input.workflowDailyAttempts) {
      const oldestRaw = (attemptRows.rows[0] as { oldest?: unknown } | undefined)?.oldest
      // The refusal lifts when the OLDEST counted attempt ages out of the
      // window (now + 24h is the honest fallback for a malformed read).
      const oldest = oldestRaw instanceof Date ? oldestRaw : new Date(input.now)
      return { ok: false, refusal: { kind: 'workflow', resetsAt: new Date(oldest.getTime() + DAY_MS) } }
    }

    // The reservation: the row exists from this instant, carrying the worst
    // case until the route settles it with the vendor's actual usage. Trial
    // requests flag the row (the trial cost accounting sums exactly these).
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
        ...(trialFlagged ? { trial: true } : {}),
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
