/**
 * The autonomy level engine (add-ratings-and-autonomy tasks 1.2 + 1.3,
 * design decisions 2–4) — PURE.
 *
 * This module owns the RULES; `lib/stores.ts` owns the STORAGE. The engine
 * never reads or writes anything: every function takes the current
 * `AutonomyState` (plus the facts of what happened) and returns the next
 * state plus the optional history event to record. Nothing here imports from
 * `lib/stores.ts` (or anything that transitively does) — stores.ts imports
 * FROM this module, one direction only, so the rules stay unit-testable in
 * plain Node with no storage driver at all.
 *
 * The read-only ladder (design decision 2): 0 (draft) → 2 (automatic with
 * review) → 3 (quiet). "One level" means ONE RUNG: a failure at 3 returns to
 * 2, a failure at 2 returns to 0. Level 1 has no meaning without write steps
 * (phase 5) and never appears here.
 *
 * Clean run (design decision 3): terminal `succeeded`, not flagged, not
 * rated needs-a-fix/wrong, and no `ask_human` pause. A succeeded run the
 * user has not rated counts as clean after 24 hours (design decision 4 —
 * "silence is not a flag"): the MECHANISM is lazy. A succeeded run first
 * becomes a `pending` candidate on the state (its end instant rides along);
 * any later engine evaluation (`flushPendingCleanRuns`, called by every
 * mutating entry point) converts candidates whose 24-hour grace has elapsed
 * — or that were rated good meanwhile — into streak counts, oldest first.
 * Nothing needs to wake up at exactly +24 h: the next engine call (the next
 * run outcome, rating, flag or the notice decision's flush-on-read) does the
 * arithmetic. `isCleanAfter24h` is that arithmetic, exported for tests and
 * callers.
 *
 * Skipped-duplicate / skipped-superseded / expired-missed /
 * stopped-by-user / sign-in waits and replay runs NEITHER count nor demote
 * (decision 3, decision-log 006: the computer being off is not the
 * workflow's fault) — every entry point returns the SAME state object for
 * them, which callers use as the "nothing changed" signal.
 */

import type { RunStatus } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'

/* ------------------------------------------------------------------ */
/* Vocabulary                                                          */
/* ------------------------------------------------------------------ */

/** The read-only rungs (design decision 2). 1 is reserved for write workflows (phase 5). */
export type AutonomyLevel = 0 | 2 | 3

/** What the user said about a run (the rating sheet's three answers, task 3.1). */
export type RunVerdict = 'good' | 'needs-fix' | 'wrong'

/**
 * One succeeded run awaiting its clean verdict: unrated runs count as clean
 * only once their 24-hour grace has elapsed (design decision 4); a run rated
 * good converts immediately (`applyRating`). Capped on the state — the list
 * never grows past {@link PENDING_CLEAN_RUN_CAP}; the oldest candidate is
 * dropped when full (a workflow that never gets rated and never runs again
 * must not accumulate pending entries forever).
 */
export interface PendingCleanRun {
  runId: string
  /** The run's terminal instant (ISO) — when the 24-hour clock started. */
  endedAt: string
  /** Set when the run was rated good while pending (it counts at once). */
  ratedAt?: string
}

/** How many pending candidates one workflow's state may carry. */
export const PENDING_CLEAN_RUN_CAP = 10

/**
 * The persisted per-workflow autonomy state (design decision 1: device
 * state, NOT document content — a server-supplied document cannot claim a
 * level). `pending` is engine bookkeeping (additive, optional): the
 * succeeded runs whose clean verdict is still open.
 */
export interface AutonomyState {
  level: AutonomyLevel
  cleanStreak: number
  /** ISO moment the workflow arrived at this level. */
  since: string
  /** Human-readable why (names the run or approval that moved it). */
  reason?: string
  /** Succeeded runs awaiting their clean verdict (see {@link PendingCleanRun}). */
  pending?: PendingCleanRun[]
}

/** Kinds of history entries the engine produces (task 6.1 reads these). */
export type AutonomyEventKind =
  | 'promote'
  | 'demote'
  | 'reset'
  | 'flag-demote'
  | 'approved-version'
  | 'site-added'
  | 'server-flag'

/** One recorded level change, with its reason (design goal: every level change can be explained). */
export interface AutonomyEvent {
  at: string
  kind: AutonomyEventKind
  from: AutonomyLevel
  to: AutonomyLevel
  reason?: string
}

/** Clean-trial length at level 0 (design decision 4: two clean runs). */
export const TRIAL_CLEAN_RUNS = 2
/** Consecutive clean runs at level 2 that promote to 3 (design decision 2's ladder). */
export const QUIET_CLEAN_RUNS = 5
/** An unrated succeeded run counts as clean after this long (design decision 4). */
export const AUTONOMY_RATING_GRACE_MS = 24 * 60 * 60 * 1000

/* ------------------------------------------------------------------ */
/* Small pure helpers                                                  */
/* ------------------------------------------------------------------ */

/**
 * The state a workflow has when it has never earned or lost anything here:
 * level 2 with a clean streak of 0 (task 1.1 / migration plan — existing
 * workflows start at level 2, which matches their current notice behaviour:
 * they notify every run until they earn quiet).
 */
export function defaultAutonomyState(since: string): AutonomyState {
  return { level: 2, cleanStreak: 0, since }
}

/**
 * `state` when present, the task-1.1 default otherwise. Consumers that only
 * READ the level (badge, notices) go through this so a missing entry behaves
 * like the migration default without materialising a write.
 */
export function autonomyStateOrDefault(state: AutonomyState | undefined, now: string): AutonomyState {
  return state ?? defaultAutonomyState(now)
}

/**
 * The hosts the NEW version declares that the previously active one did not
 * (design decision 2: "a version adding a site resets to 0, because a new
 * site is new trust"). Case-insensitive — the validator normalises hosts
 * lower-case, but stored documents from older backups may not be. A missing
 * old doc (first approval) counts as EVERY new site being added, though the
 * approval rules never consult it on that path.
 */
export function sitesAdded(oldDoc: WorkflowDocument | undefined, newDoc: WorkflowDocument): string[] {
  const oldDomains = new Set((oldDoc?.permissions.domains ?? []).map((domain) => domain.toLowerCase()))
  const added: string[] = []
  for (const domain of newDoc.permissions.domains) {
    if (!oldDomains.has(domain.toLowerCase())) added.push(domain)
  }
  return added
}

/**
 * The 24-hour rule's arithmetic (design decision 4): a run the user RATED
 * needs no grace (its verdict decides elsewhere — good counts at once via
 * `applyRating`, needs-fix/wrong demote); an UNRATED run counts as clean
 * only once `now` is at least {@link AUTONOMY_RATING_GRACE_MS} past the
 * run's end. ISO strings in, boolean out — pure.
 */
export function isCleanAfter24h(ratedAt: string | undefined, runEndedAt: string, now: string): boolean {
  if (ratedAt !== undefined) return true
  return Date.parse(now) - Date.parse(runEndedAt) >= AUTONOMY_RATING_GRACE_MS
}

/** One rung DOWN the ladder (design decision 2); level 0 stays 0 (never below draft). */
export function demoteRung(level: AutonomyLevel): AutonomyLevel {
  if (level === 3) return 2
  if (level === 2) return 0
  return 0
}

/* ------------------------------------------------------------------ */
/* Internals                                                           */
/* ------------------------------------------------------------------ */

/** The engine's result: the next state (SAME REFERENCE when nothing changed) + the optional event. */
export interface AutonomyResult {
  state: AutonomyState
  event?: AutonomyEvent
}

/** Strip `pending` when empty, so persisted states do not carry dead weight. */
function withPending(state: AutonomyState, pending: PendingCleanRun[]): AutonomyState {
  const next: AutonomyState = { ...state, pending }
  if (pending.length === 0) delete next.pending
  return next
}

function pendingOf(state: AutonomyState): PendingCleanRun[] {
  return state.pending ?? []
}

/** Append with the cap: the OLDEST candidate is dropped when full. */
function pushPending(pending: PendingCleanRun[], entry: PendingCleanRun): PendingCleanRun[] {
  const next = [...pending, entry]
  return next.length > PENDING_CLEAN_RUN_CAP ? next.slice(next.length - PENDING_CLEAN_RUN_CAP) : next
}

/**
 * The shared demotion primitive: one rung down, streak reset, pending
 * candidates cleared (a failure breaks consecutiveness — an older
 * still-unrated success must never count on the other side of it), `since`
 * and `reason` refreshed. ALWAYS builds the event; callers decide whether a
 * no-op demotion is history-worthy (run outcomes are not — the failure is
 * already in run history; flags and approvals are).
 */
function demotedState(
  state: AutonomyState,
  kind: AutonomyEventKind,
  reason: string,
  now: string,
): AutonomyResult {
  const next: AutonomyState = {
    ...state,
    level: demoteRung(state.level),
    cleanStreak: 0,
    since: now,
    reason,
  }
  delete next.pending
  return {
    state: next,
    event: { at: now, kind, from: state.level, to: next.level, reason },
  }
}

/** True when a demotion actually moved something worth explaining (level changed, or a non-zero streak was reset). */
function demotionChanged(before: AutonomyState): boolean {
  return demoteRung(before.level) !== before.level || before.cleanStreak > 0
}

/**
 * The demotion CALLERS see, with the history policy applied:
 * - flags (`alwaysEvent`) always explain themselves in the history — even a
 *   no-op at level 0 documents that the flag was applied on this device;
 * - run outcomes and ratings explain only an ACTUAL drop or streak reset
 *   (the failure/bad run is already in run history and the ratings store);
 *   a demotion that merely cleared stale pending candidates is persisted
 *   WITHOUT an event.
 */
function demotionOutcome(
  state: AutonomyState,
  kind: AutonomyEventKind,
  reason: string,
  now: string,
  alwaysEvent: boolean,
): AutonomyResult {
  const changed = demotionChanged(state)
  const hadPending = pendingOf(state).length > 0
  if (!changed && !hadPending) return alwaysEvent ? demotedState(state, kind, reason, now) : { state }
  const demoted = demotedState(state, kind, reason, now)
  return !alwaysEvent && !changed ? { state: demoted.state } : demoted
}

/**
 * Convert the pending candidates that have earned their clean verdict into
 * streak counts, oldest first, and promote when a threshold is crossed.
 * Promotion to 2 RESETS the streak (design decision 4: the two clean trial
 * runs are over; the five quiet runs are counted at level 2 — "five clean
 * runs at level 2"), promotion to 3 leaves it (the streak only ever helps).
 */
function flushPending(state: AutonomyState, now: string): AutonomyResult {
  const pending = pendingOf(state)
  // Candidates are appended in end order (oldest first), so the due ones are
  // a PREFIX: the moment an earlier candidate is still inside its grace
  // window, every later one is too. Count the due prefix in order.
  let counted = 0
  while (counted < pending.length) {
    const entry = pending[counted]
    if (entry === undefined || !isCleanAfter24h(entry.ratedAt, entry.endedAt, now)) break
    counted += 1
  }
  if (counted === 0) return { state } // nothing earned its verdict yet: the SAME state object comes back
  let cleanStreak = state.cleanStreak
  let level = state.level
  for (let index = 0; index < counted; index++) {
    cleanStreak += 1
    if (level === 0 && cleanStreak >= TRIAL_CLEAN_RUNS) {
      level = 2
      cleanStreak = 0 // the trial is over; the quiet count starts fresh at level 2
    } else if (level === 2 && cleanStreak >= QUIET_CLEAN_RUNS) {
      level = 3
    }
  }
  const promoted =
    level !== state.level
      ? ({ at: now, kind: 'promote', from: state.level, to: level, reason: '' } as AutonomyEvent)
      : undefined
  const reason =
    promoted !== undefined
      ? promoted.to === 2
        ? `${TRIAL_CLEAN_RUNS} clean trial runs completed`
        : `${QUIET_CLEAN_RUNS} clean runs at level 2 completed`
      : undefined
  const base: AutonomyState = {
    ...state,
    level,
    cleanStreak,
    // A promotion is a level arrival: refresh `since` + `reason` so the
    // state explains itself (the level badge's tooltip reads it).
    ...(promoted !== undefined ? { since: now, reason } : {}),
  }
  const nextState = withPending(base, pending.slice(counted))
  if (promoted === undefined) return { state: nextState }
  return { state: nextState, event: { ...promoted, reason } }
}

/* ------------------------------------------------------------------ */
/* Engine entry points                                                 */
/* ------------------------------------------------------------------ */

/**
 * The lazy 24-hour flush, public (design decision 4): convert pending
 * candidates whose grace elapsed — or that were rated good meanwhile —
 * into streak counts, promoting when a threshold is crossed. Called by
 * every mutating entry point and by store-side readers that must not see a
 * stale level (`flushAutonomyFor`). Unchanged → the SAME state object, no
 * event.
 */
export function flushPendingCleanRuns(state: AutonomyState, now: string): AutonomyResult {
  return flushPending(state, now)
}

/**
 * A terminal `succeeded` run arrives (unrated): it becomes a pending clean
 * candidate, and any OLDER candidates whose grace has elapsed count now —
 * this one starts its own 24-hour clock. Clean preconditions (not flagged,
 * not rated needs-fix/wrong) are the caller's job
 * (`applyRunOutcomeToAutonomy` checks them); replays never reach this.
 */
export function applyCleanRun(state: AutonomyState, run: { runId: string; endedAt: string }, now: string): AutonomyResult {
  const withCandidate = withPending(state, pushPending(pendingOf(state), { runId: run.runId, endedAt: run.endedAt }))
  return flushPending(withCandidate, now)
}

/**
 * The user rated a run (task 3.1; `saveRating` is the store hook). good →
 * the run counts clean IMMEDIATELY (a pending candidate converts at once —
 * no 24-hour wait for an explicit verdict, design decision 4's spirit:
 * silence needs the grace, a spoken verdict does not); needs-fix/wrong →
 * unclean: one rung down, streak reset, pending candidates cleared, event
 * reason naming the run and the verdict.
 */
export function applyRating(
  state: AutonomyState,
  runId: string,
  verdict: RunVerdict,
  opts: { ratedAt: string; now: string },
): AutonomyResult {
  if (verdict === 'good') {
    const pending = pendingOf(state)
    const index = pending.findIndex((entry) => entry.runId === runId)
    if (index === -1) return { state } // never a candidate (or already counted): a good rating cannot demote, so nothing else to do
    const converted = pending.map((entry, position) => (position === index ? { ...entry, ratedAt: opts.ratedAt } : entry))
    return flushPending(withPending(state, converted), opts.now)
  }
  return demotionOutcome(state, 'demote', `run ${runId} rated ${verdict}`, opts.now, false)
}

/**
 * A flag arrives (device or server, design decision 7): one rung down,
 * never promote, level 0 stays 0. Flags are ALWAYS recorded as history
 * events (the version-history view shows flags with their reasons, task
 * 6.1) — even a no-op demotion at level 0 documents that the flag was
 * applied on this device.
 */
export function applyFlagDemotion(
  state: AutonomyState,
  flag: { runId: string; source: 'device' | 'server'; reason?: string },
  now: string,
): AutonomyResult {
  const reason = `run ${flag.runId} flagged (${flag.source})${flag.reason !== undefined ? `: ${flag.reason}` : ''}`
  return demotionOutcome(state, flag.source === 'server' ? 'server-flag' : 'flag-demote', reason, now, true)
}

/**
 * A SELF-APPLIED repair arrives (add-repair-flow task 3.2, design decision
 * "a self-applied repair MUST lower the autonomy level by one"): one rung
 * down with the DISTINCT reason `repair-self-applied`, so the history log
 * explains the drop as the workflow healing itself (and the design risk
 * note's intent — "a healed workflow should be watched again for a run or
 * two"). ALWAYS recorded as a history event, like flags: even a no-op
 * demotion at level 0 documents that the repair applied itself on this
 * device.
 */
export function applyRepairDemotion(state: AutonomyState, now: string): AutonomyResult {
  return demotionOutcome(state, 'demote', 'repair-self-applied', now, true)
}

/**
 * The approval rules (design decisions 1–2, task 3 of the deliverables):
 * - a workflow's FIRST approval starts it at level 0 (event kind `reset`);
 * - approving a version DIFFERENT from the active one drops one rung
 *   (event kind `approved-version`) — a new version may break what worked;
 * - a version that ADDS a site (see {@link sitesAdded}) returns to level 0
 *   (event kind `site-added`) — new site, new trust;
 * - re-approving the active version changes nothing.
 * Emitted only when the state actually moved (level or a non-zero streak) —
 * the workflow store's change log already records the approval itself.
 */
export function applyApproval(
  state: AutonomyState,
  params: {
    previousActiveVersion: number | undefined
    approvedVersion: number
    addedSites: string[]
    now: string
  },
): AutonomyResult {
  // First approval: no previous active version — a new workflow starts at 0.
  if (params.previousActiveVersion === undefined) {
    const next: AutonomyState = { level: 0, cleanStreak: 0, since: params.now, reason: 'first approval' }
    return { state: next, event: { at: params.now, kind: 'reset', from: state.level, to: 0, reason: 'first approval' } }
  }
  // A site the previously active version did not have: back to 0.
  if (params.addedSites.length > 0) {
    const next: AutonomyState = {
      ...state,
      level: 0,
      cleanStreak: 0,
      since: params.now,
      reason: `version ${params.approvedVersion} added site(s): ${params.addedSites.join(', ')}`,
    }
    delete next.pending
    return {
      state: next,
      event: {
        at: params.now,
        kind: 'site-added',
        from: state.level,
        to: 0,
        reason: next.reason,
      },
    }
  }
  // The active version was replaced (and no site was added): one rung down.
  if (params.approvedVersion !== params.previousActiveVersion) {
    return demotionOutcome(state, 'approved-version', `version ${params.approvedVersion} approved`, params.now, false)
  }
  return { state } // same version re-approved
}

/**
 * One run outcome feeds the ladder (task 1.3; `recordRunOutcome` is the
 * choke point). The routing:
 * - `failed-and-notified` → one rung down + streak reset, reason naming the run;
 * - `ask-human` → the same (a run that paused to ask the user is not clean,
 *   design decision 3);
 * - `succeeded` → clean ONLY IF not flagged and not rated needs-fix/wrong
 *   (the caller passes those facts); a flagged or badly-rated success is
 *   left alone here — its rating/flag hook already demoted, and a double
 *   demotion would lie;
 * - `expired-missed`, `skipped-duplicate`, `skipped-superseded`,
 *   `stopped-by-user`, waits and replay runs → NEITHER count nor demote
 *   (decision 3): the same state object comes back, no event.
 */
export function applyRunOutcomeToAutonomy(
  state: AutonomyState,
  run: { runId: string; status: RunStatus; replay?: boolean; flagged?: boolean; verdict?: RunVerdict },
  now: string,
): AutonomyResult {
  if (run.replay === true) return { state }
  if (run.status === 'failed-and-notified') {
    return demotionOutcome(state, 'demote', `run ${run.runId} failed`, now, false)
  }
  if (run.status === 'ask-human') {
    return demotionOutcome(state, 'demote', `run ${run.runId} paused to ask the user`, now, false)
  }
  if (run.status === 'succeeded') {
    const unclean = run.flagged === true || run.verdict === 'needs-fix' || run.verdict === 'wrong'
    if (unclean) return { state } // the rating/flag path owns the demotion — no double-counting
    return applyCleanRun(state, { runId: run.runId, endedAt: now }, now)
  }
  return { state }
}
