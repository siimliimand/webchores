/**
 * Edit-view logic (add-guided-builder task 4.2): the "request a change to
 * an approved workflow in your own words" screen. The session/protocol
 * task landed EDIT mode: `builder-start` accepts `workflowId` +
 * `editRequest` (goal omitted) and the session runs with
 * `mode: 'edit'` — its draft gains a change note and the cold replay runs
 * before the EXISTING approval screen takes over (it leads with the diff —
 * reused, never rebuilt).
 *
 * The submit path: validate the request → `editStartPayload` (THE mapping
 * the test pins: workflowId + editRequest, NO goal, the schema standing
 * answers) → the session's statuses render in the SHARED builder session
 * pane (the first-request privacy gate, questions, proposals, draft-ready).
 * A failed START renders the honest refusal fallback — the only remaining
 * "not available" path (an old background mid-deploy, or the store-thin
 * build's unavailable answer).
 *
 * No react, no `chrome.*`, no messaging — vitest pins every mapping in
 * plain Node.
 */

import type { DraftingProviderId, StandingAnswers } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { WorkflowRecord } from '../../lib/stores'

/**
 * The start-failure fallback: the ONLY honest-refusal path left now that
 * the protocol carries edit sessions — the reply's own error text renders
 * beside it.
 */
export const EDIT_START_FAILED_NOTICE = 'The edit session could not start. Nothing was sent.'

/** The request box's validation (the builder goal's rule: the user's own words are the point). */
export function validateEditRequest(request: string): { ok: true } | { ok: false; error: string } {
  if (request.trim() === '') return { ok: false, error: 'Describe the change in your own words — e.g. “download the PDF instead of the CSV”.' }
  return { ok: true }
}

/**
 * The `builder-start` payload for an EDIT session (THE mapping): workflowId
 * + editRequest present, goal ABSENT — the contract's edit-mode rule. The
 * two standing answers are the same product questions as a build, asked
 * once here with the sensible defaults preselected ('ask' twice) and
 * changeable before starting.
 */
export interface BuilderEditStartRequest {
  workflowId: string
  name: string
  editRequest: string
  provider: 'hosted' | DraftingProviderId
  standingAnswers: StandingAnswers
}

/**
 * The standing answers' EDIT defaults, preselected in the edit view's
 * start form and changeable before starting. Typed with the schema enums
 * (assignable to the wire's plain-string StandingAnswers).
 */
export const EDIT_STANDING_DEFAULTS: { nothingFound: NothingFoundAction; several: SeveralAction } = { nothingFound: 'ask', several: 'ask' }

/** THE payload mapping — pure, pinned by the test beside this file. */
export function editStartPayload(input: {
  workflowId: string
  name: string
  request: string
  provider: 'hosted' | DraftingProviderId
  standingAnswers: StandingAnswers
}): BuilderEditStartRequest {
  return {
    workflowId: input.workflowId,
    name: input.name,
    editRequest: input.request.trim(),
    provider: input.provider,
    standingAnswers: input.standingAnswers,
  }
}

/** The newest version with no approval record — a stored draft awaiting review, or null. */
export function newestUnapprovedVersion(record: WorkflowRecord): number | null {
  let newest: number | null = null
  for (const key of Object.keys(record.versions)) {
    const version = Number(key)
    if (record.approvals[version] === undefined && record.versions[version] !== undefined && (newest === null || version > newest)) newest = version
  }
  return newest
}

/** One stored draft as the edit view renders it: version + change note + replay verdict. */
export interface EditDraftView {
  version: number
  /** The document's change note, or a plain fallback when the draft has none. */
  changeNoteLine: string
  /** The cold-replay result line (the version's stored self-test evidence). */
  replayLine: string
  replayPassed: boolean | null
}

/** The change-note line for one draft document. */
export function changeNoteLine(doc: Pick<WorkflowDocument, 'changeNote'>): string {
  return doc.changeNote !== undefined && doc.changeNote.trim() !== '' ? doc.changeNote : 'No change note was stored with this draft.'
}

/** The change-note line for a SESSION draft (the pending `changeNote` field). */
export function sessionChangeNoteLine(note: string | undefined): string {
  return note !== undefined && note.trim() !== '' ? note : 'No change note was stored with this draft.'
}

/** The replay line from the version's stored self-test evidence (null evidence → honest "not run yet"). */
export function editReplayLine(evidence: { passed: boolean; firstFailure?: { stepLabel: string; check: string; detail: string }; runFailure?: string } | undefined): string {
  if (evidence === undefined) return 'The cold replay has not run for this draft yet.'
  if (evidence.passed) return 'The cold replay passed — the draft ran on its own.'
  const failure = evidence.firstFailure !== undefined ? `step ${evidence.firstFailure.stepLabel} failed its check “${evidence.firstFailure.check}”` : (evidence.runFailure ?? 'the replay did not finish')
  return `The cold replay failed — ${failure}.`
}

/**
 * The stored draft's view (or null when the record has none): the change
 * note and the replay result render BEFORE approval, per task 4.2.
 */
export function toEditDraftView(record: WorkflowRecord): EditDraftView | null {
  const version = newestUnapprovedVersion(record)
  if (version === null) return null
  const entry = record.versions[version]
  if (entry === undefined) return null
  const selfTest = entry.evidence?.selfTest
  return {
    version,
    changeNoteLine: changeNoteLine(entry.doc),
    replayLine: editReplayLine(selfTest),
    replayPassed: selfTest?.passed ?? null,
  }
}
