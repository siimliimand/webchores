/**
 * The level engine's rules, unit-tested EVERY transition (task 1.2 "unit
 * tests for every transition"): pure functions over plain state objects —
 * no storage driver, no imports from stores. The ladder (design decisions
 * 2–4): 0 → 2 → 3, one rung per demotion, two clean trial runs promote to 2,
 * five clean runs at level 2 promote to 3, a failure/flag/bad-rating/ask-
 * human pause drops one rung, a version adding a site returns to 0, and the
 * skipped/expired/stopped/replay runs neither count nor demote.
 */

import { describe, expect, test } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import {
  AUTONOMY_RATING_GRACE_MS,
  QUIET_CLEAN_RUNS,
  TRIAL_CLEAN_RUNS,
  applyApproval,
  applyCleanRun,
  applyFlagDemotion,
  applyRating,
  applyRunOutcomeToAutonomy,
  autonomyStateOrDefault,
  defaultAutonomyState,
  demoteRung,
  flushPendingCleanRuns,
  isCleanAfter24h,
  sitesAdded,
  type AutonomyEvent,
  type AutonomyState,
} from './autonomy'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const T0 = '2026-11-25T08:00:00.000Z'
const HOUR = 60 * 60 * 1000

/** A state at an arbitrary rung with a clean streak (the promotion tests' starting point). */
function atLevel(level: AutonomyState['level'], cleanStreak = 0): AutonomyState {
  return { level, cleanStreak, since: T0 }
}

/** Minimal VALID documents differing only in their declared domains. */
function doc(domains: string[], version = 1): WorkflowDocument {
  const raw = {
    id: 'wf_eng',
    schema: '1.0',
    version,
    name: 'Engine fixture',
    kind: 'fetch',
    permissions: { domains, writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `https://${domains[0]}/page`,
        expect: { textVisible: 'Whatever' },
      },
    ],
  }
  const result = validateWorkflow(raw)
  expect(result.ok, `fixture doc must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return workflowDocumentSchema.parse(raw)
}

/* ------------------------------------------------------------------ */
/* Defaults (task 1.1)                                                 */
/* ------------------------------------------------------------------ */

describe('defaults (task 1.1: existing workflows start at level 2, streak 0)', () => {
  test('defaultAutonomyState is level 2 with a zero streak', () => {
    expect(defaultAutonomyState(T0)).toEqual({ level: 2, cleanStreak: 0, since: T0 })
  })

  test('autonomyStateOrDefault fills a missing entry with the default, passes a real one through', () => {
    const filled = autonomyStateOrDefault(undefined, T0)
    expect(filled.level).toBe(2)
    expect(filled.cleanStreak).toBe(0)

    const real = atLevel(3, 4)
    expect(autonomyStateOrDefault(real, T0)).toBe(real) // same reference: no rewrites
  })
})

/* ------------------------------------------------------------------ */
/* Site comparison + the 24-hour arithmetic                            */
/* ------------------------------------------------------------------ */

describe('sitesAdded (design decision 2: a new site is new trust)', () => {
  test('reports the hosts the new document adds', () => {
    expect(sitesAdded(doc(['portal.supplier.example']), doc(['portal.supplier.example', 'reports.supplier.example'], 2))).toEqual([
      'reports.supplier.example',
    ])
  })

  test('no additions → empty; removals alone add nothing', () => {
    expect(sitesAdded(doc(['portal.supplier.example']), doc(['portal.supplier.example'], 2))).toEqual([])
    expect(sitesAdded(doc(['portal.supplier.example', 'old.supplier.example']), doc(['portal.supplier.example'], 2))).toEqual([])
  })

  test('comparison is case-insensitive as a defence (stored docs are normalised lower-case by the validator)', () => {
    // The validator rejects upper-case hostnames, so an old un-normalised
    // document can only appear as data — the comparison still must not call
    // `Portal.Supplier.Example` a new site when `portal.supplier.example`
    // was already declared.
    const legacy = { permissions: { domains: ['Portal.Supplier.Example'] } } as unknown as WorkflowDocument
    expect(sitesAdded(legacy, doc(['portal.supplier.example'], 2))).toEqual([])
    expect(sitesAdded(legacy, doc(['reports.supplier.example'], 2))).toEqual(['reports.supplier.example'])
  })

  test('a missing old document counts every new site as added', () => {
    expect(sitesAdded(undefined, doc(['portal.supplier.example']))).toEqual(['portal.supplier.example'])
  })
})

describe('isCleanAfter24h (design decision 4: silence is not a flag)', () => {
  test('an unrated run counts only after the 24-hour grace', () => {
    expect(isCleanAfter24h(undefined, T0, new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS - 1).toISOString())).toBe(false)
    expect(isCleanAfter24h(undefined, T0, new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS).toISOString())).toBe(true)
    expect(isCleanAfter24h(undefined, T0, new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS + HOUR).toISOString())).toBe(true)
  })

  test('a rated run needs no grace — its verdict decides', () => {
    expect(isCleanAfter24h(T0, T0, T0)).toBe(true)
  })
})

describe('demoteRung (design decision 2: one level means one rung)', () => {
  test('3 → 2, 2 → 0, 0 stays 0', () => {
    expect(demoteRung(3)).toBe(2)
    expect(demoteRung(2)).toBe(0)
    expect(demoteRung(0)).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* Run outcomes                                                        */
/* ------------------------------------------------------------------ */

describe('failures drop one rung (spec: failure at level 2 → level 0, reason names the run)', () => {
  test('a failure at 3 lands at 2 with a demote event naming the run', () => {
    const { state, event } = applyRunOutcomeToAutonomy(atLevel(3, 2), { runId: 'run-x', status: 'failed-and-notified' }, T0)
    expect(state.level).toBe(2)
    expect(state.cleanStreak).toBe(0)
    expect(state.reason).toBe('run run-x failed')
    expect(event).toEqual({ at: T0, kind: 'demote', from: 3, to: 2, reason: 'run run-x failed' })
  })

  test('a failure at 2 lands at 0', () => {
    const { state, event } = applyRunOutcomeToAutonomy(atLevel(2, 1), { runId: 'run-y', status: 'failed-and-notified' }, T0)
    expect(state.level).toBe(0)
    expect(state.cleanStreak).toBe(0)
    expect(event).toMatchObject({ kind: 'demote', from: 2, to: 0 })
  })

  test('a failure at 0 stays at 0 and records NO event (the run history tells the story)', () => {
    const before = atLevel(0)
    const { state, event } = applyRunOutcomeToAutonomy(before, { runId: 'run-z', status: 'failed-and-notified' }, T0)
    expect(state).toBe(before) // unchanged: same reference
    expect(event).toBeUndefined()
  })

  test('a failure resets a non-zero streak even at level 0 (and records the reset)', () => {
    const before = atLevel(0, 3)
    const { state, event } = applyRunOutcomeToAutonomy(before, { runId: 'run-w', status: 'failed-and-notified' }, T0)
    expect(state.level).toBe(0)
    expect(state.cleanStreak).toBe(0)
    expect(event).toMatchObject({ kind: 'demote', from: 0, to: 0 })
  })

  test('a failure clears pending candidates (a success must never count on the other side of a failure)', () => {
    const withPending = applyCleanRun(atLevel(2), { runId: 'run-old', endedAt: T0 }, T0).state
    const { state } = applyRunOutcomeToAutonomy(withPending, { runId: 'run-bad', status: 'failed-and-notified' }, T0)
    expect(state.pending).toBeUndefined()
  })
})

describe('an ask-human pause drops one rung (design decision 3: a pause is not clean)', () => {
  test('a pause at 3 lands at 2; a pause at 0 with a zero streak records nothing', () => {
    const demoted = applyRunOutcomeToAutonomy(atLevel(3, 1), { runId: 'run-q', status: 'ask-human' }, T0)
    expect(demoted.state.level).toBe(2)
    expect(demoted.state.reason).toBe('run run-q paused to ask the user')
    expect(demoted.event).toMatchObject({ kind: 'demote', from: 3, to: 2 })

    const before = atLevel(0)
    const quiet = applyRunOutcomeToAutonomy(before, { runId: 'run-q2', status: 'ask-human' }, T0)
    expect(quiet.state).toBe(before) // unchanged: same reference
    expect(quiet.event).toBeUndefined()
  })
})

describe('skipped / expired / stopped / replay runs neither count nor demote (decision 3)', () => {
  test('each non-counting status returns the SAME state with no event', () => {
    const before = atLevel(3, 4)
    for (const status of ['skipped-duplicate', 'skipped-superseded', 'expired-missed', 'stopped-by-user', 'sign-in-requested'] as const) {
      const result = applyRunOutcomeToAutonomy(before, { runId: `run-${status}`, status }, T0)
      expect(result.state, status).toBe(before)
      expect(result.event, status).toBeUndefined()
    }
  })

  test('a replay success never counts (design decision 6: replays never count as clean runs)', () => {
    const before = atLevel(0)
    const result = applyRunOutcomeToAutonomy(before, { runId: 'run-replay', status: 'succeeded', replay: true }, T0)
    expect(result.state).toBe(before)
    expect(result.event).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Clean runs + the trial and quiet promotions                         */
/* ------------------------------------------------------------------ */

describe('clean successes park as pending; the 24-hour rule counts them lazily', () => {
  test('an unrated success becomes a pending candidate and counts nothing yet', () => {
    const { state, event } = applyCleanRun(atLevel(2), { runId: 'run-1', endedAt: T0 }, T0)
    expect(event).toBeUndefined()
    expect(state.level).toBe(2)
    expect(state.cleanStreak).toBe(0)
    expect(state.pending).toEqual([{ runId: 'run-1', endedAt: T0 }])
  })

  test('flushPendingCleanRuns counts a due candidate; an in-grace candidate stays pending', () => {
    const one = applyCleanRun(atLevel(2), { runId: 'run-1', endedAt: T0 }, T0).state
    // 1 h later, still inside the grace: nothing counts.
    const still = flushPendingCleanRuns(one, new Date(Date.parse(T0) + HOUR).toISOString())
    expect(still.state).toBe(one) // unchanged → same reference
    expect(still.event).toBeUndefined()
    // 25 h later: the candidate counts.
    const counted = flushPendingCleanRuns(one, new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS + HOUR).toISOString())
    expect(counted.state.cleanStreak).toBe(1)
    expect(counted.state.pending).toBeUndefined()
    expect(counted.event).toBeUndefined() // no promotion yet at level 2
  })

  test('candidates count oldest first, and the prefix rule holds (an undismissed older wait blocks the newer)', () => {
    const r1 = applyCleanRun(atLevel(2), { runId: 'run-1', endedAt: T0 }, T0).state
    const r2 = applyCleanRun(r1, { runId: 'run-2', endedAt: new Date(Date.parse(T0) + HOUR).toISOString() }, new Date(Date.parse(T0) + HOUR).toISOString()).state
    expect(r2.pending?.map((entry) => entry.runId)).toEqual(['run-1', 'run-2'])
    // run-1 is due now (exactly 24 h); run-2 (unrated, an hour shy) stays pending.
    const partial = flushPendingCleanRuns(r2, new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS).toISOString())
    expect(partial.state.cleanStreak).toBe(1)
    expect(partial.state.pending?.map((entry) => entry.runId)).toEqual(['run-2'])
    // Later, run-2 counts too.
    const full = flushPendingCleanRuns(partial.state, new Date(Date.parse(T0) + HOUR + AUTONOMY_RATING_GRACE_MS).toISOString())
    expect(full.state.cleanStreak).toBe(2)
    expect(full.state.pending).toBeUndefined()
  })
})

describe('the trial promotion (design decision 4: two clean runs promote 0 → 2)', () => {
  test('two successes rated good immediately promote with a recorded event', () => {
    let current = atLevel(0)
    for (const runId of ['run-t1', 'run-t2']) {
      current = applyCleanRun(current, { runId, endedAt: T0 }, T0).state
      const rated = applyRating(current, runId, 'good', { ratedAt: T0, now: T0 })
      current = rated.state
      if (runId === 'run-t1') expect(rated.event).toBeUndefined() // one clean run is not two
    }
    expect(current.level).toBe(2)
    expect(current.cleanStreak).toBe(0) // the trial is over; the quiet count starts fresh
    expect(current.reason).toBe(`${TRIAL_CLEAN_RUNS} clean trial runs completed`)
  })

  test('the promotion event is recorded once, from 0 to 2', () => {
    const r1 = applyCleanRun(atLevel(0), { runId: 'run-a', endedAt: T0 }, T0).state
    const r2 = applyCleanRun(r1, { runId: 'run-b', endedAt: T0 }, T0).state
    const flushed = flushPendingCleanRuns(r2, new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS).toISOString())
    expect(flushed.state.level).toBe(2)
    expect(flushed.event).toEqual({
      at: new Date(Date.parse(T0) + AUTONOMY_RATING_GRACE_MS).toISOString(),
      kind: 'promote',
      from: 0,
      to: 2,
      reason: `${TRIAL_CLEAN_RUNS} clean trial runs completed`,
    })
  })

  test('the 24-hour path: two unrated trial successes count once their grace elapses', () => {
    const r1 = applyCleanRun(atLevel(0), { runId: 'run-a', endedAt: T0 }, T0).state
    const r2 = applyCleanRun(r1, { runId: 'run-b', endedAt: new Date(Date.parse(T0) + HOUR).toISOString() }, new Date(Date.parse(T0) + HOUR).toISOString()).state
    expect(r2.level).toBe(0) // not yet
    const promoted = flushPendingCleanRuns(r2, new Date(Date.parse(T0) + HOUR + AUTONOMY_RATING_GRACE_MS).toISOString())
    expect(promoted.state.level).toBe(2) // both candidates are due now (the older's grace covers the newer's wait)
    expect(promoted.event).toMatchObject({ kind: 'promote', from: 0, to: 2 })
  })

  test('a demotion clears the pending candidates (consecutiveness)', () => {
    const r1 = applyCleanRun(atLevel(0), { runId: 'run-a', endedAt: T0 }, T0).state
    const demoted = applyRating(r1, 'run-a', 'needs-fix', { ratedAt: T0, now: T0 })
    expect(demoted.state.pending).toBeUndefined()
    expect(demoted.state.cleanStreak).toBe(0)
  })
})

describe('the quiet promotion (five clean runs at level 2 → 3)', () => {
  test(`exactly ${QUIET_CLEAN_RUNS} clean runs promote; four do not`, () => {
    let current = atLevel(2)
    let lastEvent: AutonomyEvent | undefined
    for (let index = 1; index <= QUIET_CLEAN_RUNS; index++) {
      current = applyCleanRun(current, { runId: `run-quiet-${index}`, endedAt: T0 }, T0).state
      const rated = applyRating(current, `run-quiet-${index}`, 'good', { ratedAt: T0, now: T0 })
      current = rated.state
      lastEvent = rated.event
      if (index < QUIET_CLEAN_RUNS) {
        expect(current.level, `clean run ${index}`).toBe(2)
        expect(rated.event).toBeUndefined()
      }
    }
    expect(current.level).toBe(3)
    expect(current.cleanStreak).toBe(QUIET_CLEAN_RUNS) // the streak keeps counting past promotion
    expect(lastEvent).toEqual({
      at: T0,
      kind: 'promote',
      from: 2,
      to: 3,
      reason: `${QUIET_CLEAN_RUNS} clean runs at level 2 completed`,
    })
  })

  test('the streak restarts at level 2 after the trial promotion (five MORE clean runs are needed)', () => {
    // Promote to 2 via the trial, then count: after the promotion the streak
    // is 0, so four further clean runs leave the level at 2.
    let current = atLevel(0)
    for (const runId of ['run-p1', 'run-p2']) {
      current = applyRating(applyCleanRun(current, { runId, endedAt: T0 }, T0).state, runId, 'good', { ratedAt: T0, now: T0 }).state
    }
    expect(current.level).toBe(2)
    expect(current.cleanStreak).toBe(0)
    for (let index = 1; index <= 4; index++) {
      current = applyRating(
        applyCleanRun(current, { runId: `run-q${index}`, endedAt: T0 }, T0).state,
        `run-q${index}`,
        'good',
        { ratedAt: T0, now: T0 },
      ).state
      expect(current.level).toBe(2)
    }
    const fifth = applyRating(applyCleanRun(current, { runId: 'run-q5', endedAt: T0 }, T0).state, 'run-q5', 'good', { ratedAt: T0, now: T0 })
    expect(fifth.state.level).toBe(3)
  })

  test('a success at level 3 counts but never promotes beyond 3', () => {
    let current = atLevel(3)
    for (let index = 1; index <= QUIET_CLEAN_RUNS + 1; index++) {
      current = applyRating(applyCleanRun(current, { runId: `run-l3-${index}`, endedAt: T0 }, T0).state, `run-l3-${index}`, 'good', {
        ratedAt: T0,
        now: T0,
      }).state
      expect(current.level).toBe(3)
    }
  })
})

/* ------------------------------------------------------------------ */
/* Ratings                                                             */
/* ------------------------------------------------------------------ */

describe('ratings feed the ladder (needs-fix / wrong demote; good converts the pending at once)', () => {
  test('needs-fix at 3 → 2 with an event naming the run and the verdict', () => {
    const { state, event } = applyRating(atLevel(3, 2), 'run-r1', 'needs-fix', { ratedAt: T0, now: T0 })
    expect(state.level).toBe(2)
    expect(state.cleanStreak).toBe(0)
    expect(event).toEqual({ at: T0, kind: 'demote', from: 3, to: 2, reason: 'run run-r1 rated needs-fix' })
  })

  test('wrong at 2 → 0', () => {
    const { state, event } = applyRating(atLevel(2, 1), 'run-r2', 'wrong', { ratedAt: T0, now: T0 })
    expect(state.level).toBe(0)
    expect(event).toMatchObject({ kind: 'demote', from: 2, to: 0, reason: 'run run-r2 rated wrong' })
  })

  test('a bad rating at 0 with a zero streak changes nothing (no event)', () => {
    const before = atLevel(0)
    const { state, event } = applyRating(before, 'run-r3', 'wrong', { ratedAt: T0, now: T0 })
    expect(state).toBe(before)
    expect(event).toBeUndefined()
  })

  test('good converts the run\'s pending candidate immediately — no 24-hour wait for a spoken verdict', () => {
    const parked = applyCleanRun(atLevel(0), { runId: 'run-fast', endedAt: T0 }, T0).state
    const rated = applyRating(parked, 'run-fast', 'good', { ratedAt: new Date(Date.parse(T0) + 5 * 60 * 1000).toISOString(), now: T0 })
    expect(rated.state.cleanStreak).toBe(1)
    expect(rated.state.pending).toBeUndefined()
    expect(rated.event).toBeUndefined() // one clean run is not a promotion
  })

  test('good for a run that was never a candidate changes nothing', () => {
    const before = atLevel(2)
    const { state, event } = applyRating(before, 'run-unknown', 'good', { ratedAt: T0, now: T0 })
    expect(state).toBe(before)
    expect(event).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Flags                                                               */
/* ------------------------------------------------------------------ */

describe('flags can only demote (design decision 7)', () => {
  test('a device flag drops one rung with a flag-demote event carrying the reason', () => {
    const { state, event } = applyFlagDemotion(atLevel(3, 1), { runId: 'run-f1', source: 'device', reason: 'wrong data' }, T0)
    expect(state.level).toBe(2)
    expect(state.cleanStreak).toBe(0)
    expect(event).toEqual({ at: T0, kind: 'flag-demote', from: 3, to: 2, reason: 'run run-f1 flagged (device): wrong data' })
  })

  test('a server flag records a server-flag event', () => {
    const { event } = applyFlagDemotion(atLevel(2), { runId: 'run-f2', source: 'server' }, T0)
    expect(event).toMatchObject({ kind: 'server-flag', from: 2, to: 0 })
  })

  test('a flag at level 0 stays at 0 (never demotes below draft) and the event is STILL recorded', () => {
    const { state, event } = applyFlagDemotion(atLevel(0), { runId: 'run-f3', source: 'device' }, T0)
    expect(state.level).toBe(0)
    expect(state.cleanStreak).toBe(0)
    expect(event).toEqual({ at: T0, kind: 'flag-demote', from: 0, to: 0, reason: 'run run-f3 flagged (device)' })
  })

  test('no flag (or any other message) can promote', () => {
    const before = atLevel(0, 1)
    const flagged = applyFlagDemotion(before, { runId: 'run-f4', source: 'server' }, T0).state
    expect(flagged.level).toBe(0)
    expect(flagged.cleanStreak).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* Approvals                                                           */
/* ------------------------------------------------------------------ */

describe('approval rules (design decisions 1–2)', () => {
  test('a workflow\'s FIRST approval starts it at level 0 with a reset event', () => {
    const { state, event } = applyApproval(defaultAutonomyState(T0), { previousActiveVersion: undefined, approvedVersion: 1, addedSites: [], now: T0 })
    expect(state.level).toBe(0)
    expect(state.cleanStreak).toBe(0)
    expect(event).toEqual({ at: T0, kind: 'reset', from: 2, to: 0, reason: 'first approval' })
  })

  test('approving a DIFFERENT version than the active one drops one rung (3 → 2)', () => {
    const { state, event } = applyApproval(atLevel(3, 2), { previousActiveVersion: 1, approvedVersion: 2, addedSites: [], now: T0 })
    expect(state.level).toBe(2)
    expect(state.cleanStreak).toBe(0)
    expect(state.reason).toBe('version 2 approved')
    expect(event).toEqual({ at: T0, kind: 'approved-version', from: 3, to: 2, reason: 'version 2 approved' })
  })

  test('approving a different version at level 2 lands at 0', () => {
    const { state } = applyApproval(atLevel(2, 3), { previousActiveVersion: 2, approvedVersion: 3, addedSites: [], now: T0 })
    expect(state.level).toBe(0)
  })

  test('approving a different version at level 0 with a zero streak changes nothing', () => {
    const before = atLevel(0)
    const { state, event } = applyApproval(before, { previousActiveVersion: 1, approvedVersion: 2, addedSites: [], now: T0 })
    expect(state).toBe(before)
    expect(event).toBeUndefined()
  })

  test('a version that ADDS a site returns to level 0 — even from 3 (spec: new-site scenario)', () => {
    const { state, event } = applyApproval(atLevel(3, 4), { previousActiveVersion: 3, approvedVersion: 4, addedSites: ['reports.supplier.example'], now: T0 })
    expect(state.level).toBe(0)
    expect(state.cleanStreak).toBe(0)
    expect(state.reason).toBe('version 4 added site(s): reports.supplier.example')
    expect(event).toEqual({
      at: T0,
      kind: 'site-added',
      from: 3,
      to: 0,
      reason: 'version 4 added site(s): reports.supplier.example',
    })
  })

  test('re-approving the ACTIVE version changes nothing', () => {
    const before = atLevel(3, 2)
    const { state, event } = applyApproval(before, { previousActiveVersion: 5, approvedVersion: 5, addedSites: [], now: T0 })
    expect(state).toBe(before)
    expect(event).toBeUndefined()
  })
})
