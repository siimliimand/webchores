# Design

## Context

See proposal.md for the motivation. What exists today in `apps/extension/src/builder/session.ts`:

- `start` requires a goal and both standing answers, composes the first turn and holds in `first-request`.
- `confirmStep` appends the step to the log, writes a step-result turn with a fresh outline, sets `proposing` and drives the loop. There is no state in which the session waits for the user's own words.
- The model ends the session with `"done": true`; `goalChecks` accepts it (→ `standing-questions`) or sends a refusal turn.
- Repeats: the model sets `"each": true` on a proposal and ends the repeat with `"back": true` (decision-log 037). The frame already reports `similar` (locator, count, names) for every proposed target, but the session drops it unless the model set `each`.
- `pickStop` always sets `proposing` and drives the loop.
- Turns are capped at 60 per session on device and server (decision-log 027).

Differences between existing specs and code, relevant here:

- `add-guided-builder` says the standing questions are asked after the done claim. The code asks on the start screen and again at the end. This change makes the code match.
- Its scenario for five questions says the first three are shown. `parseGuidedAnswer` refuses the whole turn on purpose. The delta follows the code.

## Goals / Non-Goals

**Goals:**
- One loop for instructions, suggestions, fixes and edit continuations.
- No more AI turns than today for the same workflow.
- Sessions stored by the previous version keep working.

**Non-Goals:**
- Trimming the conversation sent with each turn.
- Detecting changes by hand that keep the same address (an open menu, a filter in page state). The cold replay finds those.

## Decisions

### 1. A new waiting status, `next-step`, and one open instruction

The session gains:

- status `next-step`: nothing runs and nothing is sent
- `instruction: { kind: 'user' | 'suggest' | 'fix'; text: string } | null`: what the AI is carrying out now
- `heldTurn: string | null`: text the model has not seen yet (the last step's result, or "went back")

Every way an instruction ends goes through one function, `finishInstruction`, which clears `instruction` and sets `next-step`.

Sending an instruction composes **one** user turn: the held text, the instruction, then a fresh outline. Providers expect alternating roles, so the held result must not become a turn of its own.

*Alternative:* a user-led mode beside the old AI-led mode. Rejected: two loops to test, and the suggest button gives the same result.

### 2. How an instruction ends

| Case | Ends when |
| --- | --- |
| `user`, `fix` | the confirmed step carried `"last": true`, or the model answers `"done": true` |
| `suggest` | one step was confirmed, whatever `last` says, or the model answers `"done": true` |
| any | the user drops it |

`last` is a new optional boolean in `action`. Without it, every one-step instruction would cost a second AI turn only to hear "finished". A wrong `last` is cheap: the user writes what is missing. A missing `last` costs one turn.

`"done": true` keeps its wire name but now means "this instruction is finished". It never reaches the goal checks. The contract text changes accordingly, and `buildDoneRefusedTurn` is removed. If `done` arrives before any step of the instruction ran, `say` is shown above "What next?" so the user learns why.

`back` stays available to the model for instructions such as "go back to the list". It can be one part of a longer instruction, so the model then answers `done` in its next turn.

*Alternative:* ask the user "is this instruction finished?" after each step. Rejected: one more click on every step.

### 3. "That's everything" runs the goal checks locally

New request `builder-finish`, valid only in `next-step`. It runs `goalChecks` over the log. Pass → `standing-questions`. Fail → stays in `next-step` with the failed checks as a panel notice. The check texts are written for the model today ("the goal checks have nothing to accept done on"), so they get wording for users.

A repeat that is still open does not block finishing: `withRepeats` already closes it in the document.

### 4. Start: first step, goal, or both

`builder-start` gains an optional `instruction`; `goal` becomes optional for build sessions; at least one is required.

- With an instruction: `kind: 'user'`.
- With only a goal: `kind: 'suggest'`.

Someone who prefers to describe the whole flow can write it as the first instruction. The first-request gate stays as it is.

`standingAnswers` becomes optional in `builder-start` and nullable in the session. A build session has none until the final pane, where nothing is preselected. Edit sessions keep passing theirs. The prompt's "standing answers" section becomes one line: the product asks about "nothing found" and "several match" itself at the end, so the model must not.

The prompt tells the model that the goal, when given, is only background and that it must do nothing beyond the current instruction.

### 5. Only this one, or every item

The session keeps the frame's `similar` on every click and download proposal as `similar`, separate from `each`. The confirm card shows the choice when `similar` exists, and `builder-confirm-step` gains an optional `each: boolean`. Confirming with `each` sets the proposal's `each`, and the log step is built as today.

- The choice sits on the confirm card, not in a dialog of its own: menu links are "similar items" too, and a blocking question on each of them would be noise.
- Preselected: what the model proposed through `"each": true`, else only this one.
- The existing refusals (a repeat already open, an item that moves money) are computed in the session and only remove the choice. When the model itself asked for `each`, the refusal turn stays.
- For a click, a repeat needs the same list address later. That is checked when going back, as today.

### 6. Ending a repeat without the AI

New request `builder-end-repeat`, valid in `next-step` with an open repeat. It shares the body of `handleBack`, which is split into `goBack(session): { ok, turn } | { ok: false, reason }`. The model path turns the result into turns as today. The panel path stores the turn as `heldTurn`, or shows the reason.

On failure the session is on the list's address without a list. The repeat stays open, and the user can drop back to the item by hand or stop the session.

The status carries `openRepeat: { count } | null`, so the panel can say "You are doing this for one of 12 items".

### 7. Moves made by hand

On entering `next-step` the session stores `restUrl`, the tab's address at that moment. `builder-next-step` compares it with the current address:

- Same → continue.
- Different → nothing is sent. The session stays in `next-step` with `movedByHand: { from, to }` and keeps the typed text. The panel offers "Go back" (loads `restUrl`, then sends) and "Continue anyway" (sends).

Some sites rewrite their address shortly after loading, which is why "Continue anyway" exists and the check never blocks. A `download` or `extract` step does not move the page, so nothing special is needed there.

A lost or closed tab goes through the existing `reattachLostTab` first. When that opens another page, the turn already tells the model.

### 8. Pointing while waiting

"Let me show you" is offered in `next-step`. The picked element and the user's words become the instruction (`kind: 'user'`). `pickStop` must return to the status pick mode was started from: from `next-step` it goes back to `next-step` and sends nothing. The session stores this as `pickFrom`.

The page-moved check applies to a picked element too, before the turn is sent. After "Go back" the pick is void, because its outline id belongs to the other page, and the user points again.

### 9. Fixing a failed replay, and edits

`fixReplay` sets `kind: 'fix'`. The fix turn still counts as an attempt. When it ends, the session waits. The user presses "That's everything" to test again, or adds a step first. The standing answers given before are kept and preselected then.

An edit session starts unchanged (document or continuation). After a continuation is accepted, the edit request is the open `user` instruction, and the same loop follows.

### 10. Panel messages

| Message | Valid in | Effect |
| --- | --- | --- |
| `builder-next-step { text, whenMoved?: 'go-back' \| 'continue' }` | `next-step` | opens a `user` instruction |
| `builder-suggest-step { goal?, whenMoved? }` | `next-step` | opens a `suggest` instruction; stores the goal when given |
| `builder-finish` | `next-step` | decision 3 |
| `builder-end-repeat` | `next-step` with an open repeat | decision 6 |
| `builder-drop-instruction` | `approval`, `confirm`, `questions`, `value`, `screenshot`, `error` | drops the instruction |

Dropping at `confirm` discards the step that ran, as a rejection does. The page may have moved, so `restUrl` is kept from before the instruction's unconfirmed step; the moved-page check then offers the way back. For the same reason `restUrl` is updated on every confirmed step, not only on entering `next-step`.

Dropping is not offered in `effect-question`: whether the step changed something on the site must be answered first.

The panel's "What next?" pane has, in this order: the list of confirmed steps, the open-repeat line, the text box with "Do this", then "Let me show you", "Let AI suggest", and "That's everything".

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | The product asks the standing questions (once, at the end); drafts come from the conversation (instructions instead of one goal); the agent tests its own draft (cold replay started by the user's finish) | Watch workflows in the builder; removing a confirmed step |
| `recorder` | None changed; pick mode is also reachable while waiting | — |
| `privacy-compliance` | None changed; every request stays viewable and masked, and the user's instruction is sent as written, as the goal is today | — |
| `billing` | None changed; trial rules, purposes and caps apply to the same calls | — |

## Risks / Trade-offs

- **[The small model sets `last` wrongly]** → both errors are cheap (decision 2); fixture tests for both; the token test in `add-guided-builder` 6.2 shows how often an extra turn happens.
- **[The AI does more than asked, because it sees the goal]** → the prompt limits it to the instruction, and every step still needs the user's confirm.
- **[More typing for long flows]** → a long first instruction and "Let AI suggest" both avoid it.
- **[Users write real values such as a customer number in an instruction]** → the same exposure as the goal text today. The box says that what is written there is sent to the AI, and the request stays viewable. Values for fields are still asked for separately and stay on the device.
- **[The page-moved check misfires on sites that rewrite their address]** → "Continue anyway" is one click and the typed text is kept.
- **[Conflicts with uncommitted builder work in the tree]** → commit that work before starting group 1.

## Migration Plan

1. Ships in one extension release; no server deploy, no data migration.
2. A session stored by the previous version has no `instruction`, `heldTurn` or `restUrl`. Missing fields read as "none": the open turn continues, the old prompt's `done` leads to `next-step`, and the page-moved check is skipped until the next confirmed step.
3. Rollback is the previous extension build. A session stored in `next-step` is unknown to it and must be stopped and started again.
4. Archive only after `add-guided-builder`: the modified requirements live in that change until then.
