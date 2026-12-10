/**
 * The hand-over capture (add-repair-flow task 3.3, design decision 7):
 * "do it myself" — the user performs the failed step once in the automation
 * window, the extension captures EXACTLY ONE action, and
 * - with a captured role + name: builds a DRAFT version whose failed step
 *   targets `role=…[name="…"]` first (never self-applied — the user acted,
 *   not the page), or
 * - without: returns the masked evidence so the panel can pass it into the
 *   repair session as `notes`.
 *
 * MECHANISM (documented choice): the RECORDER's capture controller is
 * reused wholesale — `entrypoints/recorder-capture.ts` already computes the
 * ranked locator candidates, the accessibility context (role, name, nearby
 * text) and the sensitive-field flag exactly the way every recording does.
 * The capture script file is injected into the EXISTING automation tab via
 * `chrome.scripting.executeScript({ files: ['recorder-capture.js'] })` — a
 * dynamic `registerContentScripts` would only arm future navigations, and
 * the waiting run's tab is already loaded; re-implementing the classifier
 * as an `executeScript` func would duplicate the recorder's locator/a11y
 * logic (the thing design decision 7 says to reuse). Exactly one action is
 * taken: the background resolves on the FIRST `recorder-capture` message
 * from that tab, then tells the controller(s) to stop
 * (`recorder-stop-capture`) — the recorder's own stop command, so pending
 * observation windows flush nothing further. The `recorder-observe` pair is
 * NOT armed: the hand-over capture does not need the `dataSent` flag.
 *
 * ASSUMPTION (documented): no recording session is live while a hand-over
 * capture is armed — a repair exists because a run paused, and the
 * recorder's dynamic registrations use the SAME script ids; an overlap
 * would stop the user's recording early. Repair hand-over and recording
 * sessions are mutually exclusive by use, like the pause itself.
 *
 * Cancel/timeout: `cancelHandover` or the fixed 5-minute window disarms the
 * capture (an honest `timeout` answer, the tab's controller stopped).
 */

import { validateWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import type { CapturedAction } from '../recorder/captureTypes'
import { CHANGE_NOTE_MAX_LENGTH } from '@bwa/workflow-schema'

/** How long the capture stays armed (design decision 7's fixed window). */
export const HANDOVER_TIMEOUT_MS = 5 * 60_000

/** Why a hand-over capture ended. `action` carries the captured step when one arrived. */
export type HandoverCaptureResult =
  | { kind: 'action'; action: CapturedAction }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }

export interface HandoverCaptureDeps {
  /** Injectable clock. */
  now?: () => Date
  /** The armed window (default {@link HANDOVER_TIMEOUT_MS}; tests shrink or stretch it). */
  timeoutMs?: number
  /** Injectable timer (tests drive the clock; production uses the globals). */
  armTimer?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
}

/**
 * The one-shot capture state machine: `arm` resolves exactly once — with the
 * first captured action, a `timeout` when the window ends, or `cancelled`
 * when the user backs out. `deliver` feeds recorder frame messages in
 * (`recorder-capture` from the armed tab only — the caller checks the
 * sender); `cancel` disarms.
 */
export function createHandoverCapture(deps: HandoverCaptureDeps = {}) {
  const timeoutMs = deps.timeoutMs ?? HANDOVER_TIMEOUT_MS
  const timer = deps.armTimer ?? {
    setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]),
  }

  let resolveOutcome: ((result: HandoverCaptureResult) => void) | null = null
  let handle: unknown = null

  function disarm(): void {
    if (handle !== null) {
      timer.clearTimeout(handle)
      handle = null
    }
    resolveOutcome = null
  }

  return {
    /** Arms the capture; the promise resolves once with the outcome. */
    arm(): Promise<HandoverCaptureResult> {
      if (resolveOutcome !== null) return Promise.resolve({ kind: 'cancelled' }) // already armed: the new arm is refused honestly
      return new Promise<HandoverCaptureResult>((resolve) => {
        resolveOutcome = resolve
        handle = timer.setTimeout(() => {
          const settle = resolveOutcome
          disarm()
          settle?.({ kind: 'timeout' })
        }, timeoutMs)
      })
    },
    /** True when the message was consumed (armed + a captured action from the tab). */
    deliver(action: CapturedAction): boolean {
      const settle = resolveOutcome
      if (settle === null) return false
      disarm()
      settle({ kind: 'action', action })
      return true
    },
    /** Whether a capture is currently armed. */
    isArmed(): boolean {
      return resolveOutcome !== null
    },
    /** Disarm without an outcome (the caller answers `cancelled`). */
    cancel(): void {
      const settle = resolveOutcome
      disarm()
      settle?.({ kind: 'cancelled' })
    },
  }
}

/** `role=button[name="Export"]` — the canonical quoted form the recorder emits. */
const ROLE_NAME_LOCATOR = /^role=([a-z]+)\[name="([^"]*)"\]$/

/**
 * The captured action's role + name pair: the accessibility context first,
 * else a leading `role=…[name="…"]` candidate (a capture whose classifier
 * could not compute the role may still carry it as the top candidate).
 * Both halves are required (an unnamed role cannot pin one element).
 */
export function roleNameOfAction(action: CapturedAction): { role: string; name: string } | null {
  const role = action.a11y?.role
  const name = action.a11y?.name
  if (role !== undefined && role !== '' && name !== undefined && name !== '') return { role, name }
  for (const candidate of action.locators) {
    const match = ROLE_NAME_LOCATOR.exec(candidate.locator)
    if (match !== null) return { role: match[1] ?? '', name: match[2] ?? '' }
  }
  return null
}

/** Never self-applies (design decision 7: "the user acted, not the page"). */
export const HANDOVER_SELF_APPLY_REFUSAL =
  'the user did this step by hand — a hand-over is always a draft for approval'

export interface BuildHandoverDraftParams {
  /** The currently active document the draft revises. */
  oldDoc: WorkflowDocument
  /** The step whose locators the captured action replaces. */
  stepId: string
  /** The captured action (role + name required — check `roleNameOfAction` first). */
  action: CapturedAction
  /** The next version number (the max-stored+1 pattern; the caller reads the record). */
  nextVersion: number
}

/**
 * The hand-over DRAFT (task 3.3, design decision 7): the active document
 * with ONLY the failed step's `target.locators` replaced — the captured
 * role/name locator first, then the recorder's ranked candidates (without
 * the positional ones: a `pos=` locator pins the viewport coordinates the
 * user just happened to click and is the first thing a layout shift breaks;
 * `css=` candidates stay as the last-resort fallback, matching the
 * recorder's own ranking). Version = `nextVersion`, `changeNote` names the
 * hand repair. Validates through the one validator; the caller imports the
 * result with `{ source: 'repair' }` provenance — NEVER `autoApplied`.
 */
export function buildHandoverDraft(params: BuildHandoverDraftParams): { ok: true; doc: WorkflowDocument } | { ok: false; reason: string } {
  const step = params.oldDoc.steps.find((candidate) => candidate.id === params.stepId)
  if (step === undefined) {
    return { ok: false, reason: `step "${params.stepId}" is not in the document — a hand-over can only repair a step the document declares` }
  }
  const identity = roleNameOfAction(params.action)
  if (identity === null) {
    return { ok: false, reason: 'the captured action has no role and name — it becomes repair notes, not a draft' }
  }
  const target = (step as unknown as { target?: { locators?: unknown } }).target
  if (typeof target !== 'object' || target === null || !Array.isArray(target.locators)) {
    return { ok: false, reason: `step "${params.stepId}" has no locator target to replace` }
  }

  const roleLocator = `role=${identity.role}[name="${identity.name}"]`
  const ranked = params.action.locators
    .map((candidate) => candidate.locator)
    .filter((locator) => !locator.startsWith('pos=') && locator !== roleLocator)
  const locators = [roleLocator, ...ranked]

  const draft: WorkflowDocument = {
    ...params.oldDoc,
    version: params.nextVersion,
    steps: params.oldDoc.steps.map((candidate) =>
      candidate.id === params.stepId
        ? ({ ...candidate, target: { ...(candidate as unknown as { target: object }).target, locators } } as typeof candidate)
        : candidate,
    ),
    changeNote: `Repair by hand: step "${params.stepId}" re-recorded on the page.`.slice(0, CHANGE_NOTE_MAX_LENGTH),
  }
  const validation = validateWorkflow(draft)
  if (!validation.ok) {
    return { ok: false, reason: `the hand-over draft did not validate: ${validation.errors[0]?.message ?? 'unknown error'}` }
  }
  return { ok: true, doc: validation.doc }
}

/**
 * The masked evidence for the no-role/no-name path: the ranked candidates
 * and the nearby text, serialized for the repair prompt's `notes`. The
 * caller MASKS the text through `maskPageText` (the recorder's stored
 * placeholder mapping — the same masking the failure-time snapshot gets)
 * before showing or storing it; a typed value rides as `value:` only when
 * the caller already replaced it with its placeholder.
 */
export function serializeHandoverEvidence(action: CapturedAction, maskedValue: string | null): string {
  const lines: string[] = []
  lines.push(`Captured action: ${action.kind} on ${action.url}`)
  lines.push('Locator candidates (ranked):')
  for (const candidate of action.locators) {
    lines.push(`  - ${candidate.locator} (matches ${candidate.matches})`)
  }
  if (action.a11y?.nearbyText !== undefined && action.a11y.nearbyText.length > 0) {
    lines.push('Nearby text (masked):')
    for (const text of action.a11y.nearbyText) lines.push(`  - ${text}`)
  }
  if (maskedValue !== null) lines.push(`Entered value (masked): ${maskedValue}`)
  return lines.join('\n')
}
