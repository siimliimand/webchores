# Tasks

Phase 3 "AI teaching". Do this before `add-guided-builder` tasks 6.2, 7.1 and 7.6.

## 1. Decision and contract

- [ ] 1.1 Write the decision-log entry (amends 024: the user leads and ends the session; amends 037: the user chooses the repeat) and update the pointer in Final Plan 2.10; verify both name this change
- [ ] 1.2 `packages/drafting/src/guided.ts`: optional `last` on `action`, `done` redefined as "instruction finished", contract text updated; verify with parser tests for `last` true, absent and non-boolean
- [ ] 1.3 `packages/drafting/src/guidedPrompt.ts`: session start with instruction and optional goal, a next-instruction turn (held result, instruction, outline), a suggest turn, the one-line standing-questions rule; remove `buildDoneRefusedTurn`; verify with prompt tests that an empty goal is left out, page text stays inside the data markers, and the limit to the current instruction is stated

## 2. Session loop

- [ ] 2.1 `store.ts` and `protocol.ts`: status `next-step`, `instruction`, `heldTurn`, `restUrl`, `similar`, `pickFrom`, nullable standing answers, and the messages of design decision 10; verify with protocol tests and `pnpm typecheck`
- [ ] 2.2 `start` with a first instruction, a goal, or both; verify with session tests that neither is refused, goal-only opens a suggestion, and the first-request gate still holds
- [ ] 2.3 `finishInstruction`, and `confirmStep` and `handleParsed` ending instructions as in design decision 2; verify with scripted-provider tests: a confirmed `last` step sends nothing, two steps in one instruction, `done` without a step, a suggestion stops after one step, a rejected `last` step keeps the instruction open
- [ ] 2.4 `builder-next-step` and `builder-suggest-step` composing one user turn with a fresh outline; verify with a test that user and assistant turns always alternate and the held result is sent exactly once
- [ ] 2.5 `builder-finish` with the local goal checks and user wording in `goalChecks.ts`; verify with tests that a refusal sends no request and stays in `next-step`, and a pass reaches `standing-questions`
- [ ] 2.6 `builder-drop-instruction`; verify with a test per allowed status that confirmed steps stay and the unconfirmed one is gone, and that `effect-question` and `running` refuse it
- [ ] 2.7 Page-moved check with "go back" and "continue"; verify with tests for same address, moved and back, moved and continued, a closed tab, and a drop after an unconfirmed click
- [ ] 2.8 Pick mode from `next-step`, with `pickStop` returning there; verify with a test that stopping sends no request and a pick opens an instruction
- [ ] 2.9 `fixReplay` and edit continuations on the same loop; verify with tests that a finished fix waits, the fix still counts as one attempt, and an edit continuation ends with "That's everything"
- [ ] 2.10 A session stored by the previous version resumes; verify with a test that loads a stored state without the new fields and reaches `next-step`

## 3. Every item of a list

- [ ] 3.1 Keep `similar` on click and download proposals and accept `each` in `builder-confirm-step`; verify with tests for only this one, every item, the AI's preselection, a money item, and an already open repeat
- [ ] 3.2 Split `handleBack` into a shared `goBack` and add `builder-end-repeat`; verify with tests that the panel path sends no request and a lost list leaves the repeat open with a reason

## 4. Side panel

- [ ] 4.1 Start screen: "What should happen first?", the optional goal, no standing questions; verify with `BuilderView` tests
- [ ] 4.2 "What next?" pane: confirmed steps, text box with the note that the text is sent to the AI, "Let me show you", "Let AI suggest" (asks for a missing goal), "That's everything" with its refusal text, the open-repeat line with "Done with this item"; verify with component tests for each control and for no request while waiting
- [ ] 4.3 Moved-page notice with both choices, keeping the typed text; verify with a component test
- [ ] 4.4 Confirm card with "Only this one" and "All N items", and "Do something else" wherever an instruction can be dropped; verify with component tests
- [ ] 4.5 Final standing questions without a preselection for new workflows, preselected on a second test run and for edits; verify with component tests
- [ ] 4.6 Edit view through the shared pane after a continuation; verify with `EditView` tests

## 5. Integration

- [ ] 5.1 Move `extension-builder-new-tab.spec.ts` and `extension-builder-each-item.spec.ts` to the new loop, replacing their "Go on?" question trick, with the repeat chosen on the confirm card and ended with `builder-end-repeat`; verify both pass
- [ ] 5.2 New end-to-end test on the fixture portal with scripted answers: first instruction, a two-step instruction, a suggestion, a refused "That's everything", a page moved by hand and back, the standing questions, a passing test run; verify it passes
- [ ] 5.3 Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, the extension build with `test:manifest`, and `pnpm e2e`; verify all pass and report any failure as it is
- [ ] 5.4 Adjust the wording of `add-guided-builder` tasks 7.1 and 7.6 to the new loop; verify `pnpm exec openspec validate add-guided-builder` passes

## Workflow follow-up

- The owner builds one real workflow with the new loop and then runs the token test (`add-guided-builder` 6.2).
- Archive this change after `add-guided-builder`.
