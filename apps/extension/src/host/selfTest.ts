/**
 * The self-test (add-readiness-check task 3.2, design decision 4): a replay
 * of a DRAFT VERSION with the recorded input values, compared step by step
 * with the recording, stored per (workflow, version) as readiness evidence
 * (design decision 5).
 *
 * Where the two sides come from:
 * - RECORDED side (`recordedBaselineFrom`): the recording document itself —
 *   each recorded step carries `capture.url`, the page the user was on when
 *   the action happened. Masked input values are substituted from the
 *   recorded values, so the expected path is the recorded path (a recording
 *   that captured a download or an extract carries its file/value evidence
 *   here too — the comparison below implements those checks; today's
 *   capture produces only navigate/click/type/select/check steps, so those
 *   checks simply have no recorded side yet).
 * - REPLAYED side (`collectSelfTestObservations`): the finished run state —
 *   the per-step log entries (declared checks, task 8.1), the resolved
 *   navigate URLs (the executor opens exactly the interpolated URL), the
 *   run's final vars (extracted values) and the download metadata the hooks
 *   kept for the run. Byte equality is NOT required anywhere: files compare
 *   by type + a 0.5–2× size band (statements regenerate), extracted values
 *   compare by equality.
 *
 * Steps match by ID: the draft mirrors the recording's step ids (recorder/
 * draft.ts), so each recorded step pairs with the doc step the replay
 * executed. Steps the replay never executed fail their `expects` check —
 * the honest verdict for structural drift.
 *
 * The run itself is an ORDINARY on-demand run through the real queue and
 * interpreter (the replay host's decision-8 shape), additively marked
 * `selfTest: { version }` — the same module-augmentation pattern as the
 * replay marker. The runner reads the marker at terminal time
 * (`recordSelfTestOutcome`) and stores the report; the marker rides the
 * state through the machine's spreads and is never a wire field
 * (`lib/backend.ts` maps the outbox explicitly).
 */

import { interpolate, resolveInputs, type RecordingDocument, type RecordingStep, type WorkflowDocument, type WorkflowStep } from '@bwa/workflow-schema'
import type { CheckResult, RunState, StepLogEntry } from '@bwa/interpreter'
import type { MappingEntries, MappingValue, RecordingReader } from './replay'
import { makeQueueEntry } from './queue'
import { newRunId } from './ids'
import {
  loadWorkflowRecord,
  setSelfTestResult,
  type SelfTestCheck,
  type SelfTestReport,
  type SelfTestStepReport,
  type StoredAttachmentRef,
} from '../lib/stores'

/* ------------------------------------------------------------------ */
/* Additive markers (the queue/runner recognize a self-test entry/run) */
/* ------------------------------------------------------------------ */

/**
 * Additive `selfTest` marker on the queue entry and the persisted run
 * state: which version the self-test replays, so the terminal hook stores
 * the report under the right (workflow, version) pair. Rides the machine's
 * state spreads like `replay`/`resumedOnce`; never a wire field.
 */
declare module '@bwa/interpreter' {
  interface RunState {
    selfTest?: { version: number }
  }
}

declare module '../lib/stores' {
  interface QueueEntry {
    selfTest?: { version: number }
  }
}

/* ------------------------------------------------------------------ */
/* The recorded side (the baseline)                                    */
/* ------------------------------------------------------------------ */

/** One recorded step's evidence the comparison needs (design decision 4). */
export interface SelfTestStepBaseline {
  stepId: string
  stepLabel: string
  /** The recorded page URL (`capture.url`), placeholders resolved to the recorded values. */
  expectedUrl?: string
  /** The recorded download: the file's MIME type and size (when captured). */
  file?: { mime: string; sizeBytes: number }
  /** The recorded extracted values (extract `set` name → recorded value). */
  extracted?: Record<string, string>
}

/** A short, plain step label for the report: the action plus its target name. */
export function recordedStepLabel(step: RecordingStep): string {
  const name = step.capture.a11y?.name
  const named = name !== undefined && name !== '' ? ` "${name}"` : ''
  switch (step.type) {
    case 'navigate':
      return 'open the page'
    case 'click':
      return `click${named}`
    case 'type':
      return `type${named}`
    case 'select':
      return `select${named}`
    case 'check':
      return `tick${named}`
    case 'download':
      return `download${named}`
    case 'extract':
      return `read${named}`
    default:
      return `${step.type}${named}`
  }
}

/** Placeholder tokens in a string, resolved where the recorded value is known. */
function substituteValues(raw: string, recordedValues: Record<string, string>): string {
  if (!raw.includes('{{')) return raw
  try {
    return interpolate(raw, recordedValues)
  } catch {
    return raw // an unresolvable token compares literally; the check reports the mismatch
  }
}

/**
 * The recorded baseline for one recording (task 3.2): one entry per
 * recorded step, in capture order, with the recorded input values
 * substituted into the captured page URLs. The click on the next result page is
 * left out: in the workflow it is part of the repeat, not a step with a log entry.
 */
export function recordedBaselineFrom(recording: Pick<RecordingDocument, 'steps'>, recordedValues: Record<string, string>): SelfTestStepBaseline[] {
  return recording.steps.filter((step) => step.capture.pages === undefined).map((step) => {
    const baseline: SelfTestStepBaseline = {
      stepId: step.id,
      stepLabel: recordedStepLabel(step),
      expectedUrl: substituteValues(step.capture.url, recordedValues),
    }
    return baseline
  })
}

/**
 * The recorded input values for one draft version (design decision 6): the
 * device-only mapping store's captured value per declared input, else the
 * input's stored default (the draft converter wrote the captured value
 * there). Names with neither resolve through `resolveInputs`' time-relative
 * defaults or refuse the run upstream — never a run with a broken value.
 */
export function recordedInputValues(doc: WorkflowDocument, mapping: MappingEntries): Record<string, string> {
  const values: Record<string, string> = {}
  for (const [name, input] of Object.entries(doc.inputs)) {
    const captured: MappingValue | undefined = mapping[name]
    if (captured !== undefined) values[name] = captured.value
    else if (input.default !== undefined) values[name] = String(input.default)
  }
  return values
}

/* ------------------------------------------------------------------ */
/* The replayed side (the observations)                                */
/* ------------------------------------------------------------------ */

/** What the replay actually did for one step, as far as the run reports it. */
export interface SelfTestObservation {
  /** The page the step executed on (resolved navigate URL; see below). */
  url?: string
  /** True when a click ran since that page was opened: it may have led elsewhere, so `url` is only a lower bound. */
  clickedSince?: boolean
  /** True when the step never ran because a condition that did run went past it on every item tested. */
  passedOver?: boolean
  /** The step stands on a path of a condition that the run did not take. */
  pathNotTaken?: { condition: string; side: 'then' | 'else' }
  /** The step's run-log entry (declared checks + status). */
  log?: StepLogEntry
  /** The downloaded file's metadata, when the hooks kept it for the run. */
  file?: { filename?: string; mime?: string; sizeBytes?: number }
  /** The extracted value this step set, when it is an extract step. */
  extracted?: Record<string, string>
}

/** stepId → observation. */
export type SelfTestObservations = Record<string, SelfTestObservation | undefined>

/** A resolved navigate step (its URL interpolated with the run's values), or null when unresolvable. */
function resolvedNavigateUrl(step: WorkflowStep, values: Record<string, string>): string | null {
  // A `tab` step with an address loads it in its tab, like a navigate (add-condition-paths-tabs-and-google-files 4.6).
  const address = step.type === 'navigate' ? step.url : step.type === 'tab' ? step.url : undefined
  if (address === undefined) return null
  try {
    return interpolate(address, values)
  } catch {
    return null
  }
}

/**
 * The steps a condition can go past: those between it and the farther of its two ways, and every step of a
 * path block (add-condition-paths-tabs-and-google-files 3.8). A path step the run did not reach is said to
 * be on a path that was not taken, so the test names it as untested.
 */
function stepsAfterConditions(doc: WorkflowDocument, ran: ReadonlyMap<string, unknown>): Map<string, { condition: string; side: 'then' | 'else' } | true> {
  const passable = new Map<string, { condition: string; side: 'then' | 'else' } | true>()
  doc.steps.forEach((step, at) => {
    if (step.type !== 'branch' || !ran.has(step.id)) return
    if (step.paths !== undefined) {
      for (const id of step.paths.then) passable.set(id, { condition: step.id, side: 'then' })
      for (const id of step.paths.else ?? []) passable.set(id, { condition: step.id, side: 'else' })
      return
    }
    const ends = [step.thenStep, step.elseStep].map((id) => doc.steps.findIndex((candidate) => candidate.id === id))
    for (const skipped of doc.steps.slice(at + 1, Math.max(...ends))) passable.set(skipped.id, true)
  })
  return passable
}

/**
 * The replayed-side evidence from a finished run (task 3.2). Page URLs:
 * the run log (task 8.1) records no URLs, so the observation uses what the
 * executor deterministically opened — each navigate's resolved URL — and
 * carries it forward to the steps executed on that page. Recordings are
 * linear (capture produces navigate/click/type/select/check only), so
 * "the page of the last navigation" IS the page each following step ran on
 * unless the click navigated — and the recorder inserts a navigate stand-in
 * whenever the page changed, which the next iteration then resolves.
 * `files` are the download metadata the hooks kept for this run (read
 * BEFORE the terminal record consumes them).
 */
export function collectSelfTestObservations(doc: WorkflowDocument, run: Pick<RunState, 'resolvedInputs' | 'vars' | 'log'>, files: readonly StoredAttachmentRef[] = []): SelfTestObservations {
  const values = { ...run.resolvedInputs, ...run.vars }
  const logByStep = new Map<string, StepLogEntry>()
  for (const entry of run.log) logByStep.set(entry.stepId, entry)
  const fileByStep = new Map<string, StoredAttachmentRef>()
  for (const ref of files) fileByStep.set(ref.stepId, ref)

  const passable = stepsAfterConditions(doc, logByStep)
  const observations: SelfTestObservations = {}
  // Each tab keeps its own page: a step runs on the page of the tab the run is in.
  const urlOfTab = new Map<string, string>()
  let activeTab = 'main'
  // A click leads to a page that is unknown here, in the tab it was made in only.
  const clickedInTab = new Set<string>()
  let lastUrl: string | null = null
  let clickedSince = false
  for (const step of doc.steps) {
    const resolved = resolvedNavigateUrl(step, values)
    if (step.type === 'tab') {
      clickedSince = clickedInTab.has(step.name)
      activeTab = step.name
    }
    if (resolved !== null) {
      urlOfTab.set(activeTab, resolved)
      clickedSince = false
      clickedInTab.delete(activeTab)
    }
    lastUrl = urlOfTab.get(activeTab) ?? null
    const observation: SelfTestObservation = {}
    if (lastUrl !== null) observation.url = lastUrl
    if (clickedSince) observation.clickedSince = true
    if (step.type === 'click') {
      clickedSince = true
      clickedInTab.add(activeTab)
    }
    const entry = logByStep.get(step.id)
    if (entry !== undefined) observation.log = entry
    else if (passable.has(step.id)) {
      observation.passedOver = true
      const path = passable.get(step.id)
      if (path !== undefined && path !== true) observation.pathNotTaken = path
    }
    const file = fileByStep.get(step.id)
    if (file !== undefined) observation.file = { filename: file.filename, mime: file.mime, sizeBytes: file.sizeBytes }
    if (step.type === 'extract') {
      const name = step.set ?? step.id
      const value = run.vars[name]
      if (value !== undefined) observation.extracted = { [name]: value }
    }
    observations[step.id] = observation
  }
  return observations
}

/* ------------------------------------------------------------------ */
/* The comparison (design decision 4)                                  */
/* ------------------------------------------------------------------ */

export interface SelfTestEvaluation {
  baseline: SelfTestStepBaseline[]
  observations: SelfTestObservations
  /** The replay run's terminal status and failure message. */
  runStatus: RunState['status']
  runFailure?: string
  /** When the self-test ran (ISO) — injected for determinism. */
  ranAt: string
  /** The workflow version the replay ran. */
  version: number
}

function describeCheckFailure(check: CheckResult | undefined, entry: StepLogEntry, runFailure: string | undefined): string {
  if (check !== undefined) {
    const expected = check.expected !== undefined ? ` (expected ${JSON.stringify(check.expected)})` : ''
    return `the declared check "${check.check}" failed${expected}`
  }
  // The step itself could not be done: the run's own message says why.
  if (entry.status === 'failed' && runFailure !== undefined) return runFailure
  return entry.status === 'failed' ? 'the step failed' : `the step ended ${entry.status}`
}

/**
 * The per-step comparison (task 3.2, design decision 4). For each recorded
 * step: the page on the same HOST with the same PATH (`page`), every
 * declared expect passed (`expects`), a file of the recorded MIME type
 * (`file-type`) and within 0.5–2× of the recorded size (`file-size`), and
 * equal extracted values (`extracted`). A check this build cannot observe
 * is reported `skipped` with the honest why — visible, and not a pass.
 * The report names the FIRST mismatching step and check.
 */
export function evaluateSelfTest(params: SelfTestEvaluation): SelfTestReport {
  const steps: SelfTestStepReport[] = []
  const untested = new Map<string, { condition: string; side: 'then' | 'else' }>()
  let firstFailure: SelfTestReport['firstFailure']

  for (const step of params.baseline) {
    const observation = params.observations[step.stepId]
    const checks: SelfTestCheck[] = []

    // A test run does only a few items. When none of them matches the condition,
    // the steps after it have nothing to run on: said, and not a failure.
    if (observation?.passedOver === true) {
      if (observation.pathNotTaken !== undefined) {
        const key = `${observation.pathNotTaken.condition}:${observation.pathNotTaken.side}`
        if (!untested.has(key)) untested.set(key, observation.pathNotTaken)
        checks.push({ check: 'expects', status: 'skipped', detail: `this step is on the path “${observation.pathNotTaken.side === 'then' ? 'If yes' : 'Otherwise'}”, which the test run did not take, so it was not tested` })
      } else {
        checks.push({ check: 'expects', status: 'skipped', detail: 'none of the items in this test run matched the condition before this step' })
      }
      steps.push({ stepId: step.stepId, stepLabel: step.stepLabel, checks })
      continue
    }

    // (a) Same host, same path.
    if (step.expectedUrl === undefined) {
      checks.push({ check: 'page', status: 'skipped', detail: 'the recording captured no page URL for this step' })
    } else if (observation?.url === undefined) {
      checks.push({ check: 'page', status: 'skipped', detail: 'the replay resolved no page URL for this step' })
    } else {
      const expected = safeUrl(step.expectedUrl)
      const actual = safeUrl(observation.url)
      if (expected === null || actual === null) {
        checks.push({ check: 'page', status: 'skipped', detail: 'a page URL could not be parsed to compare host and path' })
      } else if (observation.clickedSince === true && (expected.host !== actual.host || expected.path !== actual.path)) {
        // The run log keeps no addresses, so a page a CLICK led to is
        // unknown here; the click's own expected result vouches for it.
        checks.push({ check: 'page', status: 'skipped', detail: 'an earlier click may have led to this page; the replay does not report where it landed' })
      } else if (expected.host !== actual.host) {
        checks.push({
          check: 'page',
          status: 'fail',
          detail: `the replay reached host "${actual.host}" where the recording was on "${expected.host}"`,
        })
      } else if (expected.path !== actual.path) {
        checks.push({
          check: 'page',
          status: 'fail',
          detail: `the replay's path "${actual.path}" differs from the recorded path "${expected.path}" (with the recorded input values substituted)`,
        })
      } else {
        checks.push({ check: 'page', status: 'pass', detail: `same host and path (${expected.host}${expected.path})` })
      }
    }

    // (b) Every declared expect passed.
    if (observation?.log === undefined) {
      checks.push({ check: 'expects', status: 'fail', detail: 'the replay did not execute this step' })
    } else {
      const failed = observation.log.checkResults?.find((result) => !result.passed)
      if (observation.log.status === 'failed' || failed !== undefined) {
        checks.push({ check: 'expects', status: 'fail', detail: describeCheckFailure(failed, observation.log, params.runFailure) })
      } else {
        const declared = observation.log.checkResults?.length ?? 0
        checks.push({
          check: 'expects',
          status: 'pass',
          detail: declared === 0 ? 'the step ran with no declared checks' : `all ${declared} declared check${declared === 1 ? '' : 's'} passed`,
        })
      }
    }

    // (c) + size band: a downloaded file of the recorded type and 0.5–2× size.
    if (step.file !== undefined) {
      const observedFile = observation?.file
      if (observedFile === undefined) {
        checks.push({ check: 'file-type', status: 'fail', detail: 'the replay downloaded no file for this step where the recording downloaded one' })
      } else if (observedFile.mime === undefined || observedFile.mime.toLowerCase() !== step.file.mime.toLowerCase()) {
        checks.push({
          check: 'file-type',
          status: 'fail',
          detail: `the replay downloaded type ${observedFile.mime ?? '(unknown)'} where the recording downloaded ${step.file.mime}`,
        })
      } else {
        checks.push({ check: 'file-type', status: 'pass', detail: `both downloads are ${step.file.mime}` })
      }
      const observedBytes = observedFile?.sizeBytes
      if (observedFile !== undefined && observedBytes !== undefined) {
        const low = step.file.sizeBytes * 0.5
        const high = step.file.sizeBytes * 2
        if (observedBytes < low || observedBytes > high) {
          checks.push({
            check: 'file-size',
            status: 'fail',
            detail: `the replay downloaded ${observedBytes} bytes, outside the 0.5–2× band of the recorded ${step.file.sizeBytes}`,
          })
        } else {
          checks.push({ check: 'file-size', status: 'pass', detail: `${observedBytes} bytes is within the 0.5–2× band of the recorded ${step.file.sizeBytes}` })
        }
      }
    }

    // (d) Extracted values equal the recorded ones.
    for (const [name, recorded] of Object.entries(step.extracted ?? {})) {
      const actual = observation?.extracted?.[name]
      if (actual === undefined) {
        checks.push({ check: 'extracted', status: 'fail', detail: `the replay produced no value for "${name}" where the recording extracted ${JSON.stringify(recorded)}` })
      } else if (actual !== recorded) {
        checks.push({
          check: 'extracted',
          status: 'fail',
          detail: `"${name}" is ${JSON.stringify(actual)} where the recording extracted ${JSON.stringify(recorded)}`,
        })
      } else {
        checks.push({ check: 'extracted', status: 'pass', detail: `"${name}" matches the recorded value` })
      }
    }

    steps.push({ stepId: step.stepId, stepLabel: step.stepLabel, checks })

    if (firstFailure === undefined) {
      const failed = checks.find((check) => check.status === 'fail')
      if (failed !== undefined) {
        firstFailure = { stepId: step.stepId, stepLabel: step.stepLabel, check: failed.check, detail: failed.detail }
      }
    }
  }

  const stepFailure = firstFailure !== undefined
  const runFailure = params.runStatus !== 'succeeded'
  return {
    ranAt: params.ranAt,
    version: params.version,
    // Belt and braces: even a step-clean replay is a failed self-test when
    // the run itself did not succeed (stopped, skipped, refused).
    passed: !stepFailure && !runFailure,
    runStatus: params.runStatus,
    ...(params.runFailure !== undefined ? { runFailure: params.runFailure } : {}),
    ...(firstFailure !== undefined ? { firstFailure } : {}),
    ...(untested.size > 0 ? { untestedPaths: untestedPathNames([...untested.values()]) } : {}),
    steps,
  }
}

/** "Otherwise", or "Otherwise of condition 2" when the workflow has several. */
function untestedPathNames(paths: ReadonlyArray<{ condition: string; side: 'then' | 'else' }>): string[] {
  const conditions = [...new Set(paths.map((path) => path.condition))]
  return paths.map((path) => `${path.side === 'then' ? 'If yes' : 'Otherwise'}${conditions.length > 1 ? ` of condition ${conditions.indexOf(path.condition) + 1}` : ''}`)
}

/** host + path of a URL, or null when it does not parse. */
function safeUrl(raw: string): { host: string; path: string } | null {
  try {
    const url = new URL(raw)
    return { host: url.hostname.toLowerCase(), path: url.pathname }
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* The entry point + the terminal hook                                 */
/* ------------------------------------------------------------------ */

/** The seams `startSelfTestRun` acts through (the replay starter's shape). */
export interface SelfTestDeps {
  /** The recording store reader — the comparison needs the recording. */
  recordings: RecordingReader
  /** The device-only placeholder→value mapping store's record (design 6). */
  mappingEntries(workflowId: string): Promise<MappingEntries>
  /** The runner host's `enqueue`: persist the entry, then try to start it. */
  enqueue(entry: import('../lib/stores').QueueEntry): Promise<void>
  /** Injected clock — ids/timestamps come from it; month defaults resolve against it. */
  now(): Date
}

export type SelfTestStartResult = { ok: true; runId: string } | { ok: false; error: string }

/**
 * Starts the self-test of one draft version (task 3.2): an ordinary
 * on-demand run of THAT version (pinned — it may not be the active one)
 * with the recorded input values, additively marked `selfTest`. Refused
 * honestly when the version or its recording is missing (the comparison is
 * the recording) or the recorded values cannot resolve.
 */
export async function startSelfTestRun(workflowId: string, version: number, deps: SelfTestDeps): Promise<SelfTestStartResult> {
  const record = await loadWorkflowRecord(workflowId)
  const doc = record?.versions[version]?.doc
  if (doc === undefined) {
    return { ok: false, error: `Workflow "${workflowId}" has no version ${version} to self-test.` }
  }
  const recording = await deps.recordings.load(workflowId)
  if (recording === undefined) {
    return {
      ok: false,
      error: `No recording exists for workflow "${workflowId}" — the self-test compares the replay with a recording, so there is nothing to compare against.`,
    }
  }

  const mapping = await deps.mappingEntries(workflowId)
  const overrides = recordedInputValues(doc, mapping)
  const resolved = resolveInputs(doc, overrides, deps.now())
  if (!resolved.ok) return { ok: false, error: resolved.error.message }

  // The replay must run every recorded step with the recorded values: a
  // declared input that still resolves to nothing would half-run the flow.
  for (const step of recording.steps) {
    for (const value of placeholderValuesInStep(step)) {
      if (resolved.values[value] === undefined) {
        return {
          ok: false,
          error: `Placeholder {{${value}}} (step "${step.id}") resolves to no recorded value; the self-test is refused instead of replaying with a broken value.`,
        }
      }
    }
  }

  const runId = newRunId(deps.now())
  await deps.enqueue({
    ...makeQueueEntry({
      runId,
      workflowId,
      version,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: resolved.values,
      now: deps.now(),
    }),
    selfTest: { version },
  })
  return { ok: true, runId }
}

/** Placeholder names a recording step uses on its template surfaces. */
function placeholderValuesInStep(step: RecordingStep): string[] {
  const surfaces: Array<string | undefined> = []
  if (step.type === 'navigate') surfaces.push(step.url)
  if (step.type === 'type' || step.type === 'select' || step.type === 'check') surfaces.push(step.value)
  const expect = 'expect' in step ? step.expect : undefined
  if (expect !== undefined) {
    surfaces.push(expect.textVisible, expect.fieldEquals, expect.elementPresent)
  }
  const names: string[] = []
  for (const surface of surfaces) {
    if (surface === undefined) continue
    for (const match of surface.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
      const name = match[1]
      if (name !== undefined && !names.includes(name)) names.push(name)
    }
  }
  return names
}

/**
 * The terminal hook the runner calls for a `selfTest`-marked run (task
 * 3.2): compare and store the report under (workflow, version). `files`
 * are the run's kept attachment refs — read BEFORE the outcome record
 * consumes them. Evidence problems are logged, never allowed to break the
 * run's finalization.
 */
export async function recordSelfTestOutcome(
  state: RunState,
  doc: WorkflowDocument,
  deps: { recordings: RecordingReader | undefined; mappingEntries: ((workflowId: string) => Promise<MappingEntries>) | undefined; now: Date },
  files: readonly StoredAttachmentRef[] = [],
): Promise<void> {
  const marker = state.selfTest
  if (marker === undefined) return
  try {
    if (deps.recordings === undefined || deps.mappingEntries === undefined) {
      console.error(`[bwa] run ${state.runId} is a self-test but the recording/mapping seams are absent; no report is stored.`)
      return
    }
    const recording = await deps.recordings.load(state.workflowId)
    if (recording === undefined) {
      console.error(`[bwa] self-test run ${state.runId} has no recording for workflow "${state.workflowId}"; no report is stored.`)
      return
    }
    const recordedValues = recordedInputValues(doc, await deps.mappingEntries(state.workflowId))
    const baseline = recordedBaselineFrom(recording, recordedValues)
    const observations = collectSelfTestObservations(doc, state, files)
    const report = evaluateSelfTest({
      baseline,
      observations,
      runStatus: state.status,
      ...(state.failure?.message !== undefined ? { runFailure: state.failure.message } : {}),
      ranAt: deps.now.toISOString(),
      version: marker.version,
    })
    await setSelfTestResult(state.workflowId, marker.version, report)
  } catch (error) {
    console.error(`[bwa] storing the self-test result for run ${state.runId} failed`, error)
  }
}
