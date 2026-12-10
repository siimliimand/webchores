# Decision Log

One entry per decision that shapes implementation or carries risk. Newest last.
Format: `NNN — date — status: (decided | assumed) — decision — why — what would change if revisited`.

---

## 001 — 2026-11-25 — assumed — Phase 0 gate outcome is not yet known; these spike-dependent choices are assumed until the gate meeting

The phase 0 gate (end of week 4: demand gates A–D, spikes 1 and 3, the `debugger` decision, the confirmed target-site list) **has not been held**. Engineering on task groups 1–3 of `add-core-runner` starts anyway, because those groups (monorepo, shared schema package, interpreter engine, fixture portal, Playwright harness) do not touch real sites and are gate-independent. The following spike-dependent choices are **assumptions**, recorded here before anything is built on them:

1. **`debugger` decision: ship without `chrome.debugger`.** Spike 2's trusted-input count does not exist yet. If the gate flips this, the baseline requirement "Plain page events only in version 1" and the manifest permission set (task 4.1) change before extension implementation continues.
2. **Runner host: service worker host ships; the offscreen host stays behind a build flag.** Spike 5's background-behaviour matrix (window unfocused/covered/minimised, screen locked, worker killed, Chrome restarted, sleep/wake, `background` permission on Windows/macOS) does not exist yet. The flag variant (all `chrome.*` calls bridged to the service worker) is built either way; spike 5 decides which ships.
3. **Target sites: the five defaults, not poll results.** No demand-test poll has run. Default categories from the implementation plan (week 1): a bank, a telecom or utility billing portal, an invoicing or accounting SaaS, a government filing portal, a shipping or e-commerce seller portal. The fixture portal mirrors these five categories. Swaps are recorded here when the poll lands.
4. **Download methods: all three are implemented** (page fetch, blob catch, `chrome.downloads` watch). Spike 3's per-site table decides which one each real site needs; the fixture portal exercises all three.
5. **Gates A–D and spikes 1 and 3: outcome unknown.** If the gate fails, groups 1–3 remain useful (shared schema, test infrastructure), and groups 4–10 stop at the stop rule.

Revisit trigger: the phase 0 gate meeting, or any real-site spike result arriving earlier.

## 002 — 2026-11-25 — decided — Late-run window supports days or hours on the trigger

`trigger.lateRunDays` (the Final Plan's example) and `trigger.lateRunHours` are both valid, mutually exclusive; when neither is set the default is 2 days. A daily job uses hours; a monthly job uses days. This settles the design's open question "late-run window unit" in task 2.1.

## 003 — 2026-11-26 — assumed — Per-site hourly run cap set to 6

The baseline run-scheduling spec fixes the RULE (a per-site hourly cap; triggers above the cap are held in the queue, never dropped) but deliberately names no number. Task 5.4 needs a value, so `SITE_RUNS_PER_HOUR = 6` per site per rolling hour, counted from run history and excluding `expired-missed` entries (they never started). Blocking is per-site, not head-of-line: a capped site holds its entries in arrival order while a later entry for a different site may start. The soak (10.3) observes real due-time patterns; if 6 is too tight or too loose, change the constant and record the swap here.

## 004 — 2026-11-26 — decided — Infrastructure vendors: Ubicloud on Hetzner for Postgres, Postmark for transactional email

Both calls settle design decision 13's candidates, made by the product owner for the M2.1/M2.3 milestones.

1. **Managed Postgres: Ubicloud (managed PostgreSQL in Hetzner's German data centres).** Chosen over Neon for fully-EU data centres and flat, predictable pricing at our tiny scale. Trade-off accepted: Ubicloud's managed offering is younger, so the restore drill (task 9.12) is not a formality — it is the proof the backup tooling works before the first real account lands. Neon (EU region) remains the fallback if the drill disappoints; the backend is Drizzle + node-postgres and vendor-agnostic, so swapping is a connection string.
2. **Transactional email: Postmark.** Chosen over Resend for its long transactional deliverability track record (run notices, failure, sign-in and missed-run emails are exactly that stream) and Frankfurt (EU) data processing. SPF and DKIM are set on the product domain at deploy (task 9.12); the mailer interface (task 9.8) keeps the provider swappable.

Deploy mode for task 9.12: everything deployable (service units, migrations, backup scripts, alerting, uninstall URL) is built and rehearsed now; the user provisions the EU VM and DNS when ready, then the restore drill runs against the real instance.

## 005 — 2026-11-26 — decided — Two ingest/storage semantics accepted after verification

Both surfaced by the implementation verification (requirement-by-requirement evidence review) of the device-sync area; neither is a defect, but both are behaviors a reader would otherwise mistake for bugs.

1. **A stale run-result entry can resurrect a deleted workflow as a name-only row.** The ingest upsert re-creates/renames the workflow row from the entry (`ingest/apply.ts`), so if a user deletes a workflow on the device and a queued result flushes afterwards, the backend list shows the workflow again with a run attached. Accepted: the device is the source of truth and the entry is evidence the workflow existed moments ago; the row is harmless and the next backup push (task 9.13) re-asserts the true state. Rejected alternative: dropping results for unregistered workflows — that would silence genuine late arrivals, the exact silent loss the baseline forbids.
2. **The expected-run horizon watermark is forward-only.** It records the highest materialized due time per schedule registration, so a trigger edited to EARLIER times never materializes instants below the old watermark. Accepted for v1: schedules move forward in practice (due times move later, not earlier), and rebuilding the watermark is a device re-pair away. If the soak shows users editing schedules earlier, the fix is a registration-revision column, not a watermark redesign.

## 006 — 2026-12-09 — decided — Runs pause when the computer is off; no cloud browser; normal profile by default

The product owner's intended model: the extension works alongside the user during the day, and when the working day ends and the computer is turned off, the work pauses and resumes when the user returns.

1. **No cloud browser.** It is removed from the roadmap as a build option (Final Plan 2.18), not just postponed. It would store customers' session cookies on our servers, it does not remove sign-in (a data-centre address gets more bot and new-device checks), it is the most expensive and most security-critical part, and read-only jobs rarely need an exact run time. Demand is still measured: interviews and cancellation surveys ask whether people would pay for runs while their computer is off. A yes from many customers reopens it as a separate product decision, not a gated add-on.
2. **Pause, not failure.** A computer that is off at a due time is expected behaviour. It produces no alarm email. A computer that is on and still does not run the job is a failure and is emailed as before. Semantics in decision 007 and in the `add-offline-aware-scheduling` change.
3. **Normal Chrome profile by default, dedicated profile supported.** Runs use their own unfocused window and never touch the user's tabs, so the user can work at the same time without a second profile. A dedicated profile means installing again, signing in to every site again, and keeping a window of that profile open. On single-session sites, such as many banks, the automation's sign-in can also end the user's own session. Onboarding offers the dedicated profile to people who share a computer or work by hand in the same portal while jobs run. The extension does not depend on which profile it runs in.
4. **`background` permission is opt-in.** If spike 5 supports it, it ships as an optional permission behind a side-panel toggle. It is never required, because by default closing Chrome is meant to pause the work.

Revisit trigger: pilot data showing that missed runs, not sign-ins, are a leading reason for cancellations.

## 007 — 2026-12-09 — decided — Offline-aware missed runs, catch-up policy, and a new default late-run window

Specified in the `add-offline-aware-scheduling` change.

1. **Missed-run email only if the device made contact after the due time** (server-recorded `lastSeenAt`, refreshed by a heartbeat while Chrome runs — every 15 minutes as **proposed, pending the soak's measurement**: the soak measures heartbeat cost and decides 15 vs 30 minutes). Otherwise the run is held as awaiting the device, with no email, and is settled when the device returns and delivers its state.
2. **One email per offline period** after the account's threshold (default 3 days, bounds 1 to 14 days — **proposed, pending the soak's measurement** of how often the email fires) when runs are waiting. This keeps the no-silent-failure rule for a broken, stolen or retired computer.
3. **"While you were away" summary on the device** at Chrome start, paired or not.
4. **Catch-up policy `each` | `latest`**, derived when absent: `each` if any input has a time-relative default or the idempotency key references an input, otherwise `latest`. The new terminal state `skipped-superseded` covers occurrences that `latest` skips. The 2026-12-09 review first proposed "latest only" for every workflow; that was rejected because it would silently drop the missed months of a "previous month" job.
5. **Default late-run window: the time until the next occurrence, capped at 7 days.** This **supersedes the 2-day default in decision 002** (the `lateRunDays` XOR `lateRunHours` rule stands). Two days was shorter than a weekend.
6. **Rejected: working hours per device.** Cron already says "weekdays at 09:00", and offline awareness removes the noise that working hours would have hidden.

Revisit trigger: the soak's measurements of heartbeat cost and of how often the offline-period email fires.

## 008 — 2026-12-09 — decided — Groups 4 to 9 were built before the phase 0 gate; the calendar-bound work starts now

Decision 001 allowed only the gate-independent groups 1 to 3 of `add-core-runner` before the phase 0 gate. Groups 4 to 9 (extension runtime, scheduler, sign-in flow, downloads, observability, backend, deployment) were built and deployed anyway, because AI-assisted engineering went far faster than the plan's estimates. This entry records that, and what follows from it.

1. **The built code is kept whatever the gate says.** It is a sunk cost, not a reason to pass the gate. If gates A to D fail, the soak, the store submission beyond the first answer and the pilot stop under the stop rules in Final Plan 2.16, exactly as before.
2. **The critical path is now calendar time, not engineering.** The demand test (4 weeks), store review, the two-week soak and the pilot cannot be sped up by writing code faster. Phase 0A launches now.
3. **New order:** (a) launch the demand test; (b) submit the thin build to the Web Store, unlisted, at the same time; (c) land `add-offline-aware-scheduling` and `harden-run-correctness`; (d) run the soak on sites chosen from the poll, or on sites the team itself uses if the poll has not named five by the end of week 1 (recorded here when chosen); (e) phase 0 gate meeting; (f) pilot.
   **Soak sites as chosen (2026-12-09, sites the team itself uses):** the weekly job runs on **x.com** — the History page snapshot, authored and locator-verified on the live site as `workflows/soak/x-history-weekly.json` v4 (it supersedes the placeholder `soak-weekly-report.json`). The monthly and daily jobs' real portals are still to be named by the team (their JSON stays a validated placeholder skeleton until then); the two-week soak starts only when all three are real and scheduled on the device.
4. **The demand-test categories are fixed before launch,** together with the gates, so gate B cannot be argued after the fact (Implementation Plan, phase 0A).

Revisit trigger: the phase 0 gate meeting.

## 009 — 2026-12-09 — assumed — The team is one developer with AI assistance

The plans assume three roles (R1 extension, R2 full-stack, R3 product) working in parallel. All work so far has been done by one person with AI assistance. Until stated otherwise, the plans assume this: engineering is cheap, and the scarce resource is the person's time for interviews, the pilot and support. The demand test and pilot keep their full time budgets; they are not squeezed in around engineering. Final Plan 2.19 item 1 is reopened.

Revisit trigger: a second person joins, or the user corrects this assumption.

## 010 — 2026-12-09 — decided — Production runs on a shared EU VPS with self-hosted Postgres behind Cloudflare, until the pilot

Task 9.12 went live at `bwa.pagepocket.app` on a Contabo VPS (EU) that also hosts PagePocket, with Postgres 16 in Docker on the same machine, nginx as the reverse proxy and Cloudflare proxying in front. This deviates from decision 004 (Ubicloud managed Postgres) and from design decision 13 of `add-core-runner`, which rejected self-managed Postgres. It is accepted **for the soak and the store review only**, where no customer data exists.

Before the first pilot user's data lands:

1. **Subprocessors.** Cloudflare terminates TLS and therefore sees every API request (run results, and file bytes for workflows with email delivery). It and Contabo go on the published subprocessor list, or Cloudflare proxying is switched off for `/api/*`.
2. **Encryption at rest** (a MUST in `privacy-compliance`): confirm the VPS disk or the Postgres volume is encrypted, or move the database to a managed EU provider (Ubicloud, with Neon as fallback, per 004).
3. **`trustProxy`**: add the env-gated option in `apps/backend/src/server.ts` so per-IP limits key on the real client IP, not a Cloudflare edge IP.
4. **Alerting**: replace stderr-only alerting with a webhook or email to us.
5. **Blast radius**: the database shares a host with another product's services. Accepted for now; revisit at the pilot gate.

Revisit trigger: the first pilot user, or the phase 2 gate.

## 011 — 2026-12-09 — decided — Users can bring their own AI; free plan for everything local, paid plan for what runs on our servers

Drafting and repair can use AI the user already has. Four routes, all producing a workflow document that is validated and approved on the device (Final Plan 2.13):

- **A. Hosted AI** — our backend, our vendor; part of the paid plan.
- **B. Own API key** — the extension calls the user's provider directly (Anthropic, OpenAI, Google). The key stays in extension storage, is never synced or sent to us, and the provider's API domain is an optional permission requested when a key is added. Anthropic supports direct browser calls through a dedicated opt-in header; check the other providers before building.
- **C. Chat connector** — the user adds our remote MCP server as a connector in Claude, ChatGPT or Gemini and asks the chat to draft the workflow; the draft arrives on the device like a restored version. Claude first (custom connectors on every plan, one on Free, works in the EU), ChatGPT second (reported as Developer Mode on Plus and above, or a reviewed directory listing), Gemini last (currently US, 18+, personal accounts only).
- **D. Copy and paste** — prompt plus masked recording into any chat, JSON answer back. Built first: cheapest, works everywhere.

**Rejected: signing in with the user's chat subscription inside our product.** Anthropic's terms forbid using Free, Pro or Max credentials in third-party products (formally clarified February 2026, per press coverage of its legal and compliance page); the other vendors' terms are assumed similar until checked. Driving the chat websites from the extension was rejected for the same reason and because it would break with every chat UI change. The connector route is the sanctioned version of "connect to my Claude/ChatGPT/Gemini".

**Pricing model.** Free: unlimited local workflows and runs, recorder, drafting and repair with the user's own AI, the on-device away summary, documentation and community help. Solo (12 to 15 USD a month, to test): hosted AI, email notices and missed-run and offline emails, backup and restore, Watch alerts by email, file attachments, personal support. Team or firm later, Pro in phase 5. Never: ads, sponsored content, selling usage data, affiliate links.

**Guards.** The free plan ships at public launch (phase 4), not before; deposits and the paid pilot are unchanged and the landing page does not mention a free plan, so gate C still measures payment. Three months after launch, if the free-to-paid share is below a threshold fixed before launch (2 to 3% proposed), the free plan gets a workflow limit, with existing workflows kept. Phase 3 grows from 5–6 to 6–8 weeks for the provider interface and routes B to D; its gate is measured on the hosted route, and the other routes report their own rate. The `teaching-loop` and `privacy-compliance` baselines get deltas in the phase 3 change (own-AI routes, provider is the user's choice and not our subprocessor, connector tool limits).

Revisit trigger: phase 2 shows most pilots unwilling to pay for convenience features, or a chat vendor changes its connector or terms rules.

## 012 — 2026-12-09 — decided — Closing 010 before the pilot: subprocessors published, encryption at rest scripted, trustProxy shipped, alerting made mandatory

Implemented by the `close-pilot-hosting-gaps` change, item by item against decision 010's list.

1. **Subprocessors — closed in code and docs.** `docs/legal/subprocessors.md` is the single checked-in list (Contabo, Cloudflare, Postmark; each with purpose, data seen, location, since, status), and the web app renders it verbatim at `https://bwa.pagepocket.app/legal/subprocessors`, next to the privacy policy at `/legal/privacy`, which links it and now states the encryption-at-rest and backup state. Cloudflare stays and is listed rather than dropped: turning the proxy off for `/api/*` would lose the DDoS protection and the single origin (design 15 of `add-core-runner`); revisit if a pilot user objects. Postmark takes effect the day transactional email goes live. The pages go public with the next deploy, before any pilot user's data is stored.
2. **Encryption at rest — done, verified.** The VPS disk was NOT encrypted (Contabo default): `RECORD: date=2026-12-09T19:30:09Z method='lsblk -f + findmnt on the bwa-pgdata volume path' result=NOT-ENCRYPTED`. The Postgres volume now lives on a LUKS2 file-backed volume (`/var/lib/bwa/pgdata.img`, 20G, root-only keyfile at `/etc/bwa/luks-bwa-pgdata.key`, crypttab boot unlock, bind-mounted over the `bwa-pgdata` Docker volume, mounted before Docker via `x-systemd.before=docker.service`): `RECORD: date=2026-12-09T19:31:05Z method='LUKS2 file-backed volume /var/lib/bwa/pgdata.img + keyfile at /etc/bwa/luks-bwa-pgdata.key, crypttab+fstab, bind-mounted over the bwa-pgdata docker volume' result=ENCRYPTED`. The reboot test PASSED: after a full cold boot the volume path is served by `/dev/mapper/bwa-pgdata-luks` and every container came back (`RECORD: date=2026-12-09T19:33:05Z … result=ENCRYPTED`). Scope stated honestly: this protects disposed disks and stray snapshots, not a live-host compromise; the keyfile necessarily sits on the same disk (that is what boot unlock means). Backups are age-encrypted at creation (`BACKUP_AGE_RECIPIENT` required by `backup-run.sh`); the restore drill decrypts and PASSED against the encrypted backup both before and after the move — which also caught and fixed a real bug: the drill originally fed the still-gzipped decrypt output to `pg_restore` (fix: decrypt → decompress pipeline in `deploy/restore-drill.sh`). The LUKS keyfile, LUKS header backup and the age identity are copied off the host (staged on the operator's machine at `~/.local/share/bwa-keys/`, to move into the password manager); the escape hatch per decision 004 (managed Postgres) was not needed.
3. **`trustProxy` — closed.** `TRUST_PROXY` env (explicit comma-separated addresses/CIDRs, never `true`, unset by default) is wired to Fastify's `trustProxy` in `apps/backend/src/server.ts` and logged at startup. Production trusts `127.0.0.1` (nginx) only, so `request.ip` becomes the right-most untrusted `X-Forwarded-For` entry — the real client IP nginx writes from the Cloudflare real-IP header. Per-IP limits (pairing/uninstall failures) key on real clients; tests cover the trusted-forwarded, untrusted-spoofed and two-clients-behind-one-edge cases.
4. **Alerting — closed in code; channel pending Postmark activation.** In production the backend refuses to boot without `ALERTS_WEBHOOK_URL` or `ALERTS_EMAIL` (a named error at startup, armed by `NODE_ENV=production`). The new `ALERTS_EMAIL` channel sends through the Mailer as kind `ops-alert`, rate-limited to one email per alert kind per 15 minutes so a stuck job cannot flood the inbox; both channels keep the no-throw contract, and the webhook keeps precedence when both are set. The email channel is the chosen production channel, which makes it dependent on the Postmark switch (decision 004's "Postmark last" ordering): domain authentication (DKIM + Return-Path in Cloudflare), `MAILER=postmark` + `ALERTS_EMAIL` in `/etc/bwa/bwa.env`, then the alert drill per `deploy/README.md` §5. `NODE_ENV=production` (arming the boot check) is set in the same change.
5. **Blast radius — re-accepted for the pilot, with triggers.** The database still shares the VPS with another product's services (PagePocket). Re-accepted because the backend runs in a hardened systemd unit (strict filesystem, no-new-privileges), the database volume moves onto a LUKS-encrypted volume, backups leave the host encrypted, and production alerting is now mandatory. Revisit triggers: the first pilot user, the phase-2 gate, or a failed restore drill after the LUKS move (the last one forces the managed-Postgres fallback per 004).

Deploy order: env (`TRUST_PROXY`, alert channel, `BACKUP_AGE_RECIPIENT`) + code first; then the encryption window with its restore drill and one reboot test; then the legal pages go live and the store listing's privacy URL points at `/legal/privacy`.

Revisit trigger: the first pilot user, or the phase 2 gate.

## 013 — 2026-12-10 — decided — Route-B browser-call (CORS) check: Google permitted, OpenAI not added

Task 5.1 of `add-own-ai-drafting` closes decision 011 route B's "check the other providers before building". Question: can the extension call the provider's API the way it calls Anthropic — directly, from its own pages, with the user's key? Evidence checked (all 2026): cors.dev's guide "Free AI and LLM APIs you can call from the browser" (CORS test of 14 AI APIs, tested 2026-10-26 in Chromium 156 and Firefox 157 plus curl — a preflight and a real request with a fake key per API); a curl measurement of `api.openai.com/v1/chat/completions` (2026-08-30: the preflight reflects the origin, the 401 on chat completions carries no `Access-Control-Allow-Origin`); OpenAI's TypeScript SDK reference ("Web browsers: disabled by default … Enable browser support by explicitly setting `dangerouslyAllowBrowser` to `true`"); and googleapis/js-genai issue #1723 (2026-06-23) with curl preflights against `generativelanguage.googleapis.com`, fixed in the SDKs on 2026-07-08.

1. **Google (Generative Language API) — supported; adding its provider is permitted by this check.** The preflight passes with `content-type, x-goog-api-key` (origin reflected; the bad-key 401 is browser-readable); the key is accepted as a header or a `?key=` query parameter; Google's own SDK ships a browser mode. No opt-in header is needed. This entry permits, it does not implement: when the Google provider is scheduled, it follows the same rules as Anthropic — key in `chrome.storage.local` only, the provider origin as an optional host permission requested on add and released on remove, the own-AI disclosure before the first draft, the tested-model list.
2. **OpenAI — not supported; provider not added.** The preflight passes (`authorization` and `content-type` allowed), but chat-completion responses with a bad key return 401 with no `Access-Control-Allow-Origin`, so `fetch` rejects with "Failed to fetch" and no error text is readable (measured 2026-08-30 and 2026-10-26; successful responses are unverified in public tests). OpenAI documents no browser-call stance and offers no opt-in header; its SDK's only mechanism is a client-side flag its own README calls dangerous. The extension's optional host permission could push a request through regardless of CORS, but route B's criterion is documented browser-call support, and building on a deliberately blocked path is not that. A user with an OpenAI key uses route D (copy and paste into any chat).

Consequence: route B ships Anthropic now and may add Google under the same key/permission/disclosure rules; OpenAI stays out until it ships permissive CORS or an opt-in header on the Anthropic model.

Revisit trigger: OpenAI adding permissive CORS or an opt-in browser-call header, or any change to Google's CORS allowlist.

## 014 — 2026-12-10 — decided — Paddle confirmed as the payment provider behind BillingProvider (merchant of record)

Task 1.1 of `add-billing` confirms design decision 1's default: **Paddle (Paddle Billing) is the payment provider**, acting as merchant of record, behind the `BillingProvider { checkoutUrl, portalUrl, cancelNow, verifyWebhook, parseEvent }` interface. The situation it answers: one person selling globally in USD (decision 009; design non-goal: no currencies beyond USD) cannot register for VAT/GST/sales tax in every jurisdiction a customer may live in. With a merchant of record the provider is the legal seller to the customer, so tax registration and remittance, compliant invoicing and the PCI card-data scope sit on its books, not ours. Paddle's own terms put the shape beyond doubt: we appoint it "non-exclusive reseller of the Product across all territories", as MoR it sets the buyer-facing price, and the seller "shall not issue any invoice or make any demand for payment to any Buyer" — Paddle invoices and refunds (Master Services Agreement §2.1, §3.4, §10.1, last updated 2026-12-03; its fee is 5% of the selling price plus $0.50 per checkout transaction, §3.2). Its seller handbook forbids sellers from ever holding buyer card details, and card data is entered in Paddle's own hosted checkout — which is what keeps our PCI posture at SAQ A.

The alternative was **Stripe Managed Payments** (Stripe's MoR mode; Stripe, via Link, is the seller). It is real and would work, but Paddle wins for this product: Paddle is purpose-built for SaaS as an MoR — checkout, the full subscription lifecycle, the customer portal (which our Billing page uses for card changes and cancellation), dunning and signed webhooks in one API — while Managed Payments is the newer entrant, restricted to Checkout/Payment Links UIs (no subscriptions created outside them, no invoice items attached to customers), shows the buyer "Sold through Link" (LINK.COM* card statements), covers 80+ countries against Paddle's 100+ jurisdictions, and requires the seller's business to be based in one of its ~37 supported seller locations. Its price (3.5% on top of standard processing, ≈6.4% + $0.30 on a domestic card) is, at our planned price point, a wash with Paddle's 5% + $0.50 — the deciding factors are the subscription tooling and jurisdiction coverage, not fees. The interface keeps the swap open if any of that changes.

Verified facts, recorded as design decision 1 requires (checked 2026-12-10):

1. **Data location.** Paddle's subprocessor list (trust.paddle.com/subprocessors) names Amazon Web Services as its cloud host in the **United States** (readings of 2026-11-04 and 2026-12-02 by tiun.io and thirdpartyindex.com, which also count 12 of Paddle's 16 listed subprocessors in the US); Paddle's privacy notice (last updated 2026-03-16) names controller entities in London, New York, Dublin and Toronto. A third-party claim of EU-only AWS regions (flowconsent.com) contradicts Paddle's own list and could not be confirmed — assume US-primary processing. Accepted trade-off: our server is in the EU (decision 010), the buyer's payment data is not; it is Paddle's controller data, and UK/EEA transfers are covered by the Standard Contractual Clauses in its DPA.
2. **DPA.** https://www.paddle.com/legal/data-processing-addendum (last updated 2023-02-01): the supplier (we) is controller, Paddle.com Inc. is processor; SCCs for EU/UK transfers; Exhibit A names the buyer-side data types (email, user id, name, phone number, address, IP, last 4 card digits). The MSA also references a Data Sharing Addendum (paddle.com/legal/data-sharing-addendum) for the seller-side sharing.
3. **Webhooks and API, only as far as this decision needs.** Billing webhooks carry a `Paddle-Signature` header (`ts=…;h1=…`) — an HMAC-SHA256 over `ts:rawBody` keyed with a per-destination secret (`pdl_ntfset_…`), with the SDKs' 5-second timestamp tolerance against replay (developer.paddle.com). That is what `verifyWebhook` implements (design decision 5); checkout and portal URLs come from the same API. The code itself is tasks 2.1–2.4.

What our backend stores: only the provider's customer and subscription ids and the derived subscription state (`subscriptions`, `billing_events`) — never card data; card data lives only in Paddle's checkout. Account deletion cancels at Paddle first, and invoices stay with the merchant of record as tax law requires (design decision 8); the privacy policy and the subprocessor list now say so. All of this takes effect at the first production checkout — `BILLING_ENFORCED` stays false until public launch (see 015).

Revisit trigger: any change in Paddle's fees, terms or data locations (the MSA was last updated 2026-12-03), or revenue justifying our own tax setup — at that point raw processing with our own VAT registration beats the MoR premium (design risk 2 of `add-billing`); or Stripe Managed Payments reaching parity on subscription tooling.

## 015 — 2026-12-10 — decided — Free-to-paid threshold and billing-enforcement launch date fixed (decision 011 guard)

Decision 011's guard fixed the rule but left two numbers open, to be set before launch. Task 1.2 of `add-billing` fixes both; `add-billing` implements the switch they govern.

1. **The free-to-paid threshold is 2%.** It is the trust-first end of the proposed 2–3% band (decision 011): the unlimited-free promise is revised only when conversion is genuinely negligible — fewer than 1 in 50 accounts converts. It is measured as the free-to-paid share of **accounts created after public launch** (the pilot base is excluded — its deposits and payments are a different population), evaluated three months after launch. If the share is below 2% at that evaluation, the free plan gets a workflow limit, with existing workflows kept, per 011; that change and its number are decided and recorded here when it happens.
2. **The enforcement launch date is 2027-01-12 — a target, not a commitment.** `BILLING_ENFORCED` stays false until public launch (the extension's public listing, phase 4); 2027-01-12 is the planned flip date and moves with the actual public listing launch if that slips. Flipping requires a dated email to non-pilot accounts at least 14 days before the switch (against the current target, no later than 2026-12-29); reviewer and soak accounts are marked `pilot` and keep today's behaviour (first risk in `add-billing`'s design).

Revisit trigger: the actual public listing launch (this target date is then replaced with the real one), or the three-month evaluation itself.
