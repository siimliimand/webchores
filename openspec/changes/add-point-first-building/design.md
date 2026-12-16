# Design

## Context

See proposal.md for the motivation. What the code does today:

- **Pick mode** (`content/pickMode.ts`) ends with the first click and reports one outline entry (`builder-picked`). It swallows every event on the page. It and `overlay.ts` import nothing, because an e2e test injects them as they are.
- **Groups** exist already: `findSimilarItems(doc, element)` returns the locator with the most matches, from the list's structure or a shared name. It runs when a click or download is *proposed*, and the choice appears on the confirm card, after the step ran. The user cannot see or correct the group on the page.
- **A step comes from the AI only.** `pickChoice` always sends a turn. Everything after a proposal (effect check, approval, run, checks, confirm) is the extension's.
- **A repeat** is a log step with `capture.each {locator, count}` up to one with `capture.endsEach`. The opening click aims at `nth={{<loop>_item}}|<list locator>`. Nothing can aim at a field *inside* an item.
- **Captions** (`beside=`), named reads, conditions, rows and "Remove last step" come from `add-builder-conditions-and-paging`.

## Goals / Non-Goals

**Goals:**
- The user decides element and group; the extension finds the rule; the AI is asked only about meaning.
- The common steps of a list job need no AI request.
- The first part (groups while pointing) can be released without the rest.

**Non-Goals:**
- Replacing free-text instructions. Both ways stay.
- A general selector builder. The user never sees or edits a rule.

## Decisions

### 1. Clicks mean different things in the two choices

Pick mode stays on after a click. What the next click does follows from the choice in the panel:

| Choice | Click on another element |
| --- | --- |
| "Only this one" (preselected) | that element is picked instead |
| "All N similar" | outside the group: added; inside it: removed; the first element: nothing |

When one click finds no group, the panel offers "Select more like this"; the next click is then the second example. "Point again" starts over.

The choice is in the side panel, not in a bar on the page. The overlay takes no pointer events by design, and a button inside the page could be covered or clicked by the page. The page shows the outlines and the number.

*Alternative:* Ctrl+click for several. Rejected: nobody finds it, and the user said they did not know how to use what exists.

### 2. Finding the rule

`findSimilarItems` becomes `findGroup(doc, { include, exclude })`. With one included element and nothing excluded it gives today's answer.

Candidates, all checked with the run's own resolver:
1. shared role and name, shared test attribute (as today)
2. the structure at every level above the first element (as today)
3. for two or more included elements: the path to their nearest common ancestor, keeping a tag's position only where all of them share it
4. candidates 2 and 3 narrowed by one class that all included and no excluded elements have, on the element or an ancestor; class names that look generated are not used (`isGeneratedId` plus a check for mixed-in hashes)

A candidate must find every included and no excluded element. Among those that fit, the one that changes the shown group least wins; on a tie, the earlier kind in the list. If none fits, the click is undone.

Class names come last because sites rename them, but they are often the only thing that separates an ad from a banner.

**Measured (task 2.1).** One click with one included and one excluded element on a page with 2,000 table rows took about 500 ms in jsdom with the time budget switched off; the group of 1,960 rows was found by `css=main > table > tbody > tr.row > td:nth-of-type(2) > a`. jsdom's selector engine is far slower than Chrome's, so this is an upper bound. The e2e test (task 3.5) did not time the search; a 2,000-row page was not run in real Chrome. With the 200 ms budget on, the best rule found so far is shown.

*Alternative:* let the AI write the rule. Rejected: it would need the page's markup, cost a turn, and break the rule that the AI never writes selectors.

### 3. The group belongs to the pick

The session keeps `pickedGroup { locator, count, chosen }` with `picked`. When a step is proposed for that element and `chosen` is true, the step gets `each` from it, and the confirm card only states it. The AI's `"each"` cannot change it: a proposal for the picked element without it is refused once, then the question goes to the user.

The refusals that exist today (repeat already open, a money-moving element in the group) apply when the choice is offered.

`findListAgain` (the recovery when a list is not recognised) stays and uses `findGroup`.

### 4. Suggested actions are proposals without a turn

The panel sends `pickAction { kind: 'open' | 'download' | 'read' | 'condition', name?, text? }`. The session builds the same `BuilderPendingProposal` the parser would give and enters the normal path after the AI. Nothing about approval, effects, limits or checks is new.

- The expected result is a fixed text in the panel's language ("The page behind this link opens").
- The instruction is finished after the confirmed step.
- The AI learns about such steps through the held text that goes with the next instruction, as with "Done with this item" today.
- They do not count against the session's AI turns.

A description always goes to the AI, also when it looks simple. Guessing meaning from words on the device would bring back the problem this change solves, in a worse place.

### 5. Comparing words with captions

Captions and their values are found by the function behind `beside=`. The words and captions are compared in lower case with whitespace reduced. A question is asked only when all hold:
- the picked element is a caption or its value
- the words contain, as whole words, exactly one other caption on the page
- they do not contain the picked element's own caption

Captions shorter than 3 characters are ignored. Inflected forms ("Töö tüübi") are not recognised; then the AI is the second check, and its prompt gets the rule to ask with both captions as options when words and element disagree.

### 6. Reading inside a row

`target.item: '<loop id>'` (optional) makes a target's locators count only inside the loop's current item. The interpreter resolves `loop.each` at the current number and passes that element as the scope; the page adapter resolves the locators below it.

*Alternative:* `nth={{i}}|<locator of all prices>`, which exists. Rejected: if one product has no price, every later price moves up one row and the file is silently wrong.

*Alternative:* the existing `within` scope. Rejected: it needs a role and a text that names the row, and rows often have neither.

**From group to rows.** The user picks a price, but the repeat must run over products. The row is the highest ancestor of the picked element that holds no second member of the group. The rows are then the group of that ancestor, found with decision 2, so rows without a price are included. When no such ancestor has others like it, the panel says that the rows could not be told apart and offers the AI.

**In the log.** The first read carries `each` with the rows' locator and an `inItem` mark; `withRepeats` writes the loop and `target.item`. "Done with this item" on the list's own page marks the last step as the end and does not load the page. Fields are read as optional, so an empty one does not stop the run; the rule "missing in every item is a changed page" from the previous change applies.

A field that lies in a picked row but whose locator finds two elements there (old and new price) is not added; the panel asks to point more exactly.

### 7. Trying on other items

The open repeat's steps are run on items 2 and on through the session's own step runner, without downloads or rows, and never stored. *(Built differently from the first design, which made a temporary document for the test-run code: that code runs stored versions. See decision 042.)* After trying, the first item's page is opened again so the next step can still be made there.

- It starts at the second item, stops after 3, or goes on up to 10 while a condition has shown only one of its two results.
- Opening steps were approved for the whole list when the repeat started, so they need no new approval.
- Results live in the session's own record on the device, not in the turns, and go away with the session. The AI hears numbers only, with the next instruction.

*Alternative:* try by itself after every item. Rejected: it opens pages the user did not ask for, and takes up to a minute with a condition. The panel recommends it instead, and decision 9 reminds.

### 8. Removing any step

Steps that only read, check or save can go alone. Steps that open a page, go back or start a repeat take all later steps with them, since those were shown on a page that would no longer be reached. The user is asked with the names of those steps. Afterwards the existing notice about a moved page applies to the address where the removed step began.

*Alternative:* keep later steps and repair the order with AI. Rejected: steps that were never run in this order would enter the draft.

### 9. Loose ends

Checked on the device when the user chooses "That's everything", after the goal checks: names read but not used by a row, condition or later step; an open repeat; a repeat without a successful try. Values read in a repeat without an explicit row become rows by themselves today and do not count as loose. It is one notice with "Go back" and "Continue anyway", not a refusal.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts come from the conversation, now also from pointing; questions stay at most three | Editing a confirmed step in place; watch workflows in the builder |
| `recorder` | Masked, on-device selection; locators that last | Groups across frames and shadow trees |
| `workflow-schema` | The step vocabulary stays fixed; locators stay an ordered list | Nested repeats |
| `workflow-interpreter` | No AI at run time; ambiguity is never guessed | Lists that load on scroll |
| `privacy-compliance` | Masked outline; nothing about a group beyond its size | — |

## Risks / Trade-offs

- **[A rule fits today's page but also takes in something new tomorrow]** → the number is shown on the card and in the approval text; trying and the final test run use the same rule.
- **[Class names that look lasting change with the site's next release]** → used only to separate what nothing else does; a list that is not found is a changed page and leads to repair, never to a wrong list.
- **[Very large pages make finding a rule slow]** → at most 60 candidates and 200 ms per click; task 2.1 measures it on a page with 2,000 rows. When time runs out the best so far is shown.
- **[More buttons make the panel harder to understand]** → at most four actions, only those that fit, with the description below them. Task 8.3 checks this with a person who has not seen it.
- **[Trying opens up to 10 pages at a site with rate limits]** → one at a time with the pace of a normal run; a failed page ends the try.
- **[`builder/session.ts` is being changed by `add-builder-conditions-and-paging`]** → work starts after its groups 1 to 6 are committed; new logic goes into modules of its own.

## Migration Plan

1. Release part one (task groups 1 to 3) with the extension alone; it changes no schema.
2. Deploy the backend with the new schema field, then release the rest.
3. Rollback: an extension without `target.item` refuses such a workflow and leaves it unchanged; others are not affected. Sessions saved by an older version have no group and behave as "Only this one".
