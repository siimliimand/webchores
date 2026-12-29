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
- **The interpreter ships inside the package.** The step vocabulary is fixed — 18 named
  step types (`navigate`, `click`, `type`, `select`, `check`, `wait_for`, `extract`,
  `transform`, `assert`, `branch`, `loop`, `download`, `save_page`, `compare`, `collect`,
  `tab`, `output`, `ask_human`). A document using anything else is refused by validation. There is no script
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

**The first-run card and the guide are local and static.** On first open the side panel shows one
card with a **Get started** button. The five-card guide (what the extension does and does not do,
when it runs, which Chrome profile, allowing the first site, what version 1 can do) opens from
**Settings → How WebChores works**. Every word ships inside the package
(`apps/extension/src/onboarding/copy.ts`): nothing is fetched, nothing on the cards is sent
anywhere, and the seen-markers are per-device keys excluded from backup and export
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
| Minified or obfuscated code | Not obfuscated. The code is bundled and minified by the standard build tool (Vite). There is no dynamic code generation (`eval`, `Function`) and no script step in the vocabulary. | `openspec/specs/workflow-schema/spec.md` ("MUST NOT allow a script step, an expression language beyond comparing named values, or a `transform` that calls functions not bundled with the extension"); guard tests `apps/extension/src/bundle.test.ts` and `manifest.test.ts`. |
| Remote code (fetching and executing logic) | None fetched — the interpreter ships in the package and the build fetches no external resources of its own. A workflow cannot name code to load; it can only name sites to visit and files to save. | Same schema requirement as above; zero install-time host permissions (`wxt.config.ts`: production build keeps **zero** `host_permissions`). |
| Broad host permissions | None at install. The manifest declares site access only as *optional* host permissions (`http://*/*`, `https://*/*`), and access is requested **per site, inside the approval gesture** — never at install and never in the middle of a scheduled run. | `wxt.config.ts` (`optional_host_permissions`); `lib/approval.ts` `computeApprovalRequest` (one http + one https pattern per approved domain); `ApprovalScreen.tsx` approve click calls `browser.permissions.request` first, inside the user gesture. |
| `downloads` permission | Optional, and requested only when the workflow being approved actually saves a file (`download` or `save_page` step), in the same approval gesture. | `lib/approval.ts` (`FILE_STEP_TYPES`); Final Plan "Downloads" section (optional permissions are requested when the user approves a workflow). |
| User data / privacy | Data stays on the device unless the user pairs. Pairing exists for the user's **own data backup** (restore on another device), optional email notices, and a lightweight device contact (heartbeat) — all explicitly user-initiated. Unpaired, the build makes **zero** backend calls: the heartbeat and every sync loop return a no-op when unpaired. | `host/heartbeat.ts` ("Unpaired → no-op, nothing to authenticate with"); the same guard in `host/delivery.ts`, `host/schedule-sync.ts`, `host/backup-sync.ts`; `openspec/specs/privacy-compliance/spec.md`. |
| Misleading claims | Every claim in the listing, the privacy policy and these notes is audited against a shipped feature before submission; the audit file is part of the submission checklist. | `docs/store/claims-audit.md`; `openspec/changes/add-store-thin-build/specs/privacy-compliance/spec.md`, "Listing claims match the build". |
| Single purpose | Run user-authored, read-only browser workflows on a schedule, on the user's own computer. No recorder, no AI, no billing ships in this build. | `openspec/changes/add-store-thin-build/proposal.md` (out of scope list); read-only refusal: `openspec/specs/workflow-schema/spec.md`, "Every acting step declares its effect". |

## Walkthrough A — import, edit, approve and run the bundled sample

The build bundles one sample workflow as a package file, `sample-workflow.json`, at the
package root (`apps/extension/src/public/sample-workflow.json`, copied verbatim into the
store package). It fetches RFC 2324 — the Hyper Text Coffee Pot Control Protocol, about
14 KB of plain text from `www.rfc-editor.org` (RFC pages are immutable once published) —
and saves it to Downloads as `Samples/rfc2324.txt`. It is read-only, on-demand (no
schedule), and nothing about it is pre-approved: it loads through the same import,
validation and approval path as any user-made workflow.

Button labels below are the panel's wording in version 0.1.0.

1. **Install the item.** Chrome shows no permission warnings. The seven required permissions
   (`storage`, `alarms`, `sidePanel`, `scripting`, `power`, `offscreen`, `activeTab`) are silent; no
   site access and no `downloads` are requested at install.
   - `TODO(submission):` **Screenshot A1** — the item on chrome://extensions, with no permission
     warnings. Capture: 1280×800 window.
2. **Open the side panel** from the toolbar icon and press **Get started**. Three tabs at the bottom
   lead everywhere: **Workflows** (no workflows yet), **Activity** and **Settings**.
3. **Save the sample file.** Press **Add from a file** (or open **Settings → Workflow files**), then
   press **Save the sample workflow file**. It lands in Downloads. Nothing is added to the extension
   yet.
   - `TODO(submission):` **Screenshot A2** — the "Workflow files" page with the save link.
4. **Add it.** Under **Add a workflow from a file**, choose the saved `sample-workflow.json`. The
   extension validates it against the shared schema **before storing anything**. An invalid file
   shows named errors (`code at path: message`) there; this one passes.
   - `TODO(submission):` **Screenshot A3** — the file picker over the same page.
5. **The approval screen opens by itself.** Built from the document, it shows:
   **What it will do** ("Open https://www.rfc-editor.org/rfc/rfc2324.txt and wait until "Hyper Text
   Coffee Pot Control Protocol" is visible." and "Save the page's visible text as
   "Samples/rfc2324.txt"."), **Sites** (`www.rfc-editor.org`), **Access** ("This will request access
   to www.rfc-editor.org." and "It will also ask for permission to manage downloads.") and "Chrome
   will ask you to confirm this access when you approve."
   - `TODO(submission):` **Screenshot A4** — the whole approval screen, with What it will do, Sites
     and Access visible.
6. **Approve.** Press **Approve and grant access**. Chrome asks, inside this click, for access to
   `www.rfc-editor.org` and to manage downloads. Allow both. The panel returns to **Workflows**,
   where the sample now has **Run now**. Pressing **Decline** instead leaves it unable to run.
   - `TODO(submission):` **Screenshot A5** — Chrome's permission prompts. Capture: 1280×800.
7. **Edit a step.** Open `sample-workflow.json` in a text editor, change the `save_page` step's
   `expect.minBytes` from `2000` to `3000` (still below the page's real size, so the run succeeds),
   and change the document's `version` to `2`. Add the edited file the same way. Version 2 arrives
   unapproved, and its approval screen says under **What changed since the version you approved**:
   "Step 2 changes: what it waits for before continuing changes."
   - `TODO(submission):` **Screenshot A6** — the approval screen for version 2, title and changes
     visible.
8. **Approve again** as in step 6.
9. **Run it.** Press **Run now**. The extension opens its own unfocused window, opens the page,
   checks the title text and saves the page.
10. **Expected result.** The card says "Last run: Succeeded", the **Activity** tab lists the run
    under **Latest results**, and the file is at **Downloads → Samples/rfc2324.txt**. A new workflow
    is on trial, so the panel also asks **Rate this trial run**; press **Good**, or **Not now**.
    Nothing was sent anywhere.
    - `TODO(submission):` **Screenshot A7** — the card after the run, with "Last run: Succeeded".
    - `TODO(submission):` **Screenshot A8** — the downloaded file in Downloads/Samples.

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
grants site access for a site on that list — on the guide's first-site card,
or on the approval screen — the extension shows a warning naming the restriction and
its source, with a link to our terms of service. The warning is **advisory**:
it is not a legal clearance, the list is not exhaustive, and the user can
proceed (our terms make the customer responsible for complying with each
site's rules). Sites NOT on the list may still prohibit automation — the
absence of a warning means nothing about a site's terms.
