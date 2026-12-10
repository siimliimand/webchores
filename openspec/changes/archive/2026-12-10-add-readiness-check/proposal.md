## Why

Phase 3's promise is "ready when a fixed list of checks passes, not when the AI is confident" (Final Plan 2.10). Most of that list needs no AI. It needs the two standing answers stored in the workflow and followed by runs, a self-test that replays a draft and compares it with the recording, trial runs on two other items, and a readiness report that gates scheduling. Building this half first has two benefits. Every AI route (`add-own-ai-drafting` now, hosted and connector later) plugs into one finished gate. And the phase 2 pilot, where workflows are built by hand from recordings, gets the same gate, so the pilot measures the checklist before any AI is involved (Final Plan 2.10, "What the first pilot teaches us").

## What Changes

- **Schema: standing answers.** An optional workflow-level `cases` object: `item` (the step that picks the item to fetch), `nothingFound` (`succeed_empty`, `stop` or `ask`) and `several` (`stop` or `ask`). Validation checks that `item` names an acting `download`, `extract` or `click` step.
- **Interpreter follows the answers.** When the item step, or its `within` scope, finds nothing, `nothingFound` applies. `succeed_empty` ends the run `succeeded` with "nothing to fetch" in the step log and the notice, and no file. When it finds several, `several` applies: `ask` pauses as `ask-human` with the match count, and `stop` keeps today's ambiguity failure. Steps other than `item` keep the baseline behaviour.
- **Self-test replay.** It replays a draft version with the recorded input values through the existing replay host, then compares the result with the recording, step by step: page reached, expectations met, file type and size band, extracted values. The output is a per-step report stored against the version.
- **Trial runs on two other items.** These are on-demand runs with other input values (such as two other months). After each one the panel asks "Is this the right result?". As an alternative, the user can record "there are no other items". Both are stored against the version.
- **Readiness report.** A pure function evaluates the six fixed criteria (inputs named, results defined, effects settled, empty and several cases answered, replay passed, two more items passed) from the document plus the stored results, and the side panel lists each criterion with its result.
- **Scheduling is offered only when ready.** This applies to workflows whose first version came from a recording or a drafting route (`origin` recorded on the device). Hand-authored imports and the bundled sample keep today's flow, so the store build and the soak are unaffected, but they still show the report.

Out of scope: any AI, retry loops, questions beyond the two standing ones (`add-own-ai-drafting`), and Watch workflows (their readiness is a follow-up once `add-watch-workflows` lands).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: where the readiness gate applies, the comparison the self-test makes, how trial items are confirmed, and the report's evidence being tied to one version.
- `workflow-schema`: the `cases` declaration and its validation.
- `workflow-interpreter`: the item step follows the recorded nothing-found and several-match answers.

## Impact

- `packages/workflow-schema`: `cases` in `schema.ts` and `validate.ts`, renderer sentences ("If nothing is found: finish without a file"), diff entries, regenerated `schema.v1.json`, parity corpus; a new pure `readiness.ts` (criteria evaluation).
- `packages/interpreter`: not-found and several-match outcomes on the item step routed through `cases`; `succeed_empty` terminal note.
- `apps/extension`: `origin` on workflow records (recorder draft and import paths set it); self-test comparison in `host/replay.ts`'s caller; results stored per version in `lib/stores.ts`; side-panel readiness view, trial confirmation prompt, schedule toggle gating; recorder draft (`recorder/draft.ts`) pre-fills `cases.item` from the last download step and leaves the answers for the user.
- `apps/backend`: none beyond ingest accepting the `succeed_empty` note in the step log.
- Milestone: phase 3 "AI teaching" groundwork (Final Plan 2.10, 2.16; Implementation Plan phase 3 row), usable in the phase 2 pilot. Runs in parallel with `add-watch-workflows`, `add-ratings-and-autonomy`, `add-own-ai-drafting` and `add-billing`. **Sync point:** group 1 (schema `cases`) lands first, because `add-own-ai-drafting` asks the standing questions into it. It shares `schema.ts`/`validate.ts` with `add-watch-workflows` (different objects), and the post-run panel sheet with `add-ratings-and-autonomy` (whichever lands second lets a "good" rating satisfy the trial confirmation).
