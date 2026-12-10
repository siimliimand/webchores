/**
 * Replay of a recording as an ordinary on-demand run (tasks 4.1/4.2 of
 * add-recorder, design decisions 8 and 1).
 *
 * `startReplayRun` refuses what cannot honestly replay, then enqueues an
 * ORDINARY queue entry through the real queue and interpreter (decision 8),
 * so the result carries the normal per-step log (matched locator, checks).
 * The run document is the recording's steps with `capture` stripped and NO
 * vocabulary conversion — decision 1: every recording step is assignable to
 * its workflow-step counterpart, so the interpreter consumes it directly.
 *
 * How the replay entry rides the queue: the entry carries an additive
 * `replay: true` marker (this file's module augmentations of `QueueEntry`
 * and `RunState` — the same additive pattern `resumedOnce` uses in
 * lib/stores.ts). The runner (runner.ts) reads the marker to rebuild the
 * transient document from the recording store at start time via
 * `loadReplayDoc`. The rebuild is pure and deterministic (recording in →
 * doc out), so it survives service-worker restarts: the recording store,
 * not memory, is the source of truth. Idempotency: the transient document
 * carries NO idempotencyKey, so `resolveIdempotencyKey` returns `none` —
 * replay runs neither hit the succeeded-keys duplicate gate nor record a
 * succeeded key themselves.
 *
 * Read-only enforcement (task 4.2, widened by fix task 3.1): a recording
 * with any acting step that is not read-only (`capture.effect === 'write'`
 * or `moneyLocked === true`, or data sent with the effect question
 * unanswered) cannot replay — refused with an error naming the step, before
 * anything is enqueued.
 *
 * Values (design decision 6): EVERY captured value is masked into a
 * `{{name}}` placeholder at storage time; only values the user MARKED as
 * changing become declared inputs in the recording (task 2.8). The unmarked
 * placeholders resolve through the device-only placeholder→value mapping
 * store, which the stored recording cannot see. The replay therefore:
 * - declares a SYNTHETIC input `{ type }` (no default) in the transient
 *   document for every mapping placeholder not already declared — the
 *   recording document itself stays untouched, and the one validator's
 *   placeholder pass passes;
 * - feeds every captured value to the run as the input's override, so it
 *   outranks a declared default; month-type defaults still resolve against
 *   the injected clock through the schema package's `resolveInputs` (the
 *   helper `runOnDemand` uses).
 * A placeholder that resolves through NEITHER the mapping store NOR a
 * declared input's default refuses the replay: never a run with a broken
 * value.
 */

import {
  ACTING_STEP_TYPES,
  PAGE_STEP_TYPES,
  extractPlaceholderNames,
  resolveInputs,
  validateWorkflow,
  type CaptureMeta,
  type InputType,
  type RecordingDocument,
  type RecordingStep,
  type WorkflowDocument,
  type WorkflowInput,
  type WorkflowStep,
} from '@bwa/workflow-schema'
import type { QueueEntry, TestCaseRecord } from '../lib/stores'
import { needsEffectAnswer } from '../recorder/review'
import { newRunId } from './ids'
import { makeQueueEntry } from './queue'

/* ------------------------------------------------------------------ */
/* Additive markers (the queue/runner recognize a replay entry/run)    */
/* ------------------------------------------------------------------ */

/**
 * Additive `replay` flag on the persisted run state (task 4.1): set on runs
 * started from a recording replay. Rides the state through the machine's
 * spreads, so history/waiting entries keep it for labelling — the same
 * extension-side augmentation pattern as `resumedOnce` (lib/stores.ts).
 * Never a wire field.
 */
declare module '@bwa/interpreter' {
  interface RunState {
    replay?: true
    /**
     * add-ratings-and-autonomy (task 3.3, design decision 6): set ONLY on a
     * TEST-CASE gate replay — which version is being gated and which case it
     * replays. Rides the machine's spreads, so the terminal hook
     * (`recordCaseReplayOutcome`, host/versionGate.ts) can cache the verdict
     * under the right (version, case) pair and the status view can label the
     * run. Always paired with `replay: true` (the diagnostic flag), never
     * alone. Never a wire field.
     */
    caseReplay?: { caseId: string; version: number }
  }
}

/**
 * Additive `replay` flag on the queue entry: how `tryStart`/`siteOfEntry`
 * tell a replay entry (document rebuilt from the recording store) from an
 * ordinary workflow entry (document from the workflow store).
 */
declare module '../lib/stores' {
  interface QueueEntry {
    replay?: true
    /**
     * add-ratings-and-autonomy (task 3.3): the test-case gate replay's
     * marker — the runner reads it to rebuild the run document from the
     * WORKFLOW STORE's pinned version (`record.versions[version].doc`,
     * NOT the recording store like a bare `replay` entry) and refuses
     * write-workflow versions (the gate is read-only). Always paired with
     * `replay: true`.
     */
    caseReplay?: { caseId: string; version: number }
  }
}

/* ------------------------------------------------------------------ */
/* Seams                                                               */
/* ------------------------------------------------------------------ */

/** The recording store, as the runner host and the replay starter read it. */
export interface RecordingReader {
  load(workflowId: string): Promise<RecordingDocument | undefined>
}

export type ReplayStartResult =
  | { ok: true; runId: string }
  | { ok: false; error: string }

/** One captured value in the device-only mapping store (design decision 6). */
export interface MappingValue {
  /** The captured (real) value — what the user actually typed. */
  value: string
  /** The masked value's type, from the capture-time marking. */
  type: InputType
}

/**
 * The mapping store's per-workflow record: placeholder name → captured
 * value. Covers BOTH marked inputs (declared in `recording.inputs`) and
 * unmarked ones (masked at storage time, invisible to the recording); an
 * absent per-name entry (undefined) means no captured value.
 */
export type MappingEntries = Record<string, MappingValue | undefined>

export interface ReplayDeps {
  /** The recording store (the recording module wraps this over chrome.storage). */
  recordings: RecordingReader
  /**
   * The device-only placeholder→value mapping store's record for ONE
   * workflow (decision 6). Drives (a) the synthetic inputs the transient
   * document declares for unmarked placeholders and (b) the run's input
   * overrides — the captured value outranks a declared default.
   */
  mappingEntries(workflowId: string): Promise<MappingEntries>
  /**
   * Per-name read on the same mapping store: the captured value behind a
   * masked `{{name}}` of a DECLARED input, when the record above lacks it.
   * Returning undefined means no captured value — the input's default must
   * hold instead.
   */
  mappingLookup(name: string): Promise<string | undefined>
  /** The runner host's `enqueue`: persist the entry, then try to start it. */
  enqueue(entry: QueueEntry): Promise<void>
  /** Injected clock — month defaults resolve against it; ids/timestamps come from it. */
  now(): Date
}

/* ------------------------------------------------------------------ */
/* Task 4.2: read-only refusal                                         */
/* ------------------------------------------------------------------ */

/**
 * Why ONE acting step is not read-only: a captured or stored `write`
 * effect, the money-wording lock, or (fix task 3.1) a data-sent step whose
 * effect question is unanswered — without the answer the step would replay
 * as `effect: 'read'` when nobody said it is.
 */
export type ReadOnlyRefusal = { kind: 'write' | 'money-locked' | 'unanswered-effect'; stepId: string }

/**
 * The first acting step (click/type/select/check/download) that is not
 * read-only, or null when every acting step is read-only (task 4.2; fix
 * task 3.1 widens what "read-only" means). A step whose stored `effect` is
 * `write` refuses as a write step even when its capture metadata disagrees
 * — the interpreter would refuse it anyway. A data-sent step whose effect
 * question is unanswered refuses too: only the user's answer can settle
 * whether the action changes anything, and the SAME predicate the review
 * screen asks with (`needsEffectAnswer`, design decision 3 of
 * fix-offline-and-recorder-review) decides it here, so the gate and the
 * question cannot disagree. (Money-locked steps never reach that check:
 * the lock returns above, and `needsEffectAnswer` is false for them.)
 */
export function refuseNonReadOnly(recording: Pick<RecordingDocument, 'steps'>): ReadOnlyRefusal | null {
  for (const step of recording.steps) {
    if (!(ACTING_STEP_TYPES as readonly string[]).includes(step.type)) continue
    const storedEffect = 'effect' in step ? step.effect : undefined
    if (step.capture.effect === 'write' || storedEffect === 'write') {
      return { kind: 'write', stepId: step.id }
    }
    if (step.capture.moneyLocked === true) {
      return { kind: 'money-locked', stepId: step.id }
    }
    if (needsEffectAnswer(step)) {
      return { kind: 'unanswered-effect', stepId: step.id }
    }
  }
  return null
}

/** The honest refusal text, naming the offending step. */
export function replayRefusalMessage(refusal: ReadOnlyRefusal): string {
  return refusal.kind === 'write'
    ? `Recording contains a write step "${refusal.stepId}"; only all-read-only recordings can replay.`
    : refusal.kind === 'money-locked'
      ? `Recording contains a money-moving step "${refusal.stepId}"; only all-read-only recordings can replay.`
      : `Recording contains a data-sent step "${refusal.stepId}" with an unanswered effect question — answer whether this action changes anything on the review screen first; only answered recordings can replay.`
}

/* ------------------------------------------------------------------ */
/* Placeholders                                                        */
/* ------------------------------------------------------------------ */

/** Placeholder names used by a recording's steps, deduped, with the first step that uses each. */
export function placeholderNamesInSteps(steps: RecordingStep[]): Array<{ name: string; stepId: string }> {
  const found: Array<{ name: string; stepId: string }> = []
  const seen = new Set<string>()
  const scan = (value: string | undefined, stepId: string): void => {
    if (value === undefined) return
    for (const name of extractPlaceholderNames(value)) {
      if (!seen.has(name)) {
        seen.add(name)
        found.push({ name, stepId })
      }
    }
  }
  for (const step of steps) {
    if (step.type === 'navigate') scan(step.url, step.id)
    if (step.type === 'type' || step.type === 'select' || step.type === 'check') scan(step.value, step.id)
    if (step.type === 'download' || step.type === 'save_page') scan(step.saveAs, step.id)
    if (step.type === 'output') {
      scan(step.subject, step.id)
      scan(step.path, step.id)
    }
    if (step.type === 'branch') {
      scan(step.left, step.id)
      scan(step.right, step.id)
    }
    if (step.type === 'loop' && step.while !== undefined) {
      scan(step.while.left, step.id)
      scan(step.while.right, step.id)
    }
    if (step.type === 'transform') {
      for (const arg of Object.values(step.args)) {
        scan(typeof arg === 'string' ? arg : undefined, step.id)
      }
    }
    const expect = 'expect' in step ? step.expect : undefined
    if (expect !== undefined) {
      scan(expect.textVisible, step.id)
      scan(expect.fieldEquals, step.id)
      scan(expect.elementPresent, step.id)
    }
  }
  return found
}

/* ------------------------------------------------------------------ */
/* The transient run document                                          */
/* ------------------------------------------------------------------ */

export type BuildReplayDocResult =
  | { ok: true; doc: WorkflowDocument }
  | { ok: false; error: string }

function isActingStep(step: WorkflowStep): step is Extract<WorkflowStep, { type: (typeof ACTING_STEP_TYPES)[number] }> {
  return (ACTING_STEP_TYPES as readonly string[]).includes(step.type)
}

function isPageStep(step: WorkflowStep): step is Extract<WorkflowStep, { type: (typeof PAGE_STEP_TYPES)[number] }> {
  return (PAGE_STEP_TYPES as readonly string[]).includes(step.type)
}

/**
 * One recording step as an interpreter step (task 4.1, decision 1): capture
 * stripped, NO vocabulary conversion. Two pieces of MINIMAL synthesis, both
 * required because the interpreter re-validates every document it starts
 * (verified: `startRun` runs `validateWorkflow`, and its expect/effect
 * passes are workflow-only — `validateRecording` deliberately does not
 * enforce them, so capture never produces them):
 * - an acting step with no `effect` defaults to `'read'` — the honest
 *   capture default. The recorder stores NO `capture.effect` on acting
 *   steps unless the money wording locked them (session.ts buildActionStep),
 *   so "absent" is the shape a fresh recording actually has; anything that
 *   must not run read-only (`capture.effect === 'write'`, a stored
 *   `effect: 'write'`, `moneyLocked`, or data sent with the effect question
 *   unanswered — fix task 3.1) is refused upstream by task 4.2's
 *   `refuseNonReadOnly` before this runs;
 * - a page step without `expect` gets an empty one (`{}`), which the
 *   executors treat as "no declared checks" (machine.ts skips
 *   `checkExpectations` whenever no check is declared).
 */
function replayStep(step: RecordingStep): WorkflowStep {
  let out: WorkflowStep = stepWithoutCapture(step)
  if (isActingStep(out) && out.effect === undefined) {
    out = { ...out, effect: 'read' }
  }
  if (isPageStep(out) && out.expect === undefined) {
    out = { ...out, expect: {} }
  }
  return out
}

/** The recording step minus its capture metadata (structured-clone style omit). */
function stepWithoutCapture(step: RecordingStep): WorkflowStep {
  const rest = { ...step }
  delete (rest as { capture?: CaptureMeta }).capture
  return rest
}

/**
 * The transient run document for one recording (task 4.1, decision 1):
 * schema-1 steps with capture stripped, `fetch` kind, no trigger (on-demand
 * runs have none), no idempotencyKey (replays neither dedupe nor record
 * succeeded keys). A suspended sign-in (decision 10) prepends the check for
 * the post-sign-in page with `onFail: 'request_sign_in'`, so a missing
 * session raises a sign-in request exactly like a workflow run.
 *
 * Decision 6's masking: every captured value became a `{{name}}` placeholder
 * at storage time, but only MARKED values are declared in
 * `recording.inputs` (task 2.8) — the rest live only in the device-only
 * mapping store, which the stored recording cannot see. The transient
 * document therefore merges SYNTHETIC input entries — `{ type }` only, NO
 * default (the value arrives as the run's override from the mapping
 * lookup) — for every mapping placeholder not already declared. The
 * synthetic inputs exist ONLY in this transient replay document; the
 * recording document itself stays untouched, and `validateWorkflow`'s
 * placeholder pass passes.
 *
 * Runs `validateWorkflow` — the same one validator the interpreter's
 * `startRun` re-runs — so problems surface here as a refusal instead of as a
 * doomed run.
 */
export function buildReplayDoc(recording: RecordingDocument, mappingEntries: MappingEntries = {}): BuildReplayDocResult {
  const steps: WorkflowStep[] = []
  if (recording.signInSuspended === true) {
    const url = recording.postSignInUrl
    if (url === undefined || url === '') {
      return {
        ok: false,
        error:
          `Recording "${recording.name}" suspended capture for a sign-in but stores no post-sign-in URL; ` +
          'the replay cannot start with the signed-in check.',
      }
    }
    steps.push({
      id: 'sign-in-check',
      type: 'navigate',
      url,
      expect: recording.postSignInTitle !== undefined ? { textVisible: recording.postSignInTitle } : {},
      onFail: 'request_sign_in',
    })
  }
  for (const step of recording.steps) {
    steps.push(replayStep(step))
  }

  // The synthetic inputs (see above): mapping placeholders the recording
  // does not declare. Stale record entries no step references are skipped.
  const used = new Set(placeholderNamesInSteps(recording.steps).map(({ name }) => name))
  const synthetic: Record<string, WorkflowInput> = {}
  for (const [name, entry] of Object.entries(mappingEntries)) {
    if (entry === undefined || !used.has(name) || name in recording.inputs) continue
    synthetic[name] = { type: entry.type }
  }

  const candidate: WorkflowDocument = {
    id: recording.workflowId,
    schema: '1.0',
    version: 1,
    name: recording.name,
    kind: 'fetch',
    permissions: { domains: recording.domains, writes: false },
    inputs: { ...recording.inputs, ...synthetic },
    steps,
  }
  const validation = validateWorkflow(candidate)
  if (!validation.ok) {
    return {
      ok: false,
      error:
        `Recording "${recording.name}" cannot run as a workflow: ` +
        validation.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`).join('; '),
    }
  }
  return { ok: true, doc: validation.doc }
}

/**
 * The document for a QUEUED replay run, rebuilt from the recording store at
 * start time (task 4.1). Deterministic in the recording + the mapping
 * record — both persisted stores — so a service-worker restart rebuilds the
 * identical document (the synthetic inputs for unmarked placeholders
 * included; without a `mappingEntries` seam they cannot be synthesized and
 * such replays fail the validator honestly). Undefined when the reader is
 * absent (honest degrade: the runner rejects the entry naming the gap) or
 * the recording is missing/unrunnable (the runner rejects the entry too).
 */
export async function loadReplayDoc(
  workflowId: string,
  recordings: RecordingReader | undefined,
  mappingEntries?: (workflowId: string) => Promise<MappingEntries>,
): Promise<WorkflowDocument | undefined> {
  if (recordings === undefined) return undefined
  const recording = await recordings.load(workflowId)
  if (recording === undefined) return undefined
  const entries = mappingEntries === undefined ? {} : await mappingEntries(workflowId)
  const built = buildReplayDoc(recording, entries)
  return built.ok ? built.doc : undefined
}

/* ------------------------------------------------------------------ */
/* The entry point                                                     */
/* ------------------------------------------------------------------ */

/**
 * Starts the on-demand `replay` run of one recording (task 4.1, design
 * decision 8): an ordinary run through the real queue and interpreter so the
 * result carries the normal per-step log (matched locator, checks). Refuses
 * recordings whose steps are not all read-only (task 4.2), recordings whose
 * placeholders do not resolve, and recordings that cannot pass the one
 * workflow validator — never a run with a broken value.
 */
export async function startReplayRun(workflowId: string, deps: ReplayDeps): Promise<ReplayStartResult> {
  const recording = await deps.recordings.load(workflowId)
  if (recording === undefined) {
    return { ok: false, error: `No recording exists for workflow "${workflowId}"; nothing to replay.` }
  }
  if (recording.workflowId !== workflowId) {
    return {
      ok: false,
      error: `Recording "${recording.id}" belongs to workflow "${recording.workflowId}", not "${workflowId}"; the replay is refused.`,
    }
  }

  // Task 4.2: all-read-only, or no replay.
  const refusal = refuseNonReadOnly(recording)
  if (refusal !== null) return { ok: false, error: replayRefusalMessage(refusal) }

  // Decision 6: the mapping store's record for this workflow drives both the
  // synthetic inputs (below) and the run's overrides. The per-name
  // `mappingLookup` seam is the fallback for DECLARED inputs whose value the
  // record does not carry.
  const entries = await deps.mappingEntries(workflowId)

  // Every `{{name}}` must resolve: a declared input (marked changing, task
  // 2.8) with a default or a captured value, or an unmarked masked value
  // with a mapping-record entry (synthesized into the doc below). A
  // placeholder with neither refuses up front — never a run with a broken
  // value.
  const placeholders = placeholderNamesInSteps(recording.steps)
  for (const { name, stepId } of placeholders) {
    if (!(name in recording.inputs) && entries[name] === undefined) {
      return {
        ok: false,
        error:
          `Placeholder {{${name}}} in step "${stepId}" has no declared input and no captured value on this device; ` +
          'the replay is refused instead of running with a broken value.',
      }
    }
  }

  const built = buildReplayDoc(recording, entries)
  if (!built.ok) return { ok: false, error: built.error }

  // The captured values ride the run as the inputs' overrides — they are
  // what the user actually typed, so they outrank a default. Only names the
  // transient document declares (recording inputs + synthetic ones) may be
  // overridden; stale record entries for anything else are ignored.
  const overrides: Record<string, string> = {}
  for (const [name, entry] of Object.entries(entries)) {
    if (entry !== undefined && name in built.doc.inputs) overrides[name] = entry.value
  }
  for (const name of Object.keys(recording.inputs)) {
    if (overrides[name] === undefined) {
      const captured = await deps.mappingLookup(name)
      if (captured !== undefined) overrides[name] = captured
    }
  }

  const resolved = resolveInputs(built.doc, overrides, deps.now())
  if (!resolved.ok) return { ok: false, error: resolved.error.message }
  const unresolved = placeholders.find(({ name }) => resolved.values[name] === undefined)
  if (unresolved !== undefined) {
    return {
      ok: false,
      error:
        `Placeholder {{${unresolved.name}}} in step "${unresolved.stepId}" resolves to no input default and no captured value on this device; ` +
        'the replay is refused instead of running with a broken value.',
    }
  }

  // An ordinary on-demand entry (decision 8), additively marked `replay` —
  // the runner rebuilds the transient document from the recording store when
  // the entry starts, so this enqueue survives worker restarts.
  const runId = newRunId(deps.now())
  await deps.enqueue({
    ...makeQueueEntry({
      runId,
      workflowId,
      version: 1,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: resolved.values,
      now: deps.now(),
    }),
    replay: true,
  })
  return { ok: true, runId }
}

/* ------------------------------------------------------------------ */
/* Task 3.3 (add-ratings-and-autonomy): the TEST-CASE gate replay      */
/* ------------------------------------------------------------------ */

/**
 * The deps the case-replay starter needs: persist the entry, then try to
 * start it (the same `enqueue` seam `startReplayRun` takes), and the
 * injected clock for ids/timestamps.
 */
export interface CaseReplayDeps {
  enqueue(entry: QueueEntry): Promise<void>
  now(): Date
}

/**
 * Starts ONE test-case gate replay (task 3.3, design decision 6): an
 * ordinary on-demand queue entry carrying BOTH the `replay` diagnostic flag
 * (no notices, no clean-run count, no seen-items/idempotency writes — the
 * existing skips apply unchanged) and the `caseReplay` marker ({ caseId,
 * version }) the runner and the terminal hook read.
 *
 * Deliberate differences from `startReplayRun`:
 * - `version` is the CANDIDATE version being gated (not 1): the runner
 *   rebuilds the run document from the WORKFLOW STORE's
 *   `record.versions[version].doc` at start time;
 * - `resolvedInputs` are the case's STORED inputs verbatim — they were
 *   resolved when the original run was captured (task 3.2), so re-resolving
 *   them now (month defaults against today's clock) would run the case on
 *   different inputs than the user flagged;
 * - `occurrence` is null and `trigger` is 'on-demand' — a gate replay is a
 *   manual diagnostic, never a scheduled occurrence.
 *
 * No refusal paths: the entry is honest by construction; everything that
 * can go wrong (version doc missing, write-workflow version, missing site
 * access, a failing flow) is a refusal or a verdict at RUN time — and a
 * failing replay is a legitimate verdict (the case fails).
 */
export async function startCaseReplayRun(
  workflowId: string,
  version: number,
  testCase: TestCaseRecord,
  deps: CaseReplayDeps,
): Promise<{ ok: true; runId: string }> {
  const runId = newRunId(deps.now())
  await deps.enqueue({
    ...makeQueueEntry({
      runId,
      workflowId,
      version,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: { ...testCase.inputs },
      now: deps.now(),
    }),
    replay: true,
    caseReplay: { caseId: testCase.id, version },
  })
  return { ok: true, runId }
}
