import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import {
  insertAccount,
  insertAiUsage,
  insertApproval,
  insertBillingEvent,
  insertDevice,
  insertExpectedRun,
  insertPilotAccount,
  insertRegistration,
  insertRun,
  insertSupportEntry,
  insertWorkflowWithVersions,
  seedActivePostLaunchAccounts,
  type VersionSeed,
} from './helpers/launch-fixtures.js'
import { loadLaunchInput, renderCsv, renderMarkdown } from '../scripts/launch-report.js'
import { BLIND_SPOT_SENTENCE, buildLaunchReport } from '../src/pilot/launch-report.js'
import {
  DEFAULT_LAUNCH_DATE,
  FREE_PLAN_EVER_PAID_THRESHOLD,
  HEARTBEAT_ACTIVE_DAYS,
  PHASE3_GATE_THRESHOLD,
  PHASE3_SUCCESS_WINDOW_DAYS,
  blocksToMinutes,
  dedupeApprovalsToEarliest,
  firstApprovalOfWorkflow,
  firstSuccessWithinWindow,
  hasSetupHelpBefore,
  isActivationEvent,
  isHeartbeatActive,
  isPending,
  latestDraftRoute,
  planAtInstant,
  routeShare,
} from '../src/pilot/launch-metrics.js'
import type { LaunchInput, LaunchVersionInput } from '../src/pilot/launch-types.js'
import type { RunStatus, SubscriptionStatus, VersionProvenanceJson } from '../src/db/schema.js'

/**
 * Fixture tests for the launch-report definitions (tasks 2.1–2.3 of
 * add-launch-metrics) — the sibling of tests/unit/pilot-metrics.test.ts for
 * the phase 3 gate and the free-plan check. Every definition is pinned
 * twice:
 *
 * - PURE, at function level, on synthetic rows (no database) — the windows,
 *   boundaries and the undecided rule, exactly the way the phase 2 tests
 *   pin metrics.ts;
 * - SEEDED, against the dev postgres through the REAL loader
 *   (`loadLaunchInput` in scripts/launch-report.ts) and the renderers — so
 *   the SQL→input mapping and the Markdown/CSV shape
 *   (docs/pilot/launch-report-template.md is the spec of the output shape)
 *   cannot quietly drift from the definitions either.
 *
 * Definitions under test (proposal + design decisions 1–7, decision 015):
 * working (scheduled-only success within 14 days of the FIRST approval of
 * an ai-drafted FETCH workflow), without-our-help (setup-bucket entries
 * only; ongoing never disqualifies), pending (monthly first due after the
 * window — listed, not failed, excluded from the share), route attribution
 * per account (dual-route counted once per route, once in Total),
 * unknown-provenance listing, the 7-of-10 gate threshold with the undecided
 * rule (imported from metrics.ts — decision 7), the ever-paid free-plan
 * share against 2% over active post-launch non-pilot accounts, the route
 * share of FREE accounts by their latest drafted version, support minutes
 * by plan AT THE ENTRY, and the ai_usage cost line ("not measured" without
 * the table).
 *
 * NOTE on order within the seeded describe: vitest runs the `it`s in
 * declaration order, and the cost test seeds ai_usage rows that the later
 * markdown/CSV tests then read — those assertions expect the seeded values.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const d = (iso: string): Date => new Date(iso)

const SINCE = d('2027-02-01T00:00:00Z')
const END = d('2027-03-01T00:00:00Z')
const LAUNCH = d(`${DEFAULT_LAUNCH_DATE}T00:00:00Z`) // 2027-01-12, decision 015 target

const APPROVED = d('2027-02-02T00:00:00Z') // the first (deciding) approval, day 0
const SUCCESS = d('2027-02-04T00:00:00Z') // scheduled success, day 2
const DAY_14 = new Date(APPROVED.getTime() + PHASE3_SUCCESS_WINDOW_DAYS * DAY_MS) // 2027-02-16 — ON the boundary
const DAY_15 = new Date(APPROVED.getTime() + 15 * DAY_MS) // 2027-02-17 — past it
const PENDING_DUE = d('2027-02-22T00:00:00Z') // day 20: first monthly occurrence after the window

// ---------------------------------------------------------------------------
// Pure fixtures (synthetic rows, no DB)
// ---------------------------------------------------------------------------

const aiHosted: VersionProvenanceJson = { source: 'ai', route: 'hosted' }
const aiPaste: VersionProvenanceJson = { source: 'ai', route: 'paste' }
const aiOwnKey: VersionProvenanceJson = { source: 'ai', route: 'own-key' }

function pureInput(parts: Partial<LaunchInput> = {}): LaunchInput {
  return {
    since: SINCE,
    end: END,
    launch: LAUNCH,
    periodAccounts: [],
    postLaunchAccounts: [],
    workflows: [],
    versions: [],
    approvals: [],
    runs: [],
    expectedRuns: [],
    supportEntries: [],
    devices: [],
    billingEvents: [],
    aiUsage: [],
    aiUsageAvailable: true,
    ...parts,
  }
}

function version(provenance: VersionProvenanceJson | null, versionNumber: number, kind: 'fetch' | 'watch' = 'fetch'): LaunchVersionInput {
  return { workflowId: 'wf-1', version: versionNumber, importedAt: APPROVED, provenance, kind }
}

function pureEvent(status: SubscriptionStatus | null, occurredAt: Date, type = 'subscription.updated'): LaunchInput['billingEvents'][number] {
  return { accountId: 'acc-1', type, occurredAt, statusFromPayload: status }
}

// ---------------------------------------------------------------------------
// Constants pinned (the gate table, decision 011/015) — must not drift.
// ---------------------------------------------------------------------------

describe('launch gate constants and the shared rule', () => {
  it('pins the phase 3 threshold at 7 of 10, the window at 14 days, the free threshold at 2%', () => {
    expect(PHASE3_GATE_THRESHOLD).toBe(0.7)
    expect(PHASE3_SUCCESS_WINDOW_DAYS).toBe(14)
    expect(FREE_PLAN_EVER_PAID_THRESHOLD).toBe(0.02)
    expect(HEARTBEAT_ACTIVE_DAYS).toBe(30)
  })

  it('pins the decision 015 launch-date default (a target, not a commitment)', () => {
    expect(DEFAULT_LAUNCH_DATE).toBe('2027-01-12')
  })

  it('the undecided rule is the IMPORTED phase 2 rule (decision 7): on the threshold but one user from failing → undecided', () => {
    // Same rule, same edge behavior as pilot-metrics (5,9,0.5) → undecided.
    expect(routeShare(6, 10, 0.7).verdict).toBe('undecided')
    expect(routeShare(7, 10, 0.7).verdict).toBe('undecided')
    expect(routeShare(8, 10, 0.7).verdict).toBe('pass') // losing one lands ON 7 of 10 — still undecided, not a fail
    expect(routeShare(9, 10, 0.7).verdict).toBe('pass')
    expect(routeShare(4, 10, 0.7).verdict).toBe('fail')
    expect(routeShare(0, 10, 0.7).verdict).toBe('fail') // 1 of 10 would still be far below 7
    // No decided accounts → no share and no verdict (the second "no data" cause).
    expect(routeShare(0, 0, 0.7)).toEqual({ share: null, verdict: null })
  })

  it('the template blind-spot sentence is pinned verbatim', () => {
    expect(BLIND_SPOT_SENTENCE).toBe(
      'Unpaired devices send nothing (usage counters stay on the device), so free users who never pair are not counted.',
    )
  })
})

// ---------------------------------------------------------------------------
// Working — design decision 3: scheduled runs only, within 14 days.
// ---------------------------------------------------------------------------

describe('firstSuccessWithinWindow — the 14-day boundary (decision 3)', () => {
  it('a success on day 14 counts', () => {
    const runs: LaunchInput['runs'] = [{ workflowId: 'wf-1', status: 'succeeded', startedAt: DAY_14, triggerKind: 'schedule' }]
    expect(firstSuccessWithinWindow(APPROVED, runs)).toEqual(DAY_14)
  })

  it('a success on day 15 does not', () => {
    const runs: LaunchInput['runs'] = [{ workflowId: 'wf-1', status: 'succeeded', startedAt: DAY_15, triggerKind: 'schedule' }]
    expect(firstSuccessWithinWindow(APPROVED, runs)).toBeNull()
  })

  it('a run BEFORE the approval cannot count (the window opens at the approval)', () => {
    const runs: LaunchInput['runs'] = [{ workflowId: 'wf-1', status: 'succeeded', startedAt: d('2027-02-01T00:00:00Z'), triggerKind: 'schedule' }]
    expect(firstSuccessWithinWindow(APPROVED, runs)).toBeNull()
  })

  it('on-demand and non-succeeded runs never count — the gate is a workflow that runs on its own', () => {
    const runs: LaunchInput['runs'] = [
      { workflowId: 'wf-1', status: 'succeeded', startedAt: SUCCESS, triggerKind: 'on-demand' },
      { workflowId: 'wf-1', status: 'failed-and-notified', startedAt: SUCCESS, triggerKind: 'schedule' },
    ]
    expect(firstSuccessWithinWindow(APPROVED, runs)).toBeNull()
  })

  it('the earliest in-window success wins; never-approved workflows have no window', () => {
    const runs: LaunchInput['runs'] = [
      { workflowId: 'wf-1', status: 'succeeded', startedAt: d('2027-02-10T00:00:00Z'), triggerKind: 'schedule' },
      { workflowId: 'wf-1', status: 'succeeded', startedAt: d('2027-02-06T00:00:00Z'), triggerKind: 'schedule' },
    ]
    expect(firstSuccessWithinWindow(APPROVED, runs)).toEqual(d('2027-02-06T00:00:00Z'))
    expect(firstSuccessWithinWindow(null, runs)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Pending — design decision 3: monthly first due after the window.
// ---------------------------------------------------------------------------

describe('isPending — monthly job not yet due', () => {
  const base = { aiFetch: true, approvedAt: APPROVED, firstSuccessAt: null, firstDue: null } as const

  it('the spec scenario: approved day 1, first due day 20 → pending (listed, not failed)', () => {
    expect(isPending({ ...base, firstDue: PENDING_DUE })).toBe(true)
  })

  it('a first due INSIDE the window with no success is decided: not-working, not pending', () => {
    expect(isPending({ ...base, firstDue: d('2027-02-10T00:00:00Z') })).toBe(false)
  })

  it('a workflow that succeeded is not pending regardless of dues', () => {
    expect(isPending({ ...base, firstSuccessAt: SUCCESS, firstDue: PENDING_DUE })).toBe(false)
  })

  it('no expected runs (never registered) is not pending either', () => {
    expect(isPending({ ...base, firstDue: null })).toBe(false)
  })

  it('non-fetch workflows (watch drafts) are never pending', () => {
    expect(isPending({ ...base, aiFetch: false, firstDue: PENDING_DUE })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Without our help — design decision 4: setup disqualifies, ongoing never.
// ---------------------------------------------------------------------------

describe('hasSetupHelpBefore — helped vs unhelped', () => {
  const entries: LaunchInput['supportEntries'] = [
    { accountId: 'acc-1', bucket: 'setup', blocks: 2, happenedAt: d('2027-02-03T06:00:00Z') },
    { accountId: 'acc-1', bucket: 'ongoing', blocks: 1, happenedAt: d('2027-02-03T07:00:00Z') },
  ]

  it('a setup entry dated BEFORE the success disqualifies', () => {
    expect(hasSetupHelpBefore(entries, SUCCESS)).toBe(true)
  })

  it('the same setup entry dated AFTER the success does not (we helped later, the build was theirs)', () => {
    expect(hasSetupHelpBefore(entries, d('2027-02-03T00:00:00Z'))).toBe(false)
  })

  it('ongoing-bucket minutes NEVER disqualify, however early', () => {
    const ongoingOnly: LaunchInput['supportEntries'] = [
      { accountId: 'acc-1', bucket: 'ongoing', blocks: 8, happenedAt: d('2027-02-02T00:00:00Z') },
    ]
    expect(hasSetupHelpBefore(ongoingOnly, SUCCESS)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// First approval — devices duplicate approvals; the deciding version.
// ---------------------------------------------------------------------------

describe('dedupeApprovalsToEarliest / firstApprovalOfWorkflow — the first approved version', () => {
  it('devices duplicating an approval reduce to the earliest approvedAt', () => {
    const deduped = dedupeApprovalsToEarliest([
      { workflowId: 'wf-1', version: 1, approvedAt: d('2027-02-02T12:00:00Z') },
      { workflowId: 'wf-1', version: 1, approvedAt: d('2027-02-02T09:00:00Z') },
    ])
    expect(deduped).toEqual([{ workflowId: 'wf-1', version: 1, approvedAt: d('2027-02-02T09:00:00Z') }])
  })

  it('the deciding version is the earliest approval across versions', () => {
    const versions: LaunchVersionInput[] = [version(aiHosted, 1), version({ source: 'recording' }, 2)]
    const first = firstApprovalOfWorkflow(versions, [
      { workflowId: 'wf-1', version: 2, approvedAt: d('2027-02-05T00:00:00Z') },
      { workflowId: 'wf-1', version: 1, approvedAt: d('2027-02-02T00:00:00Z') },
    ])
    expect(first?.version).toBe(1)
    expect(first?.provenance).toEqual(aiHosted)
  })

  it('a never-approved workflow has no deciding version', () => {
    expect(firstApprovalOfWorkflow([version(aiHosted, 1)], [])).toBeNull()
    // An approval naming an unknown version is ignored, not guessed.
    expect(firstApprovalOfWorkflow([], [{ workflowId: 'wf-1', version: 1, approvedAt: APPROVED }])).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Free-plan definitions — decision 015 / design decision 6.
// ---------------------------------------------------------------------------

describe('isHeartbeatActive — active means a heartbeat in the last 30 days', () => {
  it('the 30-day boundary is inclusive (a heartbeat exactly at end-30d is active)', () => {
    expect(isHeartbeatActive([{ accountId: 'acc-1', lastSeenAt: new Date(END.getTime() - 30 * DAY_MS) }], END)).toBe(true)
  })

  it('one millisecond past the cutoff is inactive', () => {
    expect(isHeartbeatActive([{ accountId: 'acc-1', lastSeenAt: new Date(END.getTime() - 30 * DAY_MS - 1) }], END)).toBe(false)
  })

  it('no device at all is the report’s blind spot: never active', () => {
    expect(isHeartbeatActive([], END)).toBe(false)
  })
})

describe('ever-paid via billing_events activations', () => {
  it('any subscription.* lifecycle event or paid transaction is an activation', () => {
    expect(isActivationEvent('subscription.updated')).toBe(true)
    expect(isActivationEvent('subscription.created')).toBe(true)
    expect(isActivationEvent('subscription.canceled')).toBe(true) // implies they WERE on the paid plan
    expect(isActivationEvent('transaction.paid')).toBe(true)
    expect(isActivationEvent('transaction.completed')).toBe(true)
    expect(isActivationEvent('deposit-credit-applied')).toBe(false) // the pilot deposit marker is not an activation
  })

  it('an account the provider never touched reads as never paid (no denominator in this pure fixture)', () => {
    const model = buildLaunchReport(pureInput({ postLaunchAccounts: [{ accountId: 'acc-1', email: 'a@x', createdAt: LAUNCH }] }))
    expect(model.freePlan).toEqual({ activePostLaunch: 0, everPaid: 0, share: null, verdict: null })
  })
})

describe('planAtInstant — the plan AT THE ENTRY, derived from subscription history', () => {
  const activated = d('2027-02-10T00:00:00Z')
  const canceled = d('2027-02-20T00:00:00Z')
  const history: LaunchInput['billingEvents'] = [pureEvent('active', activated), pureEvent('canceled', canceled)]

  it('before any event the account is free', () => {
    expect(planAtInstant(history, d('2027-02-05T00:00:00Z'))).toBe('free')
  })

  it('between activation and cancel the account is paid', () => {
    expect(planAtInstant(history, d('2027-02-15T00:00:00Z'))).toBe('paid')
  })

  it('after the cancel event the account reads free again (post-cancel support is free minutes)', () => {
    expect(planAtInstant(history, d('2027-02-25T00:00:00Z'))).toBe('free')
  })

  it('trialing and past_due carry the paid plan (the grace keeps Solo, like subscriptionGrantsSolo)', () => {
    expect(planAtInstant([pureEvent('trialing', activated)], d('2027-02-15T00:00:00Z'))).toBe('paid')
    expect(planAtInstant([pureEvent('past_due', activated)], d('2027-02-15T00:00:00Z'))).toBe('paid')
    expect(planAtInstant([pureEvent('paused', activated)], d('2027-02-15T00:00:00Z'))).toBe('free')
  })

  it('a paid transaction activates even without a subscription event', () => {
    expect(planAtInstant([pureEvent(null, activated, 'transaction.paid')], d('2027-02-15T00:00:00Z'))).toBe('paid')
  })

  it('events after the instant are future history and never leak backwards', () => {
    expect(planAtInstant([pureEvent('active', activated)], d('2027-02-09T23:59:59Z'))).toBe('free')
  })
})

describe('latestDraftRoute — the route share of FREE accounts', () => {
  it('the latest AI-drafted version names the route', () => {
    expect(latestDraftRoute([version(aiPaste, 1), version(aiHosted, 2)])).toBe('hosted')
  })

  it('only the latest AI-DRAFTED version counts: a later repair, recording or import does not mask it', () => {
    expect(latestDraftRoute([version(aiHosted, 1), version({ source: 'repair', route: 'hosted' }, 2)])).toBe('hosted')
    expect(latestDraftRoute([version(aiPaste, 1), version({ source: 'repair', route: 'hosted' }, 2)])).toBe('paste')
    expect(latestDraftRoute([version(aiPaste, 1), version({ source: 'recording' }, 2)])).toBe('paste')
  })

  it('no AI-drafted version at all (recorded, imported) is no-ai', () => {
    expect(latestDraftRoute([version({ source: 'recording' }, 1), version({ source: 'import' }, 2)])).toBe('no-ai')
    expect(latestDraftRoute([version({ source: 'import' }, 1)])).toBe('no-ai')
  })

  it('an AI source without a parseable route cannot be guessed into one', () => {
    expect(latestDraftRoute([version({ source: 'ai' }, 1)])).toBe('no-ai')
    expect(latestDraftRoute([])).toBe('no-ai')
  })
})

// ---------------------------------------------------------------------------
// SEEDED fixtures — the real loader over the dev postgres.
// ---------------------------------------------------------------------------

interface Scenario {
  email: string
  createdAt: Date
  /** The deciding (v1) provenance; null seeds a null provenance (unknown). */
  provenance: VersionProvenanceJson | null
  kind?: 'fetch' | 'watch'
  name?: string
  approvedAt?: Date
  success?: { at: Date; triggerKind?: 'schedule' | 'on-demand'; status?: RunStatus }
  expectedDue?: Date
  setupEntryAt?: Date
  ongoingEntryAt?: Date
  /** An extra approved version 2 — e.g. a hosted repair (provenance verbatim). */
  repair?: { provenance: VersionProvenanceJson; approvedAt: Date }
  /** Verbatim version list override (defaults to v1 from provenance/kind + repair). */
  versions?: VersionSeed[]
  device?: { lastSeenAt: Date }
  billing?: Array<{ eventId: string; type: string; occurredAt: Date; status?: string }>
}

/** Seed one account + workflow scenario through the granular fixture factories; returns the account id. */
async function seedScenario(db: TestDatabase, scenario: Scenario): Promise<string> {
  const accountId = await insertAccount(db.db, scenario.email, scenario.createdAt)
  const deviceId = await insertDevice(db.db, accountId, scenario.device)
  const versions: VersionSeed[] =
    scenario.versions ??
    [
      { version: 1, provenance: scenario.provenance, kind: scenario.kind ?? 'fetch', importedAt: scenario.createdAt },
      ...(scenario.repair
        ? [{ version: 2, provenance: scenario.repair.provenance, kind: scenario.kind ?? ('fetch' as const), importedAt: scenario.repair.approvedAt }]
        : []),
    ]
  const workflowId = await insertWorkflowWithVersions(db.db, accountId, scenario.name ?? 'Monthly statements', versions)
  if (scenario.approvedAt !== undefined) await insertApproval(db.db, workflowId, deviceId, 1, scenario.approvedAt)
  if (scenario.repair) await insertApproval(db.db, workflowId, deviceId, 2, scenario.repair.approvedAt)
  if (scenario.expectedDue !== undefined) {
    const registrationId = await insertRegistration(db.db, workflowId, deviceId)
    await insertExpectedRun(db.db, workflowId, deviceId, registrationId, { dueTime: scenario.expectedDue })
  }
  if (scenario.success) {
    await insertRun(db.db, workflowId, deviceId, {
      status: scenario.success.status ?? 'succeeded',
      startedAt: scenario.success.at,
      triggerKind: scenario.success.triggerKind ?? 'schedule',
    })
  }
  if (scenario.setupEntryAt !== undefined) await insertSupportEntry(db.db, accountId, 'setup', 2, scenario.setupEntryAt)
  if (scenario.ongoingEntryAt !== undefined) await insertSupportEntry(db.db, accountId, 'ongoing', 1, scenario.ongoingEntryAt)
  for (const event of scenario.billing ?? []) await insertBillingEvent(db.db, accountId, event)
  return accountId
}

describe.skipIf(!hasTestDatabase)('launch report — phase 3, free plan and cost (seeded)', () => {
  let db: TestDatabase

  beforeAll(async () => {
    db = await createTestDatabase('launch-report')

    // --- phase 3 population (created in [since, end]; devices INACTIVE so the
    // free-plan section is unpolluted) --------------------------------------
    const phase3CreatedAt = d('2027-02-03T10:00:00Z')
    await seedScenario(db, {
      email: 'working@example.com',
      createdAt: phase3CreatedAt,
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: SUCCESS },
      // An ONGOING entry before the success must NOT disqualify (decision 4).
      ongoingEntryAt: d('2027-02-03T00:00:00Z'),
      // A HOSTED repair version on the working workflow — feeds the per-repair cost line.
      repair: { provenance: { source: 'repair', route: 'hosted' }, approvedAt: d('2027-02-03T00:00:00Z') },
    })
    await seedScenario(db, {
      email: 'helped@example.com',
      createdAt: phase3CreatedAt,
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: SUCCESS },
      // Spec scenario "Helped user": a logged SETUP entry before the success.
      setupEntryAt: d('2027-02-02T06:00:00Z'),
      // A route-LESS repair version — NOT Route A cost (pinned in the cost test).
      repair: { provenance: { source: 'repair' }, approvedAt: d('2027-02-03T00:00:00Z') },
    })
    await seedScenario(db, {
      email: 'pending@example.com',
      createdAt: phase3CreatedAt,
      provenance: aiHosted,
      approvedAt: APPROVED,
      // Spec scenario "Monthly job not yet due": first due day 20 > approval+14d.
      expectedDue: PENDING_DUE,
    })
    await seedScenario(db, {
      email: 'ondemand@example.com',
      createdAt: phase3CreatedAt,
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: SUCCESS, triggerKind: 'on-demand' }, // on-demand success does NOT count
    })
    await seedScenario(db, {
      email: 'day14@example.com',
      createdAt: phase3CreatedAt,
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: DAY_14 }, // success ON day 14 counts
    })
    await seedScenario(db, {
      email: 'day15@example.com',
      createdAt: phase3CreatedAt,
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: DAY_15 }, // success on day 15 does not
    })

    // dual@example.com: working workflows on TWO routes — counts once per
    // route and once in Total (design decision 5). Plus a WATCH draft (not
    // the gate's subject — it must add no attribution).
    const dualAccountId = await insertAccount(db.db, 'dual@example.com', phase3CreatedAt)
    const dualDeviceId = await insertDevice(db.db, dualAccountId)
    const dualHostedWf = await insertWorkflowWithVersions(db.db, dualAccountId, 'Monthly statements', [
      { version: 1, provenance: aiHosted, kind: 'fetch' },
    ])
    await insertApproval(db.db, dualHostedWf, dualDeviceId, 1, APPROVED)
    await insertRun(db.db, dualHostedWf, dualDeviceId, { status: 'succeeded', startedAt: SUCCESS, triggerKind: 'schedule' })
    const dualPasteWf = await insertWorkflowWithVersions(db.db, dualAccountId, 'Paste fetch', [
      { version: 1, provenance: aiPaste, kind: 'fetch' },
    ])
    await insertApproval(db.db, dualPasteWf, dualDeviceId, 1, APPROVED)
    await insertRun(db.db, dualPasteWf, dualDeviceId, { status: 'succeeded', startedAt: SUCCESS, triggerKind: 'schedule' })
    const dualWatchWf = await insertWorkflowWithVersions(db.db, dualAccountId, 'Price watch', [
      { version: 1, provenance: aiHosted, kind: 'watch' },
    ])
    await insertApproval(db.db, dualWatchWf, dualDeviceId, 1, APPROVED)

    await seedScenario(db, {
      email: 'unknown@example.com',
      createdAt: phase3CreatedAt,
      provenance: null, // legacy row — unknown provenance, listed not guessed
      approvedAt: APPROVED,
    })

    // Out-of-population accounts:
    await seedScenario(db, {
      email: 'prelaunch@example.com',
      createdAt: d('2027-01-10T00:00:00Z'), // before --since AND before launch — nowhere
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: SUCCESS },
    })
    const pilotAccountId = await seedScenario(db, {
      email: 'pilot@example.com',
      createdAt: phase3CreatedAt, // in the period — but a PILOT account
      provenance: aiHosted,
      approvedAt: APPROVED,
      success: { at: SUCCESS },
    })
    await insertPilotAccount(db.db, pilotAccountId)

    // --- free-plan population (created AFTER launch but BEFORE --since:
    // exercise the loader's two separate population queries) ---------------
    const freeCreatedAt = d('2027-01-15T00:00:00Z')
    const activeHeartbeat = { lastSeenAt: new Date(END.getTime() - 1 * DAY_MS) } // active (cutoff 2027-01-30)
    await seedScenario(db, {
      email: 'free-paste@example.com',
      createdAt: freeCreatedAt,
      provenance: aiPaste, // latest draft is AI/paste → route paste
      device: activeHeartbeat,
    })
    await seedScenario(db, {
      email: 'free-ownkey@example.com',
      createdAt: freeCreatedAt,
      provenance: aiOwnKey,
      device: activeHeartbeat,
    })
    await seedScenario(db, {
      email: 'free-hosted@example.com',
      createdAt: freeCreatedAt,
      provenance: aiHosted,
      // A later hosted repair (source 'repair') must not mask the AI draft → still hosted.
      repair: { provenance: { source: 'repair', route: 'hosted' }, approvedAt: d('2027-01-20T00:00:00Z') },
      device: activeHeartbeat,
    })
    await seedScenario(db, {
      email: 'free-wasai@example.com',
      createdAt: freeCreatedAt,
      provenance: null,
      // v1 was AI/paste but the LATEST draft (v2) is a recording → 'no-ai'.
      versions: [
        { version: 1, provenance: { source: 'import' }, importedAt: d('2027-01-16T00:00:00Z') },
        { version: 2, provenance: { source: 'recording' }, importedAt: d('2027-01-18T00:00:00Z') },
      ],
      device: activeHeartbeat,
    })
    await seedScenario(db, {
      email: 'paid1@example.com',
      createdAt: freeCreatedAt,
      provenance: aiHosted,
      device: activeHeartbeat,
      billing: [{ eventId: 'evt-paid1', type: 'subscription.updated', occurredAt: d('2027-01-25T00:00:00Z'), status: 'active' }],
    })
    await seedScenario(db, {
      email: 'paid2@example.com',
      createdAt: freeCreatedAt,
      provenance: null,
      device: activeHeartbeat,
      billing: [{ eventId: 'evt-paid2', type: 'transaction.paid', occurredAt: d('2027-01-25T00:00:00Z') }],
    })
    await seedScenario(db, {
      email: 'paid-deposit@example.com',
      createdAt: freeCreatedAt,
      provenance: null,
      device: activeHeartbeat,
      // Only the pilot deposit-credit marker — NOT an activation, stays free.
      billing: [{ eventId: 'evt-deposit', type: 'deposit-credit-applied', occurredAt: d('2027-01-25T00:00:00Z') }],
    })
    await seedScenario(db, {
      email: 'inactive@example.com',
      createdAt: freeCreatedAt,
      provenance: null,
      device: { lastSeenAt: d('2027-01-29T00:00:00Z') }, // one day before the 30-day cutoff → inactive
    })
    // planflip: activated 02-10, canceled 02-20; support entries on both sides.
    const planflipAccountId = await seedScenario(db, {
      email: 'planflip@example.com',
      createdAt: freeCreatedAt,
      provenance: null,
      device: activeHeartbeat,
      billing: [
        { eventId: 'evt-flip-on', type: 'subscription.updated', occurredAt: d('2027-02-10T00:00:00Z'), status: 'active' },
        { eventId: 'evt-flip-off', type: 'subscription.updated', occurredAt: d('2027-02-20T00:00:00Z'), status: 'canceled' },
      ],
      setupEntryAt: d('2027-02-05T00:00:00Z'), // free (2 blocks = 60 min, pre-activation)
    })
    await insertSupportEntry(db.db, planflipAccountId, 'ongoing', 1, d('2027-02-15T00:00:00Z')) // paid (30 min)
    await insertSupportEntry(db.db, planflipAccountId, 'setup', 2, d('2027-02-25T00:00:00Z')) // free again (60 min)
    const pilotFreeAccountId = await seedScenario(db, {
      email: 'pilotfree@example.com',
      createdAt: freeCreatedAt,
      provenance: null,
      device: activeHeartbeat, // active AND post-launch — excluded by the PILOT marker alone
    })
    await insertPilotAccount(db.db, pilotFreeAccountId)
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('loads the two populations honestly: the period and the post-launch sets differ; pilots and pre-launch accounts are excluded', async () => {
    const input = await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH })
    const periodEmails = input.periodAccounts.map((account) => account.email).sort()
    expect(periodEmails).toEqual([
      'day14@example.com',
      'day15@example.com',
      'dual@example.com',
      'helped@example.com',
      'ondemand@example.com',
      'pending@example.com',
      'unknown@example.com',
      'working@example.com',
    ]) // 8 — pilot@example.com (pilot marker) and prelaunch@example.com are excluded
    const postEmails = input.postLaunchAccounts.map((account) => account.email)
    expect(postEmails).toContain('free-paste@example.com')
    expect(postEmails).toContain('planflip@example.com')
    expect(postEmails).toContain('inactive@example.com') // loaded; the heartbeat filter excludes it downstream
    expect(postEmails).not.toContain('pilot@example.com') // pilot marker
    expect(postEmails).not.toContain('pilotfree@example.com') // pilot marker
    expect(postEmails).not.toContain('prelaunch@example.com') // created before launch
    expect(input.aiUsageAvailable).toBe(true)
  })

  it('phase 3 per route: working without help, pending excluded from the share, dual-route once per route and once in Total', async () => {
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))

    // hosted: 7 attributed (working, helped, pending, ondemand, day14, day15, dual),
    // decided 6 (pending excluded), working-without-help 3 (working, day14, dual) → 50.0% → fail.
    // dual's WATCH draft adds no attribution — the gate judges FETCH workflows.
    const hosted = model.phase3.routes.find((route) => route.route === 'hosted')
    expect(hosted).toEqual({
      route: 'hosted',
      newAccounts: 7,
      workingWithoutHelp: 3,
      decided: 6,
      share: 0.5,
      verdict: 'fail',
      gateRoute: true,
    })
    // paste: the dual account only — own rate, no threshold verdict.
    const paste = model.phase3.routes.find((route) => route.route === 'paste')
    expect(paste).toMatchObject({ newAccounts: 1, workingWithoutHelp: 1, decided: 1, share: 1, gateRoute: false })
    // own-key / connector: nothing → "no data".
    expect(model.phase3.routes.find((route) => route.route === 'own-key')).toMatchObject({ newAccounts: 0, share: null, verdict: null })
    expect(model.phase3.routes.find((route) => route.route === 'connector')).toMatchObject({ newAccounts: 0, share: null, verdict: null })
    // Total: every route-attributed account ONCE (dual counts once, not twice).
    expect(model.phase3.total).toEqual({ newAccounts: 7, workingWithoutHelp: 3, decided: 6, share: 0.5, verdict: 'fail' })
    expect(model.totalNewAccounts).toBe(8) // the period header count includes the unattributed unknown account
  })

  it('lists the pending monthly job (account, route, workflow, approved, first due) and excludes it from the share', async () => {
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(model.pending).toHaveLength(1)
    expect(model.pending[0]).toMatchObject({
      email: 'pending@example.com',
      route: 'hosted',
      workflowName: 'Monthly statements',
      approvedAt: APPROVED,
      firstDue: PENDING_DUE,
    })
    // The share exclusion itself is pinned by hosted.decided === 6 above (7 attributed − 1 pending).
  })

  it('the Accounts listing makes every number auditable by name (statuses, unknown-provenance, dual-route rows)', async () => {
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(model.accounts.map((row) => [row.email, row.route, row.working, row.withoutHelp, row.status])).toEqual([
      ['day14@example.com', 'hosted', true, true, 'counts'],
      ['day15@example.com', 'hosted', false, null, 'no working workflow'],
      ['dual@example.com', 'hosted', true, true, 'counts'],
      ['dual@example.com', 'paste', true, true, 'counts'],
      ['helped@example.com', 'hosted', true, false, 'helped'],
      ['ondemand@example.com', 'hosted', false, null, 'no working workflow'],
      ['pending@example.com', 'hosted', false, null, 'pending'],
      ['unknown@example.com', null, false, null, 'unknown-provenance'],
      ['working@example.com', 'hosted', true, true, 'counts'],
    ])
  })

  it('free-plan check: active post-launch non-pilot denominator, ever-paid numerator, 2% verdict', async () => {
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    // Active: free-paste, free-ownkey, free-hosted, free-wasai, paid1, paid2,
    // paid-deposit, planflip = 8. Excluded: inactive@example.com (heartbeat
    // 31+ days old), pilotfree@example.com (pilot marker), the phase 3
    // accounts (devices never contacted in the window), prelaunch@example.com.
    expect(model.freePlan.activePostLaunch).toBe(8)
    // paid1 (subscription.updated), paid2 (transaction.paid), planflip → 3.
    // paid-deposit (deposit-credit-applied only) stays FREE.
    expect(model.freePlan.everPaid).toBe(3)
    expect(model.freePlan.share).toBeCloseTo(0.375, 10)
    expect(model.freePlan.verdict).toBe('pass')
  })

  it('route share of FREE accounts by their latest drafted version, including the no-AI row', async () => {
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    const byRoute = new Map(model.freeRoutes.map((row) => [row.route, row]))
    // Free = active − ever-paid = 5: free-paste (paste), free-ownkey (own-key),
    // free-hosted (hosted), free-wasai (no AI-drafted version → no-ai), paid-deposit (no versions → no-ai).
    expect(byRoute.get('paste')).toEqual({ route: 'paste', count: 1, share: 0.2 })
    expect(byRoute.get('own-key')).toEqual({ route: 'own-key', count: 1, share: 0.2 })
    expect(byRoute.get('hosted')).toEqual({ route: 'hosted', count: 1, share: 0.2 })
    expect(byRoute.get('connector')).toEqual({ route: 'connector', count: 0, share: 0 })
    expect(byRoute.get('no-ai')).toEqual({ route: 'no-ai', count: 2, share: 0.4 })
  })

  it('support minutes by plan AT THE ENTRY — a plan change between entries moves the minutes', async () => {
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    // free: helped@example.com setup 60 (account has no billing → free),
    //       working@example.com ongoing 30 (ongoing never disqualifies, and is free minutes),
    //       planflip 2027-02-05 (60, pre-activation) + 2027-02-25 (60, post-cancel)
    // paid: planflip 2027-02-15 (30, inside the active window)
    expect(model.supportByPlan).toEqual([
      { plan: 'free', minutes: 210, entries: 4 },
      { plan: 'paid', minutes: 30, entries: 1 },
    ])
  })

  it('cost line: settled ai_usage summed per working hosted workflow and per hosted repair; unsettled rows are not a cost', async () => {
    const input = await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH })
    const accountIdOf = (email: string): string =>
      input.periodAccounts.find((account) => account.email === email)!.accountId
    const workflowIdOf = (email: string): string =>
      input.workflows.find((workflow) => workflow.accountId === accountIdOf(email))!.workflowId
    const workingAccount = accountIdOf('working@example.com')
    const workingWorkflow = workflowIdOf('working@example.com')
    const helpedWorkflow = workflowIdOf('helped@example.com')

    await insertAiUsage(db.db, workingAccount, { purpose: 'draft', costMicroUsd: 1000, workflowId: workingWorkflow })
    await insertAiUsage(db.db, workingAccount, { purpose: 'draft', costMicroUsd: 3000, workflowId: workingWorkflow })
    await insertAiUsage(db.db, workingAccount, {
      purpose: 'draft', costMicroUsd: 999_999, workflowId: workingWorkflow, settledAt: null, // open reservation — NOT a cost
    })
    await insertAiUsage(db.db, workingAccount, {
      purpose: 'repair', costMicroUsd: 500, workflowId: workingWorkflow, // matches the hosted repair version seeded on this workflow
    })
    // A repair-purpose row on helped@example.com's workflow — that workflow's
    // repair version is route-less, so it is NOT Route A cost.
    await insertAiUsage(db.db, accountIdOf('helped@example.com'), {
      purpose: 'repair', costMicroUsd: 700, workflowId: helpedWorkflow,
    })

    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(model.cost.measured).toBe(true)
    // Working hosted workflows: working, helped, day14, dual-hosted = 4.
    expect(model.cost.workingWorkflows).toBe(4)
    expect(model.cost.draftMicroUsd).toBe(4000)
    expect(model.cost.perWorkingWorkflowMicroUsd).toBe(1000) // 4000 / 4
    // Hosted repairs: only working@example.com's (helped's repair version has no route).
    expect(model.cost.repairs).toBe(1)
    expect(model.cost.repairMicroUsd).toBe(500)
    expect(model.cost.perRepairMicroUsd).toBe(500)
  })

  it('tokens per built workflow: build-step rows summed per workflow, settled only, medians/p90 through the real loader', async () => {
    const input = await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH })
    const accountIdOf = (email: string): string =>
      input.periodAccounts.find((account) => account.email === email)!.accountId
    const workflowIdOf = (email: string): string =>
      input.workflows.find((workflow) => workflow.accountId === accountIdOf(email))!.workflowId
    const workingAccount = accountIdOf('working@example.com')
    const workingWorkflow = workflowIdOf('working@example.com')
    const helpedWorkflow = workflowIdOf('helped@example.com')

    // Two built workflows: working@example.com's totals 300 in / 500 out
    // (two settled build-step rows), helped@example.com's 100 in / 200 out.
    await insertAiUsage(db.db, workingAccount, { purpose: 'build-step', costMicroUsd: 0, workflowId: workingWorkflow, inputTokens: 100, outputTokens: 200 })
    await insertAiUsage(db.db, workingAccount, { purpose: 'build-step', costMicroUsd: 0, workflowId: workingWorkflow, inputTokens: 200, outputTokens: 300 })
    await insertAiUsage(db.db, accountIdOf('helped@example.com'), { purpose: 'build-step', costMicroUsd: 0, workflowId: helpedWorkflow, inputTokens: 100, outputTokens: 200 })
    // An open reservation (worst case) and a repair never enter the token sums.
    await insertAiUsage(db.db, workingAccount, {
      purpose: 'build-step', costMicroUsd: 0, workflowId: workingWorkflow, inputTokens: 999_999, outputTokens: 999_999, settledAt: null,
    })
    await insertAiUsage(db.db, workingAccount, { purpose: 'repair', costMicroUsd: 0, workflowId: workingWorkflow, inputTokens: 50_000, outputTokens: 50_000 })

    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(model.tokens.measured).toBe(true)
    expect(model.tokens.builtWorkflows).toBe(2)
    expect(model.tokens.medianInputTokens).toBe(200) // sorted [100, 300]
    expect(model.tokens.medianOutputTokens).toBe(350) // (200 + 500) / 2
    expect(model.tokens.p90InputTokens).toBe(300) // ⌈1.8⌉ = 2nd
    expect(model.tokens.p90OutputTokens).toBe(500)
    expect(model.tokens.totalInputTokens).toBe(400)
    expect(model.tokens.totalOutputTokens).toBe(700)
    // The seeded cost numbers above are untouched by the token rows (0-cost
    // rows, non-draft purposes): both sections read the same ledger without
    // bleeding into each other.
    expect(model.cost.draftMicroUsd).toBe(4000)
    expect(model.cost.repairMicroUsd).toBe(500)

    const markdown = renderMarkdown(model)
    expect(markdown).toContain('## Tokens per built workflow')
    expect(markdown).toContain('| Guided-built workflows (a settled build-step call each) | 2 |')
    expect(markdown).toContain('| Input tokens per built workflow — median | 200 |')
    expect(markdown).toContain('| Output tokens per built workflow — 90th percentile | 500 |')
    const csv = renderCsv(model)
    expect(csv).toContain('tokens,built-workflows,workflows,2,400input/700output,,')
    expect(csv).toContain('tokens,built-workflows,median-output-tokens,350,700output/2 workflows,,')
  })

  it('markdown mirrors the template: header line, hosted gate row, own-rate rows, pending, blind spot', async () => {
    // Runs AFTER the cost test — the seeded ai_usage rows show up in the cost cells.
    const markdown = renderMarkdown(buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH })))
    expect(markdown).toContain('# Launch report — phase 3 gate and free-plan check')
    expect(markdown).toContain(
      'Report end: 2027-03-01. New accounts since (`--since`): 2027-02-01 — 8 in the period. ' +
        'Launch date: 2027-01-12 (decision 015 target: 2027-01-12 — a target, not a commitment; it moves with the actual public launch). ' +
        'Pilot accounts: excluded from every number below.',
    )
    expect(markdown).toContain('| hosted (gate route) | 7 | 3 | 50.0% | ≥ 7 of 10 | fail |')
    expect(markdown).toContain('| paste | 1 | 1 | 100.0% | — | — (own rate) |')
    expect(markdown).toContain('| own-key | 0 | 0 | — | — | — (own rate) |')
    expect(markdown).toContain('| Total | 7 | 3 | 50.0% | — | — |')
    expect(markdown).toContain('| pending@example.com | hosted | Monthly statements | 2027-02-02 | 2027-02-22 |')
    expect(markdown).toContain('| unknown@example.com | 2027-02-03 | — | no | — | unknown-provenance |')
    expect(markdown).toContain('| Active post-launch accounts ever on a paid subscription | 37.5% | 3/8 | ≥ 2% | pass |')
    expect(markdown).toContain('| no AI-drafted version | 2 | 40.0% |')
    expect(markdown).toContain('| free | 210 | 4 |')
    expect(markdown).toContain('| paid | 30 | 1 |')
    expect(markdown).toContain('| Route A (hosted) AI cost per working workflow | $0.0010 |')
    expect(markdown).toContain('| Route A (hosted) AI cost per repair | $0.0005 |')
    expect(markdown).toContain('## Blind spot')
    expect(markdown).toContain(BLIND_SPOT_SENTENCE)
  })

  it('csv parses to the flat ledger header like gate-report (7 columns, quoting survives)', async () => {
    const csv = renderCsv(buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH })))
    const lines = csv.trimEnd().split('\n')
    expect(lines[0]).toBe('section,item,metric,value,raw,threshold,verdict')
    const parsed = lines.map(parseCsvLine)
    for (const [index, fields] of parsed.entries()) {
      expect(fields, `line ${index}`).toHaveLength(7)
    }
    expect(parsed).toContainEqual(['phase3', 'hosted', 'working-without-help', '0.5000', '3/6', '>=0.7', 'fail'])
    expect(parsed).toContainEqual(['phase3', 'paste', 'working-without-help', '1.0000', '1/1', '', 'own-rate'])
    expect(parsed).toContainEqual(['phase3', 'total', 'working-without-help', '0.5000', '3/6', '>=0.7', 'fail'])
    expect(parsed).toContainEqual(['phase3', 'own-key', 'working-without-help', '', '0/0', '', 'own-rate'])
    expect(parsed).toContainEqual(['free-plan', 'ever-paid', 'share', '0.3750', '3/8', '>=0.02', 'pass'])
    // The account status raw field carries semicolons → quoted, and parses back:
    expect(parsed).toContainEqual([
      'account',
      'pending@example.com',
      'status',
      'pending',
      'route=hosted;working=no;help=n/a',
      '2027-02-03',
      '',
    ])
    expect(parsed).toContainEqual(['cost', 'hosted', 'ai-cost-per-working-workflow', '1000.0000', '4000microUSD/4 workflows', '', ''])
    expect(parsed).toContainEqual(['blind-spot', 'unpaired-devices', 'not-counted', 'true', '', '', ''])
  })

  it('the undecided rule across the 7-of-10 boundary, driven through the seeded database', async () => {
    // 6 decided hosted accounts, 3 working → 50%. Seed 3 more working hosted
    // accounts → 9 decided, 6 working: within one account of the threshold.
    const createdAt = d('2027-02-05T10:00:00Z')
    for (const email of ['b1@example.com', 'b2@example.com', 'b3@example.com']) {
      await seedScenario(db, { email, createdAt, provenance: aiHosted, approvedAt: APPROVED, success: { at: SUCCESS } })
    }
    const model = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(model.phase3.routes.find((route) => route.route === 'hosted')).toMatchObject({
      newAccounts: 10,
      workingWithoutHelp: 6,
      decided: 9,
      verdict: 'undecided',
    })
    // Free-plan must be untouched by the extension (their devices never heart-beat).
    expect(model.freePlan.activePostLaunch).toBe(8)

    await seedScenario(db, { email: 'b4@example.com', createdAt, provenance: aiHosted, approvedAt: APPROVED, success: { at: SUCCESS } })
    // 7 of 10: ON the threshold but one user from failing → undecided (decision 7).
    const at7 = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(at7.phase3.routes.find((route) => route.route === 'hosted')).toMatchObject({
      newAccounts: 11,
      decided: 10,
      workingWithoutHelp: 7,
      verdict: 'undecided',
    })

    await seedScenario(db, { email: 'b5@example.com', createdAt, provenance: aiHosted, approvedAt: APPROVED, success: { at: SUCCESS } })
    // 8 of 11: passing, but losing one user drops to 7/11 = 63.6% → still undecided.
    const at8 = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(at8.phase3.routes.find((route) => route.route === 'hosted')).toMatchObject({
      newAccounts: 12,
      decided: 11,
      workingWithoutHelp: 8,
      verdict: 'undecided',
    })

    await seedScenario(db, { email: 'b6@example.com', createdAt, provenance: aiHosted, approvedAt: APPROVED, success: { at: SUCCESS } })
    // 9 of 12: losing one user drops to 8/12 = 66.7% → STILL undecided.
    const at9 = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(at9.phase3.routes.find((route) => route.route === 'hosted')).toMatchObject({
      newAccounts: 13,
      decided: 12,
      workingWithoutHelp: 9,
      verdict: 'undecided',
    })

    await seedScenario(db, { email: 'b7@example.com', createdAt, provenance: aiHosted, approvedAt: APPROVED, success: { at: SUCCESS } })
    // 10 of 13: losing one user drops to 9/13 = 69.2% → STILL undecided.
    const at10 = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(at10.phase3.routes.find((route) => route.route === 'hosted')).toMatchObject({
      newAccounts: 14,
      decided: 13,
      workingWithoutHelp: 10,
      verdict: 'undecided',
    })

    await seedScenario(db, { email: 'b8@example.com', createdAt, provenance: aiHosted, approvedAt: APPROVED, success: { at: SUCCESS } })
    // 11 of 14: losing one user keeps 10/14 = 71.4% ≥ 70% → a real pass.
    const at11 = buildLaunchReport(await loadLaunchInput(db.db, { since: SINCE, end: END, launch: LAUNCH }))
    expect(at11.phase3.routes.find((route) => route.route === 'hosted')).toMatchObject({
      newAccounts: 15,
      decided: 14,
      workingWithoutHelp: 11,
      verdict: 'pass',
    })
    expect(renderMarkdown(at11)).toContain('| hosted (gate route) | 15 | 11 | 78.6% | ≥ 7 of 10 | pass |')
  })
})

/** Minimal RFC-4180-ish CSV line parser (the renderer's own escaping rules, mirrored). */
function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const char = line[i] ?? ''
    if (inQuotes) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"'
        i++
      } else if (char === '"') {
        inQuotes = false
      } else {
        current += char
      }
    } else if (char === '"') {
      inQuotes = true
    } else if (char === ',') {
      fields.push(current)
      current = ''
    } else {
      current += char
    }
  }
  fields.push(current)
  return fields
}

// ---------------------------------------------------------------------------
// SEEDED — the below-threshold rendering scenario (200 accounts) + "not measured".
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestDatabase)('launch report — free-plan threshold rendering and the missing ai_usage table', () => {
  let db: TestDatabase
  const SINCE_2 = d('2027-04-01T00:00:00Z')
  const END_2 = d('2027-07-01T00:00:00Z')

  beforeAll(async () => {
    db = await createTestDatabase('launch-report-200')
    // Spec scenario "Below threshold": 3 of 200 active post-launch accounts
    // ever paid. Created AFTER launch but BEFORE --since (they belong to the
    // free-plan population, not the period).
    await seedActivePostLaunchAccounts(db.db, 'bulk', 200, {
      createdAt: d('2027-03-15T00:00:00Z'),
      lastSeenAt: new Date(END_2.getTime() - 1 * DAY_MS),
      everPaidCount: 3,
      eventOccurredAt: d('2027-04-20T00:00:00Z'),
    })
    // One plain period account (no workflows, never contacted) so the header count exists.
    const accountId = await insertAccount(db.db, 'period-only@example.com', d('2027-04-15T00:00:00Z'))
    await insertDevice(db.db, accountId) // defaults to a heartbeat long past END → inactive
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('renders 3 of 200 as 1.5% against the ≥ 2% threshold — the share displays below the threshold', async () => {
    const input = await loadLaunchInput(db.db, { since: SINCE_2, end: END_2, launch: LAUNCH })
    const model = buildLaunchReport(input)
    expect(model.freePlan.activePostLaunch).toBe(200)
    expect(model.freePlan.everPaid).toBe(3)
    expect(model.freePlan.share).toBeCloseTo(0.015, 10)
    const markdown = renderMarkdown(model)
    expect(markdown).toContain('| Active post-launch accounts ever on a paid subscription | 1.5% | 3/200 | ≥ 2% |')
    // Decision 7's rule applied honestly: 4 of 200 would be exactly 2%, so
    // 3 of 200 is within one account of the threshold → undecided — the
    // same edge the phase 2 gate pins for (5,9,0.5). The share column still
    // shows 1.5%, below the threshold; the verdict refuses to call it.
    expect(model.freePlan.verdict).toBe('undecided')
    expect(markdown).toContain('**undecided (within one account)**')
  })

  it('more than one account below the threshold is a clean fail (1 of 200 = 0.5%)', async () => {
    const input = await loadLaunchInput(db.db, { since: SINCE_2, end: END_2, launch: LAUNCH })
    const onePaid: LaunchInput = { ...input, billingEvents: input.billingEvents.slice(0, 1) }
    const model = buildLaunchReport(onePaid)
    expect(model.freePlan.everPaid).toBe(1)
    expect(model.freePlan.verdict).toBe('fail') // 2/200 = 1% < 2% — not within one account
    expect(renderMarkdown(model)).toContain('| Active post-launch accounts ever on a paid subscription | 0.5% | 1/200 | ≥ 2% | fail |')
  })

  it('phase 3 renders "no data" without route-attributed accounts, and the cost line dashes when the ledger is empty', async () => {
    const input = await loadLaunchInput(db.db, { since: SINCE_2, end: END_2, launch: LAUNCH })
    expect(input.periodAccounts).toHaveLength(1)
    const model = buildLaunchReport(input)
    expect(model.totalNewAccounts).toBe(1)
    expect(model.phase3.total).toEqual({ newAccounts: 0, workingWithoutHelp: 0, decided: 0, share: null, verdict: null })
    const markdown = renderMarkdown(model)
    // Measured table, nothing working on the hosted route → honest dashes:
    expect(markdown).toContain('| Route A (hosted) AI cost per working workflow | — |')
    expect(markdown).toContain('| Route A (hosted) AI cost per repair | — |')
    expect(renderCsv(model)).toContain('cost,hosted,ai-cost-per-working-workflow,,0microUSD/0 workflows,,')
  })

  it('without the ai_usage table (pre add-hosted-ai-drafting database) the cost line prints exactly "not measured"', async () => {
    await db.db.execute(sql`drop table ai_usage`)
    const input = await loadLaunchInput(db.db, { since: SINCE_2, end: END_2, launch: LAUNCH })
    expect(input.aiUsageAvailable).toBe(false)
    const model = buildLaunchReport(input)
    expect(model.cost.measured).toBe(false)
    const markdown = renderMarkdown(model)
    expect(markdown).toContain('| Route A (hosted) AI cost per working workflow | not measured |')
    expect(markdown).toContain('| Route A (hosted) AI cost per repair | not measured |')
    expect(renderCsv(model)).toContain('cost,hosted,ai-cost-per-working-workflow,not-measured,,,')
  })
})

// ---------------------------------------------------------------------------
// Pure rendering: the undecided verdict and pending table in Markdown/CSV.
// ---------------------------------------------------------------------------

describe('rendering — undecided verdict, pending rows, CSV quoting (pure over the model)', () => {
  const accounts = Array.from({ length: 4 }, (_, index) => ({
    accountId: `acc-${index}`,
    email: `acc-${index}@example.com`,
    createdAt: d('2027-02-03T10:00:00Z'),
  }))
  // acc-0/acc-1: working hosted; acc-2: pending (first due day 20);
  // acc-3: approved, due inside the window, never succeeded → not-working.
  const workflows = accounts.map((account) => ({ workflowId: `wf-${account.accountId}`, accountId: account.accountId, name: 'Invoice' }))
  const versions = accounts.map((account) => ({
    workflowId: `wf-${account.accountId}`,
    version: 1,
    importedAt: APPROVED,
    provenance: aiHosted,
    kind: 'fetch' as const,
  }))
  const approvals = accounts.map((account) => ({ workflowId: `wf-${account.accountId}`, version: 1, approvedAt: APPROVED }))
  const runs: LaunchInput['runs'] = accounts.slice(0, 2).map((account) => ({
    workflowId: `wf-${account.accountId}`,
    status: 'succeeded',
    startedAt: SUCCESS,
    triggerKind: 'schedule',
  }))
  const expectedRuns: LaunchInput['expectedRuns'] = [
    { workflowId: 'wf-acc-2', dueTime: PENDING_DUE, withdrawnAt: null },
    { workflowId: 'wf-acc-3', dueTime: d('2027-02-10T00:00:00Z'), withdrawnAt: null }, // due inside the window, no success
  ]

  const input = pureInput({
    periodAccounts: accounts,
    postLaunchAccounts: [
      { accountId: 'free-1', email: 'free-1@example.com', createdAt: d('2027-01-20T00:00:00Z') },
      { accountId: 'free-2', email: 'free-2@example.com', createdAt: d('2027-01-20T00:00:00Z') },
      { accountId: 'free-3', email: 'free-3@example.com', createdAt: d('2027-01-20T00:00:00Z') },
    ],
    devices: [
      { accountId: 'free-1', lastSeenAt: new Date(END.getTime() - 1 * DAY_MS) },
      { accountId: 'free-2', lastSeenAt: new Date(END.getTime() - 1 * DAY_MS) },
      { accountId: 'free-3', lastSeenAt: new Date(END.getTime() - 1 * DAY_MS) },
    ],
    billingEvents: [
      { accountId: 'free-1', type: 'subscription.updated', occurredAt: d('2027-01-25T00:00:00Z'), statusFromPayload: 'active' },
      { accountId: 'free-2', type: 'transaction.paid', occurredAt: d('2027-01-25T00:00:00Z'), statusFromPayload: null },
    ],
    workflows,
    versions,
    approvals,
    runs,
    expectedRuns,
    supportEntries: [
      { accountId: 'free-3', bucket: 'ongoing', blocks: 2, happenedAt: d('2027-01-26T00:00:00Z') }, // free
      { accountId: 'free-1', bucket: 'setup', blocks: 1, happenedAt: d('2027-01-26T00:00:00Z') }, // paid (activated 01-25)
    ],
  })

  it('the hosted gate row renders the undecided verdict; pending and accounts sections carry the rows', () => {
    const model = buildLaunchReport(input)
    // hosted: 4 attributed, 3 decided (acc-2 pending excluded), 2 working → 66.7%, within one account → undecided.
    const markdown = renderMarkdown(model)
    expect(markdown).toContain('| hosted (gate route) | 4 | 2 | 66.7% | ≥ 7 of 10 | **undecided (within one account)** |')
    expect(markdown).toContain('| acc-2@example.com | hosted | Invoice | 2027-02-02 | 2027-02-22 |')
    expect(markdown).toContain('| acc-3@example.com | 2027-02-03 | hosted | no | — | no working workflow |')
    expect(markdown).toContain('| acc-0@example.com | 2027-02-03 | hosted | yes | yes | counts |')
    // free-plan: 3 active, 2 ever-paid → 66.7% pass; free = 1 (free-3).
    expect(markdown).toContain('| Active post-launch accounts ever on a paid subscription | 66.7% | 2/3 | ≥ 2% | pass |')
    // support: free-3 free (60 min), free-1 paid (30 min)
    expect(markdown).toContain('| free | 60 | 1 |')
    expect(markdown).toContain('| paid | 30 | 1 |')
  })

  it('CSV rows parse to the flat header; the undecided and pending rows carry their values', () => {
    const lines = renderCsv(buildLaunchReport(input)).trimEnd().split('\n').map(parseCsvLine)
    expect(lines[0]).toEqual(['section', 'item', 'metric', 'value', 'raw', 'threshold', 'verdict'])
    expect(lines).toContainEqual(['phase3', 'hosted', 'working-without-help', '0.6667', '2/3', '>=0.7', 'undecided'])
    expect(lines).toContainEqual(['pending', 'acc-2@example.com', 'hosted:Invoice', '2027-02-02', '2027-02-22', '', ''])
    expect(lines).toContainEqual(['free-plan', 'ever-paid', 'share', '0.6667', '2/3', '>=0.02', 'pass'])
    expect(lines).toContainEqual(['free-plan-routes', 'no-ai', 'free-accounts', '1', '1/1', '', ''])
    expect(lines).toContainEqual(['support-plan', 'free', 'minutes', '60', '1 entries', '', ''])
  })

  it('blocksToMinutes converts the half-hour blocks the support CLI stores', () => {
    expect(blocksToMinutes(1)).toBe(30)
    expect(blocksToMinutes(2)).toBe(60)
  })
})
