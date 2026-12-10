## Context

The interpreter already logs which locator matched, fails a step on an ambiguous locator, and reports a Watch list that is missing as a broken page that pauses the schedule. `add-ratings-and-autonomy` added ratings, test cases replayed at approval, and the level ladder. `add-own-ai-drafting` added `packages/drafting` (the prompt, the answer parser and the turn loop) and the `DraftingProvider` interface with routes D and B, plus per-session and per-day attempt limits. The recorder already masks values and walks the accessibility tree. What is missing is the bridge from a failed run to a proposed fix.

## Goals / Non-Goals

**Goals:** a changed page costs the user one click to review, not a support call. A safe locator drift heals itself with a record. Nothing widens scope.

**Non-Goals:** AI inside a run; repairing file checks, write steps or sign-in; repairing a workflow whose site is gone; learning from corrections.

## Decisions

1. **Repair happens after the run pauses, in the side panel.** The interpreter never calls a provider. A page-changed failure saves the run as `ask-human` with reason `page-changed` and stops. The repair session reads the saved run and the automation tab, which stays open until the session ends or the late-run window closes. This keeps "no AI at run time" literally true: the run is paused, and a new version, not the paused run, consumes the fix.

2. **Restart, not resume.** An accepted repair (self-applied, or approved as a draft) cancels the paused run's step state and starts the same occurrence again from step one with the new version, so the idempotency key, the inputs and the occurrence identity are unchanged. This matches the existing restart rule for read-only runs and the "a pending occurrence runs the current version" rule.

3. **Self-apply check is mechanical, not the model's opinion.** `canSelfApply(oldDoc, newDoc, stepId, live)` is true only if all of these hold:
   - the structural diff (the existing differ from `add-version-history-and-diff`) has exactly one change, the `target` of `stepId`;
   - `permissions`, every `effect`, `inputs`, `trigger` and `cases` are unchanged;
   - the new target resolves to exactly one element on the live page;
   - that element's computed role and accessible name equal the old target's, taken from the old `role=` locator, or else from the last successful run's step log, which records the matched element's role and name;
   - the step's `expect` passes on the live page with a read-only dry check, which evaluates the expectation without acting;
   - the workflow has no saved test cases, or every saved case passes on replay.

   If any condition fails, the result is a draft. The function is pure apart from the `live` adapter calls, and it is unit-tested against fixtures.

4. **Old role and name for click targets.** When a step's locators carry no `role=` entry, the step log already stores `matched: {role, name}` for successful runs (check this in task 1.1 and add it if absent). Without either source the repair can never self-apply.

5. **Repair prompt.** `buildRepairTurns({doc, stepId, failure, locatorLog, snapshot, notes})`. The snapshot is the masked accessibility subtree around the last-known container (the `within` scope, or else the page), capped at 60 KB. Page text is quoted as data. The answer must be a complete document whose `version` is one higher. `parse.ts` and `validateWorkflow` are reused, and an answer that changes `permissions.domains` or any `effect` is still stored, as a draft only, and flagged in its change note.

6. **Attempt limits.** These reuse the drafting limits: 3 per repair session and 10 per workflow per day, shared with drafting. Route A's cost caps apply when it is the route (`add-hosted-ai-drafting`).

7. **Hand-over capture.** The recorder runs in single-step mode in the automation tab. The first click, select or type, and only that one, is captured, masked and classified by effect as usual. A captured role and name produce `role=…[name=…]` as the first locator, with the recorder's ranked list after it, and the result is a draft (never self-applied, because the user acted, not the page). With no role or name captured, the capture goes into the repair prompt.

8. **Chronic counter** in the workflow record: `repairFailures` (resets on a clean run). It counts at 2 → `pausedReason: 'repair-exhausted'`, the schedule is paused through the existing pause path, and the panel asks the user to record the job again. Both increments are logged in the change log.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `repair-and-autonomy` | A failed step offers repair or hand-over; a repair applies itself only under tight conditions; a chronically breaking workflow pauses | — |
| `workflow-interpreter` | Hand-off of a failed step to repair (deferred by `add-core-runner`); repair of ambiguous targets (deferred by `harden-run-correctness`) | — |
| `watch-workflows` | Repair of a broken page (deferred by `add-watch-workflows`) | — |
| `pilot-metrics` | — | Repair split in the gate report (`add-launch-metrics`) |

## Risks / Trade-offs

- [A self-applied repair targets the right role and name but the wrong row] → `within` scopes are part of the target and must be unchanged for self-apply unless the container itself moved. A container change is a draft. The ambiguity rule still applies on every run.
- [The automation tab is closed before the user repairs] → the session reopens the step's URL in the automation window, re-runs the steps up to the failed one read-only, and then snapshots. If that fails, a repair is still offered from the stored snapshot taken at failure time.
- [Route D repair is tedious] → accepted; it is the free route. The panel names the hosted route when the account has it.
- [Self-apply demoting quiet workflows creates notice noise] → intended: a healed workflow should be watched again for a run or two.
