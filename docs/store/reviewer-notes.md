# Reviewer notes — WebChores: Browser Workflow Automation

These are the notes for the Chrome Web Store listing's notes field (paste or link —
`TODO(submission):` decide paste vs. link and add the URL). A short version lives in
`docs/store/listing.md`. Every claim here is grounded in the submitted build; the
pre-submission audit that checks that is `docs/store/claims-audit.md`.

## Design summary

- **Workflows are documents, not code.** A workflow is a JSON data file the user authors
  or imports from their own computer. The build fetches no workflow document, logic or code
  from any remote source: import is an explicit local file pick, and the only documents the
  server ever delivers are the user's own backups, restored on the user's explicit request.
- **The interpreter ships inside the package.** The step vocabulary is fixed — 16 named
  step types (`navigate`, `click`, `type`, `select`, `check`, `wait_for`, `extract`,
  `transform`, `assert`, `branch`, `loop`, `download`, `save_page`, `compare`, `output`,
  `ask_human`). A document using anything else is refused by validation. There is no script
  step and no expression language; `transform` can only call functions bundled with the
  extension.
- **Nothing runs until the user approves it on the device.** Every import — local file or
  server backup — passes strict validation and arrives as an unapproved draft. The approval
  screen is built by the extension from the document itself and shows what the workflow
  will do, the sites it will visit, and exactly which permissions it asks for. Only the
  approve click can grant them.
- **Runs happen in the user's own browser, on the user's machine, only while it is on.**
  The extension opens its own unfocused window and never touches the user's tabs. Nothing
  runs on our servers. Closing Chrome pauses all work by design (the `background`
  permission is not requested).
- **Websites are only read.** (Builds with Google files can also add rows to a Google file the user picked; the store build without a Google client cannot. See the privacy policy, "Google files".)
- **Version 1 is read-only.** A workflow that contains a write step, or that does not
  declare `writes: false`, is refused; the interpreter names the offending step.

**The first-run guide is local and static** (ships with the `add-onboarding` build).
On first open the side panel shows a short skippable guide (what the extension does
and does not do, when it runs, which Chrome profile, allowing the first site) and
honest limits elsewhere: the schedule states how often sign-in will be asked, the
approval screen warns once per workflow that the early check can end a session
elsewhere, and write refusals link to a "what version 1 can do" card. Every word
ships inside the package (`apps/extension/src/onboarding/copy.ts`) — nothing is
fetched, nothing on the cards is sent anywhere, and the guide's seen-markers are
per-device keys excluded from backup and export
(`apps/extension/src/onboarding/state.ts`).

Where this lives in the submitted build:
`apps/extension/wxt.config.ts` (permissions), `apps/extension/src/lib/approval.ts` +
`apps/extension/src/entrypoints/sidepanel/components/ApprovalScreen.tsx` (the approval
flow), `apps/extension/src/entrypoints/sidepanel/components/ImportControl.tsx` +
`apps/extension/src/entrypoints/background.ts` (`import-workflow`: validate before store),
`apps/extension/src/lib/restore.ts` + `background.ts` (`restoreFromBackup`: the same store
path, approvals metadata ignored, no schedule registered), `apps/extension/src/host/heartbeat.ts`
(unpaired → no backend call), `packages/workflow-schema` (the validator).

## Policy mapping

The store's rejection guide names concerns; each row answers one with a design fact from
this build.

| Concern (rejection guide / policy) | This build | Design fact |
| --- | --- | --- |
| "An interpreter to run complex commands fetched from a remote source, even if those commands are fetched as data" | No remote source. Workflow documents reach the device in exactly two ways, and neither is a fetch by us: (1) the user imports a local file through an explicit file pick; (2) the user clicks "Restore from backup" and their own paired backup is fetched at that click. Every imported version passes strict validation and arrives as an **unapproved draft** — it runs nothing until the user approves it on the device, inside a permission prompt. The interpreter itself is not fetched from anywhere; it ships in the package. | Local import: `ImportControl.tsx` (file input) → `background.ts` `import-workflow` (`validateWorkflow` before `importWorkflow`). Backup restore: `background.ts` `restoreFromBackup` → `lib/restore.ts` `planRestore` ("Restored … as unapproved drafts", approvals metadata ignored, no schedule registered). Interpreter shipped in package: `openspec/specs/workflow-schema/spec.md`, "The step vocabulary is fixed". |
| Minified or obfuscated code | None. The submitted artefact is reviewable source with the same fixed step vocabulary the schema pins; there is no dynamic code generation (`eval`, `Function`) and no script step in the vocabulary. | `openspec/specs/workflow-schema/spec.md` ("MUST NOT allow a script step, an expression language beyond comparing named values, or a `transform` that calls functions not bundled with the extension"); manifest guard test `apps/extension/src/manifest.test.ts`. |
| Remote code (fetching and executing logic) | None fetched — the interpreter ships in the package and the build fetches no external resources of its own. A workflow cannot name code to load; it can only name sites to visit and files to save. | Same schema requirement as above; zero install-time host permissions (`wxt.config.ts`: production build keeps **zero** `host_permissions`). |
| Broad host permissions | None at install. The manifest declares site access only as *optional* host permissions (`http://*/*`, `https://*/*`), and access is requested **per site, inside the approval gesture** — never at install and never in the middle of a scheduled run. | `wxt.config.ts` (`optional_host_permissions`); `lib/approval.ts` `computeApprovalRequest` (one http + one https pattern per approved domain); `ApprovalScreen.tsx` approve click calls `browser.permissions.request` first, inside the user gesture. |
| `downloads` permission | Optional, and requested only when the workflow being approved actually saves a file (`download` or `save_page` step), in the same approval gesture. | `lib/approval.ts` (`FILE_STEP_TYPES`); Final Plan "Downloads" section (optional permissions are requested when the user approves a workflow). |
| User data / privacy | Data stays on the device unless the user pairs. Pairing exists for the user's **own data backup** (restore on another device), optional email notices, and a lightweight device contact (heartbeat) — all explicitly user-initiated. Unpaired, the build makes **zero** backend calls: the heartbeat and every sync loop return a no-op when unpaired. | `host/heartbeat.ts` ("Unpaired → no-op, nothing to authenticate with"); the same guard in `host/delivery.ts`, `host/schedule-sync.ts`, `host/backup-sync.ts`; `openspec/specs/privacy-compliance/spec.md`. |
| Misleading claims | Every claim in the listing, the privacy policy and these notes is audited against a shipped feature before submission; the audit file is part of the submission checklist. | `docs/store/claims-audit.md`; `openspec/changes/add-store-thin-build/specs/privacy-compliance/spec.md`, "Listing claims match the build". |
| Single purpose | Run user-authored, read-only browser workflows on a schedule, on the user's own computer. No recorder, no AI, no billing ships in this build. | `openspec/changes/add-store-thin-build/proposal.md` (out of scope list); read-only refusal: `openspec/specs/workflow-schema/spec.md`, "Every acting step declares its effect". |

## AI drafting (own AI and copy-and-paste)

This section describes AI-assisted drafting, which ships with the
`add-own-ai-drafting` build. It is not part of the currently submitted thin build —
that build's "No AI" claim stays correct until this feature lands, and the claims
audit tracks the delta.

**The model's answer is treated strictly as data.** Drafting works like import: the
user's recording (masked to placeholders on the device), the user's notes and answers
go to a chat of their choice (copy and paste) or to the provider whose API key the
user stored (own key; the per-provider browser-call check is decision-log 013 —
Google permitted, OpenAI not added). What comes back must be a JSON workflow
document: the extension validates it against the same fixed schema shipped in the
package and stores it as an **unapproved draft**. It is executed only after the same
on-device approval screen the walkthroughs above show — the one built from the
document, listing every step, site and permission. Nothing in the answer is fetched,
loaded or executed: no URL is fetched because the answer named it, no code is
evaluated, and an answer that fails validation is discarded.

**No AI runs in the background or during runs.** Drafting happens only when the user
opens it in the panel and clicks. The only network call that screen makes is the
user-configured request to the user-chosen provider, carrying masked data
(placeholders — never the real values behind them), and the panel shows the exact
text before anything is sent ("show what is sent"). On the copy-and-paste route the
extension makes no network call at all.

## AI repair (own AI and copy-and-paste)

This section describes AI-assisted repair, which ships with the
`add-repair-flow` build. It is not part of the currently submitted thin build —
that build's "No AI" claim stays correct until this feature lands, and the claims
audit tracks the delta.

**When a page changes, the run pauses instead of failing.** Three failures mean
"the page changed": the step's target is not found by any of its locators, the
target matches several elements (ambiguous), or a Watch list cannot be found.
The run then waits like any `ask-human` run (reason: `page-changed`) and its
automation window stays open, so the panel can offer a repair or a hand-over.
Any other failure — a failed file check, a server error, a refused write step, a
missed expectation, a missed sign-in probe — is never repairable: it fails the
run exactly as before.

**No AI runs during a workflow.** The interpreter cannot call a provider. The
repair happens only after the run has paused, from the panel, on the user's
click — and an accepted repair starts the run again from step one with the new
version; nothing resumes mid-run.

**What goes to the model is masked data.** The repair prompt is built on the
device from the current workflow document, the failed step, the failure reason,
the step's locator log, the user's notes and a snapshot of the failing page
taken at failure time. Default values of the workflow's inputs are withheld
from the document and put back on the device. The snapshot carries the recorder's masking —
placeholders, never the raw values behind them — and is capped at 60 KB. Page
text is quoted as data, with an injection defense, not as instructions. On the
copy-and-paste route the panel shows the exact prompt before anything is sent,
and no network call happens at all; on the own-key route the only call is the
user-configured request to the provider whose API key the user stored — the
same disclosures as AI drafting above.

**What may come back is only a document.** The answer must be a full revised
JSON workflow document — same workflow, `version` exactly one higher. The
extension validates it on-device against the same fixed schema shipped in the
package: an answer that fails validation is discarded and never becomes a
version; a valid one is stored as an **unapproved draft** and is executed only
after the same on-device approval screen — the one built from the document,
listing every step, site and permission. Nothing in the answer is fetched,
loaded or executed.

**A repair almost never applies itself.** Self-application is decided by
mechanical checks, never the model's opinion: the diff must be exactly one
change — the failed step's locators — with permissions, effects, inputs, trigger
and test cases untouched; the new target must resolve to exactly one element
with the same role and accessible name as before; the step's expectation must
pass a read-only check on the live page; and the workflow's saved test cases
must pass. Anything else stays an unapproved draft for the normal approval
screen, and no repair can ever add a site or a write step by applying itself.
When a repair does apply itself, it is recorded in the workflow's change
history, reported in the next notice, and the workflow's autonomy level drops
one level — a healed workflow is watched again.

**You can do the failed step yourself.** "Do this step myself" brings the
automation window forward and captures exactly one action on that step, masked
like everything the recorder captures. The captured action becomes a draft
version for the approval screen — never a self-applied one.

**A chronically breaking workflow pauses.** After two failed repairs of the same
workflow, its schedule pauses and the panel asks you to record the job again. A
clean run resets the count.

## AI drafting (hosted AI — paid plans)

<!-- Ships with the add-hosted-ai-drafting build; like the own-AI section above, this
     describes a feature NOT in the currently submitted thin build, and it goes live
     only when the hosted route is switched on server-side. -->

Hosted AI is the third drafting route: on a paid plan the user can draft without any
key of their own. The request — the same masked recording (placeholders, never the
values), notes and answers — goes to **our server**, which forwards it to our AI
vendor (OpenRouter, our named subprocessor — requests are processed in Europe with
zero-data-retention routing; see the published subprocessor list) and returns the raw
answer. Before the user's first hosted draft,
the extension shows a disclosure naming the vendor and linking the subprocessor list;
nothing is sent before it is accepted.

**The hosted answer is treated strictly as data, exactly like the own-AI answer.** It
must be a JSON workflow document; the extension validates it against the same fixed
schema shipped in the package, stores it as an **unapproved draft**, and runs it only
after the same on-device approval screen. Nothing in the answer is fetched, loaded or
executed, and a failing answer is discarded on the device.

**Nothing of the conversation rests on our server.** The relay stores and logs usage
metadata only (which workflow, how many tokens, what it cost); request and response
bodies are never written to logs or tables — this is pinned by an automated test that
sends a unique marker string through the relay and asserts it appears in no log line
and no database row. The server enforces per-account and per-workflow usage caps, and
the panel states plainly when a cap was reached, when it resets, and that the user's
own-key and copy-and-paste routes remain available.

## Drafting in your chat app (Claude connector)

<!-- Ships with the add-chat-connector build; like the AI sections above, this
     describes a feature NOT in the currently submitted thin build. -->

A connector draft is a remote document, and it is handled exactly like a restored
version: it arrives through the same import path as an **unapproved draft version**,
is validated again on the device, and the approval screen — with the readiness
self-test — stands between it and any run. Nothing a chat sends can approve, schedule
or run anything: the connector exposes exactly four tools — list the account's shared
recordings, read one of them, read the drafting guide, and submit a draft — and no
tool can approve, schedule, run, or read run results
(`apps/backend/src/connector/mcp.ts`; the registered tool list is the evidence). A
submitted document is validated against the same fixed schema before it is even stored
on the server, and an invalid one is rejected with named errors that go back to the
chat. The recording a chat drafts from is shared explicitly, from the panel, after the
user has seen exactly what will be sent — and it is deleted when the draft arrives,
when the user deletes the share, or after 30 days.

## Walkthrough A — import, edit, approve and run the bundled sample

The build bundles one sample workflow as a package file, `sample-workflow.json`, at the
package root (`apps/extension/src/public/sample-workflow.json`, copied verbatim into the
store package). It fetches RFC 2324 — the Hyper Text Coffee Pot Control Protocol, about
14 KB of plain text from `www.rfc-editor.org` (RFC pages are immutable once published) —
and saves it to Downloads as `Samples/rfc2324.txt`. It is read-only, on-demand (no
schedule), and nothing about it is pre-approved: it loads through the same import,
validation and approval path as any user-made workflow.

Button labels below are the shipped panel wording today; if the build is revised they may
differ slightly — the flow (file pick → validation → approval screen → run) is the contract.

1. **Load the build.** Load the submitted package (unpacked: `chrome://extensions` →
   Developer mode → Load unpacked → the build's `.output/chrome-mv3` directory). No
   permission warnings appear beyond the seven silent required permissions (`storage`,
   `alarms`, `sidePanel`, `scripting`, `power`, `offscreen`, `activeTab`); no host permission and no
   `downloads` are requested at install.
   - `TODO(submission):` **Screenshot A1** — the chrome://extensions page right after
     loading, showing the extension with no permission warnings. Capture: 1280×800 window,
     extensions page in developer mode, the item's details collapsed so the "Load unpacked"
     button and the new card are both visible.
2. **Get the sample file.** Copy `sample-workflow.json` out of the package directory (or
   download it from the reviewer page) and save it locally, e.g. to Downloads.
   - `TODO(submission):` decide the delivery route (link in the notes field and/or package
     path) and note it here. **Screenshot A2** — the file in the package directory next to
     the manifest. Capture: file manager window, package root, `sample-workflow.json`
     visible.
3. **Open the side panel** from the extension's toolbar icon (the panel is titled
   "WebChores"). Three tabs at the bottom lead everywhere: **Workflows** (empty on first
   run), **Activity** and **Settings**.
4. **Import.** Open **Settings → Workflow files** and, under **Add a workflow from a
   file**, pick the saved `sample-workflow.json`. The panel sends the parsed document to the background, which
   validates it against the shared schema **before storing anything**. An invalid file
   would show named errors (`code at path: message`) inline; this one passes.
   - `TODO(submission):` **Screenshot A3** — the import control with the file picked.
     Capture: side panel open, the "Add a workflow from a file" section visible; on Windows,
     place the OS file picker beside the window if you want the pick visible.
5. **The approval screen opens automatically** for the imported version. It shows, built
   from the document: **What it will do** (one plain-language sentence per step: navigate
   to the RFC 2324 text and expect its title, then save the page as `Samples/rfc2324.txt`
   expecting `text/plain` and at least 2,000 bytes), **Sites** (`www.rfc-editor.org`),
   **Access** ("This will request access to www.rfc-editor.org." and "It will also ask for
   permission to manage downloads."), and the note "Chrome will ask you to confirm this
   access when you approve."
   - `TODO(submission):` **Screenshot A4** — the approval screen for the sample before
     clicking approve. Capture: full side panel in frame; the What-it-will-do list, Sites
     and Access sections must all be visible.
6. **Approve.** Click **Approve and grant access**. Chrome prompts — inside this click —
   for site access to `www.rfc-editor.org` (http and https origins) and for "Manage your
   downloads". Grant both. The approval is recorded, the version becomes the active
   version, and the panel returns to the Workflows tab, where the sample now offers
   **Run now**. Declining instead records a decline and the version stays unscheduled and
   unable to run.
   - `TODO(submission):` **Screenshot A5** — Chrome's permission prompts (site origin +
     downloads). Capture both dialogs: 1280×800, prompt centred.
7. **Edit a step.** Open `sample-workflow.json` in a text editor and change the
   `save_page` step's `expect.minBytes` from `2000` to `3000` (still below the document's
   real size, so the run still succeeds), and raise the document's `version` to `2` (a
   changed document is a new version). Import the edited file the same way. Version 2
   arrives as a new, unapproved draft — version 1's approval does not carry over — and the
   approval screen opens again.
   - `TODO(submission):` **Screenshot A6** — the approval screen for version 2, showing
     "version 2" in the title. Capture: side panel, title line legible.
8. **Re-approve** exactly as in step 6.
9. **Run it.** Click **Run now** on the sample's card: this workflow has no inputs, so the run
   is queued at once. The engine opens its own unfocused
   Chrome window, navigates, checks the expected title text, and saves the page.
   - `TODO(submission):` **Screenshot A7** — the
     workflow's card after the run, showing the result ("Last run: Succeeded …").
10. **Expected outcomes:** the toolbar badge reflects the run state; the workflow's card and
    the Activity tab report the run (succeeded); and the file lands in
    **Downloads → Samples/rfc2324.txt** — about 14 KB of plain text. Nothing was sent
    anywhere: the run is finished, the file is on the reviewer's machine.
    - `TODO(submission):` **Screenshot A8** — the downloaded file in Downloads/Samples
      beside the run report in the panel.

## Walkthrough B — pair, restore, approve (the server-delivered path)

This walkthrough shows the one path by which a workflow document arrives from our server:
the user restores their **own** paired backup. The restored document arrives as an
unapproved draft, is validated on the device, and runs nothing until it is approved there.
A reviewer test account with one backed-up workflow is provided.

1. `TODO(submission):` seed the reviewer test account per
   `apps/backend/scripts/README-reviewer-account.md` (task 1.6), then insert here: the
   web-app URL, the test account's email/password, and the current pairing code procedure
   (one-time `XXXX-XXXX` code generated in the web app). The backend for this build is
   `webchores.com`.
2. **Pair.** In the side panel, open **Settings → Account** and enter the test account's one-time
   pairing code and click **Pair**. Chrome asks — inside this click — to confirm access to
   the backend origin (`webchores.com`); the device fetches nothing from it before
   this grant and nothing but pairing is possible without it. Pairing is **optional**:
   skipping it leaves every core loop (schedule, run, file in Downloads, badge, away
   summary) working with zero backend calls.
   - `TODO(submission):` **Screenshot B1** — the Account page with the code entered;
     **Screenshot B2** — the backend-origin permission prompt.
3. **Restore.** With the account holding one backed-up workflow, click **Restore from
   backup**. The device fetches the backup, validates every version with the same
   validator, and imports each valid version **as an unapproved draft**. The summary line
   says so: "Restored 1 workflow (1 version) as unapproved drafts — approve to schedule."
   The backup's approval history is deliberately **not** restored — approvals are
   device-scoped, so the restoring device decides. No schedule is registered by a restore.
   - `TODO(submission):` **Screenshot B3** — the restore summary line naming unapproved
     drafts.
4. **Approve on the device.** The restored workflow sits as a draft: it cannot run and
   cannot be scheduled. Click **Review** on its card: the same approval screen (steps, sites, access) appears,
   built from the document. Only after approving there — inside Chrome's permission
   prompts — can it run, and only on this machine.
   - `TODO(submission):` **Screenshot B4** — the approval screen for the restored
     workflow before approval; **Screenshot B5** (optional) — the workflow list showing
     the draft state.

## Where and when workflows run

- Runs happen **only while the user's computer and Chrome are on**, in the user's own
  Chrome, in a separate unfocused window the extension opened. The interpreter acts only
  in tabs it opened and never touches the user's tabs. A due time that passes while the
  computer is off is expected behaviour, not a failure.
- **Missed runs catch up when the user returns.** What the catch-up did (ran late,
  superseded, expired) is reported in the panel's "While your computer was off" card,
  which works whether or not the device is paired.
- **Nothing runs on our servers.** The backend stores the user's own backup and run
  statuses; it never executes a workflow. When the device is paired it sends a small
  heartbeat (about every 15 minutes while Chrome runs) with the next due times its local
  scheduler holds — information about planned local runs, not a remote trigger.
- The optional `background` permission is **not requested** in this build: closing Chrome
  pauses all work, by design.

## Site-terms warnings (bundled list)

The extension ships a small, hand-curated file of sites whose public terms
explicitly prohibit automated access (`restricted-sites.json` inside the
package — each entry records the public terms it rests on, and the file is
**never fetched from the network**; it ships with the build). When the user
grants site access for a site on that list — while recording, or on the
approval screen — the extension shows a warning naming the restriction and
its source, with a link to our terms of service. The warning is **advisory**:
it is not a legal clearance, the list is not exhaustive, and the user can
proceed (our terms make the customer responsible for complying with each
site's rules). Sites NOT on the list may still prohibit automation — the
absence of a warning means nothing about a site's terms.

## AI-led building (add-ai-led-building)

This ships switched off: a development setting turns it on, and no store build claims it
until it becomes the way of building.

**The AI acts on the page, the user can stop it.** The user writes one sentence on a start
screen that says the AI then clicks and types on the page by itself, signed in as the user,
and can send, change or delete things there. The model answers with one step from the same
fixed vocabulary (open, click, read, type, choose, repeat, save), never with code. The
extension checks the step against the page and the schema and runs it. It asks first before
a step it recognises as a payment (one “Yes” per press, never kept in the workflow) and before going to
another site. It types only words the user wrote and never into a password field. “Stop”
ends the current action and every later one. A finished workflow still runs nothing on its
own until the user approves it, and runs still never press a payment button.

**What is sent** is listed in the privacy policy, "When the AI leads the building". Nothing
is sent before the user presses start, and no AI runs during a workflow.

