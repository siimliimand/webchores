/**
 * Pure approval-flow logic (task 4.3): what the approval screen shows (built
 * entirely from the workflow document via `renderWorkflow`), what the approve
 * click must request (`computeApprovalRequest`, design.md decision 8), and
 * the state machine from "asking" through the permission prompt to
 * `approve-version` + `schedule-version` — or the declined path, where the
 * version stays unscheduled.
 *
 * The ApprovalScreen component drives this reducer from its click handler;
 * keeping every transition pure makes the "declined → stays unscheduled"
 * requirement testable without a browser. No react, no messaging, no
 * `chrome.*`.
 */

import { EMPTY_MEMORY, memoryContinuationLines, type MemorySnapshot } from './memory-logic'
import { effectiveCatchUp, renderWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import { computeApprovalRequest } from '../../lib/approval'
import type { ApprovalResultReply, OperationResult, ScheduleOwnerReply } from '../../lib/protocol'
import type { VersionGateCaseStatus } from '../../host/versionGate'
import { onboardingCopy } from '../../onboarding/copy'
import { signInExpectationLines } from '../../onboarding/expectations'

/** Surfaced inline whenever the permission request is declined or cancelled. */
export const DECLINE_NOTICE = 'Access declined — the version stays unscheduled.'

/**
 * The schedule-move warning (task 5.2, design decision 8 of
 * harden-run-correctness): shown only for a FOREIGN owner with a known
 * name. No answer (`null`), this device's own schedule, an unnamed device,
 * and an unreachable backend (an `ownedHere` reply carrying `error`) all
 * keep the screen silent. Approving on this device moves the schedule here
 * and disables the other device's at its next contact — the user must see
 * that BEFORE the approve click.
 */
export function ownerWarningLine(reply: ScheduleOwnerReply | null): string | null {
  if (reply === null || reply.ownedHere || !reply.deviceName) return null
  return `This workflow is scheduled on ${reply.deviceName}; approving moves it here`
}

/* ------------------------------------------------------------------ */
/* The Schedule section's plain words (task 2.4, design decisions 6/7)  */
/* ------------------------------------------------------------------ */

/**
 * The effective catch-up policy in plain words (design decision 6 of
 * add-offline-aware-scheduling): `each` — every missed occurrence inside its
 * late-run window fetches again, each with its own due-time inputs — vs
 * `latest` — only the newest one is worth running, since older ones would
 * produce the same (or an outdated) result. Derived by default via
 * `effectiveCatchUp` (a time-relative input default such as
 * `previous_month` makes it `each`); an explicit `trigger.catchUp` wins.
 * Kept simple and honest: no period wording, the sentence reads the same
 * for daily and monthly schedules.
 */
export function catchUpPhrase(doc: WorkflowDocument): string {
  if (doc.trigger === undefined) return ''
  return effectiveCatchUp(doc) === 'each'
    ? 'If your computer was off, each missed run is fetched.'
    : 'If your computer was off, it runs once when you return.'
}

/**
 * The late-run window in plain words (design decision 7): the DECLARED
 * `lateRunDays`/`lateRunHours` when the document declares one, otherwise the
 * contractual default — the gap to the next occurrence, capped at 7 days
 * (the same wording shape `renderWorkflow` uses for its schedule sentence).
 */
export function lateWindowPhrase(doc: WorkflowDocument): string {
  const trigger = doc.trigger
  if (trigger === undefined) return ''
  if (trigger.lateRunHours !== undefined) return `A missed run may still start up to ${trigger.lateRunHours} hours late.`
  if (trigger.lateRunDays !== undefined) return `A missed run may still start up to ${trigger.lateRunDays} days late.`
  return 'A missed run may still start until the next run is due (at most 7 days late).'
}

/* ------------------------------------------------------------------ */
/* Approval screen content (task 4.3)                                  */
/* ------------------------------------------------------------------ */

/**
 * The single-session note (task 2.3 of add-onboarding, design decision 4):
 * the early check opens the site once before a run, and on sites that keep
 * ONE signed-in session at a time that probe can end the user's own
 * session elsewhere — `"earlyCheck": false` in the trigger turns the check
 * off (the note names the switch itself: "next to the switch" is the text,
 * rendered beside it in the Schedule section). The wording moved to
 * onboarding/copy.ts `singleSessionNote` (it models the former inline
 * string here and keeps its three facts); shown ONCE per workflow id —
 * `noteShown` is the stored marker (onboarding/state.ts).
 */
export function singleSessionNoteLine(doc: WorkflowDocument, noteShown: boolean): string | null {
  const trigger = doc.trigger
  if (trigger === undefined || trigger.earlyCheck === false || noteShown) return null
  return onboardingCopy.singleSessionNote
}

export interface ApprovalView {
  name: string
  /** From renderWorkflow: name + sites + schedule sentence. */
  summary: string
  /** One plain-language sentence per step, in document order. */
  steps: string[]
  /** What a run does when it finds nothing or several things, in plain words. */
  standingLines: string[]
  /** The sites the workflow may visit. */
  sites: string[]
  /** "This will request access to a.example, b.example." */
  accessLine: string
  /** "It will also ask for permission to manage downloads." — when applicable. */
  downloadsLine: string | null
  /**
   * add-email-file-attachments (task 3.4, workflow-schema requirement): the
   * summary-level line shown when the workflow attaches a file — the data
   * leaves the device, so the approval screen must say it passes through
   * the server to the user's email. null when no output attaches a file
   * (the per-step renderer sentence from the schema package still appears
   * in `steps` for the attaching workflow).
   */
  attachmentLine: string | null
  /**
   * add-watch-workflows (task 3.3): the summary-level line shown when the
   * workflow's email output declares `includeChanges` — the changed lines
   * the watch finds pass through the server on their way to the user's
   * email. null otherwise (the count-only default keeps item text on the
   * device; the per-step renderer sentence still appears in `steps`).
   */
  changeLinesLine: string | null
  /**
   * The Schedule section's plain words (task 2.4): the effective catch-up
   * policy + the late-run window. Empty for trigger-less docs — the section
   * is omitted when there is no schedule to describe.
   */
  scheduleLines: string[]
  /**
   * add-workflow-memory (task 5.1): what the workflow remembers and
   * collects, in plain words (the schema renderer's sentences), then where
   * THIS version continues: the stored value and rows, or the default and
   * an empty collection. Empty for a workflow without memory — the section
   * is omitted.
   */
  memoryLines: string[]
}

/**
 * The match pattern's domain part: `http://*.domain/*`, `https://*.domain/*`
 * or the legacy `*://*.domain/*` → `domain`; anything else passes through
 * unchanged. (computeApprovalRequest emits one http + one https pattern per
 * domain — see lib/approval.ts for why the `*://` scheme is gone.)
 */
function stripMatchPattern(pattern: string): string {
  const match = /^(?:https?|\*):\/\/\*\.(.+?)\/\*$/.exec(pattern)
  return match === null ? pattern : (match[1] ?? pattern)
}

const NOTHING_FOUND_LINES = {
  ask: 'If I find nothing, I stop and ask you.',
  stop: 'If I find nothing, I stop and the run counts as failed.',
  succeed_empty: 'If I find nothing, that counts as done.',
} as const
const SEVERAL_LINES = {
  ask: 'If several things match, I stop and ask you.',
  stop: 'If several things match, I stop and the run counts as failed.',
} as const

export function standingLines(doc: Pick<WorkflowDocument, 'cases'>): string[] {
  const { nothingFound, several } = doc.cases ?? {}
  return [...(nothingFound === undefined ? [] : [NOTHING_FOUND_LINES[nothingFound]]), ...(several === undefined ? [] : [SEVERAL_LINES[several]])]
}

/**
 * Builds the approval view. add-onboarding (task 2.3): `opts
 * .singleSessionNoteShown` is the stored once-per-workflow marker
 * (onboarding/state.ts) — `false` (the default, every pre-existing
 * caller) keeps the FIRST approval view showing the single-session note.
 */
export function buildApprovalView(
  doc: WorkflowDocument,
  opts: { singleSessionNoteShown?: boolean; memory?: MemorySnapshot } = {},
): ApprovalView {
  const rendered = renderWorkflow(doc)
  const request = computeApprovalRequest(doc)
  // One pattern per scheme per domain → dedupe back to one list entry per
  // domain, in declaration order (Set keeps the first occurrence).
  const domains = [...new Set(request.origins.map(stripMatchPattern))]
  const noteLine = singleSessionNoteLine(doc, opts.singleSessionNoteShown ?? false)
  return {
    name: doc.name,
    summary: rendered.summary,
    steps: rendered.steps,
    standingLines: standingLines(doc),
    sites: rendered.sites,
    accessLine: `This will request access to ${domains.join(', ')}.`,
    downloadsLine: request.optionalPermissions.includes('downloads')
      ? 'It will also ask for permission to manage downloads.'
      : null,
    // add-email-file-attachments (task 3.4): next to the access/downloads
    // lines, iff any email output attaches a file. The per-step sentence
    // ("Email you the file from step … — the file passes through our
    // server…") comes from renderWorkflow's steps above automatically.
    attachmentLine: doc.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.attach !== undefined)
      ? 'The file this workflow downloads passes through our server to your email address.'
      : null,
    // add-watch-workflows (task 3.3): next to the attachment line, iff the
    // email output declares includeChanges — the changed lines leave the
    // device like the file does. Without it the notice carries the count
    // only and no item text leaves the device (the default).
    changeLinesLine: doc.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.includeChanges === true)
      ? 'The changed items this workflow finds pass through our server on their way to your email address.'
      : null,
    memoryLines: rendered.memory.length === 0 ? [] : [...rendered.memory, ...memoryContinuationLines(doc, opts.memory ?? EMPTY_MEMORY)],
    scheduleLines:
      doc.trigger === undefined
        ? []
        : [
            catchUpPhrase(doc),
            lateWindowPhrase(doc),
            // add-onboarding (task 2.2): the sign-in expectation for the
            // trigger's frequency, with the bank line always appended.
            ...signInExpectationLines(doc),
            // add-onboarding (task 2.3): the early-check note, once per workflow.
            ...(noteLine !== null ? [noteLine] : []),
          ],
  }
}

/* ------------------------------------------------------------------ */
/* The permission request the approve click makes                      */
/* ------------------------------------------------------------------ */

export interface PermissionRequestPlan {
  /** False when the version needs nothing (skip the prompt entirely). */
  needsRequest: boolean
  origins: string[]
  permissions: string[]
}

export function planPermissionRequest(doc: WorkflowDocument): PermissionRequestPlan {
  const request = computeApprovalRequest(doc)
  return {
    needsRequest: request.origins.length > 0 || request.optionalPermissions.length > 0,
    origins: request.origins,
    permissions: request.optionalPermissions,
  }
}

export type PermissionOutcome = 'granted' | 'declined'

/**
 * The browser's answer counts as granted ONLY on an explicit resolved `true`
 * with no error. A resolved `false` (user declined) and a rejection (the
 * prompt was cancelled or the call failed) both read as declined — the safe
 * direction, since a wrong "granted" would schedule without access.
 */
export function interpretPermissionResult(granted: boolean | undefined, threw: boolean): PermissionOutcome {
  return !threw && granted === true ? 'granted' : 'declined'
}

/* ------------------------------------------------------------------ */
/* The flow state machine (declined → stays unscheduled)               */
/* ------------------------------------------------------------------ */

export type ApprovalPhase =
  /** Showing the ask; buttons active. */
  | 'pending'
  /** Permission prompt up, or a decline being recorded — buttons disabled. */
  | 'busy'
  /** Approval recorded; the schedule request is in flight. */
  | 'recording'
  /** Approved AND scheduled — the happy end. */
  | 'scheduled'
  /** Approved, but scheduling did not confirm; retry from the list. */
  | 'approved-unscheduled'
  /** Declined (permission prompt or button) — never scheduled. */
  | 'declined-unscheduled'
  /** The background did not answer or failed — stays unscheduled. */
  | 'failed'

export interface ApprovalFlowState {
  phase: ApprovalPhase
  /** True only once `schedule-version` confirmed the schedule. */
  scheduled: boolean
  /** Inline notice for the screen; null while nothing to say. */
  notice: string | null
}

export function initialApprovalFlowState(): ApprovalFlowState {
  return { phase: 'pending', scheduled: false, notice: null }
}

/** Click on Approve: disable the buttons before the prompt opens. */
export function startApproval(state: ApprovalFlowState): ApprovalFlowState {
  return state.phase === 'pending' ? { ...state, phase: 'busy', notice: null } : state
}

/** Click on Decline: disable the buttons while the decline is recorded. */
export function startDecline(state: ApprovalFlowState): ApprovalFlowState {
  return state.phase === 'pending' ? { ...state, phase: 'busy', notice: null } : state
}

export function onPermissionResolved(state: ApprovalFlowState, outcome: PermissionOutcome): ApprovalFlowState {
  if (outcome === 'granted') {
    return { ...state, phase: 'recording', notice: null }
  }
  // DECLINED → the version stays unscheduled (delta scenario: "the version
  // is not scheduled if it is declined"). No approval record, no schedule.
  return { ...state, phase: 'declined-unscheduled', scheduled: false, notice: DECLINE_NOTICE }
}

/** Reply to `approve-version`. `null` = the background never answered. */
export function onApprovalReply(state: ApprovalFlowState, reply: ApprovalResultReply | null): ApprovalFlowState {
  if (reply === null) {
    return {
      ...state,
      phase: 'failed',
      scheduled: false,
      notice: 'The background did not answer the approval — the version stays unscheduled.',
    }
  }
  if (reply.outcome === 'declined') {
    return { ...state, phase: 'declined-unscheduled', scheduled: false, notice: DECLINE_NOTICE }
  }
  if (!reply.ok) {
    return {
      ...state,
      phase: 'failed',
      scheduled: false,
      notice: reply.error ?? 'Recording the approval failed — the version stays unscheduled.',
    }
  }
  return { ...state, phase: 'recording', notice: null } // approval stored; scheduling next
}

/** Reply to `decline-version` (explicit button or declined permission). */
export function onDeclineReply(state: ApprovalFlowState, reply: ApprovalResultReply | null): ApprovalFlowState {
  if (reply === null) {
    return {
      ...state,
      phase: 'failed',
      scheduled: false,
      notice: 'The background did not answer the decline — the version stays unscheduled.',
    }
  }
  return { ...state, phase: 'declined-unscheduled', scheduled: false, notice: DECLINE_NOTICE }
}

/** Reply to `schedule-version`. `null` = the background never answered. */
export function onScheduleReply(state: ApprovalFlowState, reply: OperationResult | null): ApprovalFlowState {
  if (reply === null) {
    return {
      ...state,
      phase: 'approved-unscheduled',
      scheduled: false,
      notice: 'Approved, but scheduling was not confirmed — the version stays unscheduled.',
    }
  }
  if (!reply.ok) {
    return {
      ...state,
      phase: 'approved-unscheduled',
      scheduled: false,
      notice: reply.error ?? 'Scheduling failed — the version stays approved but unscheduled.',
    }
  }
  return { ...state, phase: 'scheduled', scheduled: true, notice: null }
}

/* ------------------------------------------------------------------ */
/* The version gate (add-ratings-and-autonomy task 4.1, UI half)       */
/* ------------------------------------------------------------------ */

/*
 * Pure helpers for the approval screen's test-case section: the per-case
 * status words, the keep-polling rule, the disabled-Approve reason and the
 * retirement reason validation. The component (VersionGateSection.tsx)
 * owns the sends and the interval; every DECISION lives here so the gate's
 * behaviour is Node-testable like the rest of this module.
 */

/**
 * The per-case status chip's plain words. `pending` / `running` say the
 * replay has not answered yet; `pass` / `fail` are the cached verdicts.
 */
export function gateStatusLabel(status: VersionGateCaseStatus['status']): string {
  switch (status) {
    case 'pending':
      return 'waiting to run'
    case 'running':
      return 'running'
    case 'pass':
      return 'passed'
    case 'fail':
      return 'failed'
  }
}

/**
 * True while any case is still `pending` or `running` — the poll continues
 * (same cadence as the panel's status poll). All-passed / all-failed (and
 * the zero-cases case) stop it: nothing can change without a new action.
 */
export function gateStillRunning(cases: VersionGateCaseStatus[]): boolean {
  return cases.some((entry) => entry.status === 'pending' || entry.status === 'running')
}

/**
 * The one-line reason under a gate-disabled Approve button. The gate's
 * contract: approval stays blocked while ANY case fails or is still
 * running — the background's `canApprove: false` says it; this is the
 * sentence the screen shows for it.
 */
export const GATE_APPROVAL_BLOCKED_LINE = 'Approval unlocks when every saved case passes.'

/**
 * "Checking the saved test cases…" — shown until the first `get-version-gate`
 * answer lands (the Approve button reads disabled until then: the gate's
 * answer is load-bearing, and the screen needs the background anyway).
 */
export const GATE_PENDING_LINE = 'Checking the saved test cases — approval unlocks once they pass.'

/**
 * The retirement reason must be non-empty (the retirement and its reason
 * are recorded — spec). Returns the inline error, or null when the reason
 * is usable.
 */
export function retireReasonError(reason: string): string | null {
  return reason.trim() === '' ? 'Give a reason — it is recorded with the retirement.' : null
}

/**
 * The honest line for a stale retire click (`retire-test-case` answered
 * `ok: false`: the case was retired elsewhere / in another tab meanwhile).
 */
export const RETIRE_STALE_LINE = 'This case was already retired.'
