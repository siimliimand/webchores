/**
 * The version gate (add-ratings-and-autonomy tasks 3.3 + 4.1/4.2, design
 * decisions 5 and 6): before a workflow version can be approved (fresh or
 * restored), every ACTIVE test case must pass a READ-ONLY replay of that
 * version — one replay per case, through the real queue, so the
 * one-run-at-a-time rule holds (decision 6). Results are cached per
 * (version, case) pair, so reopening the approval screen does not replay an
 * already-answered pair again.
 *
 * The three "nevers" (decision 6) hold BY CONSTRUCTION: every gate replay
 * entry carries `replay: true` (host/replay.ts), and the existing diagnostic
 * skips key off exactly that flag —
 * - no notices: `recordRunOutcome` keeps `noticeWanted: false` for replay
 *   runs (host/reporting.ts);
 * - no clean-run count: the level engine and the case capture skip replay
 *   runs entirely (host/reporting.ts `isDiagnostic`);
 * - no seen-items / idempotency writes: the runner neutralises the
 *   idempotency key + succeeded keys for replay entries and skips the
 *   succeeded-key record for replay states (host/runner.ts).
 * This module only DECIDES and CACHEs verdicts; it never mutates the
 * autonomy level, the seen-items store or the idempotency records.
 *
 * A test case = inputs + outcome facts + verdict (design decision 5). The
 * pure verdict lives in `evaluateCaseResult`; the runner's terminal hook
 * (`recordCaseReplayOutcome`) evaluates a finished gate replay with the
 * run's outcome facts and caches the result.
 */

import type { RunState, RunStatus } from '@bwa/interpreter'
import { StoreError } from '../lib/errors'
import {
  loadActiveRun,
  loadActiveTestCasesFor,
  loadCaseReplayResult,
  loadRunQueue,
  loadStoredAttachments,
  loadTestCasesFor,
  saveCaseReplayResult,
  type QueueEntry,
  type TestCaseRecord,
} from '../lib/stores'
import { startCaseReplayRun } from './replay'

/* ------------------------------------------------------------------ */
/* Contract types (the background handlers consume exactly these)      */
/* ------------------------------------------------------------------ */

export interface VersionGateCaseStatus {
  caseId: string
  status: 'pending' | 'running' | 'pass' | 'fail'
  detail?: string
}

export interface VersionGateStatus {
  workflowId: string
  version: number
  cases: VersionGateCaseStatus[]
  canApprove: boolean
}

export interface VersionGateDeps {
  now(): Date
  enqueue(entry: QueueEntry): Promise<void>
}

/* ------------------------------------------------------------------ */
/* The pure verdict (design decision 5)                                */
/* ------------------------------------------------------------------ */

/** The outcome facts of ONE finished gate replay, as the runner saw them. */
export interface CaseReplayFacts {
  status: RunStatus
  failure?: { code: string; stepId?: string; message: string }
  /**
   * The files the replay saved (metadata only). sha256 rides along ONLY
   * when the bytes were genuinely available on-device — today the kept
   * attachment refs carry none, so matching falls back to the honest
   * filename+size fingerprint.
   */
  files?: Array<{ stepId: string; filename: string; mime: string; sizeBytes: number; sha256?: string }>
  /** The values the replay extracted/set (the run state's `vars`). */
  extractedValues?: Record<string, string>
}

export type CaseVerdict = { status: 'pass' | 'fail'; detail?: string }

/**
 * The pure verdict for one case against one replay's outcome facts (design
 * decision 5 + the repair-and-autonomy spec):
 * - `mustSucceed` → the replay must end terminal `succeeded`; a failure
 *   names the step that failed (or the honest ending when no failure was
 *   recorded);
 * - `mustNotSucceed` → "it should have stopped": the replay must NOT end
 *   `succeeded` (replaces the success expectation at capture time, so the
 *   two never both apply);
 * - `mustNotReproduce` → a flagged file reproduced by SHA-256 (when the
 *   replay's file facts carry a hash — a `file-sha256` ban compares hashes
 *   and nothing else) or by filename+size fingerprint (a `file-fingerprint`
 *   ban) fails the case; a flagged extracted value that reappears verbatim
 *   fails it. A flagged file with NO replay file fact at all counts as
 *   not-reproduced (the flow did not save it), and a `file-sha256` ban
 *   against a hashless fact is honestly unverifiable — not a match: no hash
 *   is ever invented here.
 * Detail strings name what matched (the step id + the fact) so the approval
 * screen can say exactly why a case blocks.
 */
export function evaluateCaseResult(testCase: TestCaseRecord, replay: CaseReplayFacts): CaseVerdict {
  // "It should have stopped" — the replay must not have succeeded.
  if (testCase.expect.mustNotSucceed === true) {
    if (replay.status === 'succeeded') {
      return {
        status: 'fail',
        detail: 'the replay succeeded, but the case expects it not to (the run was flagged "should have stopped")',
      }
    }
  } else if (testCase.expect.mustSucceed) {
    // The default expectation: the new version succeeds on the same inputs.
    if (replay.status !== 'succeeded') {
      const failure = replay.failure
      const why =
        failure !== undefined
          ? failure.stepId !== undefined
            ? `step "${failure.stepId}" failed (${failure.code}): ${failure.message}`
            : `${failure.code}: ${failure.message}`
          : `the replay ended ${replay.status} without succeeding`
      return { status: 'fail', detail: `the replay did not succeed: ${why}` }
    }
  }

  // The flagged facts must not reappear. First reproduced fact wins.
  for (const ban of testCase.expect.mustNotReproduce ?? []) {
    if (ban.kind === 'file-sha256') {
      // Bytes comparison only: a hashless fact cannot match a sha ban.
      const matched = replay.files?.find((file) => file.sha256 !== undefined && file.sha256 === ban.sha256)
      if (matched !== undefined) {
        return {
          status: 'fail',
          detail: `step "${matched.stepId}" saved a file whose SHA-256 matches the file flagged at step "${ban.stepId}" (SHA-256 match)`,
        }
      }
    } else if (ban.kind === 'file-fingerprint') {
      const matched = replay.files?.find((file) => file.filename === ban.filename && file.sizeBytes === ban.sizeBytes)
      if (matched !== undefined) {
        return {
          status: 'fail',
          detail: `step "${matched.stepId}" saved "${ban.filename}" (${ban.sizeBytes} bytes) — the filename+size fingerprint of the file flagged at step "${ban.stepId}"`,
        }
      }
    } else {
      const value = replay.extractedValues?.[ban.key]
      if (value === ban.value) {
        return {
          status: 'fail',
          detail: `extracted value "${ban.key}" reproduced the flagged value ("${ban.value}") the user marked wrong`,
        }
      }
    }
  }

  return { status: 'pass' }
}

/* ------------------------------------------------------------------ */
/* Starting the gate (task 4.1: the approval screen's Run-all)         */
/* ------------------------------------------------------------------ */

/**
 * Enqueue one read-only replay per ACTIVE case lacking a cached result for
 * `version` (the queue runs one entry at a time, so the replays are
 * sequential — design decision 6). Cases WITH a cached result (pass OR
 * fail — a cached verdict is an answer) are skipped. Returns the counts so
 * the approval screen can say what it did.
 */
export async function startVersionGate(workflowId: string, version: number, deps: VersionGateDeps): Promise<{ started: number; skipped: number }> {
  const cases = await loadActiveTestCasesFor(workflowId)
  let started = 0
  let skipped = 0
  for (const testCase of cases) {
    const cached = await loadCaseReplayResult(version, testCase.id)
    if (cached !== undefined) {
      skipped += 1
      continue
    }
    await startCaseReplayRun(workflowId, version, testCase, { now: deps.now, enqueue: deps.enqueue })
    started += 1
  }
  return { started, skipped }
}

/* ------------------------------------------------------------------ */
/* Reading the gate (the approval screen's per-case status)            */
/* ------------------------------------------------------------------ */

/**
 * Merge, per ACTIVE case: the cached verdict (pass/fail with its detail),
 * else an in-flight replay (running: a queue entry or the active run
 * carrying the caseReplay marker for THIS version+case pair), else pending.
 * Retired cases never appear (they are not loaded). `canApprove` is true
 * when EVERY active case is cached 'pass' — vacuously true when the
 * workflow has zero active cases; running, pending and fail all block it.
 */
export async function readVersionGate(workflowId: string, version: number): Promise<VersionGateStatus> {
  const cases = await loadActiveTestCasesFor(workflowId)
  const [queue, active] = await Promise.all([loadRunQueue(), loadActiveRun()])
  const statuses: VersionGateCaseStatus[] = []
  for (const testCase of cases) {
    const cached = await loadCaseReplayResult(version, testCase.id)
    if (cached !== undefined) {
      statuses.push({ caseId: testCase.id, status: cached.status, ...(cached.detail !== undefined ? { detail: cached.detail } : {}) })
      continue
    }
    // In-flight for THIS (version, case) pair: a queue entry or the active
    // run carrying the caseReplay marker. One run at a time, so the marker
    // can only be in one of the two places.
    const inFlight =
      queue.some(
        (entry) =>
          entry.caseReplay !== undefined && entry.caseReplay.version === version && entry.caseReplay.caseId === testCase.id,
      ) ||
      (active !== null &&
        active.caseReplay !== undefined &&
        active.caseReplay.version === version &&
        active.caseReplay.caseId === testCase.id)
    statuses.push(inFlight ? { caseId: testCase.id, status: 'running' } : { caseId: testCase.id, status: 'pending' })
  }
  const canApprove = statuses.every((entry) => entry.status === 'pass')
  return { workflowId, version, cases: statuses, canApprove }
}

/* ------------------------------------------------------------------ */
/* The approval-time refusal (task 4.2: restore/approve goes through)  */
/* ------------------------------------------------------------------ */

/**
 * Throw when any active case is not cached 'pass'; silent when the gate
 * passes (including the vacuous zero-active-cases case). The message names
 * how many cases block, out of how many, and the first blocker with its
 * cached detail — the exact sentence the approval/restore flow surfaces.
 */
export async function assertVersionGatePassed(workflowId: string, version: number): Promise<void> {
  const gate = await readVersionGate(workflowId, version)
  const blocking = gate.cases.filter((entry) => entry.status !== 'pass')
  if (blocking.length === 0) return
  const first = blocking[0]
  if (first === undefined) return // unreachable: blocking is non-empty here
  throw new StoreError(
    'version-gate-blocking',
    `${blocking.length} of ${gate.cases.length} saved test cases still block version ${version}: ${first.caseId} — ${first.detail ?? first.status}; retire a case only on purpose.`,
  )
}

/* ------------------------------------------------------------------ */
/* The runner's terminal hook                                          */
/* ------------------------------------------------------------------ */

/**
 * The terminal hook the runner calls for every finalized run (task 3.3): a
 * no-op unless the state carries the `caseReplay` marker. Loads the case,
 * evaluates the pure verdict against the run's outcome facts, and caches
 * the result under the marker's (version, caseId) pair.
 *
 * File facts (the honest source): the run's kept attachment refs
 * (`loadStoredAttachments`) — metadata the download hooks wrote DURING
 * this replay. The step log carries NO file facts (`StepLogEntry` is
 * stepId/type/status/checks/warnings/timestamps), and the refs carry NO
 * SHA-256: the bytes live in the offscreen IndexedDB and no
 * service-worker hashing round-trip exists, so the verdict matches on the
 * filename+size fingerprint. A `file-sha256` ban therefore stays
 * unverifiable (not-failed) on this device today — never invented here.
 *
 * A case that vanished mid-replay (deleted, or retired while its replay
 * ran) caches an honest 'fail': the gate must never quietly pass a case it
 * could not actually vouch for. Retired cases do not appear in
 * `readVersionGate`, so the cached fail is inert bookkeeping — an honest
 * record that the replay ran without its case.
 *
 * Never throws into the runner: a store failure is logged, the run's own
 * finalization is not disturbed.
 */
export async function recordCaseReplayOutcome(state: RunState): Promise<void> {
  const marker = state.caseReplay
  if (marker === undefined) return
  try {
    const cases = await loadTestCasesFor(state.workflowId)
    const testCase = cases.find((candidate) => candidate.id === marker.caseId)
    if (testCase === undefined || !testCase.active) {
      await saveCaseReplayResult({
        caseId: marker.caseId,
        version: marker.version,
        status: 'fail',
        detail:
          testCase === undefined
            ? `the test case is no longer on this device; the version-${marker.version} replay cannot vouch for it`
            : `the test case was retired while its version-${marker.version} replay ran; the result is not a verdict`,
        at: new Date().toISOString(),
      })
      return
    }
    const files = await loadStoredAttachments(state.runId)
    const verdict = evaluateCaseResult(testCase, {
      status: state.status,
      ...(state.failure !== undefined ? { failure: state.failure } : {}),
      ...(files.length > 0
        ? {
            files: files.map((file) => ({
              stepId: file.stepId,
              filename: file.filename,
              mime: file.mime,
              sizeBytes: file.sizeBytes,
            })),
          }
        : {}),
      ...(Object.keys(state.vars).length > 0 ? { extractedValues: { ...state.vars } } : {}),
    })
    await saveCaseReplayResult({
      caseId: marker.caseId,
      version: marker.version,
      status: verdict.status,
      ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}),
      at: new Date().toISOString(),
    })
  } catch (error) {
    console.error(`[bwa] caching the case-replay verdict for run ${state.runId} failed`, error)
  }
}
