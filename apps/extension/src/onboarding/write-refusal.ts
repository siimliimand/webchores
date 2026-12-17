/**
 * The write-refusal matcher (task 2.4 of add-onboarding): whether an error
 * string the panel shows is one of THIS build's write refusals — the
 * messages that refuse a workflow or a recorded action because it would
 * change something on a site. Those refusals gain a link to the guide's
 * "what version 1 can do" card (spec: the refusal links to the
 * explanation); every other error (a lost background, a JSON parse error,
 * an unresolvable placeholder) must NOT render the link, so the match is
 * pinned to stable substrings of the real refusal strings.
 *
 * Every marker documents its source; these are the only producers of write
 * refusals in this build:
 *
 * - packages/workflow-schema/src/validate.ts — the EFFECT_WRITE issue
 *   (`Step "…" declares effect "write"; the version 1 interpreter refuses
 *   write steps.`) and the permissions.writes error (schema.ts's
 *   `permissionsSchema`: `permissions.writes must be false; write access is
 *   not supported in version 1`). Both surface verbatim through import
 *   validation and the drafting flows' `validateWorkflow` pass.
 * - apps/extension/src/recorder/draft.ts `draftBlockers` — the four
 *   capture-effect refusals: a captured write effect ("changes the page"),
 *   a "changes" answer (`you answered "changes"` — same message), the
 *   money-wording lock ("money-moving action", embedding review.ts's
 *   MONEY_LOCK_NOTICE) and the unanswered effect question ("made the page
 *   send data but the effect question is unanswered").
 * - apps/extension/src/host/replay.ts `replayRefusalMessage` — the replay
 *   refusals for a write step and a money-moving step. The third refusal
 *   there (the UNANSWERED effect question, "only answered recordings can
 *   replay") is deliberately NOT matched: its fix is answering the effect
 *   question on the review screen, not learning what version 1 can do.
 */

/** One stable substring of a write refusal, with the code that emits it. */
interface WriteRefusalMarker {
  marker: string
  source: string
}

const WRITE_REFUSAL_MARKERS: readonly WriteRefusalMarker[] = [
  {
    marker: 'refuses write steps',
    source: 'packages/workflow-schema/src/validate.ts EFFECT_WRITE (readiness.ts reuses the wording)',
  },
  {
    marker: 'permissions.writes must be false',
    source: 'packages/workflow-schema/src/schema.ts permissionsSchema.writes error',
  },
  {
    marker: 'changes the page',
    source: 'apps/extension/src/recorder/draft.ts draftBlockers — captured write / "changes" answer',
  },
  {
    marker: 'you answered "changes"',
    source: 'apps/extension/src/recorder/draft.ts draftBlockers — the "changes" answer',
  },
  {
    marker: 'money-moving action',
    source: 'apps/extension/src/recorder/draft.ts draftBlockers — money lock (+ recorder/review.ts MONEY_LOCK_NOTICE)',
  },
  {
    marker: 'made the page send data but the effect question is unanswered',
    source: 'apps/extension/src/recorder/draft.ts draftBlockers — unanswered effect question',
  },
  {
    marker: 'sounds like it has to do with money, but the effect question is unanswered',
    source: 'apps/extension/src/recorder/draft.ts draftBlockers — unanswered effect question of a step with a money word',
  },
  {
    marker: 'Recording contains a write step',
    source: 'apps/extension/src/host/replay.ts replayRefusalMessage — write',
  },
  {
    marker: 'money-moving step',
    source: 'apps/extension/src/host/replay.ts replayRefusalMessage — money-locked',
  },
]

/**
 * True when `text` is (or contains verbatim) one of this build's write
 * refusals. Substring-based on purpose: the panel renders COMBINED problem
 * strings (`Import failed validation: <issues joined>`), so one offending
 * issue among several must still link the explanation.
 */
export function isWriteRefusal(text: string): boolean {
  return WRITE_REFUSAL_MARKERS.some(({ marker }) => text.includes(marker))
}
