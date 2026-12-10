## Context

`add-recorder` produced masked recordings, a recording → draft converter (`recorder/draft.ts`), effect questions with the money-word lock, and an immediate read-only replay (`host/replay.ts`). The interpreter already distinguishes not-found and ambiguous targets (`harden-run-correctness`) and supports `within` scopes and `ask_human` pauses. The teaching-loop baseline lists six readiness criteria and two standing questions.

## Goals / Non-Goals

**Goals:** readiness that is computed, not judged; standing answers that runs actually follow; a gate that any draft source can use.

**Non-Goals:** AI questions, automatic retries, picking "the newest" of several matches (that would bring back the first-match risk that the ambiguity rule exists to prevent).

## Decisions

1. **`cases` is workflow-level and names one item step.** The plan asks for answers "stored with the workflow". A Fetch job has one item it is after (the statement, the report), so `cases.item` points at that step. Not-found and several-match on other steps are page problems and keep the baseline failure path. The field is optional in schema 1 because hand-authored documents exist, but the readiness criterion requires it.

2. **`succeed_empty` is a success with a note, not a new terminal state.** Adding a terminal state would touch the backend, the reconciliation and every report. Instead the run ends `succeeded`, the item step logs `outcome: nothing-found`, and the notice reads "Nothing to fetch this time". The idempotency key is not recorded for an empty success, so a later on-demand run for the same month can still fetch it once it appears.

3. **`several: ask` uses the existing ask-human pause.** The question names the step and the match count ("3 links match 'Download PDF'. Pick the right one in the automation window, then press Continue"). After the user's click, the step continues on the element they activated. The run is then not clean in the autonomy sense, which is the intended signal to improve the scope.

4. **What the self-test compares.** For each recorded step: the replay reached a page on the same host whose path matches the recorded path with input values substituted, every `expect` passed, a downloaded file has the recorded MIME type and a size within 0.5–2× of the recorded size, and extracted values equal the recorded ones. The report names the first mismatching step and check. Exact byte equality is not required, because statements regenerate.

5. **Evidence is tied to a version.** Self-test results and trial confirmations are stored under (workflow, version). Any new version starts with an empty report, because the criteria describe this document, not the workflow's history.

6. **Gate scope by origin.** `origin: recording | ai | import | sample` is set when the first version is created and never changes. The gate applies to `recording` and `ai`. For `import` and `sample` the report is informational, because those documents were written by someone who could equally have scheduled them by hand, and gating them would break the store build and the soak for no safety gain (approval still applies).

7. **Effects settled.** For recording-origin workflows the recorder's per-step effect answers are the confirmation. Steps added later (by hand or by AI) need a one-tap "only shows results" confirmation in the readiness view, stored per version.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Standing questions recorded and followed by runs; readiness is a fixed checklist; the self-test comparison (without AI retries) | Drafts from the conversation, the agent's repair-and-retry loop, questions beyond the standing two (`add-own-ai-drafting`); AI cost recording (hosted route) |
| `workflow-interpreter` | — (the item step's routing is a delta) | — |
| `recorder` | — (draft pre-fills `cases.item`) | — |

## Risks / Trade-offs

- [The size band rejects legitimately different files (a month with many more pages)] → the band applies only to the self-test against the recording; trial runs on other items use the document's own `expect` checks and the user's confirmation.
- [Users confirm trial runs without looking] → the prompt shows the file name, size and first extracted values, not just a button.
- [`succeed_empty` hides a broken scope] → the empty note is shown in the panel and the notice, and Watch-style broken-page detection is still available via `expect` on the page.

## Migration Plan

Additive schema field. Existing workflow records get `origin: import` (or `sample` for the bundled sample), so nothing that schedules today stops scheduling.
