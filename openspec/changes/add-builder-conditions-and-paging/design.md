# Design

## Context

See proposal.md for the motivation. What the code does today:

- **Repeat.** `withRepeats` (`builder/repeat.ts`) turns the session log into `loop.each` plus a `navigate` back to the list's fixed address. `RunState.loop` holds **one** frame, so there is no loop inside a loop. A `branch` inside a loop body already works: a jump to another body step moves `bodyPos`.
- **Rows.** `collect` with `values` exists, and `withRepeats` adds one by itself when an item's steps read named values. Rows reach the file through `prepareMemoryEnd` (`host/memoryRun.ts`), which writes the whole collection to Downloads at the end of a successful run.
- **Builder steps.** `GUIDED_STEP_KINDS` has page actions only. A `download` step only clicks its target; nothing checks that a download began. In the session it "succeeded" on a job description.
- **Names.** The contract says `value` is allowed "ONLY on type, select and check steps", but an `extract` takes its variable name from `value`. The model obeyed, so four reads had no name.
- **Outline.** Only interactive elements, headings, landmarks and tables are listed. `<div>Töö tüüp</div><div>täistööaeg…</div>` is invisible to the AI.
- **Screenshot.** The turn sent after consent says the picture cannot be sent.

Facts from cvkeskus.ee (fetched 2026-12-16):

- Ids of the list and of every ad change on each load.
- The pager is a `ul` of numbers without a next link. The current number is a link with `aria-disabled`.
- `<link rel="next">` in the head points to an address that answers 404.
- 41 pages × 30 ads = about 1,200 ads, more than `maxIterations` allows (1,000).

## Goals / Non-Goals

**Goals:**
- The job from the proposal can be taught in one session and runs without AI.
- Everything the panel calls done was checked by the extension, not claimed by the AI.
- Workflows made before this change behave as before.

**Non-Goals:**
- A general expression language or general nested loops.
- Making a 1,200-ad run fast. The panel states the limits; the user can use the site's own filter.

## Decisions

### 1. Result pages are part of the repeat, not a loop around it

`loop.each` gains `pages: { by: 'link' | 'number', target: <locators>, max: 2..100 }`.

- `by: 'link'`: `target` is the next link or button.
- `by: 'number'`: `target` is the pager's container. The run clicks the control inside it whose whole text is the current page number plus one.

The frame gains `page` (from 1), `visited` (addresses) and `sawPager`. When `iteration` reaches the list's count, `eachItemExecutor` goes to the next page instead of passing, and starts again at item 1. Clicking and waiting for the page reuse the adapter calls of `click`.

| Found | Outcome |
| --- | --- |
| no next control, `sawPager` false, or the pager is there without one | done |
| pager gone after it was seen | changed page |
| address unchanged or already in `visited` | done, with a warning |
| `max` reached and a next control exists | done, with a warning |

A disabled control (`disabled`, `aria-disabled="true"`) is "no next control". The `by: 'link'` form cannot tell "last page" from "pager gone", so it ends without an error when the link is missing; the log names the number of pages.

The head's `rel="next"` is never used: on this site it is broken.

*Alternatives.* A stack of loop frames: more general, but it touches saved state, resume, replay and validation for one use. Counting up `start=30` in the address: no click needed, but it guesses how the site builds its addresses.

### 2. The way back goes to the current result page

The loop sets `<loop id>_page_url` next to `<loop id>_item` when it starts an item. With `pages`, the body's last step is `navigate` to `{{<loop id>_page_url}}`. Site boundaries apply as for every `navigate`.

*Alternative:* the browser's back button, which the user asked for in the session. Rejected: in the session an ad opens in its own tab, so there is nothing to go back to, and after a restart a run has no history. Going back failed only because of the changing id.

### 3. Conditions become `extract` plus `branch`

New answer in the guided contract:

```json
{ "say": "…", "condition": { "target": "e12", "is": "contains" | "not_contains", "text": "osaline" } }
```

The extension reads the value, compares without regard to case and shows the card. Confirmed, it is **one** log step, so removing and counting stay simple. `withRepeats` writes it as:

1. `extract`, `optional: true`, `set: cond_<n>`
2. `branch`, `contains`, `ignoreCase: true`. For "contains": `thenStep` is the next body step and `elseStep` the way back. For "does not contain" the two are swapped.

A second condition in the same item works the same way and so means "and", but the panel does not advertise it.

- `text` must occur in an instruction or answer of the user (compared without case and extra spaces). The model must not invent it. The user can edit it on the card.
- When the shown item does not match, the session goes on with it. The user would otherwise have to hunt for a matching item first, and the steps that follow in this change only read and save.
- A body always has a way back, so `elseStep` always exists. This is why conditions are limited to repeats.
- The AI is told "the shown item matched / did not match", not the value.

*Alternative:* let the AI judge the value. Rejected: no AI at run time, and the session showed it guessing.

### 4. Caption locator `beside=`

`beside=Töö tüüp` finds the visible element whose whole normalised text is the caption and returns its value. Tried in this order:

1. `dt` → the next `dd`; `th` in a row → the next `td`
2. the next element sibling with text
3. the same for the parent, when the caption is the parent's only text

Only leaf-like captions count (no block children, at most 60 characters). Rank 1, shared with `label`. For a condition or read on a caption the builder stores this locator first and drops `css` and `pos`: the ad's fields are optional, so a position would silently read another field.

`label=` is not extended because it means form controls, and existing workflows rely on that.

The outline gets a new entry kind `caption` for the same pairs, role `caption`, name = the caption, state `has value`. The value's text is also kept out of that entry's `nearby`. One function finds the pairs for both outline and resolver, so what the AI sees is what a run finds. Captions come last when the outline's size cap applies, so they never push out a button.

### 5. Optional reads and clearing

`extract.optional: true` turns "not found on the loaded page" into an empty text. The existing wait for the page applies first. At each new item the loop clears every variable set by its body's `extract` and `transform` steps. Without this, an ad without the field would inherit the previous ad's value and be saved wrongly.

Clearing applies to all `each` loops. It changes old workflows only where they used a stale value, which was always wrong.

The frame counts, per optional step, items read and items missing. All missing after at least three items → `pageChanged: 'not-found'`.

### 6. Rows are an explicit step

New answer:

```json
{ "say": "…", "row": { "columns": [ { "name": "URL", "from": "page_url" }, { "name": "Title", "from": "title" } ], "file": "cvkeskus.csv" } }
```

It becomes `collect` with `values`, `mode: append`, and `key` = the column from `page_url` when there is one. When a repeat has such a step, `withRepeats` does not add its own `collect`. `goalExpect` gets the kind `row`.

`{{page_url}}` is filled by the interpreter from the page the step runs on, without the `#…` part. It is a placeholder only in `collect.values`, so it cannot leak into addresses or typed values.

### 7. The chosen file

**Picking.** `showSaveFilePicker` (new) or `showOpenFilePicker` (existing, then `requestPermission({ mode: 'readwrite' })`) from a button in the side panel. The handle goes to IndexedDB under workflow id and step id. During a session the key is the session's workflow id. Only the file's *name* can be known, so the panel shows the name and never a path.

**Keeping access (measured, decision 040).** Chrome withdraws access as soon as no page of the extension is open, and at every restart. So the panel has the offscreen document opened as part of choosing a file and of giving access back, and nothing closes it while a workflow has a chosen file. After a restart `queryPermission` says `prompt`; only a click in the panel gets access back, and Chrome offers no lasting permission. The file choice says so for scheduled workflows and recommends Downloads there.

**The document** keeps `saveAs: cvkeskus.csv` and does not know about the handle. This keeps the document portable, and a restored workflow falls back to Downloads.

**Writing.** The offscreen document reads the file, checks the header, drops rows with known keys, and appends with `createWritable({ keepExistingData: true })`. Chrome writes to a copy and swaps it on `close`, so a crash leaves the old file. Formula protection and quoting reuse `host/csv.ts`.

**Order at the end of a run.** Merge into the device's collection → write the file → record and commit. When the file cannot be written, the commit goes ahead and the rows are marked as waiting. This differs from decision 036 on purpose: Chrome may withdraw access at any restart, and failing an hour-long run for a click the user can do later helps nobody. The rows are safe on the device.

If writing succeeds and the record does not, the rows are in the file but not in the collection. The next run finds their keys in the file and does not add them twice. A step without a key can get doubled rows in that rare case.

**Waiting rows** are shown on the workflow's row and by the icon's badge. The button calls `requestPermission` in the side panel and then writes.

*Alternatives.* Rewriting the whole file, as for Downloads: would delete the user's own lines. A folder instead of a file: wider access than needed, and Chrome refuses the Downloads folder itself.

### 8. A download step needs evidence

After the step, the builder waits up to 5 seconds for a new `chrome.downloads` item or a caught blob, with the same detection a run uses. None → the step failed, with the normal failure turn. The optional `downloads` permission is needed for that, so "Allow" on the first download proposal asks for it. If the user declines, the step cannot be confirmed and the panel says why.

### 9. Questions

`questions` accepts strings or `{ "question": "…", "options": ["Jah", "Ei"] }` with 2 to 6 options of at most 120 characters. The contract says: every yes/no question and every choice must carry its options, in the language of the question. The panel shows `<select>` with "Choose…", the options and "Another answer…", which opens a text box.

A plain string that is really a yes/no question keeps its text box. Recognising that from words in any language would guess wrong; the prompt is the right place, and fixtures check it.

### 10. Smaller fixes

- **Names:** the contract allows `value` on `extract` as its required name; the parser refuses a missing or used one.
- **Nothing added:** `finishInstruction` knows whether a step was confirmed for the instruction and sets the panel's notice.
- **Remove the last step:** request `builder-remove-last-step`, valid in `next-step`. Drops the last log entry, sets `restUrl` to the address that step ran on and adds a line to `heldTurn`. `goalExpect` is computed again from the log. Confirmed result pages are an entry of their own and can be removed the same way.
- **Screenshot:** removed from the contract. The parser answers one with a turn that says to ask the user to point. The panel code stays until pictures can be sent.
- **Generated ids:** `isGeneratedId` exists for CSS paths. It must also drop `attr:id`, `attr:name` and `data-*` candidates whose value is generated.

### 11. Result pages in the session

New answer `{ "say": "…", "nextPages": { "target": "e77" } }`, valid only right after a repeat was closed. The target is the next link or any number in the pager. The extension derives `by` and the container, opens page 2, resolves the list there and shows the card with the count. Confirmed, the log's repeat gets `pages`. The session then goes back to page 1, so later steps start where the run would be after a one-page search, and the AI hears that all pages are covered.

A run ends the repeat on the last page, so a step after it must not depend on the page. The AI is told so, and the cold replay shows it, since it goes over two pages.

### 12. Progress of a long repeat

**What is saved**, per workflow, in `chrome.storage.local`:

| Part | Content |
| --- | --- |
| head | run id, workflow version, inputs, loop id, current page number and address, counts, time of the last finished item, why it stopped |
| done | per result page: the identities of finished items |
| aside | identity, link, reason, attempts |
| rows | rows per `collect` step, as `collectPending` today |

It is written when the loop step gets control back after an item, in **one** `setMany` together with the run state. That write is the only place where an item becomes done and its rows become kept, so a crash at any moment loses at most the item in progress. Rows move out of `RunState.collectPending` after each item, which also keeps the state small.

`done` and `rows` are split into parts per result page, so finishing an item rewrites one small part and not the whole job.

**Identity of an item:** the resolved address of its link without the `#…` part, else its normalised text; equal ones on one page get a counter. Identities are hashed, since only equality matters. `aside` keeps the real link for the panel.

The interpreter stays pure: it gets the set of done identities through the step context and returns the finished identity in the outcome. The adapter gets one new call that reads the identities of all items on a page at once, so skipping a page costs one page load.

*Alternative:* save only the page and position. Rejected: on a job site the list moves all the time, and a position would silently skip or double ads.

### 13. Continuing

`interrupted` still goes back to step 1, because filters, searches and sign-ins must be set up again. Steps before the repeat that saved a file or row are passed over: the log says so and their variables come from the saved state. When the loop step is reached:

- **same run after an interruption, or "Continue":** open the saved page's predecessor, skip what is done, go on
- **next scheduled run:** stay on page 1 and go through all pages, skipping what is done. About 40 extra page loads, but ads added since are found
- **saved address shows no list:** like the scheduled run

`restartCount` goes back to 0 with each finished item, so the limit of two still stops a run that never gets anywhere.

| Stopped by | Then |
| --- | --- |
| service worker | same run, saved step (as today) |
| Chrome restart, power cut, closed or lost tab | same run, by itself, up to 7 days after the last finished item |
| failure | run ends; "Continue" or the next scheduled run starts a new run that takes over |
| user's stop, kill switch | run ends; only "Continue" |
| sign-in or captcha | waits as today, then the same run goes on |
| repair accepted | the occurrence starts again and takes over |

A failed run stays failed, because results are final and may already be delivered. The new run's record names the one it continues.

While an unfinished run exists, a due occurrence of the same workflow stays queued, as `add-workflow-memory` already requires for workflows with rows. After the job ends, `latest` catch-up drops the older ones.

Progress fits a new version when the steps are equal after removing `target` and `expect` locators and the version fields. The workflow's inputs are compared as resolved values.

### 14. Failing items

Only failures inside a repeated item are handled here. Failures of the steps before or after the repeat, and of going to the next page, use the attempts below and then end the run as today.

| Kind | Handling |
| --- | --- |
| timeout, page not loaded, lost page | same item again after 30 s, 2 min, 10 min, then aside |
| offline (`navigator.onLine` false, or the page load reports no connection) | wait for the `online` event, checked by an alarm every minute; no attempt is counted |
| something not found, ambiguous, check failed | aside at once |
| refused write step, site boundary, permission, full collection | ends the run as today |

Pauses are alarms, not timers, and give up keep-awake. The run stays in the active slot with a `retryAt`; the watchdog does not count the pause.

"Many": five in a row, or more than 10 % once 50 items were tried. The items of that last row are taken out of `aside` again, so a continued or repaired job does them.

This changes today's behaviour for existing `each` workflows: one failing item no longer fails the run. The approval text of a repeat says so.

A run with left-out items is `succeeded` with a warning and not a new terminal state: states are fixed across extension, backend and emails. The count goes with the result, so the email and the web app can show it.

*Alternative:* ask the user at the first failing item. Rejected: these jobs run unattended.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts come from the conversation (conditions, rows, pages); goal checks include rows | Watch workflows in the builder; conditions outside a repeat |
| `workflow-schema` | The step vocabulary stays fixed (no new step type); locators stay an ordered list | Combined conditions; nested repeats |
| `workflow-interpreter` | Runs are resumable (page and finished items are saved); no AI at run time; ambiguity is never guessed | Lists that load on scroll |
| `run-observability` | Every run still ends in one of the existing terminal states; the step log names skipped and left-out items by number | A separate state for "partly done" |
| `repair-and-autonomy` | A repaired occurrence starts again, now with its progress | — |
| `workflow-memory` (from `add-workflow-memory`) | Rows with a known key are not added twice, now also against the file | A chosen file for `per_run` files |
| `file-capture` | Formula-safe CSV; no disk reads except the chosen file | A chosen folder for downloads |
| `privacy-compliance` | Masked outline with captions; no new install permission | — |
| `recorder` | Stable locators | — |

## Risks / Trade-offs

- **[Chrome asks for access to the file after every restart]** → task 1.1 measures it first. If so, scheduled runs will often leave rows waiting; the file choice then says this and recommends Downloads for scheduled workflows.
- **[A run over 1,200 ads takes long: at about 4 seconds each, more than an hour]** → the approval screen states the most pages and items; the builder's prompt lets the AI suggest the site's own filter when the list has one. Skipping ads seen earlier is the obvious next change.
- **[A left-out item goes unnoticed because the run says succeeded]** → the warning is in the result, the email and the panel, with links in the panel.
- **[A site shows every item under the same link, or adds a changing part to links]** → equal identities get a counter; links that change on each load make every item look new, so items are done again but none is lost, and key columns still prevent doubled rows. The builder loads the list twice anyway when going back, and says so if no link is recognised again.
- **[A continued job misses an ad that moved more than one page]** → possible only when more than a page of finished ads was removed. Starting over finds it.
- **[A file offered by the site is downloaded twice when the item was interrupted right after it]** → the second copy gets its own name, as today.
- **[Progress fills the extension's 10 MB]** → hashes and the 2 MB row limit keep 10,000 items under 3 MB; task 9.2 measures it.
- **[State is saved after every step, and the log grows with thousands of entries]** → task 3.6 measures it with 1,000 items and shortens passed items' entries if needed.
  *Measured (task 3.6, fake adapter, 1,000 items over 34 pages, 5 body steps each):* the run state reaches 1.18 MB with 6,035 log entries and 1,000 rows, under the 2 MB limit, so the log is not shortened. Task 9.2 moves finished items out of the run state, which makes this smaller still.
- **[The site blocks or dislikes many page loads]** → the existing per-site run limits stay; pages are opened one at a time.
- **[The small model picks the wrong answer form among more choices]** → every refusal names the right form; fixtures cover the cvkeskus session; the token test of `add-guided-builder` 6.2 is run again.
- **[`beside=` reads the wrong neighbour on odd layouts]** → the card shows the value before the user confirms, and ambiguity fails.
- **[An old server or extension rejects the new fields]** → server first; see below.

## Migration Plan

1. Deploy the backend with the new shared schema. It accepts old and new documents.
2. Release the extension. Documents do not change; `loop` frames saved by the old version read `page` as 1, and runs without saved progress restart from step 1 as before.
3. A session stored by the old version continues; its unnamed reads stay as they are.
4. Rollback: the previous extension refuses to run workflows with the new fields and says they need an update. Rows and chosen files stay on the device.
5. Archive after `add-guided-builder`, `add-user-led-builder-steps`, `add-workflow-memory` and `add-core-runner`.
