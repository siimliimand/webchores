# Claims audit — pre-submission gate

Task 2.3 part 3. Every claim in `docs/store/listing.md`, `docs/store/privacy-policy.md`
and `docs/store/reviewer-notes.md`, mapped to the shipped feature, file or test that
proves it. Rule (from `openspec/changes/add-store-thin-build/specs/privacy-compliance/spec.md`,
"Listing claims match the build"): every claim corresponds to a shipped feature; no missing
capability is promised; the where-and-when claim is present. A row that cannot be mapped is
a blocker and sits in the section below — the submission must not happen while any remains.

**Deployed-configuration rule (task 2.3 as tightened):** the audit checks the DEPLOYED
settings, not just the code. A feature that exists in code but is switched off in
production does NOT count as shipped, and any claim resting on it is a blocker — the
canonical case is email under `MAILER=console` (task 1.7): the mailer code is complete,
but production email only counts as shipped after `deploy/postmark-live-check.md` passes
in production (SPF/DKIM verified on the product domain, `POSTMARK_TOKEN` live in
`/etc/bwa/bwa.env`, and the three live-check emails delivered to a real inbox). Rows
whose evidence must include the deployed state are marked **[deployed]** below; for
those, cite the live-check outcome or the production env/`email_log` row, never just a
source file.

Evidence abbreviations: `wxt` = `apps/extension/wxt.config.ts`; `bg` =
`apps/extension/src/entrypoints/background.ts`; `panel/` =
`apps/extension/src/entrypoints/sidepanel/`; `lib/` = `apps/extension/src/lib/`;
`host/` = `apps/extension/src/host/`; `schema-spec` = `openspec/specs/workflow-schema/spec.md`;
`privacy-spec` = `openspec/specs/privacy-compliance/spec.md`; `backend` =
`apps/backend/src`; `decision-log` = `docs/decision-log.md`.

## Gate blockers (must clear before submission)

None of these are false claims in the reviewed texts; they are claims the *submitted
artefact* must make true, and the artefact is not tagged yet.

| # | Blocker | Why it blocks | Cleared by |
| --- | --- | --- | --- |
| B1 | ~~Import must be usable without a developer flag~~ **CLEARED (task 1.3)** | ~~The listing and Walkthrough A present import as the authoring path, but the current build gates the panel control and the `import-workflow` handler behind `devFlags.importWorkflowFile` (`panel/components/ImportControl.tsx` disabled branch; `bg` L552–558).~~ The dev flag is removed: `DevFlags.importWorkflowFile` no longer exists (`lib/stores.ts`), the `import-workflow` handler always validates→imports (`bg`), the panel input is always rendered (`panel/components/ImportControl.tsx`), and e2e asserts the enabled input on a fresh app shell (`e2e/tests/extension-runner.spec.ts`). | ~~Task 1.3 (surface import/export unflagged).~~ Done. Residual re-verify at submission: import works on a fresh install of the tagged build. |
| B2 | ~~The store build must ship without the recorder~~ **CLEARED (task 1.5, 2026-12-09)** — the STORE_THIN build variant (`.output/chrome-mv3-store`) compiles the recorder out: `wxt.config.ts` `STORE_THIN` excludes the recorder entrypoints (`filterEntrypoints`) and dead-code-eliminates the recorder session wiring (`bg`) and the panel's recorder UI (`panel/App.tsx`); the output contains no `recorder-*.js` and no recorder-only bundle symbols (verified by chunk greps), enforced by hard guards in `store-pack.mjs` + `manifest.test.ts`. The DEFAULT build keeps the recorder unchanged. | ~~The listing states "No recorder yet", and the proposal excludes the recorder, but the current side-panel source still renders `RecordSection`/`RecordingsSection`/`RecordingReview` (`panel/App.tsx`). The tagged store build must exclude or hide them.~~ | Task 1.5 (build configuration and packaging). Residual re-verify at submission: no recorder UI in the loaded store build (runbook §2 smoke). |
| B3 | Store build must compile the production origins | The walkthroughs and policy name `bwa.pagepocket.app`, but the default compile injects the placeholder `https://backend.example.invalid` (`wxt` `PROD_WEB_ORIGIN` / `BWA_DEFAULT_BACKEND_URL`). | Task 1.5: build with `PROD_WEB_ORIGIN=https://bwa.pagepocket.app BWA_DEFAULT_BACKEND_URL=https://bwa.pagepocket.app`. |
| B4 | ~~Export-to-file capability~~ **CLEARED (task 1.3)** | ~~The proposal and task 1.3 include export; no export code exists in the extension source yet (grep for `export-workflow`/`exportWorkflow`: none). The texts under audit deliberately make **no export claim**, so nothing blocks today — but if export copy is added to the listing later, this audit must gain a row with shipped evidence.~~ Export now ships: `export-workflow` message + handler (`bg`), `ExportControl` panel section ("Export workflow file", one button per workflow, `<id>.v<n>.json`), store round-trip test (`src/export-workflow.test.ts`), e2e export coverage (`e2e/tests/extension-runner.spec.ts` golden path). The listing still makes no export claim; if export copy is added, map it to this evidence. | ~~Parallel export work; task 1.3.~~ Done. |
| B5 | ~~Reviewer test account~~ **SCRIPT READY (task 1.6)** | ~~Walkthrough B and the notes-field short version promise a provided test account; `apps/backend/scripts/` (and `README-reviewer-account.md`) do not exist yet, so the credentials TODO cannot be filled.~~ The seed script exists: `apps/backend/scripts/seed-reviewer-account.ts` + `README-reviewer-account.md` (dry-run default, prod-refusing, pure HTTP against the real pair/backup routes). Remaining manual step: run it against staging and fill the credentials TODOs. | ~~Task 1.6 (seed account, write the README, verify restore-as-draft).~~ Script + restore tests done (`src/restore-review.test.ts`); account creation on staging outstanding. |
| B6 | Screenshots and store assets | Reviewer notes Walkthroughs A/B and `store-assets.md` carry `TODO(submission)` placeholders; CWS requires the 128×128 icon and screenshots at submission. The package icon set now EXISTS and is verified in the built manifest (`apps/extension/src/public/icon/{16,32,48,128}.png` → `manifest.icons`, checked in the packaged zip; WXT names the files `icon/<size>.png` — bare size, no `icon-` prefix — or discovery silently finds nothing). Still missing: promo images and the four UI screenshots. | Task 2.3 part 4 (`docs/store/store-assets.md`); capture at submission. |
| B7 | Privacy policy hosting URL, contact address, effective date | `privacy-policy.md` cannot go live without them; the listing links the URL. | R3/publication step; TODO markers in `privacy-policy.md`. |
| B8 | Reviewer-notes URL for the listing notes field | The short version links the full notes; the URL is not set. | Decide paste vs. link at submission. |
| B9 | ~~Policy must be re-checked against the server at publication~~ **CLEARED (2026-12-09)** | Decision-log 010 items 1–2 landed (decision-log 012): the subprocessor list is published at `/legal/subprocessors`, and the Postgres volume is LUKS2-encrypted with age-encrypted backups (reboot test and restore drill passed). The policy's storage section now states this (`privacy-policy.md`, "The database volume is encrypted at rest"). Re-check it if the hosting changes. | Done; re-run `deploy/verify-disk-encryption.sh` after any host change. |
| B10 | Walkthrough must be executed against the tagged artefact | The walkthroughs describe behaviour from source; before submission someone must perform them end-to-end (including the re-test of the sample site — design.md risk: "The sample site changes before review"). The separate sample test checklist owns the machine-by-machine pass. | Task 1.1's manual tests + final gate; `docs/store/sample-test-checklist.md` (owned elsewhere). |
| B11 | Email must be LIVE in production, not merely implemented (**[deployed]** rule) | The listing, privacy policy and reviewer notes promise email notices (run notices, missed-run / offline-period emails, sign-in emails), and sign-up REQUIRES email verification — under `MAILER=console` none of these reach a real inbox, so those claims are code-only and the reviewer walkthroughs would fail for anyone outside the team. | Task 1.7: `deploy/postmark-live-check.md` — SPF/DKIM verified on the product domain, `POSTMARK_TOKEN` in `/etc/bwa/bwa.env` with `MAILER=postmark`, `postmark-smoke.ts` delivered, and all three live-check emails (sign-up verification, run notice, missed-run) received in a real inbox. |

Where-and-when claim presence: stated in the listing description ("only while your
computer and Chrome are on … catches up when you return … Nothing runs on our servers"),
in the privacy policy ("we never execute your workflows on our servers"), and in
reviewer-notes ("Where and when workflows run") — mapped below as L16/L17/L18, P12,
R9–R12.

## Listing claims (`docs/store/listing.md`)

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| L1 | "runs small, read-only browser jobs on a schedule" | `host/scheduler.ts`, `host/runner.ts`; read-only refusal: `schema-spec` "Every acting step declares its effect"; `apps/extension/src/sample-workflow.test.ts` (writes:false, no write steps) | Shipped |
| L2 | "on your computer, in your Chrome, only while your computer is on" | No `background` permission (`wxt` REQUIRED_PERMISSIONS; guard test `apps/extension/src/manifest.test.ts`); `host/keepAwake.ts` (keep awake during runs, never wake); `decision-log` 006 | Shipped |
| L3 | "you write or import a workflow as a JSON file" | `panel/components/ImportControl.tsx`; `bg` `import-workflow` | Shipped — gated by B1 (unflag) |
| L4 | "you approve exactly what it may do" | `panel/components/ApprovalScreen.tsx`; `bg` `approve-version` records requested origins/permissions (`lib/approval.ts`) | Shipped |
| L5 | "runs in its own window while you keep working" | `host/windowManager.ts`; Final Plan 2.6 (own unfocused window, page events not mouse/keyboard) | Shipped |
| L6 | "Nothing runs on our servers" | The engine executes in the extension (`host/runner.ts`); `backend/src/routes` contains sync/ingest/devices only — no execution route | Shipped |
| L7 | "refuses any step type outside its fixed, built-in vocabulary" | `schema-spec` "The step vocabulary is fixed" (16 types); validator `packages/workflow-schema` (`validateWorkflow` used by `bg` import) | Shipped |
| L8 | "refuses write steps entirely" | `schema-spec` write-effect requirement (interpreter refuses, names the step); `sample-workflow.test.ts` | Shipped |
| L9 | "refuses workflows containing passwords or secrets" | `schema-spec` "Workflows contain no secrets" (validator rejects credential-looking content) | Shipped |
| L10 | "Import is an explicit file pick from your own computer" | `ImportControl.tsx` (`<input type="file" accept="application/json">`, no URL path); `bg` handler | Shipped — gated by B1 |
| L11 | "validated first … named errors" | `bg` `import-workflow` runs `validateWorkflow` before storing; errors surface as `code at path: message` (`ImportControl.tsx` renders them inline) | Shipped |
| L12 | "shown in plain language: every step, every site, permissions" | `panel/approval-logic.ts` `buildApprovalView` (steps/sites/access lines, built from the document) → `ApprovalScreen.tsx`; `schema-spec` "The plain-language view is built from the document" | Shipped |
| L13 | "Approving is the only way a workflow runs or gets scheduled" | `bg` `schedule-version` guard ("Only an approved, active version can be scheduled"); `lib/stores.ts` `restoreVersion` (`restore-without-approval`); restore registers no schedule (`lib/restore.ts`) | Shipped |
| L14 | "the approve click is when Chrome asks site access and downloads" | `ApprovalScreen.tsx` `onApprove` (`browser.permissions.request` first, in-gesture); `lib/approval.ts` | Shipped |
| L15 | "never all-sites access at install" | `wxt` production build keeps zero install-time `host_permissions`; site access lives in `optional_host_permissions`; pinned by `manifest.test.ts` | Shipped |
| L16 | "scheduled runs happen only while your computer and Chrome are on" | `decision-log` 006; no `background` permission (`wxt`, `manifest.test.ts`) | Shipped |
| L17 | "catches up when you return … 'While your computer was off' summary" | `panel/components/AwaySummarySection.tsx` ("Works UNPAIRED … no backend anywhere"); `host/status.ts` snapshot `awaySummary`; offline-aware scheduling (decision-log 007) | Shipped |
| L18 | "Close Chrome and the work pauses — by design" | `wxt`/`manifest.test.ts` assert `background` absent | Shipped |
| L19 | "files land in your Downloads folder, under names you chose. We never see them" | `saveAs` → `adapter/downloadsSaver.ts` (named subfolder); `privacy-spec` "Data leaves the device only by the user's choice" | Shipped |
| L20 | "works without an account; pairing optional, skippable" | Unpaired no-ops: `host/heartbeat.ts` L137–142, `host/delivery.ts` L125, `host/schedule-sync.ts` L166, `host/backup-sync.ts` L147; away summary unpaired | Shipped |
| L21 | **[deployed]** "pairing = back up your own workflows … email notices if you want" | `host/backup-sync.ts`; `bg` `restoreFromBackup`; `backend/src/email/compose.ts` + `backend/src/db/schema/app.ts` `emailLog` kinds; notices are per-workflow toggles (`bg` `set-success-notices`). The email half ALSO requires the deployed state — see B11: under `MAILER=console` no notice reaches an inbox | Shipped in code; **deployed evidence (B11 live check) outstanding** |
| L22 | "a restored workflow always arrives as an unapproved draft" | `lib/restore.ts` `planRestore` (approvals ignored, no schedule) + `restoreSummary` string; `bg` `restoreFromBackup` imports via the same store path | Shipped |
| L23 | "a sample workflow ships with the build (public, read-only fetch)" | `apps/extension/src/public/sample-workflow.json` (copied to package root — see `sample-workflow.test.ts` header); `sample-workflow.test.ts` | Shipped |
| L24 | "No recorder yet" | Proposal out-of-scope list; the STORE_THIN store build ships no recorder — **B2 cleared** (entrypoints excluded via `filterEntrypoints`, recorder UI dead-code-eliminated, guarded by `store-pack.mjs` + `manifest.test.ts`) | Shipped (re-verify on the loaded store build at submission) |
| L25 | "No AI" | No AI/provider code in the runner build (phase-3 work per Final Plan 2.13; nothing calls a provider in `apps/extension/src`) | Shipped (absence) |
| L26 | "No account required" | Same evidence as L20 | Shipped |
| L27 | "No ads, no selling data, no tracking of your browsing" | `privacy-spec` "Usage counters stay on the device" / no browsing history; no ad or analytics code in `apps/extension/src` | Shipped |
| L28 | Required-permission explanations (storage/alarms/sidePanel/scripting/power/offscreen) | `wxt` REQUIRED_PERMISSIONS; `host/keepAwake.ts` (power); offscreen used for the blob saver + masking (`bg` L790–800, L942–945, `src/offscreen/ensure.ts`); alarms = `host/scheduler.ts` | Shipped |
| L29 | "Not requested at all: background, debugger, notifications, tabs, tabGroups, webNavigation" | `wxt` header comment (explicitly not requested); `manifest.test.ts` guard asserts none appear in the built manifest | Shipped |
| L30 | Summary sentence (≤132 chars) | Sub-claims = L1, L2, L3, L20; 118 characters | Shipped (re-count on final copy) |
| L31 | "One site at a time" | `lib/approval.ts` builds origins only from the document's `permissions.domains` | Shipped |
| L32 | Listing's notes-field short version | Sub-claims = L6, L7, L10–L15, L20, L22, L23; full notes = `docs/store/reviewer-notes.md` (URL: B8) | Shipped except B8 |

## Privacy policy claims (`docs/store/privacy-policy.md`)

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| P1 | "heartbeat … about every 15 minutes while Chrome runs" | `host/heartbeat.ts` `HEARTBEAT_INTERVAL_MINUTES = 15` (periodic `chrome.alarms`); payload = next due times (`buildHeartbeatNextDue`) | Shipped |
| P2 | "run results … statuses and timings … no page content and no files" | `privacy-spec` data-leaves rule; step log entries carry stepId/status/startedAt (`panel` `get-run-log` usage in `AwaySummarySection.tsx`; `backend/src/db/schema/app.ts` `runs`/`stepLogs`) | Shipped |
| P3 | "server keeps run results and step logs 30 days by default" | `privacy-spec` retention requirement; backend retention wave 9.9 (`backend/src/jobs`) | Shipped |
| P4 | "server in the EU … PostgreSQL … Cloudflare in front … TLS in transit" | `decision-log` 010 (Contabo VPS, EU; Postgres 16 in Docker; Cloudflare); `deploy/` (Caddyfile/nginx service units) | Shipped (deployed state) |
| P5 | "subprocessor list pending" | `decision-log` 010 item 1 — policy states it as pending, which is the honest state | Pending (policy wording already honest; B9) |
| P6 | "encryption at rest unconfirmed" | `decision-log` 010 item 2 — policy says it is not yet confirmed and must not be claimed | Pending (B9) |
| P7 | "uninstalling a paired device tells the server to remove the device" | `lib/uninstall.ts` + `bg` `refreshUninstallUrl` (capability route); `backend/src/device-removal.ts` | Shipped |
| P8 | "deletion covers account, backed-up workflows, run results, email log" | `backend/src/db/schema/app.ts` (account-scoped tables, cascading deletes) | Shipped; self-service route is B7 TODO |
| P9 | **[deployed]** notice categories are about your own workflows | `emailLog` kinds: run-notice, failure, sign-in, missed-run, grouped-sign-in, offline-device (`backend/src/db/schema/app.ts`); the categories must ALSO actually send in production — see B11 (`deploy/postmark-live-check.md` run-notice + missed-run checks) | Shipped in code; **deployed evidence (B11 live check) outstanding** |
| P10 | "restoring is something you click" | `panel/components/AccountSection.tsx` "Restore from backup" button | Shipped |
| P11 | "server knows your computer is off rather than broken" | `devices.lastSeenAt` (`backend/src/db/schema/app.ts` L88–100); awaiting-device semantics (decision-log 007) | Shipped |
| P12 | "we never execute your workflows on our servers" | Same as L6 | Shipped |
| P13 | "never read, store or type passwords, cookies, 2FA" | `privacy-spec` credentials requirement; recorder masking exists but the submitted build ships no recorder; runner never touches credential fields | Shipped |
| P14 | permission table (required six, optional site + downloads, optional backend origin, unused list) | `wxt`; `lib/approval.ts`; backend-origin in-gesture grant: `panel/components/AccountSection.tsx` `ensureBackendAccess` | Shipped |

## Reviewer-notes claims (`docs/store/reviewer-notes.md`)

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| R1 | 16 fixed step types; no script step; `transform` only bundled functions | `schema-spec` "The step vocabulary is fixed" | Shipped |
| R2 | Sample facts: `sample-workflow.json` at package root; RFC 2324; `www.rfc-editor.org`; immutable public page; ~14 KB text; saved as `Samples/rfc2324.txt`; on-demand; read-only | `apps/extension/src/public/sample-workflow.json`; `sample-workflow.test.ts`; WXT copies `src/public` to the output root | Shipped |
| R3 | "Nothing in the build is pre-approved; the sample loads through the same path" | Import path identical for any document (`bg` `import-workflow`); approval required before run (L13); `sample-workflow.test.ts` ("nothing in the build is pre-approved") | Shipped |
| R4 | Unpaired build makes zero backend calls | `host/heartbeat.ts`, `host/delivery.ts`, `host/schedule-sync.ts`, `host/backup-sync.ts` unpaired guards | Shipped |
| R5 | Restore arrives as unapproved drafts; approvals metadata ignored; no schedule registered; invalid versions named and skipped | `lib/restore.ts` (header + `planRestore`, `restoreSummary`); `bg` `restoreFromBackup` | Shipped |
| R6 | Quoted restore summary "Restored 1 workflow (1 version) as unapproved drafts — approve to schedule." | `lib/restore.ts` `restoreSummary` string | Shipped |
| R7 | Pairing uses a one-time `XXXX-XXXX` code from the web app; Chrome asks for the backend origin in the click | `bg` `pairDevice` error text (format XXXX-XXXX); `AccountSection.tsx` `ensureBackendAccess` | Shipped |
| R8 | Approval screen strings quoted ("This will request access to …", "It will also ask for permission to manage downloads.", "Chrome will ask you to confirm this access when you approve.") | `panel/approval-logic.ts` L135–138; `ApprovalScreen.tsx` L239 | Shipped |
| R9 | "Runs happen only while the user's computer and Chrome are on … own unfocused window … never touches the user's tabs" | `decision-log` 006; `host/windowManager.ts`; Final Plan 2.6 | Shipped |
| R10 | "Missed runs catch up when the user returns … away summary works unpaired" | `AwaySummarySection.tsx` header; decision-log 007 | Shipped |
| R11 | "Nothing runs on our servers; heartbeat is informational, not a remote trigger" | Heartbeat payload is next-due reporting only (`host/heartbeat.ts`); backend has no run-trigger route | Shipped |
| R12 | "`background` not requested; closing Chrome pauses by design" | `wxt`; `manifest.test.ts` | Shipped |
| R13 | Walkthrough A/B step-by-step instructions | Mapped to the components above; must be *executed* against the tagged artefact before submission | Pending execution (B10) |
| R14 | "Button labels are approximate" | Explicit hedge in the notes; labels match current source (`WorkflowList.tsx` "Run now"/"Approve v{n}", `ApprovalScreen.tsx` "Approve and grant access") | Shipped |
| R15 | Test account provided | Credentials TODO; `apps/backend/scripts/README-reviewer-account.md` does not exist yet | Blocked by B5 |

## Own-AI drafting claims (`add-own-ai-drafting`, in flight)

These rows are the claims the `add-own-ai-drafting` change adds to the privacy
policy ("Your own AI key") and the reviewer notes ("AI drafting"). They are recorded
now, with the decision-log check they rest on, and enter the mapped count only when
that build is tagged for submission — at which point L25 ("No AI") and the policy's
short version must be re-audited against the new build.

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| A1 | Own-AI routes send masked data only: the masked recording (placeholders, never the values behind them), the user's notes and answers; the value mapping never leaves the device | `recorder/mask.ts` (existing masking); `packages/drafting` prompt builder (task 1.1); privacy policy "Your own AI key"; design.md decision 7 of `add-own-ai-drafting` ("Placeholders stay placeholders"); decision-log 013 | Pending — ships with `add-own-ai-drafting` |
| A2 | The API key is stored only in the browser's local extension storage; excluded from backup, export and uninstall payloads, with a test per builder; removable in one click | Design decision 5 of `add-own-ai-drafting`; task 2.3 (one exclusion test per builder); `host/backup-sync.ts` (the builder to exclude); privacy policy "Your own AI key" | Pending — ships with `add-own-ai-drafting` |
| A3 | The provider's API origin is an optional host permission, requested when the key is added and released when it is removed; never at install (same pattern as per-site access, L15) | Design decision 5 of `add-own-ai-drafting`; task 2.3; existing per-site optional-permission precedent (`lib/approval.ts`, `wxt` `optional_host_permissions`); privacy policy "Your own AI key" paragraph | Pending — ships with `add-own-ai-drafting` |
| A4 | No remote logic is executed from an AI answer: the answer is a data document validated against the schema shipped in the package and executed only after on-device approval; nothing is fetched or executed from it; no AI in the background or during runs | Existing approval machinery the draft reuses: `packages/workflow-schema` `validateWorkflow`; `bg` `import-workflow` validate-before-store (L11); approval screen (L4, L12, L13); `wxt`/`manifest.test.ts` no-`background` (L18); design.md context + decision 3 of `add-own-ai-drafting`; reviewer notes "AI drafting" | Pending — the approval path is already shipped (L4/L11/L13); drafting lands with `add-own-ai-drafting` |

## Repair-flow claims (`add-repair-flow`, in flight)

These rows are the claims the `add-repair-flow` change adds to the reviewer notes
("AI repair"). They are recorded now, with the design decisions and landed code they
rest on, and enter the mapped count only when that build is tagged for submission —
at which point L25 ("No AI"), the listing's notes-field short version (L32) and the
reviewer notes' "Single purpose" row ("no AI in this build") must be re-audited against
the new build, exactly as the own-AI section above requires. Rows are numbered RF1–RF9
— the R prefix is taken by the reviewer-notes rows above. The section's headline fact
is design decision 1 of `add-repair-flow`: the interpreter never calls a provider — a
repair happens only after the run has paused, in the side panel, on the user's click —
so "no AI at run time" stays literally true.

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| RF1 | Only page-changed failures are repairable: a target not found by any locator, an ambiguous target (several candidates), or a Watch list that cannot be found. Every other failure — file-type check, server error, refused write step, expect mismatch, sign-in probe miss — fails the run exactly as before and is never offered for repair | `packages/interpreter/src/machine.ts` — the classification lives on the failed `StepOutcome` (`pageChanged: 'not-found' \| 'ambiguous' \| 'list-missing'`, set at the outcome-production sites); header comment: "Everything else … stays unclassified and fails exactly as before" | Pending — the classification is already shipped; the repair offer ships with `add-repair-flow` |
| RF2 | The run waits instead of failing: a page-changed failure puts the run into the existing `ask-human` waiting state with reason `page-changed` (it expires at the end of its late-run window like any waiting run), the automation tab stays open for the repair, and an accepted repair restarts the run from step one with the new version — nothing resumes mid-run | `packages/interpreter/src/machine.ts` (`waitForUser(state, 'page-changed', …)` after the retry policy is spent; the wait precedes the `onFail`/`onFailure.then` policies and forces `pauseSchedule` for `list-missing`); design.md decisions 1–2 of `add-repair-flow` (the tab stays open until the session ends; restart, not resume) | Pending — ships with `add-repair-flow` |
| RF3 | The repair proposal is data, validated on-device: the model's answer must be a FULL revised JSON document — `version` exactly one higher, same workflow id — checked with the same `validateWorkflow` shipped in the package; an invalid answer is discarded and never becomes a version, and nothing in an answer is fetched or executed | `packages/drafting/src/repair.ts` `checkRepairAnswer` (refuses non-documents, failed validation, a wrong `version` and a different workflow `id`); shared validator `packages/workflow-schema`; A4's evidence applies unchanged (approval screen, no remote execution) | Pending — `checkRepairAnswer` is already shipped; the repair session ships with `add-repair-flow` |
| RF4 | The snapshot that goes to the provider is masked only: the recorder's masking (no second masker — the device-only mapping store `recorder/mask.ts` fills), capped at 60 KB UTF-8, keyed by run id on the device; page text is quoted as data between markers with the data-not-instructions defense; raw values never leave the device | `apps/extension/src/repair/snapshots.ts` (`maskPageText`, `MAX_SNAPSHOT_BYTES = 60 * 1024`, run-id keyed store); `packages/drafting/src/repair.ts` (`MAX_REPAIR_SNAPSHOT_BYTES`, the data-not-instructions defense in `buildRepairTurns`) | Pending — the snapshot store and prompt builder are already shipped; the session ships with `add-repair-flow` |
| RF5 | A repair applies itself only under the mechanical conditions — never the model's opinion: the structural diff is exactly one change (the failed step's locators), `permissions`, every `effect`, `inputs`, `trigger` and `cases` are unchanged, the new target resolves to exactly one element with the same role and accessible name as before, the step's `expect` passes a read-only dry check, and saved test cases pass. Anything else is an unapproved draft for the normal approval screen; a repair can never add a site or a write step by applying itself | `packages/drafting/src/repair.ts` `canSelfApply` (each condition checked in order; the first failure returned as a reason the panel shows; permission/effect/type/within changes are drafts); approval screen (L4/L13) for everything else | Pending — `canSelfApply` is already shipped; the wiring ships with `add-repair-flow` |
| RF6 | Hand-over is AI-free and draft-only: "do this step myself" records exactly one captured action in the automation window, masked like everything the recorder captures; a captured role and name build the fixed target without any AI; the result is always a draft version, never a self-applied one | design.md decision 7 of `add-repair-flow` (recorder single-step capture; a draft regardless of which source fed the target); `recorder/mask.ts`; the recorder's existing effect classification | Pending — ships with `add-repair-flow` |
| RF7 | An applied repair is attributed and watched: the version carries provenance `repair` (with `autoApplied` when it applied itself, written once), the change history records it, it appears in the next notice, and the workflow's autonomy level drops by one | `apps/extension/src/lib/stores.ts` `setVersionProvenance` (write-once; the `autoApplied` field exists on `VersionProvenance`), `importWorkflow` provenance param; `host/autonomy.ts` `applyRunOutcomeToAutonomy` (ask-human/failure demote one rung, via `host/reporting.ts`); change history + notice per design.md decisions 3 and 8 of `add-repair-flow` | Pending — provenance and the autonomy ladder are already shipped; the repair wiring ships with `add-repair-flow` |
| RF8 | Chronic breakage pauses the schedule: two failed repairs of the same workflow pause its schedule and the panel asks the user to record the job again; a clean run resets the counter | design.md decision 8 of `add-repair-flow` (`repairFailures` → `pausedReason: 'repair-exhausted'`, paused through the existing pause path, both increments logged); the Watch-workflows schedule-pause precedent | Pending — ships with `add-repair-flow` |
| RF9 | The repair route is the user's own AI choice — their stored API key or copy-and-paste, through the same drafting routes and disclosures as AI drafting (A1–A3): masked data only, key in local extension storage, provider origin an optional permission requested in the click; no product AI service, and no network call at all on the copy-and-paste route | `packages/drafting` `buildRepairTurns` rides the same turn loop and `DraftingProvider` routes as drafting; design.md decision 6 of `add-repair-flow` (drafting's attempt limits reused); A1–A3 evidence applies unchanged; `decision-log` 013 (per-provider browser-call check) | Pending — the routes and disclosures are already shipped (A1–A3); repair rides them with `add-repair-flow` |

## Hosted-AI claims (`add-hosted-ai-drafting`)

These rows cover the claims the change adds to the privacy policy ("Hosted AI
(paid plans)"), the subprocessor list (Google section) and the reviewer notes
(answers are data). Like the own-AI rows, they enter the mapped count only when
a build with the hosted route tagged for submission ships — and the
**[deployed]** rule applies: the route is OFF until `AI_VENDOR` is set in
production (decision-log 017's contract gate), so none of these claims may go
live before that env exists and the vendor contract is signed. When it ships,
L25 ("No AI") and the listing must be re-audited.

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| H1 | Hosted drafts send masked data only, through our server to our vendor: the masked recording (placeholders, never the values behind them), the notes, the answers | `apps/extension/src/drafting/hosted.ts` (sends the session's turns — built from the masked recording by `packages/drafting`'s prompt builder); privacy policy "Hosted AI (paid plans)"; the route-A first-use disclosure (`panel/drafting-logic.ts` `hostedDisclosureCopy`, shown before anything is sent, task 3.2); `docs/legal/subprocessors.md` OpenRouter section | Shipped in code; **[deployed]** live only with `AI_VENDOR` set |
| H2 | The conversation is never stored on our server: no prompt or answer text reaches logs or tables — only usage metadata (workflow, purpose, vendor, model, tokens, cost) | `backend/src/db/schema/app.ts` `ai_usage` (no content columns — pinned by `backend/tests/drafting-redaction.test.ts`: the marker-string test across logs and tables, and the text-column allowlist); `backend/src/logging/redact.ts` request-log serializer (bodies never serialized); `backend/src/routes/drafting.ts` (ids-only log lines) | Shipped (pinned by tests); **[deployed]** with the route on |
| H3 | The vendor is a NAMED subprocessor with location and retention terms, published before any data flows | `docs/legal/subprocessors.md` OpenRouter section (EU payload processing via `eu.openrouter.ai`, ZDR routing with the CSAM-screening exception, DPA link); decision-log 017 (vendor choice, EU in-region routing + DPA + ZDR pinning in the adapter); privacy policy links the list in "Hosted AI (paid plans)" | Shipped; **[deployed]** with the route on |
| H4 | A hosted answer is a data document: validated against the shipped schema and executed only after on-device approval — identical to every other draft | The device parses and validates the relay's raw text with the SAME `packages/drafting` `processAnswer` used on routes B/D (`apps/extension/src/drafting/service.ts`); the draft lands as an unapproved version via `importWorkflow` (validate → store → approval screen); H4's own-AI evidence applies unchanged | Shipped (the path is shared with routes B/D) |
| H5 | Server-side caps bound spend whatever the client does: monthly cost per account and daily attempts per workflow, with a plain message naming the cap, the reset time and the other routes | `backend/src/ai/relay.ts` (advisory-lock check + worst-case reservation; 429 `ai-cap` with scope + `resetsAt`); caps from env `AI_MONTHLY_CAP_USD` / `AI_WORKFLOW_DAILY_ATTEMPTS` (decision-log 016 values); panel copy `aiCapNoticeCopy` (`panel/drafting-logic.ts`, task 3.2); tests: `backend/tests/drafting-turn.test.ts` (month/workflow/eleventh-attempt refusals) | Shipped; **[deployed]** with the route on |
| H6 | Hosted drafting needs the Solo plan: the picker shows "Included with Solo" + the upgrade link without the entitlement, and the relay answers `402 plan-required` | `backend/src/billing/resolve.ts` (`hostedAi` gate); `panel/plan-logic.ts` `ENTITLEMENT_PROMPT_TEXTS.hostedAi` + `planPrompt`; `panel/components/DraftingView.tsx` (upgrade prompt at the choice moment, Start disabled — no request sent); `backend/tests/drafting-turn.test.ts` 402 test; heartbeat `hostedAiAvailable` flag hides the entry while the route is off | Shipped; **[deployed]** with the route on |

## Onboarding claims (`add-onboarding`, in flight)

These rows map every leaf key of `apps/extension/src/onboarding/copy.ts` to the
shipped code that makes it true (design.md decision 5: each card's claim gets a
row pointing at the code). They enter the mapped count only when the
`add-onboarding` build is tagged — like the own-AI rows above. `copy.ts` below
is `apps/extension/src/onboarding/copy.ts`; a test
(`apps/extension/src/onboarding/copy-audit.test.ts`) asserts every leaf key
appears in this section, so new copy cannot ship unaudited.

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| OB1 | guide.title — "Before your first workflow" | `copy.ts` (the guide frame); rendered by `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB2 | guide.intro.title — "What it does and does not do" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB3 | guide.intro.readOnly — "It runs small, read-only jobs: open a page, check something is there, save a file." | Read-only refusal: `schema-spec` "Every acting step declares its effect" (the interpreter refuses write steps — validator `packages/workflow-schema/src/validate.ts` `EFFECT_WRITE`); L1/L8; `apps/extension/src/sample-workflow.test.ts` (writes:false, no write steps) | Claim Shipped (L1/L8); the card ships with add-onboarding (in flight) |
| OB4 | guide.intro.noPasswordsSeen — "It never sees, stores or types your passwords. You sign in yourself, in your own window." | P13 evidence: `privacy-spec` credentials requirement (the runner never touches credential fields); the recorder pauses on sign-in pages — `recorder/signInDetect.ts` (nothing from those pages is recorded) — and the user signs in themselves, `host/signIn.ts` | Claim Shipped (P13); the card ships with add-onboarding (in flight) |
| OB5 | guide.intro.asksYouToSignIn — "When a job lands on a sign-in page it pauses and asks you to sign in, then continues where it stopped." | The sign-in request flow: `host/signIn.ts` (request lifecycle + resume), `panel/components/SignInRequestsSection.tsx`; P11 evidence (awaiting-device vs broken) | Claim Shipped; the card ships with add-onboarding (in flight) |
| OB6 | guide.whenItRuns.title — "When it runs" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB7 | guide.whenItRuns.onlyWhileOn — "Jobs run only while your computer and Chrome are on, in a window of their own. Close Chrome and the work pauses." | L2/L16/L18 evidence: no `background` permission (`wxt` REQUIRED_PERMISSIONS; guard test `apps/extension/src/manifest.test.ts`); own window `host/windowManager.ts` (L5); `decision-log` 006 | Claim Shipped (L2/L16/L18); the card ships with add-onboarding (in flight) |
| OB8 | guide.whenItRuns.catchesUp — "A job that comes due while your computer is off is not an error. It runs when you are back." | L17 evidence: offline-aware scheduling (`decision-log` 007); `panel/components/AwaySummarySection.tsx` | Claim Shipped (L17); the card ships with add-onboarding (in flight) |
| OB9 | guide.whenItRuns.awaySummary — "The panel keeps a \"While your computer was off\" summary so you can see what happened." | L17 evidence: `panel/components/AwaySummarySection.tsx` (works UNPAIRED — no backend anywhere); `host/status.ts` snapshot `awaySummary`; `decision-log` 007 | Claim Shipped (L17); the card ships with add-onboarding (in flight) |
| OB10 | guide.profile.title — "Which Chrome profile" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB11 | guide.firstSite.title — "Allow your first site" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB12 | guide.skipLabel — "Skip" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB13 | guide.nextLabel — "Next" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB14 | guide.finishLabel — "Done" | `copy.ts`; `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB15 | guide.reopenTitle — "The guide from your first open" | `copy.ts`; Help reopens the guide (design.md decision 4 of `add-onboarding`; `panel/OnboardingView.tsx`, task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB16 | profile.question — "Do you share this computer, or work by hand in the same portal while jobs run?" | design.md decision 2 of `openspec/changes/add-onboarding/design.md` (a question, not a detector); `src/onboarding/state.ts` stores nothing about the answer (its header — two DEVICE-ONLY keys; exclusion pinned by `src/onboarding/state-exclusion.test.ts`); the guide renders it locally, `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (in flight); nothing-stored already provable (`state-exclusion.test.ts`); the guide's no-network test is task 2.1's (in flight) |
| OB17 | profile.dedicatedAnswer — "A separate Chrome profile for the jobs keeps your own browsing and sign-ins apart. The costs:" | The copy itself — advice, not a detection (design.md decision 2); the same local-only guarantee: nothing about the answer is detected or stored (`src/onboarding/state.ts` DEVICE-ONLY keys + `src/onboarding/state-exclusion.test.ts`); rendered locally (`panel/OnboardingView.tsx`, task 2.1, in flight) | Shipped with add-onboarding (in flight); nothing-stored already provable (`state-exclusion.test.ts`) |
| OB18 | profile.costInstallAgain — "You install this extension again in that profile." | The copy itself (decision 2's four costs, named not detected); local-only: `src/onboarding/state.ts` + `src/onboarding/state-exclusion.test.ts` | Shipped with add-onboarding (in flight) |
| OB19 | profile.costSignInAgain — "You sign in to every site again there." | The copy itself + the same local-only guarantee (nothing is detected or stored: `src/onboarding/state.ts`, `src/onboarding/state-exclusion.test.ts`) | Shipped with add-onboarding (in flight) |
| OB20 | profile.costKeepWindowOpen — "A window of that profile stays open while jobs run." | The copy itself + the same local-only guarantee (nothing is detected or stored: `src/onboarding/state.ts`, `src/onboarding/state-exclusion.test.ts`) | Shipped with add-onboarding (in flight) |
| OB21 | profile.costSingleSession — "On sites that allow only one signed-in session at a time, a running job can end your own session in another window." | The copy itself + the same local-only guarantee (`src/onboarding/state.ts`, `src/onboarding/state-exclusion.test.ts`); the same fact the approval screen already states (`panel/approval-logic.ts` `earlyCheckOnboardingLine` — see OB28) | Shipped with add-onboarding (in flight) |
| OB22 | profile.howToLinkLabel — "How to create a separate profile (Chrome Help)" | External documentation, not a product claim — evidence is the link itself, `copy.ts` `howToUrl` (support.google.com Chrome Help) | Shipped with add-onboarding (in flight) |
| OB23 | profile.howToUrl — "https://support.google.com/chrome/answer/2364827" | External documentation (Chrome Help), not a product claim; ships inside the package (`copy.ts`) | Shipped with add-onboarding (in flight) |
| OB24 | profile.normalAnswer — "Your normal profile is fine; runs use their own window." | "Runs use their own window": L5 evidence (`host/windowManager.ts` — one unfocused window holds every tab the runner opens); the advice is a question, not a detector (design.md decision 2; `src/onboarding/state.ts` stores nothing) | "Own window" Shipped (L5); the card ships with add-onboarding (in flight) |
| OB25 | expectations.subweekly — "Daily or weekly: jobs are hands-free most of the time on sites that keep you signed in." | Chosen by trigger frequency only via `nextOccurrence` (`packages/workflow-schema/src/occurrence.ts`) in `src/onboarding/expectations.ts` (task 2.2, in flight); design.md decision 3 | Shipped with add-onboarding (in flight — task 2.2) |
| OB26 | expectations.monthly — "Monthly or less often: sign in once, then the runs are automatic." | Same frequency-only selection (`nextOccurrence`, `packages/workflow-schema/src/occurrence.ts`; `src/onboarding/expectations.ts`, task 2.2, in flight) | Shipped with add-onboarding (in flight — task 2.2) |
| OB27 | expectations.bank — "Short-session sites such as banks ask you to sign in every time." | ALWAYS appended: the extension does not guess the site type (design.md decision 3 of `add-onboarding`); selection stays frequency-only (`nextOccurrence`; `src/onboarding/expectations.ts`, task 2.2, in flight) | Shipped with add-onboarding (in flight — task 2.2) |
| OB28 | singleSessionNote — "Before a run, the early check opens the site once to confirm you are still signed in. On sites that allow only one signed-in session at a time, this can end your session in another tab — set \"earlyCheck\": false in the trigger to turn the check off." | `trigger.earlyCheck` (`packages/workflow-schema/src/schema.ts` — harden-run-correctness); the early check opening the site (`host/scheduler.ts` `handleEarlyCheck`); shown once per workflow via `src/onboarding/state.ts` `singleSessionNoteShown` (task 2.3, in flight); models the existing `panel/approval-logic.ts` `earlyCheckOnboardingLine` | Shipped with add-onboarding (in flight — task 2.3) |
| OB29 | whatVersion1CanDo.title — "What version 1 can do" | `copy.ts`; the card write refusals link to (task 2.4, in flight); rendered by `panel/OnboardingView.tsx` (task 2.1, in flight) | Shipped with add-onboarding (tasks 2.x, in flight) |
| OB30 | whatVersion1CanDo.readsAndDownloads — "It reads pages and saves files to your Downloads folder." | L1 (read/extract steps) + L19 evidence: `saveAs` → `adapter/downloadsSaver.ts` (named subfolder); `privacy-spec` "Data leaves the device only by the user's choice" | Claim Shipped (L1/L19); the card ships with add-onboarding (in flight) |
| OB31 | whatVersion1CanDo.neverWrites — "It cannot change anything on a site: no clicks that submit, buy or delete, and it never sends data to a site." | L8/L1: `schema-spec` "Every acting step declares its effect" (interpreter refuses write steps — `packages/workflow-schema/src/validate.ts` `EFFECT_WRITE`); `sample-workflow.test.ts` | Claim Shipped (L8); the card ships with add-onboarding (in flight) |
| OB32 | whatVersion1CanDo.oneSiteAtATime — "It works on the one site (or sites) a workflow names, approved one workflow at a time — never all-sites access." | L31 (`lib/approval.ts` builds origins only from the document's `permissions.domains`) + L15 (zero install-time host permissions) + L13 (approving is the only way a workflow runs) | Claim Shipped (L31/L15/L13); the card ships with add-onboarding (in flight) |
| OB33 | whatVersion1CanDo.asksYouToSignIn — "It asks you to sign in when a run needs it, and never sees or types your password." | The sign-in request flow (`host/signIn.ts`, `panel/components/SignInRequestsSection.tsx`, P11) + P13 evidence (`privacy-spec` credentials requirement; the runner never touches credential fields) | Claim Shipped (P13); the card ships with add-onboarding (in flight) |
| OB34 | whatVersion1CanDo.nothingOnServers — "Nothing runs on our servers. Jobs run on your computer, in your Chrome, only while your computer is on." | L6's backend-routes evidence (`backend/src/routes` contains sync/ingest/devices only — no execution route; the engine executes in the extension, `host/runner.ts`) + L2/L16 (no `background` permission: `wxt`, `manifest.test.ts`) | Claim Shipped (L6/L2); the card ships with add-onboarding (in flight) |
| OB35 | firstSite.buttonLabel — "Allow on this site" | The grant happens in the click via `browser.permissions.request` (`panel/OnboardingGuide.tsx`, task 2.1, in flight; the same in-gesture rule as the approval click — L14, `ApprovalScreen.tsx` `onApprove`) | Shipped with add-onboarding (in flight) |
| OB36 | firstSite.helperText — "Chrome will ask for access to the site; nothing runs until you approve a workflow for it." | "Nothing runs until you approve a workflow for it" → L13 evidence (`bg` `schedule-version` guard: "Only an approved, active version can be scheduled"); "Chrome will ask" → the in-gesture permission prompt (L14, `browser.permissions.request` in the click) | Claim Shipped (L13/L14); the card ships with add-onboarding (in flight) |

## Chat-connector claims (`add-chat-connector`)

These rows cover the user-facing claims the `add-chat-connector` change adds: the
extension's route-C copy, the web consent page's can/cannot and revoke copy, the
privacy policy's "Drafting in your chat app" section (plus its Deletion inventory
bullets and short-version sentence), the reviewer notes' connector paragraph, and the
setup guide `docs/connector/claude-setup.md`. They enter the mapped count when a build
with the connector is tagged for submission — at which point L25 ("No AI") is
re-audited, exactly as the own-AI section above requires. Rows are numbered C1–C14
(the C prefix is free; L, P, R, A, RF, H, OB and S are taken).

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| C1 | The preview copy "This exact text will be uploaded — nothing else leaves this device." is literally true: the stored recording is byte-identical to the previewed text | `panel/drafting-logic.ts` `CONNECTOR_PREVIEW_COPY`; `bg` `connector-prepare-share` (the SAME route-D builder — `startSession({ maskedRecording: JSON.stringify(recording), … })`; no session created, no attempt consumed); `bg` `connector-share-recording` uploads the text verbatim, never rebuilt; `backend/src/connector/device.ts` POST `/api/v1/connector/recordings` stores that `text` as-is; `backend/src/db/schema/app.ts` `sharedRecordings.text` comment ("byte-identical to the approved preview") | Shipped |
| C2 | The route hint names the honest data path: "The masked recording is uploaded to our server for your connected chat to read" | `panel/drafting-logic.ts` `CONNECTOR_ROUTE_HINT`; the upload is real (`bg` `connector-share-recording` → `device.ts` share route); privacy policy "Drafting in your chat app" states the same path | Shipped |
| C3 | The retention claims — panel "deleted as soon as your draft arrives, or after 30 days" and consent "deleted when your draft arrives (within an hour), when you delete the share, or after 30 days" | `panel/drafting-logic.ts` `CONNECTOR_SHARED_COPY`; `apps/web/src/lib/connectorConsent.ts` `CONSENT_RETENTION_SENTENCE` (rendered on the consent page, `ConnectorConsent.tsx`); made true by `backend/src/connector/device.ts` (`ACK_TOMBSTONE_GRACE_MS` — the first ack tombstones `deletedAt = now + 1 h`) and `backend/src/connector/retention.ts` (hourly tombstone sweep; `CONNECTOR_RETENTION_DAYS = 30` for recordings and drafts); the same rules pinned in the `app.ts` schema comments | Shipped |
| C4 | The consent page lists what the connector can do (three lines) and cannot do (three lines), and the lists are true | `connectorConsent.ts` `CONSENT_CAN_DO` / `CONSENT_CANNOT_DO`, rendered by `apps/web/src/pages/ConnectorConsent.tsx`; made true by `backend/src/connector/mcp.ts` — exactly four `registerTool` calls (`list_shared_recordings`, `get_recording`, `get_drafting_guide`, `submit_draft`) and nothing else; teaching-loop spec "Chat tries to schedule" | Shipped |
| C5 | A connected chat can never approve, schedule or run anything, and cannot read run results, files or credentials | `backend/src/connector/mcp.ts`: the only write tool is `submit_draft`, which stores a pending `connector_drafts` row and answers "sent to your extension; approve it there"; the device routes that can act (`backend/src/connector/device.ts`) authenticate with `requireDevice` — the device token, never the connector's OAuth grant (module doc: "the chat cannot make anything run"); reviewer notes connector paragraph | Shipped |
| C6 | An invalid draft is never stored — the named errors go back to the chat | `backend/src/connector/mcp.ts` `submit_draft` runs `validateWorkflow` before any write and answers `formatValidationErrors` ("The draft was rejected by schema validation — nothing was stored. Fix these and submit again:"); teaching-loop spec "Missing expected result" | Shipped |
| C7 | Page text is data — every tool description carries the injection rule | `backend/src/connector/mcp.ts` `PAGE_TEXT_IS_DATA`, appended to all four tool descriptions | Shipped |
| C8 | The panel's setup card (title "Connect your chat app", label "The connector URL to paste:", the two steps) matches `docs/connector/claude-setup.md`, and the URL shown is the paired origin + `/mcp` | `panel/drafting-logic.ts` `CONNECTOR_SETUP_TITLE` / `CONNECTOR_SETUP_URL_LABEL` / `connectorSetupSteps()` (doc comment: "the same text `docs/connector/claude-setup.md` documents; keep the two in step"); rendered by `panel/components/DraftingView.tsx`; the URL is `<paired backend origin>/mcp` (`panel/plan-logic.ts` `connectorMcpUrl`, `panel/config.ts`); `docs/connector/claude-setup.md` step 2 | Shipped |
| C9 | The setup guide's Claude facts: custom connectors on every Claude plan (Team/Enterprise via an Owner), the Free plan allows one, and connectors work in the EU | `docs/decision-log.md` 018 fact 7 (checked 2026-12-10: Free/Pro/Max/Ultra; Team/Enterprise Owner flow; Free limited to ONE custom connector; no connector-specific geo restriction, EU/EEA 27/27 in Anthropic's Supported Regions Policy); `docs/connector/claude-setup.md` "Plans and availability" | Shipped (sourced to decision-log 018; re-checked per its revisit triggers) |
| C10 | The consent page is honest about the handshake: it shows the callback host you are sent back to, the plain invalid-link message, and "this chat app" when the client names itself nothing | `connectorConsent.ts` `parseConsentQuery` (callbackHost from the redirect_uri, hostname only — Claude Code's loopback port stays hidden), `CONSENT_INVALID_MESSAGE`, `CONSENT_FALLBACK_APP_NAME`; rendered by `ConnectorConsent.tsx` | Shipped |
| C11 | The revoke copy — "It is signed out immediately — its next request is refused." — including the already-disconnected soft notice | `connectorConsent.ts` `revokeConnectorAppConfirmMessage` / `revokeConnectorAppDoneMessage` / `REVOKE_ALREADY_GONE_NOTICE`; `apps/web/src/pages/Settings.tsx` `ConnectedAppsSection` (section line: "Revoking signs an app out immediately — its next request is refused."); made true by `backend/src/connector/mcp.ts` — `isConnectorTokenRevoked` is checked FIRST on every verified request, so a revoked app's next tool call answers the RFC 9728 401 challenge | Shipped |
| C12 | Shared recordings and pending chat drafts are in the account export and removed by account deletion (the privacy policy's Deletion bullets) | `backend/src/account/export.ts` (`sharedRecordings` and `connectorDrafts` sections, account-scoped); `backend/src/jobs/account-deletion.ts` (hard-deletes both, plus the account's `oauthClient` rows and their tokens); privacy policy "Deletion" — Download-my-data and Delete-account bullets | Shipped |
| C13 | The chat vendor is the user's choice under their own agreement — not our subprocessor or vendor — and our server hosts are unchanged by the connector | Privacy policy "Drafting in your chat app"; `docs/legal/subprocessors.md` is UNCHANGED by this change (same hosts: Contabo, Cloudflare — verified; no chat vendor added); `openspec/changes/add-chat-connector/design.md` decision 4 + the risk row "The subprocessor list is unchanged (same hosts)"; the chat app only ever calls OUR server as its OAuth client | Shipped (an absence, evidenced like L25) |
| C14 | A connector draft is a remote document handled exactly like a restored version: unapproved draft version, same import path, validated on the device, approval screen + readiness self-test between it and any run | `backend/src/connector/device.ts` `countPendingConnectorDrafts` (the heartbeat's `pendingDrafts`) + GET `/api/v1/connector/drafts` + the ack that deletes server-side; the extension pulls, re-validates and imports as an unapproved draft version (add-chat-connector task 4.2; device-sync spec "Draft fails device validation"); the approval screen and readiness self-test are the shipped machinery (L4/L12/L13, `panel/approval-logic.ts`, readiness views); reviewer notes "Drafting in your chat app (Claude connector)" | Shipped |

## Site-terms warnings (`harden-for-public-launch`, shipped 2026-12-10)

These rows cover the claims the site-terms feature introduces (the privacy
policy and reviewer notes describe the bundled list; the terms of service
carry the responsibility clause). They enter the mapped count when the next
build is tagged — this audit is re-run against the tagged artefact at
submission, per the deployed-configuration rule.

| # | Claim | Shipped evidence | Status |
| --- | --- | --- | --- |
| S1 | "the product warns on sites known to restrict automation" (Final Plan 2.14; ToS §3) | `apps/extension/src/public/restricted-sites.json` (bundled, `src/public` → package root — the sample-workflow mechanism); `lib/restrictedSites.ts` (registrable-domain matching) + `restrictedSites.test.ts`; the record flow's warning with Proceed/Cancel (`panel/components/RecordSection.tsx`, `data-restricted-warning`) and the approval screen's advisory notice (`ApprovalScreen.tsx`) | Shipped (re-verify on the tagged build) |
| S2 | "the list ships with the extension and is never fetched" (privacy policy / reviewer notes) | The file is a package file read via `runtime.getURL` only (`panel/api.ts restrictedSitesUrl`, `lib/restrictedSites.ts loadRestrictedSites`); no fetch of any remote list exists in the build; `bundle.test.ts` proves no remote script/data loading was added | Shipped (re-verify on the tagged build) |
| S3 | "each entry records its public source; curated by hand; not exhaustive; the user may proceed" (ToS §3, reviewer notes) | Every entry in `restricted-sites.json` carries `source` + `addedAt` (`restrictedSites.test.ts` pins the shape and https sources); the warnings link the source and `/legal/terms`; the ToS clause (`docs/legal/terms-of-service.md` §3) states the customer's responsibility; reviewer-notes section "Site-terms warnings" | Shipped |
| S4 | The terms of service are published at `/legal/terms` and carry the site-terms clause | `docs/legal/terms-of-service.md` rendered by `apps/web/src/pages/LegalTerms.tsx` (`?raw` import — cannot drift); route `/legal/terms` public (`lib/router.ts` + router tests); linked from both warnings via `resolveWebTermsUrl` | Shipped (URL live when the web dist deploys) |

## Result

Mapped claims: 54 of 54 rows map to shipped code, tests or deployed state — with rows
that additionally depend on a gate blocker above (L3/L10 on B1, R13 on B10,
R15 on B5, P5/P6 on B9, L21/P9 on B11 — the **[deployed]** rows count as mapped only
once the production live check passes). **Submission gate: all items in "Gate blockers"
must be closed and this audit re-run against the tagged artefact — including its DEPLOYED
configuration (the tightened task 2.3 rule) — before the item is uploaded.**

The own-AI rows (A1–A4) are outside this count: they describe the
`add-own-ai-drafting` build, not the tagged thin build, and this audit is re-run
including them — together with the L25 ("No AI") and policy-short-version re-checks —
when that build is submitted.

The repair-flow rows (RF1–RF9) are outside this count as well, for the same reason as
the own-AI rows: they describe the `add-repair-flow` build, not the tagged thin build,
and this audit is re-run including them — together with the L25 ("No AI"),
notes-field-short-version and "Single purpose" re-checks — when that build is submitted.

The onboarding rows (OB1–OB36) are also outside this count, for the same reason as
the own-AI rows: they describe the `add-onboarding` build, not the tagged thin
build, and are counted when that build is tagged for submission (the
`copy-audit.test.ts` coupling test keeps every `copy.ts` key present here until
then).

The chat-connector rows (C1–C14) are outside this count as well: they describe the
`add-chat-connector` build, and this audit is re-run including them — together with
the L25 ("No AI") and policy-short-version re-checks — when a build with the
connector is tagged for submission.
