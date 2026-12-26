# Tasks

All groups are in phase 3 (teaching loop).

## 1. Decision and Stop

- [x] 1.1 Record in `docs/decision-log.md` that the AI acts without asking, for every user, and that payments keep one question; name what is reversed (051, 046, "No payments, ever" for building) and correct the Final Plan's payment row; verify the entry names the risks of design "Risks"
- [x] 1.2 A stored stop number read before every AI request, step, item and wait (design decision 2); verify with session tests that nothing starts after Stop, also during looking, a retry wait and a test of other items
- [x] 1.3 "Stop" in the panel on every working state, with the last thing done; verify with panel tests and an e2e test that stops a slow look

## 2. Fix the tools

- [x] 2.1 Looking waits for each item, replays only up to the looked-up read, tells items apart by item and says why it failed; verify with session tests for a close step, a slow preview and one address for all items
- [x] 2.2 Long fields are reported as counts of the user's words; verify with frame and session tests that the text itself is not sent
- [x] 2.3 Steps in an open repeat on the list page are tied to the current item, or refused; verify with a session test that the job title differs for each item of a finished workflow
- [x] 2.4 A stray "for each item" inside an open repeat is dropped, not refused; verify with session tests for a click and a read
- [x] 2.5 The outline puts new content first and shortens long lists; verify with outline tests that an opened preview is inside the first request and the size limit holds

## 3. What the job could not say

- [x] 3.1 `condition` with several `texts` joined by "any", each from the user's words; verify with parser tests and a session test with two filters
- [x] 3.2 `optional` on a read; verify that an item without the value keeps an empty cell
- [x] 3.3 `open: "address"` in the schema, interpreter and adapter; the builder sets it for items that are links, and rows are not keyed by a shared address; verify with schema, interpreter and e2e tests on a fixture list with previews
- [x] 3.4 `loop.skipKnown`, committed with a succeeded run; verify with interpreter and host tests for a second run, a failed run and a test run

## 4. The AI investigates

- [x] 4.1 Facts about each action and failure in the next turn; verify with session tests for no change, a new dialog, a slow page and a failed look
- [x] 4.2 `"try": true`, at most 10 for one step; verify with tests that no step is added and the site boundary holds
- [x] 4.3 The first `stuck` or question after a failure is sent back, and the help card says what was tried; verify with session tests, also for a question only the user can answer
- [x] 4.4 Optional stronger model after a failure, with its prices in the ledger; verify with backend tests for set and unset
- [ ] 4.5 Add the weworkremotely decisions to the eval set and measure the present and two stronger models; record the numbers in the decision log and let the owner pick

## 5. The AI acts by itself

- [x] 5.1 Steps, repeats and result pages run without "Yes"; the panel lists what was done; "take back" and "Only this one" work; verify with session and panel tests
- [x] 5.2 The payment question for the AI's judgement and the fixed check, one payment for each "Yes", never kept as a step; runs still refuse; verify with session tests and an interpreter test that a run does not press "Pay now"
- [x] 5.3 Sent data: the AI says whether something changed, such steps are not kept, kept ones are marked on the approval; verify with session and approval tests
- [x] 5.4 The AI may type a value only when it is in the user's words or an input; never into a password field; verify with tests for both
- [x] 5.5 Warning on the start screen, privacy policy, claims audit, reviewer notes and Help; verify with the claims audit and a panel test

## 6. Whole flow

- [x] 6.1 End-to-end test with a scripted AI on a fixture job list with previews, filters and an optional salary, including Stop; verify with `pnpm e2e`
- [x] 6.2 Typecheck, lint, unit tests, extension build and manifest test pass
- [ ] 6.3 The owner builds the weworkremotely job from its sentence; record turns, cost and every wrong action in `docs/soak-findings.md`

## 7. Faults of the second build

- [x] 7.1 A long list with a "view all" entry or a repeated item is opened by address; verify with `similarItems` tests
- [x] 7.2 A navigation waits for the tab to finish loading, and a failed item is opened from its list once more; verify with `pageLoad` and session tests
- [x] 7.3 The AI gets one turn with the failed step before the user is asked; verify with a session test
- [x] 7.4 An id that was not sent is refused; verify with a session test
- [x] 7.5 The instructions keep a rule's value read when it is not saved; verify with the drafting tests

## 8. Faults of the third build

- [x] 8.1 An item whose address redirects off the sites is skipped, in test runs too; verify with `openAddress` and adapter tests
- [x] 8.2 A list leaves out the odd link, such as an advert; verify with `similarItems` tests
- [x] 8.3 A word rule on a heading or one list link reads the section or list; verify with `wholeField` and session tests
- [x] 8.4 A list bullet is no caption of the next; verify with locator tests
- [x] 8.5 The check of a loaded page skips values that may be missing; verify with a log test
- [x] 8.6 The AI is told when the shown item does not meet its condition, and how to match the site's words; verify with a session test
