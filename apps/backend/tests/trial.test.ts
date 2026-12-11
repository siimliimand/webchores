import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { resetEnvCacheForTests } from '../src/env.js'
import { createVerifiedAccount, pairDevice, workflowDoc, type Account } from './helpers/sync-fixtures.js'
import { aiTrials, aiUsage, user, workflows, type AiTrialState } from '../src/db/schema.js'
import { estimateWorstCaseMicroUsd, type AiPrices } from '../src/ai/pricing.js'
import { nextUtcMidnight } from '../src/ai/trial.js'

/**
 * The hosted TRIAL (add-guided-builder tasks 5.1–5.4, decision-log 024 §3 /
 * design decision 9): a free account builds its FIRST workflow on hosted AI
 * free. Every refusal the trial rules can produce gets its own test, plus
 * the enforcement-switch behaviour (allowed-but-recorded) and the
 * modified-client bypass attempts ("everything is enforced server-side").
 *
 * Decision order under test: entitlement → trial (verified email, state,
 * purpose, account cost cap, global daily cap, per-workflow daily attempts)
 * → trial-workflow repairs per month. The refusal shapes:
 * - `402 plan-required` — trial spent/used/out-of-scope (no reset instant);
 * - `429 { error: 'trial-capacity', resetsAt }` — the GLOBAL daily cap.
 */

const TURN = '/api/v1/drafting/turn'
const BACKUP = '/api/v1/sync/backup'
const PRICES: AiPrices = { inputUsdPerMtok: 0.5, outputUsdPerMtok: 3 }
/** The test turn's content — shared so the worst-case math stays exact. */
const TURN_CONTENT = 'Draft a workflow from this masked recording: {{v1}}.'
const REQUEST_CHARS = TURN_CONTENT.length
/** The plan-required body (pinned wire shape — planRequiredReply). */
const PLAN_REQUIRED_BODY = {
  error: 'plan-required',
  entitlement: 'hostedAi',
  message: 'AI drafting through our hosted service needs the Solo plan.',
}

/** The env overrides that switch the route ON with the scripted vendor. */
function scriptedEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AI_VENDOR: 'scripted',
    // The scripted vendor's answer sequence rides the required AI_API_KEY
    // slot (ai/config.ts); several answers cover the multi-call tests.
    AI_API_KEY: JSON.stringify(['ANSWER-1', 'ANSWER-2', 'ANSWER-3', 'ANSWER-4', 'ANSWER-5', 'ANSWER-6', 'ANSWER-7', 'ANSWER-8']),
    AI_MODEL: 'scripted-model',
    AI_INPUT_USD_PER_MTOK: '0.5',
    AI_OUTPUT_USD_PER_MTOK: '3',
    AI_MONTHLY_CAP_USD: '5',
    AI_WORKFLOW_DAILY_ATTEMPTS: '10',
    ...overrides,
  }
}

/**
 * Runs the body with BILLING_ENFORCED armed. The flag is read per call from
 * process.env (see billing/resolve.ts billingEnforced) — this is the same
 * seam the drafting-turn enforcement test uses.
 */
async function withEnforced<T>(fn: () => Promise<T>): Promise<T> {
  process.env.BILLING_ENFORCED = 'true'
  resetEnvCacheForTests()
  try {
    return await fn()
  } finally {
    delete process.env.BILLING_ENFORCED
    resetEnvCacheForTests()
  }
}

function turnBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workflowClientId: 'wf-trial-1',
    purpose: 'draft',
    sessionId: randomUUID(),
    turns: [{ role: 'user', content: TURN_CONTENT }],
    ...overrides,
  }
}

/** A guided, hosted-AI version 1 with its approval — the 5.3 trial-consumption push. */
function guidedApprovalPayload(clientId: string, provenance: Record<string, unknown>): Record<string, unknown> {
  return {
    workflows: [
      {
        clientId,
        name: 'Trial workflow',
        activeVersion: 1,
        versions: { '1': { ...workflowDoc(clientId, 1), buildMode: 'guided' } },
        approvals: { '1': { approvedAt: '2026-12-11T10:00:00.000Z' } },
        testCases: [],
        provenance,
      },
    ],
  }
}

/** Seeds the account's trial row as USED for the named workflow (5.3's end state). */
async function seedTrialUsed(db: TestDatabase, accountId: string, workflowClientId: string): Promise<string> {
  const [workflow] = await db.db
    .select({ id: workflows.id })
    .from(workflows)
    .where(and(eq(workflows.accountId, accountId), eq(workflows.clientId, workflowClientId)))
  expect(workflow).toBeDefined()
  const now = new Date()
  await db.db
    .insert(aiTrials)
    .values({ accountId, state: 'used', workflowId: workflow!.id, startedAt: now, usedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: aiTrials.accountId,
      set: { state: 'used', workflowId: workflow!.id, usedAt: now, updatedAt: now },
    })
  return workflow!.id
}

/** Inserts a trial-flagged (or not) ledger row directly — for cap math tests. */
async function seedSpend(
  db: TestDatabase,
  accountId: string,
  costMicroUsd: number,
  opts: { trial?: boolean; createdAt?: Date } = {},
): Promise<void> {
  await db.db.insert(aiUsage).values({
    accountId,
    workflowId: null,
    purpose: 'draft',
    sessionId: randomUUID(),
    vendor: 'scripted',
    model: 'scripted-model',
    inputTokens: 1000,
    outputTokens: 1000,
    inputPriceMicroUsdPerMtok: 500_000,
    outputPriceMicroUsdPerMtok: 3_000_000,
    costMicroUsd,
    settledAt: opts.createdAt ?? new Date(),
    createdAt: opts.createdAt ?? new Date(),
    trial: opts.trial ?? true,
  })
}

async function trialState(db: TestDatabase, accountId: string): Promise<AiTrialState> {
  const [row] = await db.db.select({ state: aiTrials.state }).from(aiTrials).where(eq(aiTrials.accountId, accountId))
  return row?.state ?? 'unused'
}

interface PairedDevice {
  token: string
  deviceId: string
}

describe.skipIf(!hasTestDatabase)('hosted trial', () => {
  let db: TestDatabase

  beforeAll(async () => {
    db = await createTestDatabase('hosted_trial')
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('flips unused → in-progress on the first accepted trial request; an abandoned session keeps the trial buildable', async () => {
    await withEnforced(async () => {
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true' }))
      const account = await createVerifiedAccount(app, db, 'trina@example.com')
      const device = await pairDevice(app, account)

      // Missing row = unused: the trial state is created lazily here.
      expect(await trialState(db, account.userId)).toBe('unused')

      const first = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ purpose: 'build-step' }) })
      expect(first.statusCode).toBe(200)

      // The flip: state in-progress with its start instant, no workflow yet.
      const [trial] = await db.db.select().from(aiTrials).where(eq(aiTrials.accountId, account.userId))
      expect(trial?.state).toBe('in-progress')
      expect(trial?.startedAt).not.toBeNull()
      expect(trial?.workflowId).toBeNull()
      expect(trial?.usedAt).toBeNull()

      // The ledger row is trial-flagged and attributed to the builder purpose.
      const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
      expect(rows).toHaveLength(1)
      expect(rows[0]!.purpose).toBe('build-step')
      expect(rows[0]!.trial).toBe(true)

      // The session is abandoned (no approval ever reported) — a later hosted
      // build for ANOTHER workflow is still allowed while under the cost cap.
      const later = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(device.token),
        payload: turnBody({ workflowClientId: 'wf-trial-2', sessionId: randomUUID() }),
      })
      expect(later.statusCode).toBe(200)
      expect(await trialState(db, account.userId)).toBe('in-progress')
      await app.close()
    })
  })

  it('refuses past the account trial cost cap (402, no ledger row) summing ONLY trial-flagged rows; the monthly entitlement cap is replaced', async () => {
    await withEnforced(async () => {
      // Worst case + 100 µ$ of headroom — the monthly cap is set BELOW one
      // request's worst case to prove the trial rules REPLACE it (a trial
      // request must not be refused by an entitlement cap it does not have).
      const worstCase = estimateWorstCaseMicroUsd(REQUEST_CHARS, PRICES)
      const app = await createTestApp(
        db,
        scriptedEnv({
          BILLING_ENFORCED: 'true',
          AI_MONTHLY_CAP_USD: '0.000001',
          AI_TRIAL_CAP_USD: String((worstCase + 100) / 1_000_000),
        }),
      )
      const account = await createVerifiedAccount(app, db, 'capra@example.com')
      const device = await pairDevice(app, account)

      const first = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(first.statusCode).toBe(200)
      const [spent] = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
      expect(spent!.trial).toBe(true)
      expect(spent!.costMicroUsd).toBeGreaterThan(0) // the settled cost counts toward the cap

      // Seed 100 µ$ MORE of trial spend: worst case + settled + 100 exceeds
      // the cap by exactly the seed → refused with the upgrade answer.
      await seedSpend(db, account.userId, 100)
      const refused = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(refused.statusCode).toBe(402)
      expect(refused.json()).toEqual(PLAN_REQUIRED_BODY)
      // The refusal left NO reservation row (2 rows: the settled one + the seed).
      const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
      expect(rows).toHaveLength(2)
      expect(await trialState(db, account.userId)).toBe('in-progress') // refusals do not move state

      // The same spend UNFLAGGED does not count: trial-flagged rows only.
      await db.db.update(aiUsage).set({ trial: false }).where(eq(aiUsage.accountId, account.userId))
      const allowed = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(allowed.statusCode).toBe(200)
      await app.close()
    })
  })

  it('marks the trial used and refuses hosted builds after the first approval (402) — server-side state, not client claims', async () => {
    await withEnforced(async () => {
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true' }))
      const account = await createVerifiedAccount(app, db, 'useda@example.com')
      const device = await pairDevice(app, account)

      const build = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody() })
      expect(build.statusCode).toBe(200)
      const trialWorkflowId = await seedTrialUsed(db, account.userId, 'wf-trial-1')

      // A NEW workflow's build is refused with the upgrade path …
      const second = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(device.token),
        payload: turnBody({ workflowClientId: 'wf-second', sessionId: randomUUID() }),
      })
      expect(second.statusCode).toBe(402)
      expect(second.json()).toEqual(PLAN_REQUIRED_BODY)

      // … and so is a further build of the trial workflow itself: the trial
      // is per ACCOUNT (state used), not a per-workflow allowance.
      const again = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(again.statusCode).toBe(402)
      expect(await trialState(db, account.userId)).toBe('used')
      const [trial] = await db.db.select().from(aiTrials).where(eq(aiTrials.accountId, account.userId))
      expect(trial?.workflowId).toBe(trialWorkflowId)
      await app.close()
    })
  })

  it('the heartbeat reply carries the trial snapshot (task 4.4): unused → in-progress → used, cost so far', async () => {
    await withEnforced(async () => {
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true' }))
      const account = await createVerifiedAccount(app, db, 'heartbeat@example.com')
      const device = await pairDevice(app, account)
      const beat = async () =>
        (
          await app.app.inject({
            method: 'POST',
            url: '/api/v1/sync/heartbeat',
            headers: withBearer(device.token),
            payload: { nextDue: [], missing: [], acknowledgedFlagIds: [] },
          })
        ).json()

      // Never heartbeated into a trial: unused at zero cost (the lazy row
      // does not exist yet — the display rule matches the relay's).
      expect(await beat()).toMatchObject({ trial: { state: 'unused', costUsd: 0 } })

      // The first accepted trial build flips the state (record-only half);
      // the snapshot shows in-progress whatever the settled cost is.
      const build = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody() })
      expect(build.statusCode).toBe(200)
      const inProgress = await beat()
      expect(inProgress.trial).toMatchObject({ state: 'in-progress' })
      expect(typeof inProgress.trial.costUsd).toBe('number')
      expect(inProgress.trial.costUsd).toBeGreaterThanOrEqual(0)

      // The first guided approval uses the trial up; the picker then shows
      // "used" (the upgrade path + own-key route render from this).
      await seedTrialUsed(db, account.userId, 'wf-trial-1')
      expect(await beat()).toMatchObject({ trial: { state: 'used' } })
      await app.close()
    })
  })

  it('refuses purpose edit without the entitlement (402) — unused and used trials alike', async () => {
    await withEnforced(async () => {
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true' }))
      // An unused trial: edits are refused before any ledger work …
      const fresh = await createVerifiedAccount(app, db, 'edita@example.com')
      const freshDevice = await pairDevice(app, fresh)
      const freshEdit = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(freshDevice.token),
        payload: turnBody({ purpose: 'edit', sessionId: randomUUID() }),
      })
      expect(freshEdit.statusCode).toBe(402)
      expect(freshEdit.json()).toEqual(PLAN_REQUIRED_BODY)
      const freshRows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, fresh.userId))
      expect(freshRows).toHaveLength(0)

      // … and a used trial is refused even for ITS OWN trial workflow.
      const used = await createVerifiedAccount(app, db, 'editb@example.com')
      const usedDevice = await pairDevice(app, used)
      const build = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(usedDevice.token), payload: turnBody() })
      expect(build.statusCode).toBe(200)
      await seedTrialUsed(db, used.userId, 'wf-trial-1')
      const usedEdit = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(usedDevice.token),
        payload: turnBody({ purpose: 'edit', sessionId: randomUUID() }),
      })
      expect(usedEdit.statusCode).toBe(402)
      await app.close()
    })
  })

  it('allows repairs of the trial workflow ×3 per month (default), then 402; other workflows never; next month allows again', async () => {
    await withEnforced(async () => {
      // AI_TRIAL_REPAIRS_PER_MONTH deliberately unset — the default (3) is
      // one of the decision-025 assumed values under test.
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true' }))
      const account = await createVerifiedAccount(app, db, 'repara@example.com')
      const device = await pairDevice(app, account)

      const build = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody() })
      expect(build.statusCode).toBe(200)
      await seedTrialUsed(db, account.userId, 'wf-trial-1')

      // Repairs of the trial workflow: three attempts pass, each flagged …
      for (let i = 0; i < 3; i += 1) {
        const repair = await app.app.inject({
          method: 'POST',
          url: TURN,
          headers: withBearer(device.token),
          payload: turnBody({ purpose: 'repair', sessionId: randomUUID() }),
        })
        expect(repair.statusCode).toBe(200)
      }
      // … the FOURTH of the month is refused …
      const fourth = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(device.token),
        payload: turnBody({ purpose: 'repair', sessionId: randomUUID() }),
      })
      expect(fourth.statusCode).toBe(402)
      expect(fourth.json()).toEqual(PLAN_REQUIRED_BODY)

      // … and repairs of any OTHER workflow are refused outright (rule 3).
      const other = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(device.token),
        payload: turnBody({ purpose: 'repair', workflowClientId: 'wf-other', sessionId: randomUUID() }),
      })
      expect(other.statusCode).toBe(402)

      // Only the three accepted attempts exist; each is trial-flagged.
      const repairs = await db.db
        .select()
        .from(aiUsage)
        .where(and(eq(aiUsage.accountId, account.userId), eq(aiUsage.purpose, 'repair')))
      expect(repairs).toHaveLength(3)
      expect(repairs.every((row) => row.trial)).toBe(true)

      // Next month: the count window moves on — fudge the attempts' created_at
      // back one month (the task's timestamp fudge) and the repair passes.
      await db.db.execute(
        sql`update ai_usage set created_at = created_at - interval '1 month' where account_id = ${account.userId} and purpose = 'repair'`,
      )
      const nextMonth = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(device.token),
        payload: turnBody({ purpose: 'repair', sessionId: randomUUID() }),
      })
      expect(nextMonth.statusCode).toBe(200)
      await app.close()
    })
  })

  it('refuses with 429 trial-capacity when the GLOBAL daily trial cap is reached (resetsAt = next UTC midnight)', async () => {
    await withEnforced(async () => {
      // 50 µ$ of global trial headroom for TODAY, all accounts together.
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true', AI_TRIAL_DAILY_GLOBAL_USD: '0.00005' }))
      // Another account's trial spend already ate the global budget …
      const other = await createVerifiedAccount(app, db, 'globa@example.com')
      await seedSpend(db, other.userId, 100)

      const account = await createVerifiedAccount(app, db, 'globb@example.com')
      const device = await pairDevice(app, account)
      const refused = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(refused.statusCode).toBe(429)
      expect(refused.json()).toEqual({ error: 'trial-capacity', resetsAt: nextUtcMidnight(new Date()).toISOString() })
      // The refusal left no reservation row on the blocked account.
      const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
      expect(rows).toHaveLength(0)
      await app.close()
    })
  })

  it('with enforcement off everything is allowed but recorded; the guided hosted approval marks the trial used (idempotently)', async () => {
    // No BILLING_ENFORCED anywhere — the default (off) state before launch.
    const app = await createTestApp(db, scriptedEnv())
    const account = await createVerifiedAccount(app, db, 'pilotb@example.com')
    const device = await pairDevice(app, account)

    // A free-plan account builds on the hosted route: accepted, flagged …
    const build = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ purpose: 'build-step' }) })
    expect(build.statusCode).toBe(200)
    const [row] = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
    expect(row!.trial).toBe(true)
    expect(await trialState(db, account.userId)).toBe('in-progress')

    // … an edit and a repair of anything are allowed too (as if entitled) …
    const edit = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ purpose: 'edit', sessionId: randomUUID() }) })
    expect(edit.statusCode).toBe(200)
    const repair = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: turnBody({ purpose: 'repair', workflowClientId: 'wf-unrelated', sessionId: randomUUID() }),
    })
    expect(repair.statusCode).toBe(200)

    // … and a NON-trial approval does not consume the trial: the detection
    // requires guided + hosted ai provenance, so approving a version whose
    // provenance says 'recording' (a different workflow here) no-ops.
    const recording = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(device.token),
      payload: guidedApprovalPayload('wf-recorded', { '1': { source: 'recording' } }),
    })
    expect(recording.statusCode).toBe(200)
    expect(await trialState(db, account.userId)).toBe('in-progress')

    // The guided hosted approval flips the trial used with the workflow id.
    const guided = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(device.token),
      payload: guidedApprovalPayload('wf-trial-1', { '1': { source: 'ai', route: 'hosted' } }),
    })
    expect(guided.statusCode).toBe(200)
    expect(await trialState(db, account.userId)).toBe('used')
    const [used] = await db.db.select().from(aiTrials).where(eq(aiTrials.accountId, account.userId))
    const [workflow] = await db.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.id, used!.workflowId!))
    expect(workflow).toBeDefined()
    expect(used!.usedAt).not.toBeNull()

    // A duplicate full-state re-push (same approval) is idempotent: the
    // unchanged report is skipped, the stored trial workflow id stands.
    const again = await app.app.inject({
      method: 'POST',
      url: BACKUP,
      headers: withBearer(device.token),
      payload: guidedApprovalPayload('wf-trial-1', { '1': { source: 'ai', route: 'hosted' } }),
    })
    expect(again.statusCode).toBe(200)
    const [unchanged] = await db.db.select().from(aiTrials).where(eq(aiTrials.accountId, account.userId))
    expect(unchanged!.workflowId).toBe(used!.workflowId)

    // And with enforcement off there is no refusal even after 'used': the
    // billing spec scenario — a second workflow builds and the state shows
    // used after the first approval.
    const second = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: turnBody({ workflowClientId: 'wf-second', sessionId: randomUUID() }),
    })
    expect(second.statusCode).toBe(200)
    await app.close()
  })

  it('with enforcement off the trial caps never refuse (allowed-but-recorded even past the cost cap)', async () => {
    const app = await createTestApp(db, scriptedEnv({ AI_TRIAL_CAP_USD: '0.000001' }))
    const account = await createVerifiedAccount(app, db, 'pilotc@example.com')
    const device = await pairDevice(app, account)
    const response = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody({ sessionId: randomUUID() }) })
    expect(response.statusCode).toBe(200)
    const [row] = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
    expect(row!.trial).toBe(true)
    expect(await trialState(db, account.userId)).toBe('in-progress')
    await app.close()
  })

  it('a modified client cannot bypass the trial: omitted purpose defaults to draft (still trial-checked), renamed purpose cannot dodge the daily attempt cap, an unverified email refuses', async () => {
    await withEnforced(async () => {
      const app = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true', AI_WORKFLOW_DAILY_ATTEMPTS: '2' }))

      // A used-trial account omitting `purpose` (old-client shape or an
      // omission on purpose): the default is 'draft' → the build rules run →
      // the server refuses on its own state, whatever the client sends.
      const used = await createVerifiedAccount(app, db, 'sneaka@example.com')
      const usedDevice = await pairDevice(app, used)
      expect((await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(usedDevice.token), payload: turnBody() })).statusCode).toBe(200)
      await seedTrialUsed(db, used.userId, 'wf-trial-1')
      const omitted = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(usedDevice.token),
        payload: turnBody({ workflowClientId: 'wf-sneaky', sessionId: randomUUID(), purpose: undefined }),
      })
      expect(omitted.statusCode).toBe(402)
      expect(omitted.json()).toEqual(PLAN_REQUIRED_BODY)

      // Renaming the purpose to the builder's own value does not dodge the
      // per-workflow daily attempt cap: build-step counts like every call.
      const flooder = await createVerifiedAccount(app, db, 'sneakb@example.com')
      const floodDevice = await pairDevice(app, flooder)
      for (let i = 0; i < 2; i += 1) {
        const call = await app.app.inject({
          method: 'POST',
          url: TURN,
          headers: withBearer(floodDevice.token),
          payload: turnBody({ purpose: 'build-step', sessionId: randomUUID() }),
        })
        expect(call.statusCode).toBe(200)
      }
      const third = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(floodDevice.token),
        payload: turnBody({ purpose: 'build-step', sessionId: randomUUID() }),
      })
      expect(third.statusCode).toBe(429)
      expect(third.json()).toMatchObject({ error: 'ai-cap', scope: 'workflow' })

      // The one trial requirement the device cannot vouch for: a verified
      // email. Un-verify and the trial refuses; re-verify and it reopens.
      const unverified = await createVerifiedAccount(app, db, 'sneakc@example.com')
      const unverifiedDevice = await pairDevice(app, unverified)
      await db.db.update(user).set({ emailVerified: false }).where(eq(user.id, unverified.userId))
      const refused = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(unverifiedDevice.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(refused.statusCode).toBe(402)
      expect(refused.json()).toEqual(PLAN_REQUIRED_BODY)
      await db.db.update(user).set({ emailVerified: true }).where(eq(user.id, unverified.userId))
      const reopened = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(unverifiedDevice.token), payload: turnBody({ sessionId: randomUUID() }) })
      expect(reopened.statusCode).toBe(200)

      // And a purpose-omitting call on a fresh trial is attributed 'draft'
      // in the ledger — attribution only, decided server-side.
      const defaulting = await createVerifiedAccount(app, db, 'sneakd@example.com')
      const defaultingDevice = await pairDevice(app, defaulting)
      const ok = await app.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(defaultingDevice.token),
        payload: turnBody({ sessionId: randomUUID(), purpose: undefined }),
      })
      expect(ok.statusCode).toBe(200)
      const [row] = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, defaulting.userId))
      expect(row!.purpose).toBe('draft')
      expect(row!.trial).toBe(true)
      await app.close()
    })
  })
})
