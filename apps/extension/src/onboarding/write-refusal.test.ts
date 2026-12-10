/**
 * The write-refusal matcher's tests (task 2.4 of add-onboarding): the EXACT
 * current write-refusal strings of this build, quoted from their sources
 * (each test names the file), all match; honest non-refusals (a lost
 * background, a JSON parse error, a non-write validation issue) do not —
 * and the replay's unanswered-effect refusal stays unlinked on purpose
 * (documented in write-refusal.ts's header).
 */

import { describe, expect, test } from 'vitest'
import { MONEY_LOCK_NOTICE } from '../recorder/review'
import { isWriteRefusal } from './write-refusal'

describe('isWriteRefusal', () => {
  test('the schema validator\'s write refusals match (validate.ts EFFECT_WRITE, schema.ts permissions.writes)', () => {
    // packages/workflow-schema/src/validate.ts effectIssues, verbatim.
    expect(isWriteRefusal('Step "pay" declares effect "write"; the version 1 interpreter refuses write steps.')).toBe(true)
    // packages/workflow-schema/src/schema.ts permissionsSchema.writes error, verbatim.
    expect(isWriteRefusal('permissions.writes must be false; write access is not supported in version 1')).toBe(true)
  })

  test('the draft blockers\' four write refusals match (recorder/draft.ts draftBlockers)', () => {
    // Captured write effect, verbatim.
    expect(
      isWriteRefusal(
        'Step "pay" changes the page (its captured effect is "write") — version 1 cannot repeat it, so this workflow cannot include this action and the draft is refused.',
      ),
    ).toBe(true)
    // The "changes" answer, verbatim.
    expect(
      isWriteRefusal(
        'Step "pay" changes the page (you answered "changes") — version 1 cannot repeat it, so this workflow cannot include this action and the draft is refused.',
      ),
    ).toBe(true)
    // The money lock (embeds review.ts's MONEY_LOCK_NOTICE), same template.
    expect(
      isWriteRefusal(
        `Step "pay" is a money-moving action ("Pay") — ${MONEY_LOCK_NOTICE} The draft is refused: this workflow cannot include this action in version 1.`,
      ),
    ).toBe(true)
    // The unanswered effect question, verbatim.
    expect(
      isWriteRefusal(
        'Step "pay" made the page send data but the effect question is unanswered — answer whether this action changes anything on the review screen first; the draft is refused until it is answered.',
      ),
    ).toBe(true)
    // The money notice itself (the review screen renders it verbatim).
    expect(isWriteRefusal(MONEY_LOCK_NOTICE)).toBe(true)
  })

  test('the replay write refusals match (host/replay.ts replayRefusalMessage)', () => {
    expect(isWriteRefusal('Recording contains a write step "pay"; only all-read-only recordings can replay.')).toBe(true)
    expect(isWriteRefusal('Recording contains a money-moving step "pay"; only all-read-only recordings can replay.')).toBe(true)
  })

  test('one write refusal among several combined problems still matches', () => {
    // ImportControl joins the background's validation issues into one
    // string — the link must survive that join.
    expect(
      isWriteRefusal(
        'Import failed validation: EFFECT_WRITE at steps[1].effect: Step "pay" declares effect "write"; the version 1 interpreter refuses write steps. · EFFECT_MISSING at steps[2]: Acting step "x" (click) must declare its effect as "read" or "write".',
      ),
    ).toBe(true)
  })

  test('honest non-refusals do not match', () => {
    // A lost background (the network-shaped error).
    expect(isWriteRefusal('The background did not answer the import — try again in a moment.')).toBe(false)
    // A JSON parse error.
    expect(isWriteRefusal('That file is not valid JSON.')).toBe(false)
    // A validation issue that is not about writes.
    expect(
      isWriteRefusal(
        'Import failed validation: LOCATOR_UNKNOWN at steps[0].target.locators[0]: Step "open" uses unknown locator "banana=table". Supported classes: role=, label=, attr:<name>=, text=, css=, pos=.',
      ),
    ).toBe(false)
  })

  test('the replay\'s unanswered-effect refusal stays unlinked on purpose', () => {
    // Its fix is answering the effect question (the message says so), not
    // the "what version 1 can do" explanation — see the matcher header.
    expect(
      isWriteRefusal(
        'Recording contains a data-sent step "pay" with an unanswered effect question — answer whether this action changes anything on the review screen first; only answered recordings can replay.',
      ),
    ).toBe(false)
  })
})
