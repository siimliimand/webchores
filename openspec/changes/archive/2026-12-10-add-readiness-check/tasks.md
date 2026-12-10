## 1. Schema (lands first: sync point for add-own-ai-drafting)

- [x] 1.1 `cases { item, nothingFound, several }` in `schema.ts`; validator: `item` names an existing `download`, `extract` or `click` step; renderer and diff sentences; regenerate `schema.v1.json`; parity corpus
- [x] 1.2 Pure `readiness.ts`: six criteria from the document plus stored evidence, each pass / fail / missing with a reason; unit tests per criterion

## 2. Interpreter

- [x] 2.1 Item-step routing: not-found (including the `within` scope) → `nothingFound`; several → `several`; other steps unchanged
- [x] 2.2 `succeed_empty`: `succeeded` with `outcome: nothing-found` on the step, no file, idempotency key not recorded
- [x] 2.3 `several: ask`: ask-human pause naming the match count; continue on the element the user activated; tests

## 3. Self-test and trial runs

- [x] 3.1 `origin` on workflow records (recording, ai, import, sample); migration of existing records to `import`/`sample`
- [x] 3.2 Self-test: replay with recorded inputs; the comparison rules (host and path, expects, MIME and 0.5–2× size, extracted values); per-step report stored per version
- [x] 3.3 Trial runs: on-demand with other inputs, the "Is this the right result?" prompt showing file name, size and values; "there are no other items" option; stored per version
- [x] 3.4 Effects confirmation for steps without a recorded answer

## 4. Side panel

- [x] 4.1 Readiness view: six criteria with results and the action that fixes each (answer the standing questions, run the self-test, run a trial)
- [x] 4.2 Schedule toggle hidden for recording/ai origin until ready; informational report for import/sample
- [x] 4.3 Recorder draft pre-fills `cases.item` from the last download step; the two standing questions are asked in the readiness view

## 5. End-to-end

- [x] 5.1 Playwright on the fixture portal: record → draft → answer questions → self-test → two trial months → schedule offered; a month not listed with `succeed_empty` ends succeeded without a file; three matching rows with `several: ask` pauses
