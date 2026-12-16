# Design

## Context

See proposal.md for the motivation. What the code does today:

- `start` composes the first AI turn from an instruction or a goal and holds in `first-request`. There is no state in which a session exists without a pending request.
- Waiting is `status: 'next-step'`; pointing is `status: 'pick'` with `pickFrom: 'next-step'`. Every user control (`finish`, `endRepeat`, `tryRepeat`, `addRow`, `removeStep`) refuses outside `next-step`.
- `pickAction` already makes open, download, read and condition steps without the AI. `pickChoice` sends words with the element. `drive` then loops until the AI says `last` or `done`.
- `goBack` and `tryItem` ask `openRepeat(log)` which repeat they are in, so neither works for an ended one.
- Removing "Back to the list" only changes the log; the tab stays on the list. In the 2026-12-16 session the AI then opened the same ad as an extra step, which the finished workflow cannot repeat.
- The panel gets steps as finished sentences (`steps: string[]`), so it cannot group them.

## Goals / Non-Goals

**Goals:**
- One loop for the first step, later steps, edits and repairs: point, choose or describe, confirm.
- A list job with conditions, rows and pages needs no AI request.

**Non-Goals:**
- Editing or reordering confirmed steps in place.
- Sessions with no AI route at all: the route is still chosen at the start, because a description may need it.
- A trial on page 2 of the results. Opening it is already checked when the pages are added, and trying covers the items.
- Reading inside several repeats into one row.

## Decisions

### 1. Waiting and pointing become one state for the user

`finishInstruction` arms pick mode and the session rests in `pick` with `pickFrom: 'next-step'`. A pause sets `next-step`, which now only means "pointing is paused". A helper `isWaiting(session)` (`next-step`, or `pick` from `next-step`) replaces the status check in all user controls; those that change the page disarm first and arm again afterwards.

When arming fails (page still loading, a tab without access), the session rests in `next-step` with the reason and the button "Point at the next element". Nothing is lost and no error state is entered.

Pick mode is armed again after a page load, since a new document has no pick mode. The frame's ready message is the trigger, and only while the session is in `pick`.

*Alternative:* keep "What next?" with one big "Point" button. Rejected: it is an extra click for every step, and the owner asked for pointing not to be a choice.

### 2. The first AI request comes with the first description

`start` saves the session with no turns, arms pointing and sends nothing. The session start prompt (contract, rules, goal, outline) is composed when the first description is sent, with the picked element in it. The first-request gate moves there unchanged: the full text is shown before it leaves the device. A session made by actions only never sends a request.

`turns.length === 0` decides between the start prompt and the next-instruction turn. Steps made before by pointing travel as held text, as today.

### 3. One element, one step

The picked element's id is kept as `session.instructionTarget` for the open instruction. The session, not the prompt, enforces the rule:

| Answer | Result |
| --- | --- |
| action or condition on the target | runs as today |
| action or condition on another id | refused: "use the picked element, or ask the user to point at another one" |
| `back`, `row`, `nextPages`, `each` the user did not choose | refused, naming the user's button |
| questions, more outline, `done` | as today |

After an outline refresh ids change. The frame owns the live index, so the target is looked up again through its locators; if it is gone, the instruction ends with a notice to point again.

Any confirmed step ends the instruction, whatever `last` says. The parser keeps accepting the old answer forms so that a model that uses them gets a useful refusal. The prompt no longer describes them.

After two refusals in one instruction, it ends with the notice "The AI could not do this with the element. Choose an action, or describe it differently." This bounds cost without new counters.

The instruction also ends, with a notice to point again, when the element can no longer be trusted: the user rejects a step that already changed the page, the step's effect is "changes something", the tab was lost, or the page was rebuilt. The outline is refreshed at the moment a description is sent (`builder-outline` with `keep`), so the AI sees the page as it is now and the picked element keeps its place in it.

*Alternative:* let the AI act on elements near the picked one. Rejected: "near" is how "Töö aeg" was checked instead of "Töö tüüp".

### 4. Result pages are an action

`pickAction { action: 'next-pages' }` calls the existing `handleNextPages` with the picked id. It is offered when `closedRepeatAtEnd(log)` is not null and the element lies in a pager, which the existing `builder-pager` command answers at pick time.

### 5. Repeats are passed, not looked up

`goBack` and `tryItem` take the repeat they work on. `tryRepeat(repeatId?)` uses the open repeat by default, else the named one:
1. remember the page shown
2. open the list address of the repeat
3. try items as today; for an ended repeat start from item 2, as the first one was the model
4. open the first item again for an open repeat, or the remembered address for an ended one

`triedRepeats` holds step ids, and removing steps renumbers them. Removal therefore rewrites the kept ids and drops the others.

### 6. Removing the way back

`removeLastStep` and `removeStep` share one function. When the removed step has `endsEach` and the repeat opened items, the opener's own locators are clicked on the list, a new tab is followed, and `restUrl` becomes the item's address. This is the reopening that `tryRepeat` does today, taken out into `reopenItem`.

Result pages that followed the removed step go too, as they belong to an ended repeat.

### 7. Guards

- `endRepeat` refuses when the open repeat holds only its opener (a download per row is ended by itself and is not affected).
- `handleRow` and `addRow` collect the names from the open repeat's steps, not from the whole log.
- "One row for each workflow" stays.

### 8. A condition that does not match

The card gets a warning style, the first 200 characters of the read text, and three buttons: "Point somewhere else" (primary), "Keep it: this item should be left out", and edit the text. The read text comes from `ranStep.extracted`, which exists on the device only; the status message to the panel carries it, the turns do not.

### 9. The step list

`BuilderSessionStatus` gets `stepList`, built on the device from the log by a pure function next to `repeatsOf`:

```
StepView   { id, number, kind, title, detail?, full? }
StepBlock  { repeatId, count, pages: boolean, open, tried, steps: StepView[] }
stepList:  Array<StepView | StepBlock>
```

It looks like this:

```
 1  ↗  Open Billing                          ✕
┌ For each of 30 items · all result pages ───┐
│ 2  ↗  Open the item                     ✕  │
│       Rootsi keele oskusega kindlustus…    │
│ 3  ¶  Read “Töö tüüp” as info           ✕  │
│ 4  ?  Only if it contains “Brutopalk”   ✕  │
│ 5  ▤  Save a row to joboffers.csv       ✕  │
│ ↩  Then back to the list      Reopen item  │
│ ✓ Tried on 3 items             Try again   │
└────────────────────────────────────────────┘
 ●  Point at the next element
```

- Verb first, name second, in the title; the element's name in one muted line when it adds something. Titles wrap to two lines at most; the full text is in a tooltip and in the accessible name.
- "Back to the list" and "result pages" are no steps of their own. Their removal is "Reopen item" and an ✕ beside "all result pages".
- "Remove last step" goes away; every step has ✕ (a button with a name, not only a symbol).
- The mark for the next step is inside the block while the repeat is open, so it is visible that steps there are repeated. "Done with this item", "Save a row" and "Try on other items" stand under it, inside the block.
- The list is above the card the user works in, and stays visible on every card, also while a step waits for confirmation.
- Icons come from `Icon.tsx`; colours from the existing variables, so light and dark follow.

`steps` and `stepIds` are removed from the status once nothing uses them.

### 10. Edits and repairs

An edit keeps its first request: the AI says after which step the change begins and the steps before run. Then the session waits for pointing, with the user's change request shown above the card, instead of going on by itself.

"Show the failing step again" uses `rewindToFailure` and then waits for pointing. No request is sent, so it uses none of the fix attempts. Before it starts, the panel names the steps that go.

### 11. Saved sessions

A session saved by the previous version can be in `proposing` with an open instruction that has no target. On load such an instruction is dropped with a notice, confirmed steps stay. `instruction.kind: 'suggest' | 'fix'` is read as no instruction.

### 12. Choosing a larger or smaller area (added while building)

With pointing always on, choosing the area around an element with the mouse wheel would stop the page from scrolling. The wheel no longer does this; the card has "Larger area" and "Smaller area" instead. Esc pauses pointing and the panel follows.

### 13. The test run and repeats (added while building)

The end-to-end test showed two ways in which a correct workflow failed its test run, so that a session could not be finished:
- The click on the next result page is part of the repeat in the workflow, but the comparison looked for it as a step of its own. It is now left out of the comparison.
- A test run does three items of a page. When none of them meets the condition, the steps after it never run. They are now reported as skipped, with the reason, and not as failed. A step outside the condition that never ran still fails.

### 14. The picked element is always in the outline (found in the owner's second session)

A plain piece of text is often no outline entry of its own. The AI was told to use only ids from the outline, so it answered that the element was gone and asked to point again, every time. The picked element is now part of every outline sent for its instruction, also after the AI asked for more of the page.

On the same page the heading "Info" took the whole box of fields as its value, so "Brutopalk" had no value of its own. A box with fields of its own is no longer one value, and a value that is read is found by its caption first.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts come from the conversation, now always from pointing; at most three questions; the self-test closes the session | Editing a step in place; watch workflows in the builder |

## Risks / Trade-offs

- **[Pointing that is always on blocks normal use of the page]** → a clear "Pause pointing" in the card and Esc in the page; scrolling always works.
- **[Things that cannot be pointed at: menus that open on hover, content behind a closed menu]** → pause, or point at the menu's button first and open it as a step.
- **[More clicks for long form-like jobs]** → accepted; the owner prefers certainty over speed.
- **[Text the user types for a step still reaches the AI]** → same masking, gate and note as today.
- **[The other three builder changes are not archived, and this one modifies their requirements]** → archive this one last.
- **[Reopening the first item fails on sites whose list has changed since]** → a notice, and the repeat stays open.

## Migration Plan

1. Release with the extension alone. Schema and server do not change.
2. Rollback: the previous version reads the session's log as before; a session at rest in `pick` without a pending request is stopped and started again by the user.
