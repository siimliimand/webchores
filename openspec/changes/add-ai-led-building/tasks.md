# Tasks

## 1. Can the AI lead?

- [ ] 1.1 Record the decision in `docs/decision-log.md` (amends 034, 038, 043, 046 and 024, "which AI"); verify that it names what is reversed and why asking before a step runs makes the difference
- [ ] 1.2 Collect masked outlines, sentences and right answers for the 8 jobs of design decision 1, at least 40 decisions; verify that no real personal data is in the files
- [ ] 1.3 First version of the new answers and the prompt in `packages/drafting` (design decisions 3 and 4), next to the old contract; verify with parser tests for every answer and for each refusal
- [ ] 1.4 A script that asks a model for every decision and prints right, wrong and unusable answers, turns and cost; verify with a fake provider
- [ ] 1.5 Run it on the present model and at least two others, with the owner's AI access; record the numbers and the chosen model in the decision log, and stop for the owner when none reaches the bar

## 2. Account without dead ends

- [ ] 2.1 The error `not_connected` instead of `plan_required` without a device token, in building, editing and repair; verify with tests that no text about a plan is shown without an account
- [ ] 2.2 Connection request in the extension: nonce, 10 minutes, one use, sender check; verify with tests for a wrong page, an old nonce, a second use and no started request
- [ ] 2.3 The page `/connect` in the web app for sign-in, sign-up, an unverified email and the button with the account's name; verify with web tests for each
- [ ] 2.4 "Create a free account" in the panel, with the sentence kept and the session started afterwards; verify with panel tests and an e2e test against the test backend
- [ ] 2.5 Correct "everything already works without it" on the Account page; verify with the claims audit
- [ ] 2.6 A fresh reviewer checks groups 2.1 to 2.4 for pairing to a wrong account; verify that every finding is fixed or answered

## 3. Less to read and choose

- [ ] 3.1 The AI setting in storage with hosted as default, and Settings, "Advanced" with keys and the choice; verify that an existing key user keeps the key as the choice
- [ ] 3.2 Start screen with the sentence, the site, the line about page text and one button; verify with panel tests, also for a page that cannot be used
- [ ] 3.3 One "Details" line for request text, costs and turns, and the notice at 10 turns left; own-key first request with its text closed; verify with panel tests
- [ ] 3.4 One first-run card, the rest in Help; verify with the onboarding tests and the claims audit
- [ ] 3.5 Default standing answers, their sentences on the approval, and the place to change them; verify with tests that the final questions are gone and an edit keeps earlier answers
- [ ] 3.6 A switch for the early check on the approval instead of the text about `"earlyCheck": false`; verify with a panel test that switching it off is stored
- [ ] 3.7 Test for the words of design decision 11 on the cards a new user meets; verify that it fails on "element"

## 4. The AI leads

- [ ] 4.1 Group numbers and the pager mark in the outline; verify with frame tests that no extra text is added and the size limit holds
- [ ] 4.2 The turn after each step: sentence, corrections, steps, open repeat, unsaved values, fresh outline; verify with a test that no read value is in it
- [ ] 4.3 The loop without waiting: start, propose, ask, run, check, next; verify with session tests that nothing is clicked before "Yes" and that a read shows its value
- [ ] 4.4 The question's sentence made by the extension for every kind of step; verify with tests for link, button, download, read, type, condition, every item and result pages
- [ ] 4.5 The question card with "Yes", "No", "Let me show you", the last result and "Undo"; verify with panel tests and screenshots at 320 px, light and dark
- [ ] 4.6 "Did this work?" only after a failed check; verify with session tests for each of the three checks
- [ ] 4.7 A stored session of the older version opens with its steps; verify with a test for each old state

## 5. Corrections and help

- [ ] 5.1 The help card with words, pointing or both for "No", stuck, take-over and undo; verify with panel tests that one of the two is enough
- [ ] 5.2 The AI must use the pointed element, and gets the words; verify with session tests for words only, pointing only and both
- [ ] 5.3 Refused steps are remembered and not shown again; verify with tests for the same step, the same element on another page, and an element the user pointed at
- [ ] 5.4 Help after `stuck`, two unusable answers and two refused repeats, and the request to point after two "No"; verify with session tests that no further request is sent
- [ ] 5.5 Letting the user act on the page and the AI go on; verify with an e2e test with a cookie banner

## 6. Lists, pages, saving and the end

- [ ] 6.1 `each` without a choice by the user, also inside an item, with "Only this one" on the card; verify with session tests for a list, a nested list, no similar items and a payment button among them
- [ ] 6.2 `itemDone` as a question; verify with tests for "Yes", "No" with words, nothing done yet, and a list that is gone
- [ ] 6.3 `nextPages` after a repeat without being asked; verify with tests for numbers, a next link, "only the first page", and a list not found
- [ ] 6.4 `save` opens the saving card with the wanted values ticked and a named kind of file preselected; verify that no request holds a file name and that the user must choose the place
- [ ] 6.5 The saving card asks for the place first; verify with screenshots at 320 px and the existing saving tests
- [ ] 6.6 `finished` with the list of the whole job and "Something is missing"; verify with tests for goal checks that fail and values not saved
- [ ] 6.7 A failed test run goes back to the step and the AI proposes it again with the reason; verify with session tests

## 7. After building

- [ ] 7.1 "How often?" after the approval; verify with panel tests for each choice and for none
- [ ] 7.2 Editing an approved workflow and changing a confirmed step with the same cards; verify with session and e2e tests
- [ ] 7.3 "Fix it" without a choice of AI or notes, with one question and the help card; verify with the repair tests that the rules for applying itself are unchanged

## 8. Whole flow

- [ ] 8.1 End-to-end tests with a scripted AI: one file; title and salary of every ad on all pages into a file; a wrong proposal corrected by words, by pointing and by both; a stuck AI; verify with `pnpm e2e`
- [ ] 8.2 Remove the old flow, its texts and its answers; verify that typecheck, lint, all unit tests, the build and its manifest test pass
- [ ] 8.3 Privacy policy, reviewer notes, store claims and Help say that the AI leads and what is sent; verify with the claims audit
- [ ] 8.4 The owner builds the cvkeskus.ee job with one sentence; record the number of "No", of requests and the cost in `docs/soak-findings.md`
- [ ] 8.5 Three people who are not technical and have not seen the product each build one job without help; at least two finish, and every place of doubt is noted in `docs/soak-findings.md`
