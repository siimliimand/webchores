import { eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { aiTrials, type AiTrialState, type AiUsagePurpose, type VersionProvenanceJson } from '../db/schema.js'

/**
 * The hosted TRIAL (add-guided-builder design decision 9 — "a free account
 * builds its FIRST workflow on hosted AI free"): the rules a request must
 * satisfy when the account has no `hostedAi` entitlement, the ledger flags
 * that mark trial spend, and the approval hook that uses the trial up.
 *
 * Decision order lives in the drafting route + `checkCapsAndReserve` (the
 * entitlement gate answers first and unchanged); THIS module owns the trial
 * halves that must see a consistent ledger:
 *
 * - `checkTrialRules` runs INSIDE the relay's per-account advisory-lock
 *   transaction, so parallel calls of one account serialise over the state
 *   read, the repair count and the two cost sums (an account cannot push its
 *   trial past the cap by more than its requests in flight — the reservation
 *   row that lands in the same transaction IS the counted spend).
 * - `flipTrialToInProgress` is the first-accepted-request state flip (a
 *   missing row reads as 'unused' — the trial state is created lazily here).
 * - `markTrialUsedOnGuidedApproval` is the 5.3 hook: the first reported
 *   approval of a guided, hosted-AI version sets 'used' + the workflow id.
 *
 * ENFORCEMENT SWITCH (design decision 9): with `BILLING_ENFORCED=false`
 * every account is treated as entitled, so the trial rules never refuse —
 * but the recording still happens (the flags and the state transitions),
 * which is what "the trial's real cost can be measured during the pilot"
 * means. `TrialCheckInput.enforce=false` is that allowed-but-recorded mode.
 *
 * PRIVACY: like the rest of the ledger, nothing here reads or stores
 * prompt/answer content — the guided detection reads the version document's
 * categorical `buildMode` field and the row's provenance, never free text.
 */

/** The trial inputs the route passes with every trial-account request. */
export interface TrialCheckInput {
  /** The request's purpose — builds vs repairs follow different rules. */
  purpose: AiUsagePurpose
  /**
   * true: the trial rules refuse (enforcement on, no entitlement).
   * false: enforcement off — identical accounting, never a refusal.
   */
  enforce: boolean
  /** Account trial spend cap, micro-USD. */
  capMicroUsd: number
  /** Global daily trial spend cap (all accounts, UTC day), micro-USD. */
  dailyGlobalCapMicroUsd: number
  /** Hosted repairs of the trial workflow per UTC month. */
  repairsPerMonth: number
}

/**
 * A trial refusal, mapped by the route:
 * - `trial-exhausted` → `402 plan-required` — the account's trial is spent,
 *   used up, or the request is outside it (edits, non-trial repairs). There
 *   is deliberately NO reset instant (the trial does not renew), so the
   * honest answer is the upgrade path, not a 429 with a fake retry time.
 * - `trial-capacity` → `429 { error: 'trial-capacity', resetsAt }` — the
 *   GLOBAL daily cap is reached; that one genuinely lifts at the next UTC
 *   midnight.
 */
export type TrialRefusal = { kind: 'trial-exhausted' } | { kind: 'trial-capacity'; resetsAt: Date }

export type TrialCheckOutcome =
  | { ok: true; /** A first build request on an unused trial — flip the state after the reservation lands. */ flipToInProgress: boolean }
  | { ok: false; refusal: TrialRefusal }

/** The first instant of the request's UTC day (the global trial cap's window). */
export function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

/** When a `trial-capacity` refusal lifts: the next UTC midnight. */
export function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
}

/** The first instant of the request's UTC month (the trial repair count's window). */
export function utcMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
}

/**
 * Whether one version's (document, provenance) pair marks it as built by a
 * guided session ON the hosted trial: the document declares the categorical
 * `buildMode: 'guided'` (workflow-schema spec "A version records how it was
 * built") and the version's provenance says source 'ai' + route 'hosted' —
 * an own-key guided build costs us nothing and must NOT consume the trial,
 * so the hosted route is required, not just the ai source. Defensive in the
 * house style: a non-object doc, a missing/foreign `buildMode`, or a
 * null/malformed provenance all read as "not a guided hosted build" (the
 * values are stored verbatim from devices; nothing here may throw).
 */
export function isGuidedHostedBuild(doc: unknown, provenance: VersionProvenanceJson | null): boolean {
  if (provenance === null || provenance.source !== 'ai' || provenance.route !== 'hosted') return false
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return false
  return (doc as { buildMode?: unknown }).buildMode === 'guided'
}

/**
 * The trial-rule check (design decision 9 rules 2–4). Runs inside the relay
 * transaction with the account lock held; the caller inserts the reservation
 * row only on `ok` (refused requests leave no ledger row, like every cap).
 */
export async function checkTrialRules(
  db: Db,
  input: {
    accountId: string
    workflowId: string
    trial: TrialCheckInput
    /** This request's worst-case cost, micro-USD — counted into both caps. */
    worstCaseMicroUsd: number
    now: Date
  },
): Promise<TrialCheckOutcome> {
  const trial = input.trial
  const [row] = await db
    .select({ state: aiTrials.state, workflowId: aiTrials.workflowId })
    .from(aiTrials)
    .where(eq(aiTrials.accountId, input.accountId))
    .limit(1)
  // A missing row reads as 'unused' (lazy creation — see aiTrials).
  const state = row?.state ?? 'unused'
  const isBuild = trial.purpose === 'draft' || trial.purpose === 'build-step'

  if (trial.enforce) {
    if (trial.purpose === 'edit') {
      // Unreachable through the route (the 402 fires before any ledger work);
      // kept so the ledger can never record a trial edit even if a future
      // caller forgets the body gate.
      return { ok: false, refusal: { kind: 'trial-exhausted' } }
    }
    if (trial.purpose === 'repair') {
      // Rule 3: repairs ONLY of the trial workflow, up to the monthly count.
      if (row === undefined || row.workflowId === null || row.workflowId !== input.workflowId) {
        return { ok: false, refusal: { kind: 'trial-exhausted' } }
      }
      // ATTEMPTED repairs of the trial workflow this UTC month — the same
      // "an attempt is an attempt" counting as the daily cap: every
      // trial-flagged repair row counts, open or settled, failed or not.
      const repairRows = await db.execute(sql`
        select count(*)::int as repairs
        from ai_usage
        where account_id = ${input.accountId}
          and workflow_id = ${input.workflowId}
          and purpose = 'repair'
          and trial = true
          and created_at >= ${utcMonthStart(input.now).toISOString()}::timestamptz
      `)
      const repairs = Number((repairRows.rows[0] as { repairs?: unknown } | undefined)?.repairs ?? 0)
      if (repairs >= trial.repairsPerMonth) {
        return { ok: false, refusal: { kind: 'trial-exhausted' } }
      }
    } else {
      // Rule 2 builds: state gate first, then the account trial cost cap
      // (all trial-flagged rows of the account — settled AND open
      // reservations — plus this request's worst case), then the global
      // daily trial cap across ALL accounts (today's trial-flagged rows).
      if (state === 'used') {
        return { ok: false, refusal: { kind: 'trial-exhausted' } }
      }
      const trialRows = await db.execute(sql`
        select coalesce(sum(cost_micro_usd), 0)::int as trial_micro
        from ai_usage
        where account_id = ${input.accountId}
          and trial = true
      `)
      const trialMicro = Number((trialRows.rows[0] as { trial_micro?: unknown } | undefined)?.trial_micro ?? 0)
      if (trialMicro + input.worstCaseMicroUsd > trial.capMicroUsd) {
        return { ok: false, refusal: { kind: 'trial-exhausted' } }
      }
      const dayRows = await db.execute(sql`
        select coalesce(sum(cost_micro_usd), 0)::int as day_micro
        from ai_usage
        where trial = true
          and created_at >= ${utcDayStart(input.now).toISOString()}::timestamptz
      `)
      const dayMicro = Number((dayRows.rows[0] as { day_micro?: unknown } | undefined)?.day_micro ?? 0)
      if (dayMicro + input.worstCaseMicroUsd > trial.dailyGlobalCapMicroUsd) {
        return { ok: false, refusal: { kind: 'trial-capacity', resetsAt: nextUtcMidnight(input.now) } }
      }
    }
  }

  // The recording half — runs for record-only mode too (allowed-but-
  // recorded): builds flip an unused trial to in-progress; repairs and edits
  // never do (only building the FIRST workflow starts a trial).
  return { ok: true, flipToInProgress: isBuild && state === 'unused' }
}

/**
 * The first-accepted-request flip (rule 2): unused → in-progress, creating
 * the row lazily. The guarded upsert never downgrades a 'used' row — a build
 * racing the first approval loses, because 'used' is terminal.
 */
export async function flipTrialToInProgress(db: Db, accountId: string, now: Date): Promise<void> {
  await db
    .insert(aiTrials)
    .values({ accountId, state: 'in-progress', startedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: aiTrials.accountId,
      set: {
        state: 'in-progress',
        // The FIRST accepted request's instant wins (a coalesce, not a stomp).
        startedAt: sql`coalesce(${aiTrials.startedAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: now,
      },
      where: eq(aiTrials.state, 'unused'),
    })
}

/**
 * The 5.3 hook: a device reported an approval of a guided, hosted-AI
 * version — the trial workflow exists, so the trial is used up. Called from
 * the backup transaction right after the approval row lands. Idempotent
 * under duplicate/repeated approvals: only an existing, not-yet-'used' row
 * moves (a missing row = the trial never started — no accepted hosted trial
 * request ever flipped it — so there is nothing to consume), and 'used'
 * never changes again, keeping the stored trial workflow id stable.
 */
export async function markTrialUsedOnGuidedApproval(
  db: Db,
  input: {
    accountId: string
    workflowId: string
    /** The approved version's document (verbatim device JSON). */
    doc: unknown
    /** The approved version's parsed provenance (null when absent/malformed). */
    provenance: VersionProvenanceJson | null
    now: Date
  },
): Promise<boolean> {
  if (!isGuidedHostedBuild(input.doc, input.provenance)) return false
  const [row] = await db
    .select({ state: aiTrials.state })
    .from(aiTrials)
    .where(eq(aiTrials.accountId, input.accountId))
    .limit(1)
  if (row === undefined || row.state === 'used') return false
  await db
    .update(aiTrials)
    .set({ state: 'used', workflowId: input.workflowId, usedAt: input.now, updatedAt: input.now })
    .where(eq(aiTrials.accountId, input.accountId))
  return true
}

/**
 * The heartbeat reply's trial snapshot (add-guided-builder task 4.4): what
 * the panel's route picker shows ("unused" / "in progress, with the cost
 * used" / "used"). Read-only, never gated — heartbeats carry the plan the
 * same way (add-billing). The cost is the SAME sum the per-account trial
 * cap checks (all trial-flagged ledger rows, settled AND open
 * reservations), in USD rounded to 4 decimals — display rounding only; the
 * cap math stays in micro-USDT integers. A missing row reads as 'unused'
 * at zero cost, exactly like the relay's lazy-creation rule.
 */
export async function loadTrialStatus(db: Db, accountId: string): Promise<TrialStatus> {
  const [row] = await db
    .select({ state: aiTrials.state })
    .from(aiTrials)
    .where(eq(aiTrials.accountId, accountId))
    .limit(1)
  const spend = await db.execute(sql`
    select coalesce(sum(cost_micro_usd), 0)::int as trial_micro
    from ai_usage
    where account_id = ${accountId}
      and trial = true
  `)
  const trialMicro = Number((spend.rows[0] as { trial_micro?: unknown } | undefined)?.trial_micro ?? 0)
  return {
    state: row?.state ?? 'unused',
    costUsd: Math.round(trialMicro) / 1_000_000,
  }
}

/** The heartbeat reply's trial snapshot (see `loadTrialStatus`). */
export interface TrialStatus {
  state: AiTrialState
  costUsd: number
}
