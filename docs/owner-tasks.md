# Owner tasks

**What this is:** every task in the active changes, specs and store/legal
docs that needs a human with accounts, production access or legal
authority — the things code and the assistant cannot do alone. Engineering
work is deliberately excluded (it lives in each change's `tasks.md`); this
file is the operator's queue and calendar.

**Compiled:** 10 December 2026, after `harden-for-public-launch` landed.
Updated 10 December 2026 when `add-hosted-ai-drafting` landed (§6.1 rewritten
for the OpenRouter vendor switch, decision-log 017), and again after
`add-launch-metrics` and `add-onboarding` landed and archived (§4 gate
tooling is now live; §6.3 trimmed), when `add-chat-connector` landed (§6.2
rewritten: only the manual production check remains) and `add-repair-flow`
landed and archived (§4.2's repair split is live; §6.3 extended), and again
when `add-chat-connector` was archived with its specs synced (its only open
task, the manual production check 5.3, stays here as §6.2).
Every task cites its source so it can be re-verified; when a task is done,
tick it here AND in its source (the source is authoritative).

**Legend:** [YOU] needs your accounts/access/authority · [AI] the assistant
can do the bulk on request · [CALENDAR] time-bound, do not pull forward.

**Start here — the five in front of you** (details at the § references):

1. Postmark go-live (§1.1) — nothing else works for real users until email is live.
2. Production alert drill (§1.2) — needs 1.
3. CSP rollout: report-only → read violations → enforce (§2.1) — the one open `harden-for-public-launch` item.
4. Legal review of the ToS (§1.9) + sign-off on the bundled restricted-site list (§1.10).
5. Privacy-policy contact address (§1.7) — one edit that also completes the ToS.

---

## 1. Before the Web Store submission (phase 1 gate)

Ordered. The submission gate itself is `docs/store/claims-audit.md` — all
gate blockers B1–B11 must be closed, including the **deployed
configuration** checks, before anything is uploaded.

- [ ] **1.1 Postmark go-live** — the biggest blocker (B11; `add-store-thin-build` 1.7; decision-log 012 item 4). [YOU]
  DNS: DKIM TXT + Return-Path CNAME on the product domain → `POSTMARK_TOKEN` + `MAILER=postmark` + `ALERTS_EMAIL` into `/etc/bwa/bwa.env` → restart → `postmark-smoke.ts` → the three live-check emails (sign-up verification, run notice, missed-run) received in a real inbox. Runbook: `deploy/postmark-live-check.md` (exact records, tick-boxes).
  Without this nobody outside the team can even sign up.
- [ ] **1.2 Production alert drill** — one alert channel end to end (self-check failure → a human sees it). `close-pilot-hosting-gaps` 2.3; `deploy/README.md` §5. Depends on 1.1 (the chosen production channel is email). [YOU]
- [ ] **1.3 Reviewer test account** — run `apps/backend/scripts/seed-reviewer-account.ts` against staging (one paired device, one backed-up workflow), verify restore-as-draft, then fill the credentials TODOs in `docs/store/reviewer-notes.md` and the claims audit's B5. `add-store-thin-build` 1.6. [YOU] (script is [AI]-ready)
- [ ] **1.4 Sample workflow 3-machine manual pass** — the checklist exists (`docs/store/sample-test-checklist.md`); the machines have not been run. `add-store-thin-build` 1.1's outstanding half. [YOU]
- [ ] **1.5 Decide the reviewer-notes delivery** — paste vs. link, and the notes URL (`docs/store/reviewer-notes.md` line 4; `docs/store/listing.md` line 90; blocker B8). [YOU]
- [ ] **1.6 Produce the store assets** — icons are DONE (verified in the built manifest, B6); still missing: small promo 440×280, marquee 1400×560, and the four screenshots (exact shots + capture setup in `docs/store/store-assets.md`; blocker B6). [YOU] (shot list prep [AI])
- [ ] **1.7 Privacy-policy publication TODOs** — effective date, support/contact email, hosting URL (`docs/store/privacy-policy.md` lines ~9 and ~26; blocker B7). The contact email ALSO resolves the terms of service §9 reference (`docs/legal/terms-of-service.md`) — one edit, both documents. [YOU]
- [ ] **1.8 Pre-submission tool passes** — run the Extension Update Testing Tool and `getPermissionWarningsByManifest` on the store build; fix findings. `add-store-thin-build` 2.4. [YOU] (interpretation of findings [AI])
- [ ] **1.9 Legal review of the terms of service** — `docs/legal/terms-of-service.md` was drafted in `harden-for-public-launch` and is live at `/legal/terms` once the web dist deploys. Have it checked (or rewrite it) before relying on it; §3 (site terms) is the clause the restricted-site warning rests on. [YOU]
- [ ] **1.10 Review the bundled restricted-site list** — `apps/extension/src/public/restricted-sites.json`: five entries (linkedin.com, facebook.com, instagram.com, craigslist.org, indeed.com), each with a source URL. Confirm every entry is one you will stand behind before the build is tagged (the rule: only sites whose public terms explicitly prohibit automated access). Review again at each later release. `harden-for-public-launch` design decision 3. [YOU]
- [ ] **1.11 Execute the walkthroughs on the tagged artefact** — Walkthroughs A and B end to end (blocker B10; weekly re-run during review, see §7). [YOU]
- [ ] **1.12 Re-run the claims audit against the tagged artefact** — including the DEPLOYED configuration rule (`docs/store/claims-audit.md`; the S1–S4 rows from `harden-for-public-launch` count only on the tagged build). [AI] drafts, [YOU] confirms deployed state.
- [ ] **1.13 Submit** — `add-store-thin-build` 3.1: tag `store/v<n>`, build with `PROD_WEB_ORIGIN=https://bwa.pagepocket.app BWA_DEFAULT_BACKEND_URL=https://bwa.pagepocket.app` (store-package.yml reads repo VARIABLES — set them before tagging), zip via `package:store`, upload **Unlisted**, fill the submission entry in `docs/store/submission-and-follow-up.md` §1, write the decision-log entry (NNN + date), send the support request (`docs/store/cws-support-request.md`, task 2.2). [YOU]
- [ ] **1.14 Monitor and respond** — daily dashboard/email check; answer reviewer questions within 2 business days; every exchange into the exchange log; objections assessed against the two-week fix budget; keep the reviewer account and sample site healthy through the window. `add-store-thin-build` 3.2. [CALENDAR + YOU]
- [ ] **1.15 On the verdict** — approval: tag the approved artefact. Objections: assess vs. the fix budget, appeal if misread, escalate rejection-after-appeal to the phase 1 gate as stop-rule input. `add-store-thin-build` 3.3. [CALENDAR + YOU]

## 2. Security & production hardening (harden-for-public-launch + decision-log 010)

- [ ] **2.1 CSP rollout: report-only → read violations → enforce** — the one open `harden-for-public-launch` task (3.2). Set `CSP_REPORT_ONLY=true` in `/etc/bwa/bwa.env`, restart, one deploy-cycle of traffic; read `sudo journalctl -u bwa-api | grep cspViolation`; then remove the line and restart. Runbook: `deploy/README.md` §3.5. [YOU]
- [ ] **2.2 Encryption at rest** — decision-log 010 item 2, a `privacy-compliance` MUST. Confirm the VPS disk / Postgres volume is encrypted (scripts exist: `deploy/encrypt-postgres-luks.sh`, `deploy/verify-disk-encryption.sh`) or move the DB to managed EU (Ubicloud, Neon fallback). Then update the privacy policy's honest "unconfirmed" wording (claims audit B9). [YOU] (script output review [AI])
- [ ] **2.3 Blast-radius revisit at the pilot gate** — the DB shares a host with another product (decision-log 010 item 5). Decide: acceptable for pilots, or migrate before the first pilot user's data lands. [CALENDAR + YOU]
- [ ] **2.4 Third-party penetration test** — a phase 4 gate DISCUSSION item (Final Plan 2.16), not yet scheduled. Decide at the gate: commission one, or record why not. Open item in `docs/security/review-2026-12.md` §2. [CALENDAR + YOU]
- [ ] **2.5 Re-verify the security review's runnable evidence** — `docs/security/review-2026-12.md` §5 at each launch gate (the commands are in the doc). [AI]

## 3. Billing launch (add-billing; decision-log 014/015)

- [ ] **3.1 Paddle sandbox credentials** — create the vendor account; obtain `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, the two price ids (`PADDLE_PRICE_ID_SOLO`, `PADDLE_PRICE_ID_SOLO_PILOT`) and `PADDLE_DEPOSIT_DISCOUNT_ID`. `add-billing` 5.2 TODO. [YOU]
- [ ] **3.2 Sandbox end-to-end** — with the credentials: backend on `BILLING_ENFORCED=true` against Paddle test mode; checkout with the deposit credit; the invoice webhook applies; `pilot_payments` row lands (`provider:<invoiceId>`); gate report counts it. `add-billing` 5.2. [YOU + AI]
- [ ] **3.3 Launch switch** — at public launch, set `BILLING_ENFORCED=true` in production (the boot refuses without the four Paddle values — that refusal is the safety). Enforcement stays OFF until launch (decision-log 011/015). [CALENDAR + YOU]
- [ ] **3.4 Free-plan check at launch + 3 months** — run `pnpm launch-report`; read the free-plan section against the FIXED 2% threshold (decision-log 015; the threshold is not to be moved). If below: the workflow-limit decision is a product decision for you (and needs its own change to implement). Final Plan 2.15; `add-launch-metrics`. [CALENDAR + YOU]

## 4. Pilots and gate reports (docs/pilot)

- [ ] **4.1 Record every pilot** — `pilot-record.ts create` once per pilot (price group seen, converted price, deposit + date, start), payments and support time via `add-payment` / `add-correction` / support-log. The phase 2 gate's four numbers come from these rows; unrecorded facts are uncountable later. `docs/pilot/README.md`. [YOU, ongoing]
- [ ] **4.2 Phase 2 gate report** — the tooling is LIVE (`add-launch-metrics` landed: `pnpm gate-report`); the repair self-applied/approved split is live too (`add-repair-flow` landed — provenance `repair` + `autoApplied`); the AI-cost line reads "not measured" until the hosted route is switched on (§6.1). Decide the gate: ≥ half paying a second month, ≥ 70 % of workflows alive at four weeks, support time inside the price. [YOU + AI]
- [ ] **4.3 Phase 3 gate report** — hosted route: 7 of 10 new users working without help (`pnpm launch-report`, the hosted section; undecided rule = within one user). Final Plan 2.16. [YOU + AI]
- [ ] **4.4 Write the pre-launch threshold check into the decision log** — verify decision-log 015's recorded threshold matches what you actually intend to enforce at the 3-month check (it is "fixed before launch and not moved afterwards" — Final Plan 2.15). One-time read-and-confirm. [YOU]

## 5. Soak and soak-driven decisions (add-core-runner 10.x — phase 1 gate)

The two-week soak is the phase 1 exit gate ("three real Fetch workflows, two weeks, no silent failure"). All human-in-the-loop:

- [ ] **5.1 Choose and hand-author the three real workflows** (10.1) — at least one monthly job across different months, one weekly/daily; `onFail: request_sign_in` + download checks; into `workflows/soak/`.
- [ ] **5.2 Import, approve, schedule all three** (10.2) and confirm idempotency keys hold.
- [ ] **5.3 Run the two-week soak** (10.3) with the no-silent-failure audit.
- [ ] **5.4 Run the disruptive drills** (10.4) — the long list lives in `openspec/changes/add-core-runner/tasks.md` (kill service worker, close Chrome overnight, sleep through a due time, revoke site access, backend offline for a day, DOM change, working-by-hand coexistence, sign-out between runs, dedicated-profile single-session sites, long-weekend absence, late-window Chrome restart, ambiguity vs. `within`, cross-device approval move, deleted alarms, watchdog deletion).
- [ ] **5.5 Triage findings; make the two measured decisions** (10.5): heartbeat 15 vs 30 minutes (decision-log 007's revisit trigger) and the offline-email cadence; update the per-site download-method and session-lifetime tables.
- [ ] **5.6 Write the phase 1 gate report** (10.6) — soak results, reconciliation, session-lifetime data, limitations. [AI] drafts from the data, [YOU] supplies the observations and decides the gate.

## 6. In-flight changes — owner actions when they land

- [ ] **6.1 `add-hosted-ai-drafting` (LANDED 2026-12-10; vendor switched to OpenRouter — decision-log 017)** — engineering is DONE and green; the route ships OFF (`AI_VENDOR` unset → picker hidden, relay answers `503 hosted-ai-off`) until you complete the vendor gate. In order: [YOU]
  - [ ] OpenRouter workspace on the **Business plan** (self-serve, no minimum) — EU in-region routing (`eu.openrouter.ai`) requires it.
  - [ ] **Accept the DPA** (openrouter.ai/assets/data-processing-agreement.pdf, published 2026-12-02) and note the acceptance date in the decision log.
  - [ ] **Lock the workspace privacy settings**: ZDR only (excludes the "Safety Retention" tier); prompt/output logging OFF; do NOT enable the inputs/outputs-for-discount trade. These ARE the zero-retention/no-training contract (decision-log 017).
  - [ ] Create a spend-limited **API key**.
  - [ ] Verify `google/gemini-3.5-flash` is on the **EU model list** (openrouter.ai/business/eu, refreshed hourly) and replay the recorded fixture set against it once (the quality criterion; a model off the EU list fails closed rather than leaving the region).
  - [ ] **Flip day:** deploy the legal pages FIRST (`/legal/subprocessors` must name OpenRouter before it handles data — decision 012's rule; the docs are written), then the `AI_*` block into `/etc/bwa/bwa.env` (`AI_VENDOR=openrouter`, key, model, the two per-MTok prices — verify current prices, they are stored per ledger row so later corrections never rewrite history — plus `AI_MONTHLY_CAP_USD=5`, `AI_WORKFLOW_DAILY_ATTEMPTS=10`), restart `bwa-api`, smoke: heartbeat `hostedAiAvailable: true` → one hosted draft end to end → `pnpm ai:costs` shows the row.
  - Never set `AI_VENDOR=scripted` in production (env validation refuses it at boot anyway).
- [ ] **6.2 `add-chat-connector` (ARCHIVED 2026-12-10 → `openspec/changes/archive/2026-12-10-add-chat-connector`; 12 of 13 tasks done — the open one is the manual check below)** — engineering is DONE, committed (fcc874a) and green; the connector is LIVE on the next deploy (no new env: the hourly retention sweep's `JOBS_CONNECTOR_RETENTION_CRON` has a default, and the deploy's `pnpm db:migrate` applies migrations 0015 + 0016). What remains is yours: [YOU]
  - [ ] **Read the consent wording** — `/connector/consent` (what the connector can and cannot do, the callback host, the retention sentence) and the privacy policy's "Drafting in your chat app" section are legal wording you should stand behind; `docs/connector/claude-setup.md` is the public setup guide.
  - [ ] **Task 5.3 — the manual check from a REAL Claude account on production** (the change's own checklist): deploy, pair the extension, record the fixture-portal-style workflow, **Draft in my chat** → review the preview → share; in Claude: Settings → Connectors → Add custom connector → paste `https://bwa.pagepocket.app/mcp` → sign in (email + password + 2FA if on) → consent → Allow; ask Claude to draft from the shared recording; the draft arrives as an UNAPPROVED version — approve it in the panel; then confirm the retention promise (the recording is gone once the draft arrives — within the hour), confirm Settings → Connected chat apps shows the app with last use, and revoke it → its next call is refused.
  - [ ] **Record the result in the decision log** (next entry, 019) — what worked, what Claude's side did differently from decision-log 018's verified facts; that log entry is the revisit trigger's baseline.
  - After a pass: tick the task in the archived `tasks.md` too (the archive is the record) — and note the timing: route C ships in the reviewed build, so this check should pass BEFORE the store submission (§1.12's deployed-configuration re-run reads the C1–C14 rows against production).
  - Not needed: no OAuth secrets, no vendor account — the chat vendor is the user's own account under their own agreement (decision-log 018); there is nothing to configure on our side beyond the deploy.
- [ ] **6.3 Landed and closed with no owner actions:** `add-onboarding` (landed + archived; its e2e golden path passed), `add-launch-metrics` (landed + archived; the `pnpm gate-report` / `pnpm launch-report` commands of §4 are its deliverable) and `add-repair-flow` (landed + archived; the repair split in §4.2's gate report is its deliverable, and its `matchedName` step-log field is capped so no page text rides the wire).
- [ ] **6.4 Remaining active changes:** `add-billing` (only §3's sandbox/launch tasks), `add-core-runner` (§5's soak), `add-store-thin-build` (§1's submission chain) and `close-pilot-hosting-gaps` (§1.2's drill) — every other change is archived; the connector's one open operator task lives in §6.2. Launch-gate note unchanged: Final Plan 2.15 requires self-service repair working before public launch — `add-repair-flow` satisfies it. [CALENDAR]

## 7. Recurring / calendar

| Cadence | Task |
| --- | --- |
| Daily, during a CWS review window | Check the developer dashboard + developer-account email (§1.14) |
| Weekly, during a review window | Re-run Walkthrough A on the tagged artefact (sample-site risk; B10) |
| Each store release | Review `restricted-sites.json` (§1.10) |
| Each gate (phase 1 → 4) | Gate report + gate meeting; §4/§5 above |
| Launch + 3 months | Free-plan check against the fixed 2 % threshold (§3.4) |
| Monthly, once the hosted route is live | `pnpm ai:costs` cost review; tune `AI_MONTHLY_CAP_USD` from data (decision-log 016's revisit trigger — §6.1) |
| At each OpenRouter renewal / DPA or terms change | Re-check the EU-routing boundary, ZDR terms and fees; watch their status/blog for ZDR incidents (decision-log 017's revisit trigger — §6.1) |
| At every submission attempt / verdict / provider change | Decision-log entry (the log is the product's memory; `docs/decision-log.md`) |
| Phase 2 gate | Blast-radius + encryption-at-rest confirmation must already be DONE (decision-log 010: "before the first pilot user's data lands") — §2.2/§2.3 are deadline-bound, not optional |

## 8. Things that look like owner tasks but are NOT

- Paddle PRODUCTION keys → same flow as §3.1, only at launch enforcement.
- `NODE_ENV=production` alert-channel boot refusal → already configured on the live host (decision-log 012 verified 2026-12-09); only the drill (§1.2) remains.
- Heartbeat interval, thresholds, price changes → product decisions recorded in the decision log, implemented by the assistant.
- Any test, build, lint, migration or doc edit → the assistant's work; if it appears here, it was deferred on purpose (e.g. §1.3's script is ready to run).
