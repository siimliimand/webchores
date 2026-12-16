# Design

## Context

See proposal.md for the motivation. What the code does today:

- **Branch.** `branch` has one comparison and jumps to `thenStep` or `elseStep`. Steps are a flat list, so after the last step of a "then" part the run falls into the "else" part. `evalCompare` (`machine.ts`) compares numbers only when both sides pass `Number()`, so "1 299,00 €" is compared as text.
- **Builder.** A condition is one `extract` log step with `capture.condition`. `withRepeats` turns it into `extract` plus `branch`, whose other way is the end of the item.
- **Tabs.** A run has one tab: `automationTabs` holds `{ runId, tabId }`, and `tabAlive`, `tabIdForRun` and `closeRunTab` each expect one. Within 15 s after a click, new-tab links open in the same tab (decision 028).
- **Rows.** `collect` puts rows in the run state. They are committed with the `succeeded` record (decision 036). Waiting rows for a chosen file are designed in `add-builder-conditions-and-paging` (tasks 7.3, 7.4) but not built.
- **Web app.** `externally_connectable` and `onMessageExternal` already connect our site to the extension. The site's `script-src` is `'self'`.

Checked in Google's and Chrome's documentation on 2026-12-16:

- `spreadsheets.batchUpdate`, `developerMetadata.search` and `documents.batchUpdate` accept the `drive.file` scope. Google calls that scope non-sensitive.
- Both `batchUpdate` calls apply everything or nothing.
- Google's picker needs the cloud project number (`setAppId`) so that the app may use the picked file.
- `chrome.identity.getAuthToken` returns and caches access tokens for the client in the manifest, and fails without a prompt when not interactive. The `identity` permission has no listed warning.

## Goals / Non-Goals

**Goals:**
- Workflows made before this change run as before, without a new version.
- A saved run state is enough to go on: no state about paths that can be lost.
- The exception to read-only is one narrow code path that no click, document or server message can widen.

**Non-Goals:**
- General nesting, an expression language, or a visual flow editor.
- Working in the Google file's own page.
- Browsers other than Chrome for the Google part.

## Decisions

### 1. Several comparisons extend `branch`

`left`, `op` and `right` stay required and are the first comparison. New optional fields:

```
as?: 'number', decimal?: '.' | ','
all?: Comparison[]   // or any?: Comparison[]; 1 to 9 further ones, never both
Comparison = { left, op, right, ignoreCase?, as?, decimal? }
```

`not_contains` joins the operators. "Is empty" is `== ""` and "is not empty" `!= ""`, so they need no operator. All values are read before the branch, with `extract.optional`.

*Alternative:* one branch per comparison, chained by jumps. Rejected: the plain-language view and the diff could not show one condition, and "any" needs jumps into the middle of a path.

### 2. Comparing as numbers

With `as: 'number'`, one pure function shared by the builder and the interpreter finds the single number in a text. It drops spaces (also the non-breaking kinds) and the thousands sign, and uses the stored `decimal`. No number, or several as in "10–20 €", means the comparison is not met, whatever the operator. So a missing price is never "less than 100".

The decimal sign is fixed while building, from the shown value. A single separator followed by exactly three digits is unclear, and the panel asks. Branches without `as` keep today's behaviour.

### 3. Paths are blocks in the flat list

```
branch { …, thenStep, elseStep?, paths: { then: [ids], else: [ids] } }
```

Both lists are contiguous and stand directly behind the branch, first `then`, then `else`. `thenStep` is the first id of `then`; `elseStep` the first of `else` or absent. The steps behind both blocks are the common part.

Where the run goes after a step is computed from the document: if the step is the last of a block, the next one is the first behind both blocks, or the end of the loop body or workflow. Nothing about paths goes into `RunState`, so resuming needs no new code. An `else` that is empty goes straight to the common part.

Limits, checked by validation: no branch with `paths` inside a path. A repeat may stand inside a path only outside another repeat, because a run holds one loop frame. A condition that only skips the item is still allowed in a path's repeat.

*Alternative:* nested step lists. Rejected: run state, resume, diff, repair and the recorder all address steps by flat id.

### 4. Conditions in the builder

The condition card gets a comparison list, a value field and "Add another comparison", which arms pointing again or offers the names already read. `capture.condition` becomes:

```
{ join: 'all' | 'any', comparisons: [{ read, is, value, as?, decimal? }], otherwise: 'skip' | 'path' }
```

Each comparison on a new element is an `extract` of its own in the log, tied to the condition so that they are shown and removed together. The old form is read as one comparison with `skip`.

After confirming, two buttons: "Only go on if this is true" (preselected) and "Do something else otherwise". The first one is today's behaviour inside a repeat. Outside a repeat, everything that follows becomes the first path.

Log steps get `capture.path: { condition: <id>, side: 'then' | 'else' }`. The document is built by one pure function, next to `withRepeats`, that orders the blocks and writes `paths`. Removing a condition removes its extracts and path steps after one confirmation.

### 5. Showing the path the page does not lead to

Inside a repeat, "Find one that goes this way" uses the trying code (`tryItem`, up to 10 items), opens the first item with the other result and keeps it open. Outside a repeat there is nothing to search, so the panel says that the page leads to the other path and lets the user go on there or open a fitting page by hand.

Steps made on a page that does not fit are real steps and were run, but the path counts as not shown. The readiness result and approval name it. They do not block: the owner may know the case is rare.

### 6. Paths return to where they began

If the address or tab at the end of a path differs from the one at the condition, the builder adds `tab` and `navigate` steps to the end of the path, with the same rules as "Back to the list" (decision 037.3). The common steps then have one known starting page. Inside a repeat with result pages, an item's own address is used through a value the loop already sets or the builder reads; a fixed address of the first item is refused.

*Alternative:* let the paths end anywhere. Rejected: the next step would work after one path and fail after the other, and only a run would show it.

### 7. A `tab` step, not a tab on every step

`{ id, type: 'tab', name, url?, expect }`. With `url` it opens the tab or loads the address in the open one; without, it only switches. `main` is the tab a run starts with.

`RunState` gets `activeTab` (absent means `main`). Registry entries get `name` (absent means `main`), so saved runs stay valid. `tabIdForRun(runId, name)` and `closeRunTab` follow. The adapter session is bound to the active tab, so executors do not change. On a switch the host makes the tab the active one **in the automation window**, because hidden tabs are slowed down and may not draw. The window itself stays in the background.

Page-ready and messages from a tab that is not active are ignored. The rule of decision 028 (a clicked new-tab link opens in the same tab) stays, for the active tab. The limit is five tabs.

Validation follows every way to a step: a switch without `url` needs the tab opened on all of them. A repeat body and a path end in the tab they began in.

*Alternative:* `tab: 'Prices'` on each step. Rejected: it hides the moment of switching, and every step type would need the field.

### 8. Interruptions with several tabs

| Event | Outcome |
| --- | --- |
| worker stopped, all tabs alive | goes on in the active tab |
| a tab is closed that a later step can still reach | interrupted, as today for the only tab |
| a tab is closed that no later step uses | noted in the log, goes on |
| Chrome restart | interrupted; repeats continue from saved progress, opening tabs again through their steps |

Before a restart all tabs of the attempt are closed, so "open the tab" never finds an old one.

### 9. Google's interface instead of pasting

Sheets draws its grid on a canvas, so the extension cannot see cells and cannot check where a paste landed. Trusted key presses would need the `debugger` permission, which the product rules out. The API adds rows atomically, checks the header and works with the file closed.

*Alternatives.* The clipboard plus a click by the user: cannot run unattended. Our server as a go-between: rows and tokens would pass it, against the product's promise.

### 10. Google access without our server

`chrome.identity.getAuthToken` with the scope `drive.file` only. Chrome keeps and renews the access, there is no client secret and no token to store. Runs call it with `interactive: false`; only a click in the panel uses `true`. `identity` is an optional permission, and the client id is set at build time. Without it the Google choices are not shown, which is also how the thin build leaves them out.

Extension ids of the development and the store build each need their own client in the same Google project.

Cost: it works in Chrome only, not in Edge or Brave. That matches the product today.

*Alternative:* `launchWebAuthFlow` with a web client. Works in more browsers, but renewing access needs a client secret, so a server would see the tokens.

### 11. Picking the file on our web page

An extension must not load Google's picker script, since remote code is forbidden. So the panel opens `/google-file` on our site, which loads it. The page:

- asks Google for its own `drive.file` token in the page, keeps it in memory only, and never sends it to our server
- shows Sheets and Docs only, and returns `{ nonce, fileId, name, mimeType }` through `externally_connectable`

The extension accepts the message only from that page, with the nonce of a choice the user started in the panel, within 10 minutes and once. It then opens the file with its own access before taking it. A wrong account or file type shows up there. The page works without a WebChores account.

Only this path gets the wider content security policy with Google's script and frame origins.

"Create a new Sheet / Doc" uses the API directly and needs no page. If task 1.1 shows that a file picked on the page is not usable by the extension's client, the picker's access is passed another way or the first release offers only created files; that is decided before group 5 starts.

### 12. The destination in the document

`collect` gets `to: 'google_sheet' | 'google_doc'` and, for a Doc, `line` (a template over the row's values; default: the values joined by " – "). Columns may be marked `number`. `saveAs` stays required and names the collection, but no CSV file is written.

The file itself (id, name, sheet id) is kept on the device under workflow and step id, like the file handle in decision 040. A document can ask for a Google destination, but never say which file. This is what makes a pushed or repaired version harmless.

`permissions.writes` stays `false`: it is about steps on websites, and the interpreter keeps refusing those.

### 13. Adding rows once

Rows are sent after the last step, where a chosen file is written today: merge into the collection → commit the `succeeded` record and mark the rows as waiting → send → clear the mark. Committing first means that a crash leaves rows waiting, never lost. The run's result is reported once the first attempt ended, so the warning is in it.

Each batch (at most 500 rows) has an id that is saved with the waiting rows before it is sent, and its content does not change afterwards.

- **Sheet.** Look up the metadata entry `webchores:<workflow>:<step>`. If it holds this batch's id, the batch is already there. Otherwise one `batchUpdate` appends the cells and sets the entry to this id. One entry per step is enough, because batches go one after another.
- **Doc.** Same, with a named range over the added lines whose name holds the batch id. The old range is removed (not its text) in the same call. `requiredRevisionId` makes the call fail when the text changed in between; then it is read again and repeated.

Before adding to a Sheet, only row 1 is read. Text goes in as `stringValue`, numbers as `numberValue`, so nothing is read as a formula. A page text longer than a cell allows is cut with a warning.

This order differs from decision 036 for Downloads, where a file that cannot be saved fails the run. As in decision 040, an hour-long run should not fail because of a connection.

*Alternative:* send each row when the step runs, which looks closer to "paste, then go on". Rejected: a run that fails later would leave rows behind, and the repeat would add them again.

### 14. When adding fails

| Answer | Handling |
| --- | --- |
| no connection, 429, 5xx | by alarm after 1, 5, 30 minutes, then hourly; no click needed |
| 401 | drop the cached token and try once more, then "Connect again" |
| 403, 404, file in the bin | "Choose another file" |
| column missing, sheet removed | names it; "Try again" or choose again |
| file full | "Choose another file" |

Waiting rows use the store, badge and panel row of tasks 7.3 and 7.4. The collection's limits (10,000 rows, 2 MB) still count. "Stop everything" also stops sending.

### 15. What the AI may do

The guided answer's `condition` accepts all comparisons of decision 1, one at a time and only on the picked element (decision 043). The value must occur in the user's words; numbers are compared by value for that check. Paths, tabs and destinations are buttons, and answers that try them are refused. The AI hears only whether a comparison was met.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts from the conversation, now with two paths and tabs; the self-test names paths it did not take | Two-path conditions inside each other; watch workflows |
| `workflow-schema` | Fixed vocabulary (plus `tab`), declared sites, view and diff for the new fields | `upload`, `call_server`, `decide` |
| `workflow-interpreter` | Resumable runs and own windows, now with several tabs; refusal of write steps is unchanged | Parallel tabs |
| `privacy-compliance` | Data leaves by the user's choice; minimal permissions; approval on the device | Google consent kept for several accounts |

## Risks / Trade-offs

- **[A picked file may not be usable by the extension's own Google client]** → spike 1.1 before anything is built on it.
- **[Google's verification takes weeks, and unverified apps show a warning and have a user limit]** → started by the owner in group 1; groups 2 to 4 do not depend on it and can be released alone.
- **[Chrome Web Store reviews the new purpose and texts]** → the thin build stays without it; the listing names the exception.
- **[The narrow exception grows over time]** → one module may talk to Google's write addresses, and a test refuses any other use.
- **[Users expect rows to appear during the run]** → the card, approval and run view say when they are added.
- **[The second path stays untested]** → it is named, and inside a repeat a fitting item is searched.
- **[Removing steps renumbers ids, and now paths point at them too]** → one rename function covers loops, paths and targets.
- **[The change is large]** → three parts that can be released one after another: conditions, tabs, Google.

## Migration Plan

1. Owner: Google project, consent screen, clients. Texts approved.
2. Deploy backend and web app: new schema, `/google-file` with its own policy.
3. Release the extension with conditions and tabs.
4. Release with the Google client id after verification and the claims audit.

Rollback: a build without the client id hides the Google choices; rows of existing workflows wait on the device and can go to another file. Documents that use the new fields need an extension that knows them, so the schema part is not rolled back.
