# Design

## Context

See proposal.md for the motivation. What the code does today:

- `matchesMoneyWording` (`recorder/moneyWording.ts`) matches 13 English words anywhere in an element's name or nearby text. `classifyEffect` uses it before it looks at the kind of step, so it also blocks reading. `groupBlock` applies it to all names of a group before the action is known.
- Only building and recording use it. Nothing checks a click during a run.
- `pickAction` makes steps without the AI and marks the session `ownStep`. Three of its actions have no counterpart for the AI: `read-rows` (`extras.inRows`), `condition` with `more` (`extras.further`) and `next-pages` (`proposeNextPages`). `handleParsed` refuses `next-pages` answers outright.
- `removeStep` cuts off everything after a step that moves the page. `rewindToFailure` can already run the steps before a given one again in a new tab, without downloads and saved rows, but it removes the rest.
- `pickStart` drops an open step through `dropOpen`, behind the button "Point at something else". It is refused during `proposing` and `effect-question`.
- `drive` sends outside the store lock. Its third phase checks only the workflow id, so it would accept the answer to a request the user gave up. While a send is open, `driving` makes a second `drive` return at once.
- The AI gets a group's size and never its names (privacy rule of `add-point-first-building`).

## Goals / Non-Goals

**Goals:**
- One way to make a step on the page: point, describe, confirm.
- The AI's judgement decides ordinary cases; code decides the few that must never go wrong.

**Non-Goals:**
- AI at run time.
- Letting the user override the fixed list.
- Judging payment buttons in every language by fixed phrases. While building, the AI covers other languages.
- A higher turn cap.
- Adding a step between two others, or changing their order.
- Picking a single step in an approved workflow. Such a workflow is changed in words, as today.

## Baseline Coverage

| Capability | Implemented here | Deferred |
| --- | --- | --- |
| `recorder` | Money-moving actions cannot be confirmed as read-only (narrowed) | All others unchanged |
| `workflow-interpreter` | None of the baseline; one requirement added | All others unchanged |
| `teaching-loop` | None of the baseline; requirements of earlier guided-builder changes are modified | All others unchanged |

## Decisions

### 1. The judgement is part of the proposal

`action` gets `"money": { "moves": boolean, "why": "<short reason>" }`. The parser requires it for `click` and `download`, and refuses an answer without it. The prompt says that opening or showing a page about payments is not moving money, and that the user's words can explain an unclear button.

`moves: true` ends the instruction with the reason as the notice. It is not sent back to the AI, which would only invite it to change its mind. If the AI was wrong, the user points again and explains ("this only shows the history").

*Alternative:* a second request that only judges. Rejected: it doubles the requests, and the same model sees the same data.

### 2. A small fixed list stays

`isClearPaymentName(name)` replaces `matchesMoneyWording` as the hard block. It matches:

- the whole name: "pay", "payment", "checkout", "donate", "subscribe";
- "pay" followed by an amount or currency;
- phrases: "pay now", "pay bill", "place order", "confirm payment", "submit payment", "make payment", "make a payment", "send money", "buy now", "confirm purchase", "complete purchase", "confirm order";
- the Estonian "maksa", "kinnita makse" and "vormista ost", because the first users work on Estonian sites.

It looks at the element's own name only. It applies to any step that clicks (`click`, `download`, `next-pages`), so calling a payment button a "download" does not get around it. Elements with an `http(s)` `href` are exempt, because opening an address does not normally pay. Links without one (`#`, `javascript:`) count as buttons. A `#/…` or `#!/…` address is a view of a page that routes by itself, so it counts as an address.

After the review of the money check (8.4) the name is read the way the page shows it: through slots and shadow roots, with words split over elements joined, and with icons, hidden text and screen-reader words left out once. A label stands for its button, and the inner button of a component for the component. The bare nouns "payment" and "checkout" count only on a button, and no bare name counts on a tab, a radio button or a similar choice. "Pay" with a number counts as an amount only when the number has a currency or follows "pay" at the start and is no year or period ("Pay 2024", "Holiday pay 06/2025"). Not seen: words drawn by a style sheet or in a picture, closed shadow roots, and an element whose script listens only on something around it.

*Why not trust the AI alone:* the AI reads text from the page, which can mislead it; it would judge its own proposal; and a wrong payment cannot be undone.

### 3. Groups

`groupBlock` keeps only the open-repeat reason. When a step that clicks is proposed for a chosen group, the device checks every name with the fixed list. A match refuses the step and names the element; pointing goes on with the same group, so the user can click it in the page to take it out. The AI judges the picked element only, because it does not get the other names.

The report of a group has names but no `href`s, and names only for the first 200 members. The frame therefore checks every member itself, web links left out, and reports the names of the payment buttons it found with the group.

### 4. The same check during a run

The check runs in `applyEvent`, right before `el.click()`, because only the page knows the name at that moment. It answers with a distinct result. The interpreter maps it to a new failure code without `pageChanged`, which makes it neither repairable nor retried. What a download step had armed is let go. The interpreter stays pure: it only gets the result.

The phrase list moves to a module that content scripts and the recorder can both import.

### 5. The recorder

No AI takes part in a recording. Clear payment buttons keep the lock. `needsEffectAnswer` also returns true when a non-link's own name holds a word of the old wide list, so the user decides. It is computed from the stored name and role, and the recording format stays as it is. Existing recordings with `moneyLocked` keep their lock; recording again clears it.

Because only the role is stored, a link that leads to no address ("#") and holds another money word is not asked about unless it sent data. A clear payment phrase on it locks, because the page side decides that while recording.

### 6. What the quick actions did becomes AI answers

| Was | AI answer | Checked by the extension |
| --- | --- | --- |
| Open, Download | `click`, `download` | as today |
| Read the value | `extract` with a name | name is free; the user can change it on the card |
| Read it in each row | `extract` with `"each": true` | group was chosen; rows found as today |
| Add a condition | `condition` | as today |
| Add a comparison | `condition` with `"further": true` | a condition is open, no step follows it, at most ten |
| All result pages | `nextPages` | `pickedPager` is true; `proposeNextPages` as today |

The instruction turn tells the AI which of these are possible now (group chosen, condition open, pager picked), so it does not guess. `pickAction`, `builder-pick-action`, `pickActionsFor` and the `PickedActions` component are removed. `ownStep` stays for "Save a row", which also uses it.

`pickedPager` is cleared with the pick, so it is copied to the instruction when the description is sent.

### 7. Cancel

A new `cancelStep` replaces the button that called `pickStart` to drop a step. It accepts every state of an open step: `pick` with a picked element, `first-request`, `proposing`, `approval`, `confirm`, `effect-question`, `questions`, `value`, `screenshot` and `error`. It calls `dropOpen`, which arms pointing again.

- **While the AI works:** each send gets a `requestId` in the session. Cancelling clears it. The third phase of `drive` drops an answer whose id no longer matches. The unanswered user turn is removed from `turns`, and its held text is kept for the next one, so the conversation stays well formed.
- **A new description before the old answer is back:** after dropping a stale answer, `drive` looks again and goes on when a user turn is waiting. Otherwise the new request would never be sent, because `driving` was still set.
- **While an action runs on the page:** the store is locked and the click cannot be taken back. The button is disabled until the card changes.
- **After the step ran:** `keepRestUrl` is already used by `dropOpen`, so the existing "page has changed" notice offers the way back.

A cancelled request still counts as a turn, because it was sent and may have been paid for. "Stop the session" stays as a separate, quieter button. Cancel is never shown when no step is open.

### 8. Changing a confirmed step

`changeStep(stepId)` stores `session.change` with the whole log (`logBefore`) and where the session stood (tab, open path, tried repeats and so on). While the change is open, `session.log` ends before the changed step, and the panel shows `logBefore`. Every way out without a change (cancel, a page that cannot be reached, the turn limit) puts both back. A worker restart goes on with the stored change.

1. **Go there.** The re-running part of `rewindToFailure` becomes a shared function that returns how far it got instead of cutting the log. It works in a new tab, so the tab that was left still shows the place of the next step and cancelling goes straight back to it. Of two paths it takes the one the page leads to, or the one the changed step is in. For a step inside a repeat it opens the item the repeat was built on.
2. **Show again.** Pointing is armed and the old element is outlined. The user points and describes as for a new step. The AI gets the old step's one-line description and that this one replaces it.
3. **Replace.** The confirmed step takes the old id and keeps its place in a repeat, path or condition. A read keeps its name unless the user changes it, so rows and conditions stay valid.
4. **Check the rest.** Later steps run again in order. Steps that click, type or choose are run. For reads, downloads and rows only the element is looked up. At the first failure the user chooses to remove from there on or to restore `logBefore`. Steps of a path the shown page does not lead to cannot be checked: they are kept and named as not tested, like a path built without a fitting page.

Code that asks for the end of the log (`openRepeat`, the step number, the open condition) must look at the log up to the changed step while `session.change` is set. Because `session.log` is cut, all of it does so without knowing about the change. Only the names in use come from `logBefore`. The rules for putting the new step in place are pure functions in `builder/change.ts`.

A step that started a repeat and no longer does, or the other way round, changes what the later steps mean. The steps of that repeat are then treated as not working, without running them.

In-place changes (`editStep`) touch only the log: the name with every `{{name}}` that uses it, the comparison through the code behind `editCondition`, and the file name. They use no AI, because nothing new is done on the page.

*Alternative:* remove the step and everything after it, then build again. Rejected: that is today's behaviour, and each step built again now costs an AI request.

## Risks / Trade-offs

- [Running steps again repeats approved clicks, such as a search] → The failed-test path already does this. Steps that were answered "changes something" are never in the log.
- [The site shows other content than when the step was made] → The user is told which step stopped it, and the old workflow stays as it was.

- [Each step needs a request: slower, costs tokens, and 60 turns are used up sooner] → The owner chose this. The panel already shows the turns used. The cap is reviewed after the soak test.
- [No AI route or no quota means no new step on the page] → The error card already names the cap and the own-key route. Confirmed steps are kept.
- [The AI wrongly allows a payment button that is not on the list] → Buttons still need the user's approval before they run, also when the step is a download, and so do links without an address; and the effect question follows when data was sent. During a run only the fixed list protects, so an unlisted payment button the user approved would be pressed.
- [A plain link that buys at once] → The AI judges links too. During a run links are not checked. Same accepted risk as in the decision log for links that change something.
- [The AI wrongly refuses] → The reason is shown, and the user can explain in the next description.
- [An approved workflow clicks a listed button] → It fails from now on. That is intended, and the reason names the button.

## Migration Plan

1. Sessions stored by an older version have no `requestId`. A missing id on an open request counts as stale only after a cancel, so they continue.
2. Panel and background ship together. A message of the removed type from a panel that is still open gets the usual "unknown message" answer.
3. Rollback is the previous extension version. Workflow documents do not change.
