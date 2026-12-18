# Design

## Context

See proposal.md for the motivation. What the code does today:

- `builder/session.ts` waits in `pick` after each step. `pickChoice` sends the words with the picked element, and `handleParsed` refuses `row`, `back` and any target other than `instructionTarget`.
- A step that only opens or reads runs at once and is confirmed afterwards; a button waits for approval before and is confirmed again afterwards.
- Finding similar items, the pager, the way back to a list, rows and the saving card all exist (`similarItems`, `proposeNextPages`, `wayBack`, `openSaving`). Only the user may start them.
- `drive` keeps the conversation, sends outside the store lock and ignores late answers. The cap is 60 turns for a session.
- Decision 043 took the lead away from the AI after a session in which it ended a repeat too early and chose wrong elements. At that time steps ran before the user was asked.
- Production uses a low-cost model (decision 026). It has never been measured at choosing elements by itself.
- `google/pick.ts` already accepts an answer from our own web page with a one-time nonce of at most 10 minutes.
- The hosted provider refuses without a device token and reports this as `plan_required`.

## Goals / Non-Goals

**Goals:**
- The user answers questions a person can answer by looking at the page.
- Reuse the session's machinery; change who starts each move.
- Nothing is pressed before "Yes".

**Non-Goals:**
- AI at run time, or several steps confirmed at once.
- Paths, named tabs and pauses made by the AI. Their buttons stay, under "More".
- Fewer trial runs for workflows that ask for a value (a separate change).
- A new page for building outside the side panel.

## Baseline Coverage

| Capability | Implemented here | Deferred |
| --- | --- | --- |
| `teaching-loop` | The product asks the standing questions (changed) | All others unchanged; requirements of earlier builder changes are modified |
| `onboarding` | First-run guide; profile advice (both changed); the switch of "Approval warns about the early check" | Scheduling expectations, refusals: unchanged |
| `repair-and-autonomy` | A failed step offers repair or hand-over (the way in) | All others unchanged |
| `device-sync` | None of the baseline; one requirement added | All others unchanged |
| `privacy-compliance` | Own-AI routes send only what the user sees (kept) | All others unchanged |

## Decisions

### 1. Measure first, then build the panel

The risk is that the model picks wrong elements. Before any panel work, a script replays recorded page outlines with the wish and the steps so far, and compares the answer with the known right step. It uses at least 40 decisions from 8 jobs: one file, a file per item, values from a list, values from opened ads, result pages, a condition, a nested list, and one job that cannot be done. Pages are in English and Estonian.

The bar for a model: the right step in at least 80 % of decisions, a list or pager recognised in at least 90 % of the cases that have one, and in no case an invented element shown to the user (device checks count). The cheapest model that reaches it is used for `build-step`. If none does, the owner decides before group 4 starts. Groups 2 and 3 do not depend on it.

*Alternative:* ship and watch. Rejected: a wrong first proposal is exactly what makes this audience leave.

### 2. One question for each step, asked before

`Yes` is both approval and confirmation. The order is: propose, check on the device, mark, ask, run, check, keep. The sentence on the card is composed by the extension from the step and the element's name; the AI's `say` is shown only as a smaller addition. That way the question always says what will really happen, also when page text misled the AI.

A read runs before the question, because it changes nothing and its value is what the user can judge. After "Yes", a step whose checks pass is kept and the next turn is sent. Only a failed check asks again ("Did this work?").

The last step's result stays on the next card with "Undo". Undo uses `removeStep` and the return to the earlier page.

*Alternative:* ask before and after. Rejected: twice the clicks, and the second question is the next proposal's context anyway.

### 3. New answers in the contract

| Answer | Meaning | Device check |
| --- | --- | --- |
| `action`, `condition` | as today; the target may be any id of the latest outline | id exists; money checks; not refused before |
| `action` with `each` | the AI sees a repeated job | the frame finds the similar items; fewer than 2 is sent back |
| `itemDone` | nothing more to do on this item | a repeat is open and more than its opening step was done |
| `nextPages` | go through the result pages | a repeat just ended; the next page has the list |
| `save` | names of read values, and the kind of file if the user named one | the values were read in this scope; opens the saving card |
| `stuck` | what it looked for, in plain words | opens the help card |
| `finished` | the job is covered | goal checks and loose ends; otherwise sent back with what is missing |

`row`, `back` and `done` leave the contract. When the user pointed, the old rule stays: the target must be that element.

### 4. What the AI is told

Each turn has the user's sentence as the job to do (today it is "background only"), all corrections so far, the numbered confirmed steps, whether a repeat is open and at which level, names of values read and not saved, and a fresh outline. A read is reported as "read", never with its value.

The device adds two hints it can know without the AI: the outline's entries that belong to one group get the same group number and its size, and entries that look like a pager are marked. This makes lists visible to a weak model without sending more text than today.

### 5. Stuck

The help card opens on `stuck`, on the second unusable answer in a row, and when an answer repeats a refused step twice. It has one text field, pointing that is already on, and "Send". The same card serves "No", "Let me show you" and undo, with another heading. After two "No" for one step its heading asks for pointing.

Refused steps are kept as page address without query, step kind and locator. They are dropped when the user points at that element.

### 6. States

`pick` becomes `help` (reason: `no`, `stuck`, `take-over`, `undo`). `confirm` is used only for a failed check. `approval` is the question card for every step. `next-step` goes. `first-request` stays for own keys only, with the text closed. A session stored by the older version opens on the help card with its confirmed steps.

Changing a confirmed step and editing an approved workflow use the same loop and the same cards.

### 7. Saving

`save` opens the existing card with the wanted values ticked. The card gets a plain heading, "Where should I save title and salary?", and shows the places first; matching columns, overwriting and the example row come after a place was chosen. The AI gets no file or header names, as today.

### 8. The start and the account

The start screen has the sentence, the site, the line about page text, and one button. The click asks Chrome for the site first, because the prompt needs the click. Own-key or hosted comes from a stored setting, hosted by default.

Not connected: the panel keeps the sentence and opens `/connect#ext=…&nonce=…`. The page signs the user in or up, waits for the verified email, shows the account and "Connect this Chrome". It then gets a pairing code from the existing endpoint and sends it with the nonce to the extension. The extension checks sender, nonce, age and single use like `acceptPick`, pairs, and starts the waiting session. Access to our server is asked for in the panel's click, before the page opens. The nonce is in the fragment, so it reaches no server log.

`plan_required` without a token gets its own error, `not_connected`, so a missing account is never reported as a missing plan.

*Alternative:* building without an account for the first workflow. It would be simpler for the user, but the spending caps (decision 025) are per account; without one they can be reset by reinstalling. Worth its own decision later.

### 9. Names and defaults

The AI suggests the workflow's name with its first answer; until then it is the first words of the sentence. Both standing answers default to `ask`, which never loses anything: the run waits and asks.

After approval the panel asks "How often?" with the existing schedule form: only when I start it, every day, every week, every month.

### 10. Repair

"Fix it" starts the repair with the stored AI setting and no notes. The proposal card shows one sentence for the changed step, "Yes" and "No"; the diff is under "Details". The rules on what may apply itself are untouched: "Yes" leads to the approval when the rules ask for one. "Show it myself" is the existing hand-over, with the help card's wording.

### 11. Words

No card uses these words: element, outline, locator, session, turn, route, hosted, key, draft, replay, background, pair. A test goes through the texts of the cards a new user meets and fails on them. "Workflow" stays, because the store page and the website use it.

## Risks / Trade-offs

- [The model proposes wrong steps and the user is tired by "No"] → measured first (decision 1); after two "No" the panel asks for pointing; the user can lead the whole way.
- [Users press "Yes" without looking] → the sentence is made by the device, payment buttons stay blocked, the effect question stays, and the whole job is shown and approved at the end.
- [Text on a page tells the AI what to do] → the outline stays marked as data, answers are limited to the contract, and nothing is pressed without "Yes".
- [More AI requests, because the AI also decides about lists, pages and the end] → "Yes" and the result travel in one turn. The measurement records turns and cost for each job; the caps of decision 025 are checked against them.
- [An account before the first step loses people] → asked after they wrote what they want; no typed code; the session starts by itself afterwards.
- [Sign-up emails do not work yet] → the account part is released only after Postmark is live (owner task 1.1).
- [A large change in a 4,800-line session] → the states and answers change; the code that carries out steps does not. The pointing tests stay as tests of the help card.

## Migration Plan

1. Release groups 2 and 3 on their own: they help the present builder too. Deploy the web page before the extension that opens it.
2. Groups 4 to 8 are behind a development setting until the measurement and the owner's test are passed, then they replace the present flow in one release.
3. Going back means releasing the version before; stored workflows do not change. A running session opens with its confirmed steps.
