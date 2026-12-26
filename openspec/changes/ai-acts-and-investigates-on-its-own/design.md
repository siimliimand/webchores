# Design

## Context

See proposal.md. What the code does today, seen in the session of 2026-12-23 on weworkremotely.com:

- `builder/session.ts` asks before every step that presses something. A "current step can be cancelled" button exists but waits while an action runs.
- `content/inpageCore.ts` refuses a clear payment button (`paymentButton.ts`), in building and in runs.
- `visitItems` replays every click of the repeat, including "Close", before it reads; `rerunStep` gives up after 10 tries of 500 ms; `note()` tells items apart by address.
- `content/captions.ts` drops field texts over 60 characters.
- `builder/repeat.ts` ties only the repeat's first step to the current item. A read made later on the list page keeps the first item's locators.
- A CSV or Sheet row keyed by `page_url` keeps one row when every item has the list's address.
- The outline showed 180 of 991 entries, mostly list links; the opened preview was not in it.

## Goals / Non-Goals

**Goals:**
- The weworkremotely job can be built from its one sentence.
- The AI can find out why something failed and try another way.
- The user can halt it at any moment.

**Non-Goals:**
- AI at run time. Saved workflows stay read-only and never press payment buttons.
- Undoing what was done on a site.
- Sending read values to the AI beyond decision 060.

## Baseline Coverage

| Capability | Implemented here | Deferred |
| --- | --- | --- |
| `teaching-loop` | None of the baseline; requirements of earlier builder changes are changed | Readiness checklist and trials unchanged |
| `privacy-compliance` | One requirement added | All others unchanged |
| `workflow-schema` | Two additions | All others unchanged |
| `workflow-interpreter` | Two additions | All others unchanged |

## Decisions

### 1. Stop first, autonomy last

The order of work is Stop, then the fixes, then what the AI is told, then acting without "Yes". Nothing acts by itself before it can be halted and before its tools work.

### 2. One stop flag, checked before every effect

"Stop" raises a flag in the running worker and writes a stop request to storage. AI requests, steps, new tabs and waits go through wrappers that check the flag, and a wait under way ends at once. The panel stays usable because Stop does not take the store lock that the action holds. A worker that restarts carries out a stored stop before it does anything else.

*Alternative:* cancel through `AbortController` only. Rejected: a service worker restart loses it; the stored request survives.

### 3. Payments keep one question

The owner chose that the AI may also pay. This design lets it pay during building, but asks once before each payment. Money belongs to the user of the extension, not to the person who decided this; page text can steer the AI; and a payment cannot be taken back. The question appears when the AI judges `money.moves` or the fixed name check matches. Both stay, so one can be wrong. Runs keep the hard block.

*Alternative:* no question for anyone. Rejected here for the reasons above. *Alternative:* no question for users who switch that on themselves. Possible as a later, small change.

### 4. Sent data

A step that sends data runs. The AI says whether it changed something. A step that changed something is reported in the panel and not kept, because runs are read-only. A kept step that sent data is marked on the approval screen, so the user sees it before it ever runs by itself.

### 5. What the AI is told

`lastResult` gets facts the device already knows: address changed or not, a new dialog or panel, seconds until ready, "nothing changed", and the failing part of a compound action. The outline puts content that appeared since the last action first and shortens a list of similar entries to three plus the count.

### 6. Trying

`"try": true` on an action. It runs through the same checks (site boundary, payment question) and adds nothing to the log. At most 10 tries for one step, so a confused model cannot run on.

### 7. Before "stuck"

The device sends back the first `stuck` or `questions` after a failure, once for each state (the existing `remindOnce`). `stuck` carries `tried`, shown on the help card.

### 8. Opening by address

When the item's element is a link with an address on an allowed site, the builder sets `open: "address"` on the click. The run and the looking both load it. No preview, tab click, close button or list reload is needed, and `page_url` is the item's own. When there is no address, the click stays and the saving card does not key rows by an address that is the same for all.

*Alternative:* only fix the replay of previews. Rejected: slow and fragile on every run; kept as the path for items without an address.

### 9. Reads tied to the item

A step made in an open repeat on the list page is converted with the row finder that "read in every row" already uses, scoped to `nth={{loop_item}}`. When the finder fails, the step is refused.

### 10. Filters and optional values

The `condition` answer takes `texts` (1 to 10) with `is: "contains"`, stored as comparisons joined by `any`, which the schema already has. Each text must occur in the user's words. For a field over 60 characters, looking reports only, per word of the user, on how many items it occurs. An `extract` answer takes `optional: true`, which the engine already runs.

### 11. Only new

`loop.skipKnown: true` with the item identity the engine already computes, stored like watch seen-items and committed with the succeeded record.

### 12. A stronger model after a failure

Optional `AI_BUILD_STRONG_MODEL` with its two prices; the purpose `build-step` carries `after_failure`. Unset, nothing changes. The owner picks the model after the measurement, which gets the weworkremotely decisions.

### Added after the review of the build

- The tab's address is checked before the page is sent to the AI and before anything acts on it: links and new tabs were not the only ways to another site.
- A payment press is written to storage first. Only an answer that says "not pressed" counts as not pressed; anything else is told as perhaps paid.
- The "Yes" carries the button's words; a button that reads otherwise is not pressed.
- In AI-led building a stored value is typed only when the user gave it (`text` from their words, or answered in the panel).

### Added after the second build

The next build (9 turns) read one item, could not show any item again and never made the time zone rule.

- Decision 8 did not take effect: "linked" asked for a distinct address on every one of 318 entries. A long list now tolerates a few odd entries. Which entry broke it was not seen.
- A navigation took the first "ready" answer, which the old page can still give while the new one loads. It now waits until the tab has finished, for at most 12 seconds. That this caused the failed clicks is inferred from the code, not observed.
- The failure's reason was dropped and the user asked at once. The reason now goes to the AI, which gets one turn.
- The page resolves ids the AI was never sent; a guessed id read the wrong element. Only ids in the latest outline count.

### Added after the third build

The workflow was saved, and both test runs failed on an advert in the list; it would also have saved nothing useful.

- The advert's address is on the site and redirects off it. The tab then holds no page the run can read, which was told as "did not load" and ended the run. The adapter now says where a finished tab ended, and the item is skipped, in test runs too.
- A list of 20 or more whose links lead into one folder, but for one in 20, is narrowed to that folder. Not checked on the real site: the advert's link was taken from the browser's history.
- The outline has no entry for a block of text, so the AI put the word rule on the section's heading and the country rule on one country. In AI-led building a word rule on a heading now reads the section, and on one link of a list the list.
- List bullets were read as captions of each other, so values were found by another item's own words. That this is the page's structure is inferred from the outline.
- Still open: nothing checks a read on a second item before the repeat is closed.

## Risks / Trade-offs

- [The AI sends, deletes or changes something on a signed-in site] → accepted by the owner for all users; warned on the start screen; Stop; every action is listed. It cannot be undone.
- [Text on a page steers the AI] → outline stays marked as data, answers are limited to the contract, the site boundary holds, payments ask. What remains is real: a steered AI can press a delete button.
- [A payment button with an unknown name that the AI judges harmless is pressed without a question] → two independent checks; the fixed list grows when one is found.
- [The extension is rejected or users leave] → the Web Store build has no builder; the owner watches the first users.
- [More AI turns and cost] → the session cap of 60 turns and the caps of 025 stay; the measurement records turns for each job.
- [An older extension refuses new workflows] → publish the extension before the backend's guide teaches the fields, as for workflow memory.

## Migration Plan

1. Release Stop and the fixes on their own.
2. Release the new schema fields in the extension, then the backend.
3. Release acting without "Yes" with the start-screen warning and the changed privacy text in one release.
4. Going back means releasing the version before. A stored session opens on the help card with its confirmed steps. Workflows with the new fields do not run on the older version.
