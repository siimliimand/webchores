# Owner tasks

**What this is:** the operator's queue — every task that needs a human with
accounts, production access (sudo), money or legal authority. Engineering
work is not here; it lives in each change's `tasks.md`. Every task names its
**source**. When you finish a task, tick it here AND in its source (the
source is authoritative).

**Last verified:** 11 December 2026, against the repository at `a874684`
(all six phase 3/4 changes landed and archived, review fixes committed).
Every path, command and env name below was checked against the code on
that date. Production state was not verified remotely — see §0.

**Legend:** [YOU] needs your accounts/access/authority · [AI] the assistant
can do the bulk on request · [CALENDAR] time-bound, do not pull forward.

## Conventions used in every task

- **Server:** `ssh siim@185.213.25.5`, app directory
  `/var/www/ai-browser-automation`. `sudo` asks for your password.
  (`deploy/README.md` §1–§2 describe a blank-VM install under `/opt/bwa`;
  they are NOT the live host. Use the paths here.)
- **Secrets** live in `/etc/bwa/bwa.env` (root, mode 600). Edit with
  `sudoedit /etc/bwa/bwa.env`. Never paste them into chat or a ticket.
- **Restart the backend:** `sudo systemctl restart bwa-api`, then check
  `sudo journalctl -u bwa-api -n 30 --no-pager` (boot errors are named
  there; env validation refuses to start on a missing value).
- **Run a backend script on the server** (they read `DATABASE_URL`):
  ```sh
  cd /var/www/ai-browser-automation
  export DATABASE_URL="$(sudo sed -n 's/^DATABASE_URL=//p' /etc/bwa/bwa.env)"
  pnpm --filter @bwa/backend exec tsx scripts/<script>.ts --help
  ```
- **Query the database:** Postgres runs in Docker as `bwa-postgres` (you
  are in the docker group). Take the user and database name from
  `DATABASE_URL` (`postgres://USER:…@…/DBNAME`), then
  `docker exec -it bwa-postgres psql -U USER DBNAME`.
- **Decision log:** `docs/decision-log.md`, next free number is **019**.

## Start here — in this order

1. **§0.1 Deploy the current code** — nothing below is testable on production until it runs `a874684` or later.
2. **§1.1 Postmark go-live** — nobody outside the team can sign up until email works.
3. **§1.2 Alert drill** — needs §1.1 (or the webhook channel).
4. **§2.1 CSP rollout** — the one open `harden-for-public-launch` task.
5. **§6.2 Claude connector check** — the one open `add-chat-connector` task; do it before the store submission.
6. **§1.7 Contact address** — one edit that completes both the privacy policy and the terms.

---

## 0. Production deploy

- [ ] **0.1 Deploy the current code to production** [YOU] (rsync and build are [AI] on request; the restart needs your sudo)

  **Why:** the connector (`/mcp`), the audit log, the security headers, the
  hosted-AI relay and the review fixes (`a874684`) only exist on
  production after a deploy. Migrations up to `0016_wandering_trauma.sql`
  must be applied. Source: `agents.md` ("Deploy updates").

  **Steps:**
  1. On your machine, from the repo root, with a clean `git status`:
     `rsync -a --exclude node_modules --exclude .git ./ siim@185.213.25.5:/var/www/ai-browser-automation/`
  2. On the server:
     ```sh
     cd /var/www/ai-browser-automation
     pnpm install --frozen-lockfile
     pnpm --filter @bwa/web build
     pnpm --filter @bwa/backend build
     export DATABASE_URL="$(sudo sed -n 's/^DATABASE_URL=//p' /etc/bwa/bwa.env)"
     pnpm --filter @bwa/backend db:migrate     # explicit, never at boot
     sudo systemctl restart bwa-api
     ```
     If unsure how the live unit starts, `systemctl cat bwa-api` shows its
     `ExecStart` and `WorkingDirectory` (the repo's `deploy/bwa-api.service`
     is the blank-VM version).
  3. Verify:
     ```sh
     curl -s https://bwa.pagepocket.app/api/v1/health                 # {"ok":true}
     curl -sI https://bwa.pagepocket.app/ | grep -i content-security  # CSP header present
     curl -s -o /dev/null -w '%{http_code}\n' -X POST https://bwa.pagepocket.app/mcp  # 401 (needs OAuth)
     sudo journalctl -u bwa-api -n 30 --no-pager                      # "alerts channel: …", "security headers: …", no errors
     ```

  **Done when:** all four checks pass. Repeat after every later code change.

## 1. Before the Web Store submission (phase 1 gate)

The submission gate is `docs/store/claims-audit.md`: blockers B1–B11 must
all be closed, including the **deployed configuration** checks, before
anything is uploaded. Open today: B3, B5 (account), B6, B7, B8, B10, B11.

- [ ] **1.1 Postmark go-live** [YOU] — source: `add-store-thin-build` 1.7, claims audit B11, decision-log 012 item 4

  **Why:** sign-up needs email verification; run, sign-in and missed-run
  notices are promised in the listing. Under `MAILER=console` none of it
  reaches anyone.

  **Steps** (full runbook with tick-boxes: `deploy/postmark-live-check.md`):
  1. Postmark → **Sender Signatures → Add Domain** → the product domain.
     Copy the two DNS records it shows (DKIM TXT, Return-Path CNAME) into
     Cloudflare DNS exactly. Press **Verify** in Postmark for both.
  2. Postmark → create the server "BWA production" → copy its **Server API token**.
  3. `sudoedit /etc/bwa/bwa.env` and set:
     ```
     MAILER=postmark
     POSTMARK_TOKEN=<server token>
     POSTMARK_FROM=Browser Workflow Automation <no-reply@bwa.pagepocket.app>
     ALERTS_EMAIL=<an inbox you read daily>
     ```
     Restart and check the journal (conventions above).
  4. Transport smoke (dry run first, then `--yes`):
     ```sh
     cd /var/www/ai-browser-automation
     export POSTMARK_TOKEN="$(sudo sed -n 's/^POSTMARK_TOKEN=//p' /etc/bwa/bwa.env)"
     export POSTMARK_FROM="$(sudo sed -n 's/^POSTMARK_FROM=//p' /etc/bwa/bwa.env)"
     # do not `source` bwa.env: the <…> in POSTMARK_FROM breaks bash
     pnpm --filter @bwa/backend exec tsx scripts/postmark-smoke.ts --to <your inbox>
     pnpm --filter @bwa/backend exec tsx scripts/postmark-smoke.ts --to <your inbox> --yes
     ```
     Postmark → Activity must say **Delivered**, and the mail must be in the inbox, not spam.
  5. The three natural emails (`postmark-live-check.md` §5): sign up a new
     account on `https://bwa.pagepocket.app` (verification email), pair a
     device and run a workflow with email notices on (run notice), and let a
     scheduled run pass its window with the computer on but Chrome closed
     (missed-run email). For each, check the inbox and the database:
     `select kind, recipient, status, failure_reason, created_at from email_log order by created_at desc limit 10;`
  6. Add Postmark to `docs/legal/subprocessors.md` as active (if still marked
     "when enabled") and tick B11 in the claims audit.

  **Done when:** the smoke and all three emails arrived in a real inbox with a `sent` row each.

- [ ] **1.2 Production alert drill** [YOU] — source: `close-pilot-hosting-gaps` 2.3, `deploy/README.md` §5

  **Why:** the backend refuses to boot without an alert channel, but nobody
  has yet proven that an alert reaches a person.

  **Gap to know about:** there is no switch that makes the self-check fail
  on demand, and only the webhook channel has a manual relay
  (`deploy/alerts-webhook.mjs`). For the **email** channel, ask the
  assistant first to add a small `scripts/alert-drill.ts` that sends one
  `self-check-failed` drill alert through the production `Alerts` built from
  env. [AI, ~30 min]

  **Steps:**
  1. Choose the channel: email (`ALERTS_EMAIL`, needs §1.1) or webhook
     (`ALERTS_WEBHOOK_URL`, e.g. a Slack/Discord incoming webhook). Set it in
     `/etc/bwa/bwa.env`, restart, and confirm the journal line
     `alerts channel: email` (or `webhook`).
  2. Fire one drill alert:
     - webhook: `echo '{"kind":"self-check-failed","message":"drill"}' | ALERTS_WEBHOOK_URL=<url> node deploy/alerts-webhook.mjs`
     - email: run the drill script from the gap note above.
  3. Confirm a human sees it (the phone notification or the inbox, not just a 200).
  4. Record the date, channel and result as decision-log entry 019 (or
     append to 012), and tick 2.3 in `openspec/changes/close-pilot-hosting-gaps/tasks.md`.

  **Done when:** a drill alert was seen by a person and the record is written.

- [ ] **1.3 Reviewer test account** [YOU] (script is ready) — source: `add-store-thin-build` 1.6, claims audit B5, `apps/backend/scripts/README-reviewer-account.md`

  **Decide first:** the README assumes a staging server, but **no staging
  exists**, and the store build talks to `bwa.pagepocket.app`. The reviewer
  must therefore use a **dedicated reviewer account on production**. The
  script refuses production unless `--allow-prod` is passed. That is
  correct here, and only because the account is dedicated: the backup POST
  replaces the whole account backup, so never point it at a real account.

  **Steps** (after §1.1, so the account can be verified by email):
  1. Create a mailbox for the reviewer (e.g. `cws-reviewer@<your domain>`).
  2. Sign up at `https://bwa.pagepocket.app` with it, click the verification
     link, and do NOT enable two-factor (the script signs in with a password only).
  3. Do NOT record it with `pilot-record.ts` now. Pilot status is simply
     "has a `pilot_accounts` row", so the account would be counted in the
     phase 2 gate report. Billing enforcement is off until launch anyway;
     keeping reviewer and soak accounts on full features after the flip is
     handled in §3.3.
  4. Dry run, then apply (from the repo, your machine or the server):
     ```sh
     pnpm --filter @bwa/backend exec tsx scripts/seed-reviewer-account.ts \
       --base-url https://bwa.pagepocket.app --email <reviewer> --password <pw> --allow-prod
     # read the printed plan, then add --yes
     ```
  5. Verify by hand: install the store build in a clean Chrome profile, pair
     with a code from the reviewer account's web app, **Restore from
     backup**. The sample must arrive as an **unapproved draft**.
  6. Fill in the `TODO(submission)` lines in `README-reviewer-account.md`
     ("Credentials & placeholders") and in `docs/store/reviewer-notes.md`
     Walkthrough B. Put the password only in the store's notes field, never in the repo.

  **Done when:** the restore shows a draft, and the notes carry the account details (password outside git).

- [ ] **1.4 Sample workflow: 3-machine manual pass** [YOU] — source: `add-store-thin-build` 1.1, `docs/store/sample-test-checklist.md`

  **Steps:** on three machines (ideally Windows, macOS, Linux), follow
  `sample-test-checklist.md` row by row with the store build: import the
  sample (`rfc-editor.org` fetch), approve, run, and check the file in
  Downloads. Write each machine's result in the checklist. Then tick 1.1 in
  `openspec/changes/add-store-thin-build/tasks.md`.

  **Done when:** all three machines pass and are recorded.

- [ ] **1.5 Decide how the reviewer notes are delivered** [YOU] — source: claims audit B8, `docs/store/reviewer-notes.md` line 4, `docs/store/listing.md` line 90

  **Steps:**
  1. Choose: paste the short version into the store's notes field and link
     the full notes, or paste everything. Recommended: link, with the full
     notes as a public page (e.g. a published artifact or a `/legal`-style page).
  2. Put the URL into both `TODO(submission)` lines and tick B8.

- [ ] **1.6 Store assets** [YOU] (shot list and capture prep [AI]) — source: claims audit B6, `docs/store/store-assets.md`

  **Already done:** icons (16/32/48/128, verified in the built manifest).
  **Steps:**
  1. Small promo tile 440×280 PNG and marquee 1400×560 PNG.
  2. The four screenshots (1280×800) exactly as listed in `store-assets.md`,
     captured from the store build in a clean profile with the sample workflow.
  3. The screenshots referenced in `reviewer-notes.md` (A1–A8, B1–B4) from
     the same session; store them next to the notes.
  4. Tick B6.

- [ ] **1.7 Contact address for the privacy policy and terms** [YOU] — source: claims audit B7, `docs/store/privacy-policy.md` line 26, `docs/legal/terms-of-service.md` §9

  **Already done:** hosting URL (`/legal/privacy`) and effective date — the page has been live since 2026-12-09.
  **Steps:**
  1. Choose a support address you will answer (e.g. `support@<your domain>`), working through Postmark-verified DNS or a normal mailbox.
  2. Replace the `TODO(submission)` on the Contact line of `privacy-policy.md`. The terms' §9 points to that address, so one edit covers both.
  3. Remove the publication-state comment's open item, redeploy the web app (§0.1) so `/legal/privacy` shows it, and tick B7.

- [ ] **1.8 Pre-submission tool passes** [YOU] (interpreting findings [AI]) — source: `add-store-thin-build` 2.4

  **Steps:**
  1. Build the store package: `PROD_WEB_ORIGIN=https://bwa.pagepocket.app BWA_DEFAULT_BACKEND_URL=https://bwa.pagepocket.app pnpm --filter @bwa/extension package:store`.
  2. Run Chrome's **Extension Update Testing Tool** against the zip (old version → new) and note the permission warnings it reports.
  3. In a Chrome devtools console on any extension page: `chrome.management.getPermissionWarningsByManifest(<manifest JSON string>)` with the built `manifest.json`. It should report no warnings at install (all site access is optional).
  4. Paste both outputs to the assistant; fix anything found; tick 2.4.

- [ ] **1.9 Legal review of the terms of service** [YOU] — source: `harden-for-public-launch`, `docs/legal/terms-of-service.md`

  **Steps:** have a lawyer read it, or read it yourself against your
  jurisdiction. §3 (site terms: the customer is responsible) is what the
  restricted-site warning relies on. Edits go into the markdown file; it
  renders at `/legal/terms` after the next web deploy.

- [ ] **1.10 Sign off the bundled restricted-site list** [YOU] — source: `harden-for-public-launch` design decision 3, `apps/extension/src/public/restricted-sites.json`

  **Steps:** open the five entries (linkedin.com, facebook.com,
  instagram.com, craigslist.org, indeed.com). For each one, open its
  `source` URL and confirm the terms really prohibit automated access.
  Remove any entry you would not defend, and add any you know of (domain,
  source URL, date, one-line note). The list ships with the build, so the
  sign-off must happen before the tag.

- [ ] **1.11 Execute Walkthroughs A and B on the tagged artefact** [YOU] — source: claims audit B10, `docs/store/reviewer-notes.md`

  **Steps:** after tagging (1.13 step 1), install the exact zip in a clean
  profile and follow Walkthrough A (import → approve → run) and Walkthrough
  B (pair → restore → approve) word for word, using the reviewer account
  from 1.3. Every mismatch between the text and the product is a fix, either
  to the notes or to the code, before upload. Tick B10.

- [ ] **1.12 Re-run the claims audit against the tagged artefact and production** [AI] drafts, [YOU] confirms — source: `docs/store/claims-audit.md`

  **Steps:** ask the assistant to re-run every row against the tagged
  commit, then confirm the deployed-configuration rows yourself on
  production (email live, `/legal/*` pages, headers, the connector C1–C14
  rows after §6.2, restricted-site S rows).

- [ ] **1.13 Submit (Unlisted)** [YOU] — source: `add-store-thin-build` 3.1, `docs/store/submission-and-follow-up.md`

  **Steps:**
  1. In GitHub → repo **Settings → Secrets and variables → Actions → Variables**,
     set `PROD_WEB_ORIGIN` and `BWA_DEFAULT_BACKEND_URL` to
     `https://bwa.pagepocket.app` (this closes B3; `store-package.yml` reads them).
  2. Tag and push: `git tag store/v1 && git push origin store/v1`. The
     `store-package` workflow builds the zip; download it from the run's artifacts.
  3. Chrome Web Store developer dashboard → **New item** → upload the zip →
     fill in the listing from `docs/store/listing.md`, the privacy URL
     `https://bwa.pagepocket.app/legal/privacy`, permission justifications,
     and the reviewer notes (1.5) with the reviewer credentials (1.3).
     Set visibility to **Unlisted**. Submit.
  4. Record the item ID and date in `submission-and-follow-up.md` §1 and as
     a decision-log entry.
  5. Send the support request from `docs/store/cws-support-request.md` (task 2.2).

- [ ] **1.14 Monitor and respond during review** [CALENDAR + YOU] — source: `add-store-thin-build` 3.2

  **Steps:** daily, check the developer dashboard and the developer-account
  email. Answer any reviewer question within 2 business days, and log every
  exchange in `submission-and-follow-up.md`. Weekly, re-run Walkthrough A
  (the sample site can change). Keep the reviewer account untouched.

- [ ] **1.15 On the verdict** [CALENDAR + YOU] — source: `add-store-thin-build` 3.3

  **Steps:** if approved, tag the approved commit `store/approved-v1` and
  record it. If there are objections, assess them against the two-week fix
  budget, appeal when the objection misreads the design, and take a
  rejection after appeal to the phase 1 gate as the stop-rule input (Final
  Plan 2.16).

## 2. Security & production hardening

- [ ] **2.1 CSP rollout: report-only → read violations → enforce** [YOU] — source: `harden-for-public-launch` 3.2, `deploy/README.md` §3.5

  **Steps:**
  1. `sudoedit /etc/bwa/bwa.env` → add `CSP_REPORT_ONLY=true` → restart.
     The journal must say `security headers: CSP REPORT-ONLY`.
  2. Use the web app normally for a few days: sign in, dashboard, a run
     detail, settings, billing, the connector consent page (§6.2).
  3. Read the violations:
     `sudo journalctl -u bwa-api --since "-7 days" | grep cspViolation`.
     Expected: none. Any third-party or inline script is a bug, so send the
     lines to the assistant before going further.
  4. Remove the `CSP_REPORT_ONLY` line → restart → the journal says
     `CSP enforced`; `curl -sI https://bwa.pagepocket.app/ | grep -i content-security-policy:` shows it.
  5. Tick 3.2 in `openspec/changes/archive/2026-12-10-harden-for-public-launch/tasks.md`.

  **Done when:** enforced, with no unexplained violations.

- [ ] **2.2 Blast-radius decision at the pilot gate** [CALENDAR + YOU] — source: decision-log 010 item 5, 012 item 5

  The database shares the VPS with PagePocket. This was re-accepted for the
  pilot in decision 012. **At the phase 2 gate, or before the first pilot
  user's data lands:** decide whether to keep it or move to managed EU
  Postgres (Ubicloud, Neon as fallback; decision 004), and write the
  decision-log entry. A failed restore drill also triggers this.

- [ ] **2.3 Third-party penetration test** [CALENDAR + YOU] — source: Final Plan 2.16, `docs/security/review-2026-12.md` §2

  A phase 4 gate discussion item. Decide at the gate: commission one (scope
  it to the web app, `/api/*`, `/mcp` and the OAuth endpoints), or record
  why not in the decision log.

- [ ] **2.4 Re-verify the security review's evidence at each gate** [AI] — source: `docs/security/review-2026-12.md` §5

  Ask the assistant to re-run the §5 commands and update the review's dates.

## 3. Billing launch

- [ ] **3.1 Paddle sandbox credentials** [YOU] — source: `add-billing` 5.2, decision-log 014

  **Steps:**
  1. Create a Paddle account and open the **sandbox** (sandbox-vendors.paddle.com).
  2. Catalog → Products: create "Solo" with two prices, the normal Solo
     price and the pilot price group (decision 015, `pilot_accounts.price_group_seen`).
     Copy both price ids.
  3. Catalog → Discounts: a one-time discount equal to the $20 deposit, for
     the first invoice only. Copy its id.
  4. Developer tools → Authentication: an API key. Developer tools →
     Notifications: a destination `https://<backend>/api/v1/billing/webhook`
     (for the sandbox, a non-production backend you control), subscribed to
     subscription and transaction events. Copy its secret key.
  5. Hand over through `/etc/bwa/bwa.env` on a test deployment, or locally:
     `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_PRICE_ID_SOLO`,
     `PADDLE_PRICE_ID_SOLO_PILOT`, `PADDLE_DEPOSIT_DISCOUNT_ID`.

- [ ] **3.2 Sandbox end to end** [YOU + AI] — source: `add-billing` 5.2

  With 3.1's values and `BILLING_ENFORCED=true` on a non-production backend:
  a pilot account checks out with the deposit credit → the invoice webhook
  arrives → one `pilot_payments` row with note `provider:<invoiceId>` →
  `scripts/gate-report.ts` counts the payment. The assistant runs the
  checks; you click through checkout with Paddle's test card.

- [ ] **3.3 Launch switch** [CALENDAR + YOU] — source: decision-log 011, 015

  1. At least 14 days before the flip (target flip 2027-01-12, so by
     **2026-12-29** or 14 days before the real launch date), send the dated
     email to non-pilot accounts.
  2. Before the flip, keep the reviewer and soak accounts on full features
     (decision 015). Ask the assistant for a way to do that which the gate
     report does not count as a pilot, because a `pilot_accounts` row would
     count (see §1.3). [AI]
  3. On launch day, put the production Paddle values (same names as 3.1)
     plus `BILLING_ENFORCED=true` in `/etc/bwa/bwa.env` and restart. The boot
     refuses if a Paddle value is missing; that refusal is the safety.
  4. Update decision-log 015 with the real launch date.

- [ ] **3.4 Free-plan check, launch + 3 months** [CALENDAR + YOU] — source: Final Plan 2.15, decision-log 015, `add-launch-metrics`

  ```sh
  pnpm --filter @bwa/backend exec tsx scripts/launch-report.ts --since <launch date> --launch <launch date>
  ```
  Read the free-plan section against the **fixed 2 %** threshold (it must
  not be moved). If the share is below it, deciding on a workflow limit is
  your call, and the limit needs its own change.

## 4. Pilots and gate reports (`docs/pilot/README.md`)

- [ ] **4.1 Record every pilot** [YOU, ongoing] — source: `docs/pilot/README.md`, `pilot-metrics` spec

  For each pilot, once at conversion:
  `pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts create …`
  (price group seen, converted price, deposit and its date, start date).
  Record manual payments with `add-payment`, fixes with `add-correction`,
  and every support half-hour with `scripts/support-log.ts add` in the
  right bucket (setup or ongoing). Unrecorded facts cannot be counted later.

- [ ] **4.2 Phase 2 gate report** [YOU + AI] — source: Implementation Plan phase 2

  ```sh
  pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts --end <gate date>
  ```
  Read it in the gate meeting: at least half of the pilots paying a second
  month, at least 70 % of workflows alive at four weeks, and ongoing support
  minutes inside the price. Repairs show self-applied versus approved. The
  AI-cost line says "not measured" until §6.1 is live. A result within one
  user of a threshold is "undecided": extend the pilot four weeks.

- [ ] **4.3 Phase 3 gate report** [YOU + AI] — source: Final Plan 2.16, `add-launch-metrics`

  ```sh
  pnpm --filter @bwa/backend exec tsx scripts/launch-report.ts --since <phase 3 start>
  ```
  The gate is the **hosted** route: 7 of 10 new accounts with a working
  Fetch workflow without help. The other routes report their own rates.
  Monthly jobs not yet due are listed as pending. Unpaired users are not
  counted, and the report says so.

- [ ] **4.4 Confirm the free-plan threshold before launch** [YOU] — source: Final Plan 2.15, decision-log 015

  Read decision 015 once and confirm in writing (a one-line decision-log
  entry) that 2 % of post-launch, non-pilot accounts is what you will
  enforce. After launch it is not moved.

## 5. Soak (phase 1 gate) — source: `openspec/changes/add-core-runner/tasks.md` 10.1–10.6

The gate: three real Fetch workflows on schedule for two weeks with no
silent failure. Current state (`workflows/soak/README.md`): the weekly job
is **real** (`x-history-weekly.json`, x.com). The monthly and daily jobs are
still placeholder skeletons.

- [ ] **5.1 Name the monthly and daily sites and author their workflows** [YOU names the sites, AI authors them]
  1. Pick two sites you really use: one monthly document (a bank or utility
     statement) and one daily or frequent page. Record the choice in the
     decision log (decision 008 asks for it).
  2. Record each job once with the recorder (default build) and let the
     assistant turn it into `workflows/soak/soak-monthly-statement.json` and
     `soak-daily-digest.json`, with `onFail: request_sign_in`, download
     checks, and a bumped `version` plus `changeNote` on every edit (soak finding 5).
- [ ] **5.2 Import, approve and schedule all three** on the soak computer.
  Delete the placeholder `soak-weekly-report.json` from the device. Check
  that a second on-demand run of a finished occurrence asks before fetching again.
- [ ] **5.3 Run the two-week soak** [CALENDAR]. Each day, check the web
  app's run list: every due occurrence must reach a terminal state, or be
  waiting inside its window. Anything else is a silent failure, so stop
  and report it.
- [ ] **5.4 Run the disruptive drills** (10.4). The checklist is in
  `add-core-runner/tasks.md`: kill the service worker mid-run, close Chrome
  overnight, sleep through a due time, revoke site access, backend offline
  for a day, a DOM change on a fixture copy, a long weekend away, the
  second-device move, a deleted alarm, and a disabled extension. Note the
  date and outcome of each in the soak log.
- [ ] **5.5 Triage and decide** (10.5): fix the findings (assistant); you
  decide heartbeat 15 versus 30 minutes and the offline-email cadence from
  the measured numbers (decision 007's revisit trigger); fill in the
  per-site download-method and session-lifetime tables.
- [ ] **5.6 Phase 1 gate report** (10.6): the assistant drafts it from the
  data, and you add observations and decide the gate.

## 6. AI drafting routes — owner actions

- [ ] **6.1 Hosted AI (route A): vendor gate, then switch on** [YOU] — source: `add-hosted-ai-drafting` (archived), decision-log 016 and 017

  The route ships **off**: with `AI_VENDOR` unset, the picker is hidden
  and the relay answers `503 hosted-ai-off`. **Steps, in order:**
  1. OpenRouter: upgrade the workspace to the **Business plan**, which EU
     in-region routing (`eu.openrouter.ai`) requires.
  2. Accept the **DPA** (openrouter.ai/assets/data-processing-agreement.pdf)
     and write the acceptance date into a decision-log entry.
  3. Workspace privacy settings: **ZDR only** (not the "Safety Retention"
     tier); prompt and output logging **off**; do **not** opt in to sharing
     inputs/outputs for a discount.
  4. Create an API key with a monthly **spend limit** (for example $50).
  5. Check that `google/gemini-3.5-flash` is on the EU model list
     (openrouter.ai/business/eu), and look up its current input and output
     price per million tokens.
  6. Deploy the legal pages first: `/legal/subprocessors` must list
     OpenRouter before the route handles any data (the text is already in
     `docs/legal/subprocessors.md`; §0.1 deploys it).
  7. `sudoedit /etc/bwa/bwa.env`:
     ```
     AI_VENDOR=openrouter
     AI_API_KEY=<key>
     AI_MODEL=google/gemini-3.5-flash
     AI_INPUT_USD_PER_MTOK=<current input price>
     AI_OUTPUT_USD_PER_MTOK=<current output price>
     AI_MONTHLY_CAP_USD=5
     AI_WORKFLOW_DAILY_ATTEMPTS=10
     ```
     Restart. Never set `AI_VENDOR=scripted` (the boot refuses it).
  8. Smoke: on a paired Solo or pilot account, the drafting route picker
     shows **Hosted**. Draft the fixture recording, and the draft arrives
     for approval. Then run
     `pnpm --filter @bwa/backend exec tsx scripts/ai-costs.ts` and expect
     one row with real token counts.

  **Done when:** one hosted draft worked end to end and its cost row is correct.

- [ ] **6.2 Chat connector (route C): manual check from a real Claude account** [YOU] — source: `add-chat-connector` task 5.3 (archived), decision-log 018, `docs/connector/claude-setup.md`

  **Before:** §0.1 deployed (the connector is live without new env; the
  hourly retention sweep has a default schedule). Read the consent page
  wording at `https://bwa.pagepocket.app/connector/consent` and the privacy
  policy's "Drafting in your chat app" section. They are legal text you
  must stand behind.

  **Steps:**
  1. In the extension (default build, paired): record a short read-only job
     on any site you have allowed → **Draft in my chat** → read the preview →
     **Share**.
  2. In Claude (web): **Settings → Connectors → Add custom connector**, URL
     `https://bwa.pagepocket.app/mcp`. Sign in when asked (email, password,
     two-factor if enabled) → the consent page → **Allow**.
  3. In a new chat: "List my shared recordings and draft a workflow for the
     newest one." Claude calls `list_shared_recordings`, `get_recording`,
     `get_drafting_guide`, then `submit_draft`. Since the review fix, the
     document's `id` must equal the recording's workflow id (the tool says
     which), and a wrong id is refused with an explanation. That is correct
     behaviour, and Claude should resubmit.
  4. Within a heartbeat (about 15 minutes, or reload the side panel), the
     draft appears as an **unapproved** version. Approve it in the panel.
  5. Retention: within about an hour, the shared recording is gone (Claude's
     `list_shared_recordings` no longer shows it).
  6. Web app **Settings → Connected chat apps**: Claude is listed with a
     last-use time. **Revoke** it, then ask Claude to list recordings
     again; the call must be refused.
  7. Check the workflow's **History** tab in the web app: it shows "A draft
     from your chat app was sent to your extension".
  8. Write decision-log **019**: what worked, and anything Claude did
     differently from decision 018. Tick 5.3 in
     `openspec/changes/archive/2026-12-10-add-chat-connector/tasks.md`.

  **Done when:** steps 1–7 pass. Do this **before** the store submission,
  since the reviewed build ships route C and §1.12 checks its rows on production.

## 7. Recurring / calendar

| When | Task |
| --- | --- |
| After every code change you want live | §0.1 deploy + its four checks |
| Daily, during a Web Store review | Developer dashboard + developer-account email (§1.14) |
| Weekly, during a Web Store review | Re-run Walkthrough A on the tagged zip (§1.11) |
| Each store release | Re-check `restricted-sites.json` (§1.10) and re-run the tool passes (§1.8) |
| Each gate (phases 1–4) | Gate report + meeting (§4, §5); security evidence (§2.4) |
| By 2026-12-29 (or launch − 14 days) | Billing-change email to non-pilot accounts (§3.3) |
| Launch + 3 months | Free-plan check against the fixed 2 % (§3.4) |
| Monthly, once hosted AI is on | `scripts/ai-costs.ts` review; tune `AI_MONTHLY_CAP_USD` from data (decision 016) |
| At OpenRouter renewal or any terms/DPA change | Re-check EU routing, ZDR and fees (decision 017) |
| Before the first pilot user's data | Blast-radius decision (§2.2) |
| Every submission, verdict or provider change | A decision-log entry |

## 8. Done (kept for the record)

- **Encryption at rest** — the Postgres volume is on LUKS2, the reboot test
  passed, and backups are age-encrypted with a passing restore drill
  (decision-log 012 item 2, 2026-12-09). The privacy policy already states
  it. Re-run `deploy/verify-disk-encryption.sh` after any host change.
- **`TRUST_PROXY` on production**, real client IPs verified (`close-pilot-hosting-gaps` 1.3).
- **Production alert-channel boot refusal** armed (`NODE_ENV=production`, decision-log 012); only the drill (§1.2) remains.
- **Landed with no owner action:** `add-onboarding`, `add-launch-metrics`,
  `add-repair-flow` (self-service repair, the Final Plan 2.15 launch
  requirement), the review fixes `a874684`.

## 9. Things that look like owner tasks but are NOT

- Paddle **production** keys: the same steps as §3.1, done only at §3.3.
- Heartbeat interval, thresholds, price changes: product decisions recorded
  in the decision log and implemented by the assistant.
- Any test, build, lint, migration file or doc edit: the assistant's work.
  If one appears above, it was deferred on purpose (for example the
  alert-drill script in §1.2).
