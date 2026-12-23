import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { buildTestEnv, createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { resetEnvCacheForTests } from '../src/env.js'
import { createVerifiedAccount, pairDevice, type Account } from './helpers/sync-fixtures.js'
import { buildApp } from '../src/server.js'
import { aiTrials, aiUsage, workflows } from '../src/db/schema.js'
import { computeCostMicroUsd, estimateWorstCaseMicroUsd, nextMonthStart, type AiPrices } from '../src/ai/pricing.js'
import type { AiVendor } from '../src/ai/vendor.js'
import { LogAlerts } from '../src/jobs/alerts.js'

/**
 * The hosted drafting relay (add-hosted-ai-drafting task 2.3): device auth,
 * the server-enforced caps under the advisory lock (429 ai-cap with scope +
 * resetsAt), the 512 KB body limit, the ledger write (reservation → settle),
 * the vendor error mapping (502 ai-vendor), and the route-off answer (503
 * hosted-ai-off). Every refusal the route can produce gets its own test.
 * The plan gate is the hosted TRIAL since add-guided-builder (decision 9 of
 * decision-log 024): a free account's first build is the trial (its rules
 * live in tests/trial.test.ts) and 402 plan-required is the trial-spent
 * answer — pinned here for the wire shape.
 */

const TURN = '/api/v1/drafting/turn'
const PRICES: AiPrices = { inputUsdPerMtok: 0.5, outputUsdPerMtok: 3 }
/** The test turn's content — shared so the token-count assertions stay exact. */
const TURN_CONTENT = 'Draft a workflow from this masked recording: {{v1}}.'
const REQUEST_CHARS = TURN_CONTENT.length

/** The env overrides that switch the route ON with the scripted vendor. */
function scriptedEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    AI_VENDOR: 'scripted',
    // The scripted vendor's answer sequence rides the required AI_API_KEY
    // slot (ai/config.ts); several answers cover the multi-call tests.
    AI_API_KEY: JSON.stringify(['ANSWER-1', 'ANSWER-2', 'ANSWER-3', 'ANSWER-4', 'ANSWER-5']),
    AI_MODEL: 'scripted-model',
    AI_INPUT_USD_PER_MTOK: '0.5',
    AI_OUTPUT_USD_PER_MTOK: '3',
    AI_MONTHLY_CAP_USD: '5',
    AI_WORKFLOW_DAILY_ATTEMPTS: '10',
    ...overrides,
  }
}

function turnBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workflowClientId: 'wf-hosted-1',
    purpose: 'draft',
    sessionId: '7e6b1c60-5b6f-4d5a-9a2e-1a1b2c3d4e5f',
    turns: [{ role: 'user', content: TURN_CONTENT }],
    ...overrides,
  }
}

interface PairedDevice {
  token: string
  deviceId: string
}

describe.skipIf(!hasTestDatabase)('hosted drafting relay', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: PairedDevice

  beforeAll(async () => {
    db = await createTestDatabase('drafting_turn')
    app = await createTestApp(db, scriptedEnv())
    account = await createVerifiedAccount(app, db, 'dara@example.com')
    device = await pairDevice(app, account)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('refuses an unauthenticated call (401)', async () => {
    const noToken = await app.app.inject({ method: 'POST', url: TURN, payload: turnBody() })
    expect(noToken.statusCode).toBe(401)
    const badToken = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer('not-a-token'), payload: turnBody() })
    expect(badToken.statusCode).toBe(401)
  })

  it('validates the body (400 on missing/extra fields, non-uuid sessionId, bad role, empty turns)', async () => {
    const missing = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: { turns: [] } })
    expect(missing.statusCode).toBe(400)
    const extra = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: { ...turnBody(), sneaky: true },
    })
    expect(extra.statusCode).toBe(400)
    const badSession = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: turnBody({ sessionId: 'not-a-uuid' }),
    })
    expect(badSession.statusCode).toBe(400)
    const badRole = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: turnBody({ turns: [{ role: 'system', content: 'hi' }] }),
    })
    expect(badRole.statusCode).toBe(400)
    const emptyTurns = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: turnBody({ turns: [] }),
    })
    expect(emptyTurns.statusCode).toBe(400)
  })

  it('serves a turn end to end: raw text out, usage settled, cost attributed, workflow resolved', async () => {
    const response = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(device.token), payload: turnBody() })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ text: 'ANSWER-1' })

    const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, account.userId))
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.purpose).toBe('draft')
    expect(row.vendor).toBe('scripted')
    expect(row.model).toBe('scripted-model')
    expect(row.sessionId).toBe('7e6b1c60-5b6f-4d5a-9a2e-1a1b2c3d4e5f')
    expect(row.settledAt).not.toBeNull()
    // The ACTUAL usage was written over the worst-case reservation
    // (design decision 4); the scripted usage is ~4 chars/token.
    expect(row.inputTokens).toBe(Math.ceil(REQUEST_CHARS / 4))
    expect(row.costMicroUsd).toBe(computeCostMicroUsd(row.inputTokens, row.outputTokens, PRICES))
    expect(row.inputPriceMicroUsdPerMtok).toBe(500_000)
    expect(row.outputPriceMicroUsdPerMtok).toBe(3_000_000)
    // The workflow row was created (resolve-or-create) and the ledger names it.
    expect(row.workflowId).not.toBeNull()
    const [workflow] = await db.db.select().from(workflows).where(eq(workflows.id, row.workflowId!))
    expect(workflow?.clientId).toBe('wf-hosted-1')
  })

  it('a building turn uses the build model and its prices; drafting keeps AI_MODEL', async () => {
    const two = await createTestApp(db, scriptedEnv({ AI_BUILD_MODEL: 'build-model', AI_BUILD_INPUT_USD_PER_MTOK: '7', AI_BUILD_OUTPUT_USD_PER_MTOK: '11' }))
    const owner = await createVerifiedAccount(two, db, 'bilda@example.com')
    const paired = await pairDevice(two, owner)
    for (const purpose of ['build-step', 'draft']) {
      const response = await two.app.inject({ method: 'POST', url: TURN, headers: withBearer(paired.token), payload: turnBody({ purpose }) })
      expect(response.statusCode).toBe(200)
    }
    const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, owner.userId))
    const of = (purpose: string) => rows.find((row) => row.purpose === purpose)!
    expect(of('build-step')).toMatchObject({ model: 'build-model', inputPriceMicroUsdPerMtok: 7_000_000, outputPriceMicroUsdPerMtok: 11_000_000 })
    expect(of('build-step').costMicroUsd).toBe(computeCostMicroUsd(of('build-step').inputTokens, of('build-step').outputTokens, { inputUsdPerMtok: 7, outputUsdPerMtok: 11 }))
    expect(of('draft')).toMatchObject({ model: 'scripted-model', inputPriceMicroUsdPerMtok: 500_000 })
    await two.close()
  })

  it('a build turn after a failure uses the stronger model; without one it uses the build model', async () => {
    const build = { AI_BUILD_MODEL: 'build-model', AI_BUILD_INPUT_USD_PER_MTOK: '7', AI_BUILD_OUTPUT_USD_PER_MTOK: '11' }
    const strong = { AI_BUILD_STRONG_MODEL: 'strong-model', AI_BUILD_STRONG_INPUT_USD_PER_MTOK: '13', AI_BUILD_STRONG_OUTPUT_USD_PER_MTOK: '17' }
    for (const [index, [env, model]] of ([[{ ...build, ...strong }, 'strong-model'], [build, 'build-model']] as const).entries()) {
      const app = await createTestApp(db, scriptedEnv(env))
      const owner = await createVerifiedAccount(app, db, `strong${index}@example.com`)
      const paired = await pairDevice(app, owner)
      const response = await app.app.inject({ method: 'POST', url: TURN, headers: withBearer(paired.token), payload: turnBody({ purpose: 'build-step', afterFailure: true }) })
      expect(response.statusCode).toBe(200)
      const [row] = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, owner.userId))
      expect(row?.model).toBe(model)
      await app.close()
    }
  })

  it('refuses the call past the monthly cap (429 ai-cap, month scope, next-month reset)', async () => {
    // A fresh app whose monthly cap is BELOW one request's worst case.
    const tiny = await createTestApp(db, scriptedEnv({ AI_MONTHLY_CAP_USD: '0.000001' }))
    const tinyAccount = await createVerifiedAccount(tiny, db, 'mara@example.com')
    const tinyDevice = await pairDevice(tiny, tinyAccount)

    const response = await tiny.app.inject({ method: 'POST', url: TURN, headers: withBearer(tinyDevice.token), payload: turnBody() })
    expect(response.statusCode).toBe(429)
    const body = response.json() as { error: string; scope: string; resetsAt: string }
    expect(body.error).toBe('ai-cap')
    expect(body.scope).toBe('month')
    expect(new Date(body.resetsAt)).toEqual(nextMonthStart(new Date()))
    // Nothing was charged: no ledger row exists for the refusal.
    const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, tinyAccount.userId))
    expect(rows).toHaveLength(0)
    await tiny.close()
  })

  it('refuses the eleventh call for one workflow in a day (429 ai-cap, workflow scope)', async () => {
    // Daily attempts capped at 2 for this app: the third call for ONE
    // workflow is refused server-side, whatever the device's own counter
    // says (teaching-loop spec "Modified client floods one workflow").
    const capped = await createTestApp(db, scriptedEnv({ AI_WORKFLOW_DAILY_ATTEMPTS: '2' }))
    const cappedAccount = await createVerifiedAccount(capped, db, 'vyra@example.com')
    const cappedDevice = await pairDevice(capped, cappedAccount)

    const first = await capped.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(cappedDevice.token),
      payload: turnBody({ sessionId: '11111111-1111-4111-8111-111111111111' }),
    })
    expect(first.statusCode).toBe(200)
    const second = await capped.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(cappedDevice.token),
      payload: turnBody({ sessionId: '22222222-2222-4222-8222-222222222222' }),
    })
    expect(second.statusCode).toBe(200)
    const third = await capped.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(cappedDevice.token),
      payload: turnBody({ sessionId: '33333333-3333-4333-8333-333333333333' }),
    })
    expect(third.statusCode).toBe(429)
    const body = third.json() as { error: string; scope: string; resetsAt: string }
    expect(body.error).toBe('ai-cap')
    expect(body.scope).toBe('workflow')
    // The reset time names when the OLDEST attempt ages out of the window.
    const resetsAt = new Date(body.resetsAt).getTime()
    expect(resetsAt).toBeGreaterThan(Date.now())
    expect(resetsAt).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000 + 1_000)
    // A DIFFERENT workflow of the same account still works (the cap is per workflow).
    const otherWorkflow = await capped.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(cappedDevice.token),
      payload: turnBody({ workflowClientId: 'wf-hosted-2', sessionId: '44444444-4444-4444-8444-444444444444' }),
    })
    expect(otherWorkflow.statusCode).toBe(200)
    await capped.close()
  })

  it('guided turns (build-step) are not attempts: a per-session cap and a per-workflow daily backstop bound them instead', async () => {
    // Daily attempts 1, guided session cap 2, guided daily backstop 3.
    const guided = await createTestApp(
      db,
      scriptedEnv({ AI_WORKFLOW_DAILY_ATTEMPTS: '1', AI_GUIDED_SESSION_MAX_TURNS: '2', AI_GUIDED_WORKFLOW_DAILY_TURNS: '3' }),
    )
    const guidedAccount = await createVerifiedAccount(guided, db, 'gale@example.com')
    const guidedDevice = await pairDevice(guided, guidedAccount)
    const call = (sessionId: string, purpose = 'build-step') =>
      guided.app.inject({ method: 'POST', url: TURN, headers: withBearer(guidedDevice.token), payload: turnBody({ purpose, sessionId }) })

    const sessionA = '55555555-5555-4555-8555-555555555555'
    // Two turns in one session, past the daily ATTEMPT cap of 1: allowed.
    expect((await call(sessionA)).statusCode).toBe(200)
    expect((await call(sessionA)).statusCode).toBe(200)
    // The third turn of the same session meets the session cap.
    const capped = await call(sessionA)
    expect(capped.statusCode).toBe(429)
    expect(capped.json()).toMatchObject({ error: 'ai-cap', scope: 'session' })
    // A new session continues — until the workflow's daily guided backstop (3).
    expect((await call('66666666-6666-4666-8666-666666666666')).statusCode).toBe(200)
    const backstop = await call('77777777-7777-4777-8777-777777777777')
    expect(backstop.statusCode).toBe(429)
    expect(backstop.json()).toMatchObject({ error: 'ai-cap', scope: 'workflow' })
    // Guided turns never used the workflow's daily ATTEMPT: a draft call still goes through once.
    expect((await call('88888888-8888-4888-8888-888888888888', 'draft')).statusCode).toBe(200)
    await guided.close()
  })

  it('rejects a body over 512 KB with 413', async () => {
    const huge = await app.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(device.token),
      payload: turnBody({ turns: [{ role: 'user', content: 'x'.repeat(600 * 1024) }] }),
    })
    expect(huge.statusCode).toBe(413)
  })

  it('maps a vendor failure to 502 ai-vendor and settles the attempt at zero cost', async () => {
    // The scripted vendor with an EMPTY script throws (provider kind) —
    // the relay answers 502 { error: 'ai-vendor' } and the attempt still
    // counted (zeros settled), so flooding through error paths hits the
    // daily cap too.
    const failing = await createTestApp(db, scriptedEnv({ AI_API_KEY: '[]' }))
    const failingAccount = await createVerifiedAccount(failing, db, 'rori@example.com')
    const failingDevice = await pairDevice(failing, failingAccount)
    const response = await failing.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(failingDevice.token),
      payload: turnBody(),
    })
    expect(response.statusCode).toBe(502)
    const body = response.json() as { error: string; kind: string; message: string }
    expect(body.error).toBe('ai-vendor')
    expect(body.kind).toBe('provider')
    expect(body.message).toContain('ScriptedAiVendor')
    const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, failingAccount.userId))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.costMicroUsd).toBe(0)
    expect(rows[0]!.inputTokens).toBe(0)
    expect(rows[0]!.outputTokens).toBe(0)
    expect(rows[0]!.settledAt).not.toBeNull()
    await failing.close()
  })

  it('answers 402 plan-required (entitlement hostedAi) for a free account whose trial is spent, while enforcement is on', async () => {
    // Decision 9 of add-guided-builder changed what a free account meets at
    // this route: the FIRST workflow is the hosted TRIAL (allowed, covered
    // exhaustively by tests/trial.test.ts), so a bare free account now gets
    // 200 plus trial accounting instead of this 402. The plan-required
    // answer remains the trial-spent/used-up shape — enforcement on, trial
    // used (the 5.3 end state seeded directly; the full approval flow lives
    // in trial.test.ts).
    process.env.BILLING_ENFORCED = 'true'
    resetEnvCacheForTests()
    let enforced: TestApp | null = null
    try {
      enforced = await createTestApp(db, scriptedEnv({ BILLING_ENFORCED: 'true' }))
      const freeAccount = await createVerifiedAccount(enforced, db, 'frea@example.com')
      const freeDevice = await pairDevice(enforced, freeAccount)
      const now = new Date()
      await db.db.insert(aiTrials).values({
        accountId: freeAccount.userId,
        state: 'used',
        startedAt: now,
        usedAt: now,
        updatedAt: now,
      })
      const response = await enforced.app.inject({
        method: 'POST',
        url: TURN,
        headers: withBearer(freeDevice.token),
        payload: turnBody(),
      })
      expect(response.statusCode).toBe(402)
      expect(response.json()).toEqual({
        error: 'plan-required',
        entitlement: 'hostedAi',
        message: 'AI drafting through our hosted service needs the Solo plan.',
      })
      // No ledger row, no attempt counted: the refusal precedes the caps.
      const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, freeAccount.userId))
      expect(rows).toHaveLength(0)
    } finally {
      delete process.env.BILLING_ENFORCED
      resetEnvCacheForTests()
      await enforced?.close()
    }
  })

  it('answers 503 hosted-ai-off when the route is switched off (AI_VENDOR unset)', async () => {
    const off = await createTestApp(db, {}) // no AI_* overrides → route off
    const offAccount = await createVerifiedAccount(off, db, 'odra@example.com')
    const offDevice = await pairDevice(off, offAccount)
    const response = await off.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(offDevice.token),
      payload: turnBody(),
    })
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: 'hosted-ai-off' })
    // The heartbeat reports the route unavailable (task 3.1's picker signal).
    const beat = await off.app.inject({
      method: 'POST',
      url: '/api/v1/sync/heartbeat',
      headers: withBearer(offDevice.token),
      payload: { nextDue: [], missing: [], acknowledgedFlagIds: [] },
    })
    expect(beat.statusCode).toBe(200)
    expect(beat.json()).toMatchObject({ hostedAiAvailable: false })
    await off.close()
  })

  it('keeps the worst-case reservation and fires the alert when the vendor reports no usage', async () => {
    // A custom vendor whose answers carry NO usage (design decision 3):
    // the worst case stands in the ledger and an ai-usage-missing alert
    // fires on the SAME channel the workers use.
    const silentVendor: AiVendor = {
      id: 'scripted',
      model: 'silent-model',
      async complete() {
        return { text: 'NO-USAGE-ANSWER', usage: null }
      },
    }
    const worstCase = estimateWorstCaseMicroUsd(REQUEST_CHARS, PRICES)
    const handle = (await buildApp({
      envSource: buildTestEnv(db, scriptedEnv()),
      aiRoute: {
        vendor: silentVendor,
        prices: PRICES,
        monthlyCapMicroUsd: 5_000_000,
        workflowDailyAttempts: 10,
        // The trial caps are irrelevant on this entitled path; the fields
        // are required on the config since add-guided-builder.
        trialCapMicroUsd: 1_000_000,
        trialDailyGlobalMicroUsd: 25_000_000,
        trialRepairsPerMonth: 3,
        guidedSessionMaxTurns: 60,
        guidedWorkflowDailyTurns: 200,
      },
      authRateLimit: false,
    })) as unknown as TestApp
    const silentAccount = await createVerifiedAccount(handle, db, 'nora@example.com')
    const silentDevice = await pairDevice(handle, silentAccount)
    const response = await handle.app.inject({
      method: 'POST',
      url: TURN,
      headers: withBearer(silentDevice.token),
      payload: turnBody(),
    })
    expect(response.statusCode).toBe(200)
    const rows = await db.db.select().from(aiUsage).where(eq(aiUsage.accountId, silentAccount.userId))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.costMicroUsd).toBe(worstCase)
    const alerts = handle.alerts as LogAlerts
    const missing = alerts.sent.filter((alert) => alert.kind === 'ai-usage-missing')
    expect(missing).toHaveLength(1)
    await handle.close()
  })
})
