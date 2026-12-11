## Context

The current teaching path is: record the whole chore, draft it on one of four routes (copy and paste, own key, hosted, chat connector), self-test against the recording, answer the questions, then run the readiness check.

What exists and is reused:

- `packages/drafting`: provider interface, turn state, answer parser, schema guide, repair prompts
- the interpreter, which resolves locators and runs steps
- `recorder/a11y.ts` (role, accessible name, nearby text) and `recorder/locators.ts` (`computeLocatorCandidates`)
- `recorder/mask.ts` (placeholders)
- the readiness self-test, which compares a replay with a recording
- version history with diffs and "approval leads with what changed"
- the hosted relay with its ledger and caps (decisions 016 and 017)
- entitlements in the heartbeat reply (`add-billing`)

Invariants that stay as they are:

- version 1 is read-only
- no AI at run time
- every draft is approved on the device, from the document itself
- page text is data, never instructions
- no remote logic

## Goals / Non-Goals

**Goals:**

- A new user builds a working Fetch workflow by talking to the AI on the live page, pointing when words fail.
- Edits go through the same conversation.
- Free users can try hosted AI once at a bounded cost.
- Token cost is measured per step from the first build.

**Non-Goals:**

- AI at run time
- write steps
- an AI agent that browses without the user present
- Watch workflows in the builder (a follow-up)
- new uses of the chat connector
- fixing the cap values now

## Decisions

### 1. The AI proposes, the extension acts

The model never drives the browser directly. Each turn it returns one JSON object:

- `say` (plain words)
- either `action` (`kind` from the step vocabulary, `target` an outline id, `value` a placeholder or input name, `expect` the expected result in plain words plus a structured expectation), or `questions` (at most three), or `done`

The extension validates the proposal, highlights the target and runs it through the interpreter as a one-step document. Whatever runs is a schema step, so the session's result is a document built from steps that have each already run once.

### 2. Effect before acting

Every proposed action is classified before it runs:

- `navigate`, `wait_for`, `extract`, `save_page` and `download` run without asking, as do `click` and `select` targets the outline marks as navigation (links, tabs, disclosure buttons).
- Any other `click`, `select`, `type` + submit, or form control runs only after the user approves it in the panel. The data-sent observer (`recorder/dataSent.ts`) still runs. If an action that ran without asking sends data, the step is held for the existing effect question before the session continues.
- Money wording (`recorder/moneyWording.ts`) blocks the step outright, as in the recorder.

### 3. Check order: the AI's check first, then the user

After an action runs, the extension runs these checks itself. None of them asks the model.

1. **Expected result met.** The structured expectation is evaluated by the interpreter's `assert` logic.
2. **Target found again by locators.** `computeLocatorCandidates` found at least one candidate that matches only the acted-on element (or the declared container scope).
3. **No unanswered effect question.**

It then shows the result in one line ("Now on 'Monthly reports'. Next time I'll check that this heading appears"), and the user confirms or rejects. A rejection becomes the next turn's input, and the user can switch to pick mode from there.

The model sees the check results in its next turn. It may return `done` only when the session's goal checks pass, which are the same checks the readiness list uses for the last step (download of the expected type, or extracted values present). The panel refuses `done` when they fail. The order is cheap automatic check, then a human who knows what was checked; the model's confidence never decides.

### 4. Page outline, not screenshots

The outline is built in the content script on demand.

**What it contains:**
- visible interactive elements (role from the interpreter's table: link, button, textbox, combobox, checkbox, tab, menuitem, row with a link…)
- headings, landmarks, and table headers with the first rows' cell text

**Entry format.** Each entry is `{id: "e12", role, name, nearby, state?, frame?}`.
- `name` and `nearby` are passed through `maskValue` for field values, the same as recordings.
- Ids are stable for one outline only. The extension keeps an `id → element` map in the content script and never sends selectors to the model.

**Limits:**
- Viewport first, then the rest of the document, capped at 400 entries / about 24k characters.
- A truncated outline says so, and the model may ask `{"outline": "more", "near": "e12"}` or `{"outline": "region", "landmark": "main"}`.
- Same-origin iframes and open shadow roots are walked with `deepQueryAll`.
- Cross-origin iframes are listed as `{role: "frame", name: origin}` and need the "show me" path.

**Screenshot fallback.** The model may ask for one only after stating why (canvas, icon-only controls with no name). The user is asked, and the screenshot is masked with field boxes blanked, the same as the recorder's on-request screenshot.

Why: text is far cheaper in tokens, leaks less, and maps straight onto the locator machinery the interpreter already trusts. Screenshots stay a fallback because some UIs have no accessible structure.

### 5. Overlay states

There is one overlay host per frame: a fixed-position element with a closed shadow root and `pointer-events: none`, positioned from `getBoundingClientRect`. It is redrawn on scroll, resize and mutation (throttled to animation frames). Page element styles are never touched.

| State | Look | Trigger |
| --- | --- | --- |
| Pick hover | 2px blue outline plus a label with role and name | Pick mode, pointer over an element |
| Proposal | 3px amber outline, badge "Step N: click", scrolled into view | The AI proposed a target |
| Several matches | Every match outlined and numbered, "N matches" | Locator or outline target is ambiguous |

**Pick mode:**
- A capture-phase listener on `pointerdown`, `mousedown`, `click` and `keydown` that calls `preventDefault` and `stopImmediatePropagation`, so the page never receives the click.
- Arrow Up or the wheel widens the selection to the parent, Arrow Down narrows it again, Enter confirms and Esc cancels.
- After picking, the panel asks "Do this" (the AI proposes the action on the picked element) or "This is what I meant" (the picked element becomes context for the next turn).

### 6. The session log uses the recording format

Every executed and confirmed step is appended to a session log in the recorder's capture types:

- action
- locator candidates
- a11y context
- URL
- data-sent flag
- effect answer
- the user's confirmation

At the end, the log feeds the unchanged self-test comparison during the cold replay, and the existing `recorder/draft.ts` path produces the document. A rejected step is dropped from the log. The draft is stored with `origin: ai` and `buildMode: guided` (decision 9).

### 7. Cold replay closes the session

The two standing questions are asked first. A cold replay runs from the start URL in a new tab, with the recorded input values, through the readiness self-test. On failure the masked failure report goes back to the model, and the existing attempt limits apply (3 per session, 10 per workflow per day). The readiness checklist is unchanged, including the two trial items.

### 8. Guided editing

The edit view is the builder session opened on an existing approved version. The model gets:

- the document's plain-language view
- the outline of the start page
- the user's request

It returns either a step-by-step continuation (for "add a step after 3", the session replays to step 3 and continues the loop from there) or a whole-document change for simple edits such as "download PDF instead of CSV". The answer is validated and stored as a draft version with a change note. A cold replay then runs, and approval leads with the diff.

Schedule, notifications, the late-run window and the name stay direct controls, because they are settings, not workflow structure, and need no model call.

### 9. Routes and the hosted trial

**Builder routes.** The builder offers route B (own key, unlimited, no account needed) and route A (hosted). Hosted access is decided on the server for every request, in this order:

1. With the `hostedAi` entitlement, the existing monthly cap and daily attempt cap apply.
2. Without it, a **trial** applies:
   - **Account requirements:** a paired account with a verified email and `trial.state` in `{unused, in-progress}`.
   - **Purpose:** `build-step` or `draft` only.
   - **Cost:** the account's trial cost so far is below `AI_TRIAL_CAP_USD`.
   - **Global limit:** today's total trial spend across all accounts is below `AI_TRIAL_DAILY_GLOBAL_USD`.
   - When the global cap is reached, trial requests answer `429 trial-capacity` with the reset time, and the panel offers the own-key route.
3. **Trial used up.** `trial.state` becomes `used` when the device reports the first approval of a version with `buildMode: guided` and `origin: ai` built on the trial. The server stores that workflow id as `trial.workflowId`. Abandoned sessions do not use up the trial; they only draw on the cost cap.
4. **Repairs of the trial workflow.** These stay allowed without the entitlement, up to `AI_TRIAL_REPAIRS_PER_MONTH` per calendar month and within the normal per-workflow daily attempt cap. Edits (`purpose: edit`) and builds for any other workflow need the entitlement.

**Enforcement switch.** With `BILLING_ENFORCED=false` (before public launch) everyone is treated as entitled, as with every other paid feature. The trial state is still recorded, so the trial's real cost can be measured during the pilot.

**Starting values.** `AI_TRIAL_CAP_USD` (1.00), `AI_TRIAL_DAILY_GLOBAL_USD` (25) and `AI_TRIAL_REPAIRS_PER_MONTH` (3) are env values, recorded as assumed in decision-log 025 and confirmed or replaced after the owner's token tests (task 6.2).

Why a cost cap instead of a step count: the user-facing promise is simple ("your first workflow is on us"), while our exposure is a fixed amount of money whatever the workflow's size or the number of abandoned attempts.

**Same model as paid users.** The trial uses the same model, because a weak first workflow loses the user.

### 10. Token measurement

Every builder call records the following in the existing ledger (hosted) or the device's local usage store (own key):

- purpose
- step index
- input and output tokens
- cost
- outline entry count and characters

No content is recorded. A debug view in the panel shows per-session totals, and the pilot metrics report gains tokens per built workflow (median and 90th percentile). These are the numbers the owner uses to judge whether step-by-step use costs too much.

### 11. Retiring routes C and D (final group)

The old routes are retired only after the release criterion (task 7.1) is met.

**Removed:**
- route D from the panel and `packages/drafting`
- the connector's four drafting tools and the share-recording upload
- the `shared_recordings` table (migration; shares still open are deleted with a notice to the device)

**Kept:**
- the connector's OAuth server, consent, client registry and revocation code, behind `CONNECTOR_ENABLED=false`. With no tools, a connector would confuse users, so connected apps are revoked with an email notice.

A future change can switch the connector back on with new read-only tools (run results, statuses) without rebuilding OAuth.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts come from the conversation (now live); the agent tests its own draft (cold replay); at most three questions; readiness checklist (unchanged, fed by the session log); AI cost recorded and capped (trial caps added) | Watch workflows in the builder |
| `recorder` | Recordings capture structure and intent (per action, in pick mode); values masked; effect classified with the user | Stand-alone recording as a teaching path (removed in group 7) |
| `privacy-compliance` | Data leaves only by the user's choice (outline masked, viewable); page text is data; own keys never leave the device | Connector tools for results (future) |
| `billing` | Plan limits on server features (trial rules); local runs never metered | Free-plan workflow limit (decision 011 guard, unchanged) |
| `repair-and-autonomy` | — (repair unchanged; the trial workflow's hosted repairs are allowed by decision 9) | Repair through the builder conversation (a follow-up) |

## Risks / Trade-offs

- **[Token cost per workflow several times the one-shot draft]** → outline capped and viewport-first; checks run locally without the model; per-step measurement; trial cost cap and global daily cap; the owner decides from the data (task 6.2).
- **[The AI clicks something that changes the site while building]** → effect classification before acting; approval for anything not navigation; data-sent observer as a backstop; the money-wording block; version 1 refuses write steps in the document anyway.
- **[Prompt injection through the outline, which carries more page text than a recording]** → the outline is quoted as data; the model's only output is a validated proposal that the user sees highlighted; a proposal for a site outside the session's start domain needs explicit approval and adds the domain only through the approval screen.
- **[Pick mode interferes with pages that rely on capture listeners]** → our listener is registered at window capture first and only while pick mode is on; Esc and the panel's "Stop pointing" button always remove it.
- **[Trial abuse with throwaway accounts]** → verified email; the global daily cap bounds the worst case; revisit with device signals only if the ledger shows abuse.
- **[Removing routes C and D loses users without a key or subscription]** → the trial covers the first workflow, and the own-key path gets a per-provider guide with a test button. Retirement waits for the release criterion.
- **[Store review sees an overlay and click interception]** → reviewer notes describe both as our UI, active only when the user starts pointing from the panel; no remote code; the outline is built by shipped code.

## Migration Plan

1. Groups 1–6 ship next to the existing routes. The builder is the default for new workflows, and "Record then draft" stays reachable from a secondary menu until group 7.
2. Group 7 follows its release criterion:
   - The backend migration drops `shared_recordings` after a notice period of 7 days.
   - Existing workflows are untouched.
   - Drafts that came from routes C or D stay valid versions.
3. Rollback before group 7 is a feature switch (`builder.enabled`). After group 7, route D can be restored from git, and the connector by setting `CONNECTOR_ENABLED=true` and redeploying the drafting tools.

## Open Questions

- Cap values (`AI_TRIAL_CAP_USD`, `AI_TRIAL_DAILY_GLOBAL_USD`, `AI_TRIAL_REPAIRS_PER_MONTH`) are assumed in decision-log 025 and confirmed after the token tests (task 6.2).
- Whether Watch workflows get the builder in this change or a follow-up depends on how the pilot's Watch users fare.
