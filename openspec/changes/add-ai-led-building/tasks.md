# Tasks

## 1. Can the AI lead?

- [x] 1.1 Record the decision in `docs/decision-log.md` (amends 034, 038, 043, 046 and 024, "which AI"); verify that it names what is reversed and why asking before a step runs makes the difference
- [x] 1.2 Collect masked outlines, sentences and right answers for the 8 jobs of design decision 1, at least 40 decisions; verify that no real personal data is in the files
- [x] 1.3 First version of the new answers and the prompt in `packages/drafting` (design decisions 3 and 4), next to the old contract; verify with parser tests for every answer and for each refusal
- [x] 1.4 A script that asks a model for every decision and prints right, wrong and unusable answers, turns and cost; verify with a fake provider
- [x] 1.5 Run it on the present model and at least two others, with the owner's AI access; record the numbers and the chosen model in the decision log, and stop for the owner when none reaches the bar

## 2. Account without dead ends

- [x] 2.1 The error `not_connected` instead of `plan_required` without a device token, in building, editing and repair; verify with tests that no text about a plan is shown without an account
- [x] 2.2 Connection request in the extension: nonce, 10 minutes, one use, sender check; verify with tests for a wrong page, an old nonce, a second use and no started request
- [x] 2.3 The page `/connect` in the web app for sign-in, sign-up, an unverified email and the button with the account's name; verify with web tests for each
- [x] 2.4 "Create a free account" in the panel, with the sentence kept and the session started afterwards; verify with panel tests and an e2e test against the test backend
- [x] 2.5 Correct "everything already works without it" on the Account page; verify with the claims audit
- [x] 2.6 A fresh reviewer checks groups 2.1 to 2.4 for pairing to a wrong account; verify that every finding is fixed or answered

## 3. Less to read and choose

- [x] 3.1 The AI setting in storage with hosted as default, and Settings, "Advanced" with keys and the choice; verify that an existing key user keeps the key as the choice
- [x] 3.2 Start screen with the sentence, the site, the line about page text and one button; verify with panel tests, also for a page that cannot be used
- [x] 3.3 One "Details" line for request text, costs and turns, and the notice at 10 turns left; own-key first request with its text closed; verify with panel tests
- [x] 3.4 One first-run card, the rest in Help; verify with the onboarding tests and the claims audit
- [x] 3.5 Default standing answers, their sentences on the approval, and the place to change them; verify with tests that the final questions are gone and an edit keeps earlier answers
- [x] 3.6 A switch for the early check on the approval instead of the text about `"earlyCheck": false`; verify with a panel test that switching it off is stored
- [x] 3.7 Test for the words of design decision 11 on the cards a new user meets; verify that it fails on "element"

## 4. The AI leads

- [x] 4.1 Group numbers and the pager mark in the outline; verify with frame tests that no extra text is added and the size limit holds
- [x] 4.2 The turn after each step: sentence, corrections, steps, open repeat, unsaved values, fresh outline; verify with a test that no read value is in it
- [x] 4.3 The loop without waiting: start, propose, ask, run, check, next; verify with session tests that nothing is clicked before "Yes" and that a read shows its value
- [x] 4.4 The question's sentence made by the extension for every kind of step; verify with tests for link, button, download, read, type, condition, every item and result pages
- [x] 4.5 The question card with "Yes", "No", "Let me show you", the last result and "Undo"; verify with panel tests and screenshots at 320 px, light and dark
- [x] 4.6 "Did this work?" only after a failed check; verify with session tests for each of the three checks
- [x] 4.7 A stored session of the older version opens with its steps; verify with a test for each old state

## 5. Corrections and help

- [x] 5.1 The help card with words, pointing or both for "No", stuck, take-over and undo; verify with panel tests that one of the two is enough
- [x] 5.2 The AI must use the pointed element, and gets the words; verify with session tests for words only, pointing only and both
- [x] 5.3 Refused steps are remembered and not shown again; verify with tests for the same step, the same element on another page, and an element the user pointed at
- [x] 5.4 Help after `stuck`, two unusable answers and two refused repeats, and the request to point after two "No"; verify with session tests that no further request is sent
- [x] 5.5 Letting the user act on the page and the AI go on; verify with an e2e test with a cookie banner
- [x] 5.6 The answer `back`, asked before it happens; verify with session tests for an item just opened, a page with steps made on it, and the cases that are sent back
- [x] 5.7 Answers to questions travel with a fresh outline, and going back by hand is noticed; verify with a session test
- [x] 5.8 A repeat that reads rows cannot open an item, and refusals carry the AI-led answer format; verify with session tests

## 6. Lists, pages, saving and the end

- [x] 6.1 `each` without a choice by the user, also inside an item, with "Only this one" on the card; verify with session tests for a list, a nested list, no similar items and a payment button among them
- [x] 6.2 `itemDone` as a question; verify with tests for "Yes", "No" with words, nothing done yet, and a list that is gone
- [x] 6.3 `nextPages` after a repeat without being asked; verify with tests for numbers, a next link, "only the first page", and a list not found
- [x] 6.4 `save` opens the saving card with the wanted values ticked and a named kind of file preselected; verify that no request holds a file name and that the user must choose the place
- [x] 6.5 The saving card asks for the place first; verify with screenshots at 320 px and the existing saving tests
- [x] 6.6 `finished` with the list of the whole job and "Something is missing"; verify with tests for goal checks that fail and values not saved
- [x] 6.7 A failed test run goes back to the step and the AI proposes it again with the reason; verify with session tests

## 7. After building

- [x] 7.1 "How often?" after the approval; verify with panel tests for each choice and for none
- [x] 7.2 Editing an approved workflow and changing a confirmed step with the same cards; verify with session and e2e tests
- [x] 7.3 "Fix it" without a choice of AI or notes, with one question and the help card; verify with the repair tests that the rules for applying itself are unchanged

## 8. Whole flow

- [x] 8.1 End-to-end tests with a scripted AI: one file; title and salary of every ad on all pages into a file; a wrong proposal corrected by words, by pointing and by both; a stuck AI; verify with `pnpm e2e`
- [ ] 8.2 Remove the old flow, its texts and its answers; verify that typecheck, lint, all unit tests, the build and its manifest test pass
- [x] 8.3 Privacy policy, reviewer notes, store claims and Help say that the AI leads and what is sent; verify with the claims audit
- [ ] 8.4 The owner builds the cvkeskus.ee job with one sentence; record the number of "No", of requests and the cost in `docs/soak-findings.md`
- [ ] 8.5 Three people who are not technical and have not seen the product each build one job without help; at least two finish, and every place of doubt is noted in `docs/soak-findings.md`

## 9. The AI looks before it asks (design decision 12)

- [x] 9.1 The answers `lookAround`, `onlyWhen` and `drop` in the contract and the prompt; verify with parser tests for each and for each refusal
- [x] 9.2 The page's captions with their short texts as a frame command; verify with frame tests that password and form fields and long texts are left out
- [x] 9.3 Looking at other items without adding steps, the stored pages, a second caption and the user's own example; verify with session tests
- [x] 9.4 The card with the texts to tick and the one check it makes; verify with panel and session tests, and that the made workflow reads either caption
- [x] 9.5 The guards: look before asking, nothing filters, steps tried on other items, taking a step out; verify with session tests for each
- [x] 9.6 Old ids are not demanded, a page's title is no caption, the address is ticked, and a missing Google is said; verify with a test for each
- [x] 9.7 Privacy policy, claims audit and decision log; verify that every claim names its code
- [ ] 9.8 A run says when the field holds a text that was not there while building (needs a field in the workflow format); verify with interpreter tests
- [ ] 9.9 Measure the changed prompt again (decision 056) with decisions for these answers in the set
