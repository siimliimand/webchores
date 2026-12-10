## Why

Phase 4's gate is "support minutes per paying customer are within what the price covers", and Final Plan 2.15 says self-service repair must work before public launch. Three `repair-and-autonomy` baseline requirements are still unbuilt, deferred by `add-ratings-and-autonomy` because they needed the drafting core: a failed step offers repair or hand-over, a repair applies itself only under tight conditions, and a chronically breaking workflow pauses. `add-own-ai-drafting` has now shipped that core (`packages/drafting`, routes B and D) and was designed for repair to reuse it. Today a changed page ends the run as failed, and the only fix is to record the job again or hand-edit JSON.

## What Changes

- **Repairable failures.** The interpreter classifies three failures as "page changed": a target not found after every locator, an ambiguous target (decision of `harden-run-correctness`, repair deferred to phase 4), and a Watch list that cannot be found. Any other failure, such as a failed file check, a server error or a refused write step, is never offered for repair.
- **The run waits, not fails.** A page-changed failure puts the run into the existing `ask-human` waiting state with reason `page-changed`. It gives up its place and expires at the end of its late-run window like any waiting run. An accepted repair restarts the run from step one with the new version (read-only runs restart from the start, Final Plan 2.11).
- **Repair proposal through the user's drafting route.** The extension takes a masked snapshot of the failing page (the recorder's masking and accessibility walk), and `packages/drafting` gains a repair prompt: the current document, the failed step, the failure, the locator log and the snapshot. The answer is a full revised document, validated like any draft. Routes B and D work now. Routes A (`add-hosted-ai-drafting`) and C (`add-chat-connector`) plug in through the same `DraftingProvider` interface without changes here.
- **Self-apply only under tight conditions.** A repair applies itself only when the diff touches only the failed step's `target`, the new target resolves to exactly one element with the same role and accessible name as the old one, that step's expected result passes on the live page, no domain or effect changes, and the workflow's saved test cases pass. Anything else becomes an unapproved draft version with a generated change note. A self-applied repair is a new version: it is logged, it appears in the next notice, and it drops the autonomy level by one under the existing rule.
- **Hand-over.** "Do this step myself" brings the automation window forward and records the user's action on that one step. When the action captures a role and name, the extension builds the fixed target without AI. Otherwise the action goes to the drafting route as the repair's evidence. Either way the result is a draft version for approval.
- **Chronic breakage.** Two failed repairs of the same workflow pause its schedule and ask the user to record the job again. A failed repair is a repaired version whose next run fails page-changed at the same step, or a repair session that ends at the attempt limit with no valid proposal. A clean run resets the count.
- **Repairs are attributed.** Repaired versions carry provenance `repair`, with `autoApplied` set when they applied themselves, in the version provenance that `add-launch-metrics` adds. The phase 2 gate's repair count keeps its definition and gains a self-applied/approved split.

Out of scope: repairs that add a site or a write step (never allowed), repairing a `download` file check, AI at run time (the repair runs in the side panel after the run has paused, never inside the interpreter), and learning from corrections (phase 5).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `repair-and-autonomy`: which failures are repairable, the waiting state and restart, how self-apply is checked, repair attempt limits, and what counts as a failed repair.
- `workflow-interpreter`: the three page-changed failure kinds, handed to repair instead of ending the run.
- `watch-workflows`: a list that cannot be found offers repair, and the schedule pause stays.

## Impact

- `packages/interpreter`: failure classification (`page-changed` with kind `not-found` | `ambiguous` | `list-missing`) on the step result; no behaviour change for other failures.
- `packages/drafting`: `repair.ts` (repair prompt builder and answer check), with fixture tests and no network.
- `apps/extension`: `src/repair/` (snapshot, session, self-apply check, hand-over capture, chronic counter); `host/` routes page-changed failures into the `ask-human` waiting state with reason `page-changed`; side panel `RepairView` component (one mount line in `App.tsx`); notice text for applied repairs.
- `apps/backend`: none beyond what ingest already accepts (the waiting reason is a new string value on the existing field). The gate-report split is a task in `add-launch-metrics`.
- Milestone: phase 4 "repair flow with approval" (Implementation Plan phases 3 to 6 outline; Final Plan 2.11). Built ahead of the phase 2 gate on decision-log 008's reasoning.
- **Runs in parallel with** `add-hosted-ai-drafting`, `add-chat-connector`, `add-launch-metrics`, `add-onboarding` and `harden-for-public-launch`. **Depends on** `add-launch-metrics` task 1.1 (version provenance field) before task 4.3 only; everything else proceeds against the existing interfaces. Shared files: `App.tsx` (one mount line each) and `lib/stores.ts` (provenance is added by `add-launch-metrics`; this change only writes the value).
