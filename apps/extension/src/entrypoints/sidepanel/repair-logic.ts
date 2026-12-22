/**
 * Pure repair-view logic (add-repair-flow tasks 3.5/3.6, panel half): which
 * pane the repair view shows, the failure header's plain-language labels,
 * the self-apply vs approve branching, the hand-over outcome → next-action
 * mapping, and the small views the component renders (the attempts line,
 * the kept proposal at the limit).
 *
 * No react, no `chrome.*`, no messaging — every mapping is a function of its
 * inputs so vitest can pin it in plain Node (same rule as drafting-logic.ts
 * and view-model.ts). Types come from the REAL protocol (src/lib/protocol.ts,
 * the integration contract); no
 * import of the component or the api layer.
 *
 * The attempt budgets are SHARED with drafting (one rolling-day budget per
 * workflow, drafting/attempts.ts) — the counter and paste/truncated copy are
 * re-exported from drafting-logic rather than restated.
 */

import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { RepairFailureInfo, RepairHandoverReply, RepairProposalStatus, RepairSessionStatus } from '../../lib/protocol'
import {
  DAY_ATTEMPT_LIMIT,
  PASTE_ATTEMPT_NOTE,
  QUESTIONS_TRUNCATED_NOTE,
  SESSION_ATTEMPT_LIMIT,
  attemptCounterText,
  joinModelAnswers,
} from './drafting-logic'

/* ------------------------------------------------------------------ */
/* Shared attempt budget + route-D copy (re-exported from drafting)    */
/* ------------------------------------------------------------------ */

export { SESSION_ATTEMPT_LIMIT, DAY_ATTEMPT_LIMIT, attemptCounterText, joinModelAnswers, PASTE_ATTEMPT_NOTE, QUESTIONS_TRUNCATED_NOTE }

/** Sent when the user cannot answer the model's questions: the repair goes on without them. */
export const LET_AI_DECIDE_ANSWER =
  'I cannot answer these questions. Choose the most likely fix yourself; I will check it before it is used.'

/* ------------------------------------------------------------------ */
/* The failure header (pane 1: "What changed")                         */
/* ------------------------------------------------------------------ */

/** The failure kind in plain language (design copy: calm, no jargon). */
export function failureKindLabel(kind: RepairFailureInfo['kind'] | undefined): string {
  switch (kind) {
    case 'not-found':
      return 'the target is gone from the page'
    case 'ambiguous':
      return 'the target now matches several elements'
    case 'list-missing':
      return 'the list this watch reads is gone'
    default:
      // The snapshot does not always carry the classified kind — the honest
      // generic line (task 3.5: "if the failure detail isn't in the
      // snapshot, show the generic line").
      return 'a step no longer matches the page'
  }
}

/** The header's one short block: the failed step + the kind + the failure message, or null without a failure. */
export function failureHeadline(failure: RepairFailureInfo | null): string | null {
  if (failure === null) return null
  const step = failure.stepId !== '' ? `Step ${failure.stepId} failed — ` : 'A step failed — '
  return `${step}${failureKindLabel(failure.kind)}.`
}

/* ------------------------------------------------------------------ */
/* The pane state machine                                              */
/* ------------------------------------------------------------------ */

/** Which pane the repair view renders (a function of the background state only). */
export type RepairPane =
  /** The run is not waiting anymore (ended, resumed, repaired, stopped — or a STORE_THIN build's unavailable reply). */
  | 'gone'
  /** No session: route choice + Start repair + Do this step myself + Stop. */
  | 'idle'
  /** Route B: the model is thinking (a send mid-flight). */
  | 'thinking'
  /** Route B: the model asked questions (at most three). */
  | 'questions'
  /** Route D: copy the text, paste the answer. */
  | 'paste'
  /** A proposal awaits apply (self-apply) or approval (the approval screen). */
  | 'proposing'
  /** Attempt limit reached: report + the KEPT proposal. */
  | 'limit'
  /** The proposal was applied — the run restarts with the fixed version. */
  | 'complete'

/**
 * The pane for the background's state (the `repair-state` reply's session).
 * An 'active' session splits by WHAT it waits for: the model's questions
 * (route B), the copy/paste round (route D — its pending turn is always the
 * copy text), or a send mid-flight ('thinking'). No disclosure gate here:
 * the repair routes reuse the drafting disclosures at the route choice, not
 * as a blocking pane.
 */
export function repairPane(found: boolean, session: RepairSessionStatus | null): RepairPane {
  if (!found) return 'gone'
  if (session === null) return 'idle'
  switch (session.status) {
    case 'complete':
      return 'complete'
    case 'limit_reached':
      return 'limit'
    case 'proposing':
      return 'proposing'
    case 'active':
      if (session.provider === 'manual') return session.copyText !== null ? 'paste' : 'thinking'
      return session.questions !== null && session.questions.length > 0 ? 'questions' : 'thinking'
  }
}

/* ------------------------------------------------------------------ */
/* The proposal verdict (pane 4: apply vs approve)                     */
/* ------------------------------------------------------------------ */

/** What the proposing pane offers for one proposal. */
export type ProposalAction = 'apply' | 'approve'

/**
 * Apply is ONLY valid when the self-apply gate said yes (the background
 * refuses otherwise — the panel never offers a button it knows will fail).
 */
export function proposalAction(selfApply: RepairProposalStatus['selfApply']): ProposalAction {
  return selfApply.ok ? 'apply' : 'approve'
}

/** The muted line under a refused proposal: the gate's honest reason, verbatim. */
export function selfApplyRefusalCopy(reason: string): string {
  return `This repair cannot apply itself — ${reason}.`
}

/** The scope-widened flag note (rendered prominently above the diff). */
export const SCOPE_WIDENED_NOTE = 'This repair widens scope — review it carefully'

/* ------------------------------------------------------------------ */
/* Hand-over (pane 5: "Do this step myself")                           */
/* ------------------------------------------------------------------ */

/** The waiting pane's instruction (one click/keystroke is captured, nothing else). */
export const HANDOVER_WAITING_COPY =
  'Click the right element in the automation window — one click/keystroke is captured; nothing else.'

/** The evidence pane's lead-in (a capture without a role/name became masked notes). */
export const HANDOVER_EVIDENCE_COPY = 'Captured — but the click had no name, so it became masked notes instead of a draft.'

/** What the panel does next after one hand-over reply. */
export type HandoverNext =
  /** A draft proposal is now stored in the session — fetch state, show the proposal pane. */
  | { action: 'show-proposal' }
  /** The masked evidence waits — offer "Send this to the repair" or discard. */
  | { action: 'offer-evidence' }
  /** The user backed out (or the capture closed) — quietly back to the session. */
  | { action: 'dismiss' }
  /** An honest inline error line. */
  | { action: 'error'; message: string }

/**
 * Maps one `repair-handover-result` reply onto the panel's next action.
 * Error copy is per outcome (the reply's `error` rides along when the
 * background wrote one — shown verbatim, the same rule as every surface).
 */
export function handoverNextAction(reply: Pick<RepairHandoverReply, 'outcome' | 'error' | 'evidence'>): HandoverNext {
  switch (reply.outcome) {
    case 'draft_stored':
      return { action: 'show-proposal' }
    case 'evidence':
      return reply.evidence !== undefined && reply.evidence !== ''
        ? { action: 'offer-evidence' }
        : { action: 'error', message: 'The capture came back empty — nothing was captured.' }
    case 'cancelled':
      return { action: 'dismiss' }
    case 'timeout':
      return { action: 'error', message: reply.error ?? 'Nothing was captured in time — the hand-over closed.' }
    case 'no_tab':
      return { action: 'error', message: reply.error ?? 'The automation tab is gone — reopen it by resuming the run.' }
    case 'sensitive':
      return { action: 'error', message: reply.error ?? 'The action was on a sensitive field — nothing was captured.' }
    case 'no_run':
      return { action: 'error', message: reply.error ?? 'The run is not waiting anymore — nothing to do by hand.' }
    case 'no_session':
      return { action: 'error', message: reply.error ?? 'Start the repair session first — the hand-over feeds it.' }
    case 'error':
      return { action: 'error', message: reply.error ?? 'The hand-over could not be armed — try again.' }
  }
}

/* ------------------------------------------------------------------ */
/* The limit view (pane 6)                                             */
/* ------------------------------------------------------------------ */

/** The limit pane's headline — both budgets named, repair wording. */
export const REPAIR_LIMIT_COPY = `Repair stopped — attempt limit reached (${SESSION_ATTEMPT_LIMIT} per session, ${DAY_ATTEMPT_LIMIT} per workflow per day).`

/** The kept proposal at the limit — never a discard (the drafting rule, mirrored). */
export const PROPOSAL_KEPT_COPY = 'Your latest proposal is saved.'

export interface RepairLimitView {
  headline: string
  /** The kept proposal's version, or null when nothing valid was proposed. */
  keptVersion: number | null
  /** The kept-proposal copy — null (never a discard offer) without a proposal. */
  keptCopy: string | null
}

/** The limit pane's content: plain headline and the KEPT proposal. */
export function toRepairLimitView(session: RepairSessionStatus): RepairLimitView {
  const keptVersion = session.lastProposal?.version ?? null
  return {
    headline: REPAIR_LIMIT_COPY,
    keptVersion,
    keptCopy: keptVersion === null ? null : PROPOSAL_KEPT_COPY,
  }
}

/* ------------------------------------------------------------------ */
/* Hosted-route server answers (the drafting copies, repair wording)   */
/* ------------------------------------------------------------------ */

/**
 * The `429 ai-cap` notice for the repair routes (the teaching-loop rule:
 * name the cap, when it resets, and the other routes). The session and any
 * proposal it already stored survive the cap — the claim stays true with or
 * without one.
 */
export function repairCapNoticeCopy(capScope: 'workflow' | 'month', resetsAtIso: string | undefined): string {
  const which =
    capScope === 'month' ? 'monthly hosted AI limit for your account' : 'daily hosted AI limit for this workflow'
  const reset = resetsAtIso !== undefined && resetsAtIso !== '' ? ` It resets ${formatResetTime(resetsAtIso)}.` : ''
  return (
    `Repair stopped — the ${which} is reached.${reset} ` +
    'The repair session is kept. You can still repair with your own API key or with copy and paste.'
  )
}

/** The reset instant in the panel's plain voice (same rule as drafting-logic). */
function formatResetTime(resetsAtIso: string): string {
  const at = new Date(resetsAtIso)
  if (Number.isNaN(at.getTime())) return 'later'
  return at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** The `402 plan-required` notice for the hosted repair route. */
export const REPAIR_HOSTED_PLAN_NOTICE =
  'AI repair through our hosted service needs the Solo plan. Nothing was sent — the run keeps waiting and everything on this computer is untouched.'

/** A name the new locator carries, when it says one. */
function nameInLocator(locator: string): string | null {
  return /\[name=["']?(.+?)["']?\]$/.exec(locator)?.[1] ?? /^text=["']?(.+?)["']?$/.exec(locator)?.[1] ?? null
}

/**
 * The one sentence a repair is asked with (add-ai-led-building 7.3), made on
 * the device from what changed between the two versions. Never the AI's words.
 */
export function ledRepairQuestion(before: WorkflowDocument | null, after: WorkflowDocument | null): string {
  const old = new Map((before?.steps ?? []).map((step) => [step.id, step]))
  const changed = (after?.steps ?? []).find((step) => JSON.stringify(old.get(step.id)) !== JSON.stringify(step))
  const locator = (changed as { target?: { locators?: string[] } } | undefined)?.target?.locators?.[0]
  const name = locator === undefined ? null : nameInLocator(locator)
  if (name === null) return 'I found another way to do the step that stopped working. Shall I use it?'
  const what = locator?.startsWith('role=button') === true ? 'button' : locator?.startsWith('role=link') === true ? 'link' : 'place'
  return `The ${what} is now called “${name}”. Shall I use it?`
}
