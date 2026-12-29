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

## 016 — 2026-12-10 — decided — Google (Generative Language API, paid tier) is the route-A hosted-AI vendor; cap values fixed

Task 1.1 of `add-hosted-ai-drafting` confirms design decision 2's shortlist: the route-A vendor behind the `AiVendor { complete(turns, opts) → {text, usage} }` interface is **Google's Generative Language API (Gemini), paid tier**, called from OUR BACKEND (never from the device — the device talks only to our relay). The criteria, in the design's order, and what decided them:

1. **EU data processing with a DPA — Google wins.** The paid tier offers EU data processing (input and output processed in the EU, `europe-west*`), and Google's standard customer terms carry its data processing addendum (works with the Cloud Terms of Service we already sit behind for nothing else — no new contract family). Anthropic's API had no EU processing guarantee on the self-serve tier at the time of writing (its data is processed in the US, with a zero-retention option for qualified teams); it stays the named fallback if Google's terms change.
2. **No training on API data, short retention — both candidates pass; Google qualifies.** Google's paid tier does not use customer content to train its models and retains prompts only for a short abuse-monitoring window; Google's published zero-retention workflow can be switched on in the contract for the deployment. Recorded as a contract clause, not a marketing claim.
3. **Draft quality on the recorded fixture set — already measured.** The `add-own-ai-drafting` fixture replays rank `gemini-3.5-flash` as the balanced default and `gemini-3.8-flash` for the hardest portals (packages/drafting `TESTED_GOOGLE_MODELS`, decision-log 013's provider check). Route A ships `gemini-3.5-flash` (`AI_MODEL`); the model id is an env value, so a model bump is a config change plus a decision-log line, not a release.
4. **Price — secondary, and cheap at the cap.** Verified against Google's published per-token pricing for the flash tier at decision time and pinned per deployment in env (below). At the caps set here a heavy user costs a fraction of the Solo price — the caps exist to bound a runaway loop (a modified client, a broken workflow), not to meter normal use.

**Pinned values** (env at deploy time; the ledger stores the exact per-row prices, so a later price change never rewrites history — design decision 3 of `add-hosted-ai-drafting`):

- `AI_VENDOR=google`, `AI_MODEL=gemini-3.5-flash`, `AI_API_KEY` (the server-side key; lives only in `/etc/bwa/bwa.env`, never shipped).
- `AI_INPUT_USD_PER_MTOK=0.50`, `AI_OUTPUT_USD_PER_MTOK=3.00` (USD per million tokens).
- `AI_MONTHLY_CAP_USD=5` — monthly hosted-AI cost cap per account (worst-case ≈ 60 drafts of a large portal per month, far above the setup month's needs; tuned from `ai_usage` data, not guessed).
- `AI_WORKFLOW_DAILY_ATTEMPTS=10` — hosted attempts per workflow per rolling day, deliberately the SAME number as the device's own day limit, so a modified client that bypasses the device counter gains nothing.

**The contract gate.** The vendor contract (the Google terms acceptance + the zero-retention clause + the DPA reference) must be signed before production use — until then the route ships switched off (`AI_VENDOR` unset → the relay answers `503 hosted-ai-off` and the picker entry is hidden for everyone). The phase-3 gate measurement waits; routes B and D keep working.

Revisit trigger: any change in Google's EU-processing, retention or training terms (the DPA reference is checked at each contract renewal), a fixture-set quality regression on `gemini-3.5-flash`, or `ai_usage` showing the monthly cap binding for normal users — the cap is env, so it is retuned from data without a release.

## 017 — 2026-12-10 — decided — OpenRouter (EU in-region routing) replaces Google as the route-A vendor; Google stays the tested fallback

Amends decision 016's vendor choice. Task 1.1 of `add-hosted-ai-drafting` re-opened the question and the criteria — unchanged, in the same order — now favor **OpenRouter, Inc. (openrouter.ai), called through its EU in-region endpoint and its Zero-Data-Retention routing**, behind the same `AiVendor` interface (design decision 2 of `add-hosted-ai-drafting`: the choice stays swappable — this swap is a vendor adapter, a decision entry and doc updates, not a redesign). Verified facts (checked 2026-12-10):

1. **EU data processing with a DPA — now met.** Requests to `eu.openrouter.ai` are decrypted in the EU and routed ONLY to shared provider endpoints in Europe (EU/EEA, UK, Switzerland); a request with no eligible endpoint fails instead of leaving the region (their in-region routing docs; self-serve on the Business plan, no contract, no monthly minimum). OpenRouter publishes a DPA (openrouter.ai/assets/data-processing-agreement.pdf, published 2026-12-02) with SCC module 2, the UK Addendum, and an EU API Processing Addendum that covers API payloads submitted through the EU API — elected by sending the request there, in writing not required. Disclosed boundary: prompts/completions are EU-processed; OpenRouter's account, billing and security metadata may be US-side (the same shape as our Paddle arrangement — our own account metadata is US-processed by Paddle; the drafting payloads, which carry the user's masked recording, stay in the EU).
2. **No training, zero retention — met, pinned in code and contract.** OpenRouter's ZDR policy: no routine storage of prompts or responses after processing; OpenRouter does not train on API inputs/outputs (privacy policy, 2026-12-02). We pin it per request: `provider.zdr: true` + `provider.data_collection: "deny"` in every relay call, implemented in `apps/backend/src/ai/vendor.ts` so no future call site can omit it. The deployment additionally sets the account privacy setting to **ZDR only** (excludes OpenRouter's "Safety Retention" tier, which retains for abuse detection without training). Two disclosed exceptions we accept and record here: in-flight CSAM screening since 2026-10-27 (flagged content may be retained for review/reporting — narrow, legally compelled); and OpenRouter's 2026-11-22 incident report (3 providers off-boarded, 125 endpoints removed from ZDR eligibility after researcher testing) — evidence both of endpoint-policy drift and of active enforcement; our no-content-at-rest posture means the exposure window is vendor-side only, never on our servers.
3. **Draft quality on the fixture set — unchanged models.** OpenRouter routes to the same underlying models (Gemini flash-class among them); the pinned model id becomes `google/gemini-3.5-flash` (`AI_MODEL`). The EU endpoint list (their /business/eu page, refreshed hourly) must carry the pinned model — verified at contract signing; a model not on the EU list fails closed (the request errors) rather than leaving the region.
4. **Price — slightly worse, accepted.** OpenRouter charges an ~8% platform fee on credit purchases; Google direct is pass-through. At the caps of decision 016 this is cents per account per month. What the fee buys: ONE contract and key for the whole model catalog, so the fixture-set model bump that decision 016 made "a config change plus a decision-log line" stops also being a vendor negotiation.

**What stays from 016:** the caps (`AI_MONTHLY_CAP_USD=5`, `AI_WORKFLOW_DAILY_ATTEMPTS=10`), the ledger design, the relay ("relay, not agent"), and the contract gate — the route ships OFF until the OpenRouter Business plan is on, the DPA is accepted and the ZDR-only privacy setting is recorded; until then `AI_VENDOR` unset keeps the picker hidden and the relay answering `503 hosted-ai-off`. The Google adapter stays in `src/ai/vendor.ts` as the tested fallback (a documented revisit trigger below); `AI_VENDOR=google` still works.

**Subprocessor list:** OpenRouter, Inc. joins `docs/legal/subprocessors.md` (EU payload processing, ZDR with the CSAM-screening exception, DPA link) BEFORE the route goes live — and the underlying model providers OpenRouter routes to are listed in OpenRouter's own provider registry; their ZDR designation is what our ZDR-only pinning relies on (OpenRouter's DPA states it reflects the providers' published policies, not a guarantee — accepted, disclosed).

Revisit trigger: any change in OpenRouter's EU-routing boundary, ZDR terms, DPA, or fee structure (the DPA is re-checked at renewal); a ZDR incident affecting the endpoints our model routes to; a fixture-set quality regression on the EU endpoint's models; or Google direct regaining a decisive price advantage — the adapter swap is env-only (`AI_VENDOR=google`).

## 018 — 2026-12-10 — decided — Claude's 2026 connector OAuth requirements verified; the first-party better-auth MCP plugin meets design decision 2's list, so the authorization server is that plugin instead of hand-written Fastify endpoints

Task 1.1 of `add-chat-connector` closes design decision 2's two open points: verify OAuth 2.1 against Claude's current connector docs, and check the escape hatch ("ourselves rather than as a better-auth plugin, unless task 1.1 finds a maintained plugin that meets the same list"). Both resolve, and the escape hatch fires.

Evidence checked 2026-12-10: claude.com/docs/connectors/building/authentication, /building/directory-vs-custom, /connectors/custom/add-unlisted and /connectors/building/troubleshooting; support.claude.com articles 11175166 (custom connectors via remote MCP, updated the week of the check) and 11176164 (using connectors, updated the day before); modelcontextprotocol.io authorization specs 2025-06-18 and 2025-11-25 plus the draft client-registration page carrying the DCR deprecation notice (protocol version 2026-07-28, PR #2858) and the MCP blog's 2025-11-25 release post (SEP-991/CIMD); developers.openai.com "Authentication – Plugins" and help.openai.com articles 12584461 and 20001497 (both updated the day before the check); support.google.com Gemini custom-apps help (answer 17209137) and its Connected Apps availability table; better-auth.com /docs/plugins/mcp, /docs/plugins/oauth-provider with its /clients, /tokens and /reference pages, and the 1.7 upgrade guide; the npm registry records for @better-auth/mcp@1.7.30 and better-auth@1.7.30 (both published 2026-12-07); better-auth GitHub issues #12679 and #12885 (November 2026).

Verified facts (checked 2026-12-10):

1. **Transport and network.** Claude speaks Streamable HTTP to a remote MCP server on public HTTPS port 443 (a URL ending in `/sse` selects the legacy SSE transport), and connects from ANTHROPIC'S CLOUD for every surface — claude.ai web, Desktop, mobile, Cowork and Claude Code — from egress range 160.79.104.0/21. Design decision 1 (stateless Streamable HTTP at `/mcp` in Fastify) is unchanged.
2. **Discovery.** Sign-in starts on a `401` whose `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource"` header names the RFC 9728 protected-resource metadata document; a `WWW-Authenticate` on a `200` is ignored, and without the pointer Claude falls back to probing `/.well-known/oauth-protected-resource/<mcp-path>`, then `/.well-known/oauth-protected-resource`, on the server's origin. The PRM's `resource` field must equal the server URL exactly as the user entered it (path included); `authorization_servers` is used FIRST-ENTRY-ONLY; the authorization server it names must serve RFC 8414 metadata (or OIDC Discovery 1.0) at its own `/.well-known/` paths. Exactly the two well-known documents design decision 2 lists.
3. **Client identity.** Claude supports CIMD (now the recommended dialog default; Anthropic hosts the client metadata document, e.g. https://claude.ai/oauth/claude-code-client-metadata for Claude Code) and DCR (RFC 7591, "supported by default"). Claude selects CIMD only when the authorization-server metadata advertises BOTH `client_id_metadata_document_supported: true` AND `"none"` in `token_endpoint_auth_methods_supported`; otherwise it falls back to DCR against the `registration_endpoint` named in that metadata (registration body is JSON per RFC 7591 §3.1). Spec status: revision 2025-11-25 added CIMD as SHOULD and demoted DCR to MAY (SEP-991); revision 2026-07-28 formally deprecated DCR, kept for at least 12 months. DCR remains supported by Claude today, so our DCR choice stands — we simply never advertise CIMD support.
4. **Flow.** Authorization code with PKCE, `code_challenge_method=S256` on EVERY authorization request; the AS metadata must advertise `code_challenge_methods_supported: ["S256"]`. Scopes come from the `scope` parameter in the 401 challenge, else the PRM's `scopes_supported`; Claude appends `offline_access` when the AS metadata lists it — that is the refresh-token mechanism. The MCP spec (both revisions) REQUIRES the RFC 8707 `resource` parameter in authorize and token requests, bound into the token audience, so access tokens carry `aud` = our `/mcp` URL. Our only scope is `drafting`.
5. **Callback hosts (the redirect-URI allowlist).** The hosted Claude apps — claude.ai on the web, Desktop, mobile and Cowork — use exactly `https://claude.ai/api/mcp/auth_callback`. Claude Code uses an RFC 8252 loopback redirect on an ephemeral port; its client metadata declares `http://localhost/callback` and `http://127.0.0.1/callback`, matched PORT-AGNOSTICALLY. No console.anthropic.com or claude.com callback exists for connectors (absent from every docs page read). For the later vendors: ChatGPT uses `https://chatgpt.com/connector_platform_oauth_redirect` when the AS meets RFC 9207 issuer identification (`authorization_response_iss_parameter_supported: true` and `iss` on every authorization response, errors included) and `https://chatgpt.com/connector/oauth/{callback_id}` otherwise; Gemini's consumer help documents DCR as the default ("if the server doesn't support Dynamic Client Registration … enter your credentials") but names no callback host. This change's allowlist: `claude.ai/api/mcp/auth_callback`, `localhost`, `127.0.0.1`.
6. **Refresh.** Claude refreshes reactively on a `401` and proactively up to five minutes before the stored expiry; an invalid refresh token must return RFC 6749 `invalid_grant`; refresh tokens MUST rotate for public clients — DCR registers Claude as a public client (`token_endpoint_auth_method: none`) — and rotation returns the new token in the same response that invalidates the old one. The token endpoint takes form-urlencoded bodies (RFC 6749 §4.1.3). Claude allows 10 seconds for discovery, registration and token responses, 30 for refreshes.
7. **Plans and EU.** Custom connectors are on Free, Pro, Max and Ultra (added to one's own account) and Team/Enterprise (an Owner adds for the organization, members connect individually); the FREE plan is limited to ONE custom connector. There is no connector-specific geo restriction: connectors follow plan availability, and Anthropic's Supported Regions Policy (effective 2026-11-12) lists every EU/EEA country (third-party tracker rollout.watch independently maps EU 27/27, EEA 30/30, tracking since 2026-11-03). Final Plan 2.13's "Claude first" premise holds as written.

**ChatGPT (documented later, per the proposal's scope).** Custom remote MCP servers are web-only; full MCP including write tools is Business and Enterprise/Edu only and ADMIN-GATED (only admins/owners create and publish for the workspace; Enterprise/Edu via RBAC); Pro gets read/fetch only; Plus is not named in the help article though the pricing page lists a developer-mode beta; Free and Go get nothing. OAuth is supported (CIMD preferred when advertised, DCR "when configured"; refresh tokens require `offline_access` in the AS metadata or ChatGPT loses access at expiry). EU: the October 2025 apps launch explicitly excluded the EEA, Switzerland and the UK; OpenAI support called the regional block lifted in a December 2025 community reply; the Business/Enterprise developer-mode guide answers "no" to geo restrictions; but the Plus/Pro connector restriction was still reported in force in October–November 2026 roundups, and custom MCP on consumer EU accounts is UNCONFIRMED. Route C on ChatGPT therefore means a workspace admin adding our server — a different shape from Claude's personal flow — with murky EU availability for individuals.

**Gemini (last, unchanged from decision 011).** Custom apps in the Gemini app require a personal Google Account, age 18+, residence in the US, History on, English only, added from the web app; DCR is the default registration path. Not available in the EU — Google's own requirements page and independent German/EU feature audits (October–November 2026) agree. Nothing to build against yet.

**Choice: (ii) the better-auth plugin.** Design decision 2's condition is met. better-auth ships a MAINTAINED, first-party MCP authorization-server plugin — `@better-auth/mcp` (packages/mcp in the better-auth monorepo, MIT, version 1.7.30 published 2026-12-07, peer dependency `better-auth ^1.7.30`, a patch bump inside our `^1.7.28` caret), built on the OAuth 2.1 provider plugin. Against the design's list, item by item: DCR at `POST /oauth2/register` (opt-in via `allowDynamicClientRegistration` plus `allowUnauthenticatedClientRegistration`, since Claude arrives without a session; built-in rate limit 5/min/IP); PKCE S256 mandatory and S256-only; rotating refresh tokens per OAuth 2.1 §4.3.1 with replay detection that revokes the token family; revocation via RFC 7009 `POST /oauth2/revoke`; RFC 9728 protected-resource metadata served by `mcp()` plus RFC 8414/OIDC discovery; tokens and client secrets HASHED at rest by default; RFC 8707 resource binding so `aud` equals our `/mcp` URL; and the authorize endpoint rides the existing better-auth session and our own `loginPage`/`consentPage` pages, so the web app's sign-in — including its 2FA step when enabled — and the consent screen are ours. The vendor redirect-host allowlist is enforced through the provider's `validateRedirectUri` hook (supported, not built in). Recorded deltas and cautions: endpoints live at `/oauth2/*` under the auth base path, not the design sketch's `/oauth/*` — clients read the real paths from metadata, so only the design text changes; DCR registrations default to ALL server scopes, so `clientRegistrationDefaultScopes` must be narrowed to `drafting`; keep CIMD UNADVERTISED (do not install `@better-auth/cimd`) so Claude's documented fallback selects DCR — verified in the e2e test; the registration default `application_type: web` accepts the claude.ai https callback, with `"infer"` available if Claude Code loopback support is wanted later; run tokens as OPAQUE rather than JWT so `/oauth2/revoke` can actually revoke them (a JWT access token cannot be); the plugin targets MCP TypeScript SDK v2 with `legacy: "reject"` and pins protocol 2026-07-28 (transport design unchanged); and two open oauth-provider issues from November 2026 (#12679, revoke acting before the ownership check; #12885, reuse detection revoking the whole family per user+client) are accepted for our one-connector-per-account shape. `src/connector/` keeps the MCP server, the four tools, token scoping and the Settings revocation UI (calling the provider's server API); tasks that said "our own OAuth endpoints" implement this plugin's configuration instead.

Revisit trigger: Claude effectively dropping DCR in favor of CIMD (its dialog already shows CIMD as recommended, and the 2026-07-28 spec revision removed DCR's guarantee — at that point add `@better-auth/cimd` alongside); any chat vendor changing its callback host, plan gating or EU availability (ChatGPT Plus/Pro custom MCP in the EU and Gemini's US-only gate are re-checked before phase-3 connector work starts); or one of the open November 2026 oauth-provider issues reproducibly affecting the connector flow.

## 019 — 2026-12-11 — decided — ChatGPT's connector OAuth facts re-verified before `add-chatgpt-connector`: the stable callback, RFC 9207 rule, DCR fallback and `offline_access` are unchanged; plan gating is Business/Enterprise/Edu web-only with no geo restriction documented for workspaces, consumer EU still unconfirmed

Task 1.1 of `add-chatgpt-connector` runs decision 018's revisit trigger before any code: re-check the ChatGPT facts (callback hosts, RFC 9207 rule, DCR vs CIMD, `offline_access`, plan gating, EU availability) against OpenAI's current docs. Checked 2026-12-11: developers.openai.com "Authentication – Plugins" (plugins/build/auth), and help.openai.com "Connecting custom MCP servers in ChatGPT" (article 12584461, its "Updated" stamp showing the same day). The result: **every OAuth fact decision 018 relied on holds as written; the design needs no update.** What moved is the availability picture, in the workspace route's favor:

1. **Stable callback + RFC 9207 — unchanged, sharpened.** ChatGPT uses the stable redirect `https://chatgpt.com/connector_platform_oauth_redirect` exactly when the authorization server meets issuer identification: `authorization_response_iss_parameter_supported: true` in metadata, the same `issuer` string in AS metadata and PRM `authorization_servers`, and `iss` on EVERY authorization response — success AND error, values matching the metadata issuer by exact string comparison (no trailing-slash/path/port/case normalization). If the server advertises the flag but omits or mismatches `iss`, ChatGPT rejects the response. Otherwise it uses the per-callback `https://chatgpt.com/connector/oauth/{callback_id}`. Our server advertises the flag (pinned in tests) — so the allowlist keeps ONLY the stable URL, and `add-chatgpt-connector` task 2.2 pins `iss` on the success, denial and error redirects by test, fixing any miss with an after-hook rather than by assumption.
2. **DCR vs CIMD — unchanged.** "ChatGPT prioritizes CIMD when it is available"; DCR is still supported against `registration_endpoint` when CIMD is not advertised. We keep CIMD unadvertised (no `@better-auth/cimd`), so ChatGPT's documented path selects DCR — the same registration Claude uses. (ChatGPT's own production CIMD document now publishes `token_endpoint_auth_methods_supported: ["none", "private_key_jwt"]`; irrelevant while CIMD stays unadvertised.)
3. **`offline_access` — unchanged.** The help article still documents refresh tokens through `offline_access` requested in the authorization request and advertised in the discovery metadata's `scopes_supported`, and warns ChatGPT "may lose access after the original authorization expires" without it. Our AS metadata advertises it (pinned in tests).
4. **Plan gating — the article is now workspace-only.** "Custom MCP server connections and full MCP support are available for ChatGPT Business and Enterprise/Edu customers on ChatGPT web": admins/owners create, test and publish for the workspace (Business: admins/owners only; Enterprise/Edu: RBAC can extend creation to selected members), the connection flow runs in the Plugins experience without enabling Developer Mode first, mobile is explicitly "No - web only". The Pro/Plus developer-mode betas decision 018 saw referenced are GONE from the current article — no consumer plan is named anywhere. We therefore promise nothing about consumer ChatGPT.
5. **EU — resolved for the workspace route, still unconfirmed for consumers.** The same article's FAQ now answers "Are there geo restrictions?" with a plain "No." — for the Business/Enterprise/Edu custom-MCP connections it describes. This upgrades decision 018's "OpenAI support called the regional block lifted in a community reply" to an official statement for the route we serve. Custom MCP on consumer (Plus/Pro) EU accounts remains undocumented; the setup guide and picker name ChatGPT Business, Enterprise or Edu only.

New facts recorded but deliberately NOT acted on (out of scope per the proposal): OpenAI publishes egress IP ranges and an mTLS client certificate chain for identifying ChatGPT at the transport layer (we already authenticate the user by OAuth and scope tools per account; transport pinning adds nothing this deployment needs); OpenAI's optional profile-tool metadata (`_meta["openai/profile"]`) and per-tool `securitySchemes` are the published-plugin path, not required for a custom-connector OAuth server, and adding a profile tool would violate this change's "no new tool" scope.

Revisit trigger: ChatGPT changing the stable-callback rule (any re-advertised callback_id scheme), advertising CIMD against us becoming load-bearing (we would add `@better-auth/cimd`), OpenAI documenting or retracting consumer (Plus/Pro) or EU-availability facts, or the workspace FAQ's "no geo restrictions" answer changing — checked again before phase-4 listing claims mention ChatGPT.

## 020 — 2026-12-11 — decided — The origin of record moves to `webchores.com`; Cloudflare stays the edge; `bwa.pagepocket.app` serves through a written grace period and retires on criteria, not on a date

The product's production origin has been `bwa.pagepocket.app` since 2026-12-09 (decision-log 010) — a subdomain of the separate PagePocket zone. The project now owns **`webchores.com`** and its DNS zone is already on Cloudflare, so the origin of record moves to the apex `https://webchores.com`. Facts and decisions:

1. **One origin, new name, same contract.** Design 15 of `add-core-runner` (one origin serves `/api/*` + the SPA) is unchanged; only the name moves. `www.webchores.com` redirects to the apex via a Cloudflare rule; TLS stays Let's Encrypt on the origin (certbot + nginx, the rehearsed path) behind Cloudflare Full (strict). Alternative noted, not taken: a 15-year Cloudflare origin-CA certificate — revisit if certbot renewal friction appears.
2. **Cloudflare in the middle is confirmed, not new.** Decision-log 010 and `close-pilot-hosting-gaps` already put the orange-cloud proxy, the real-IP chain (CF real-IP header → nginx `snippets/cloudflare-realip.conf` → `X-Forwarded-For` → `TRUST_PROXY=127.0.0.1`) and the subprocessor listing in place for the old name; the new zone inherits exactly that plus one cache rule (bypass `/api/*`). No app change: HSTS/CSP keep shipping from Fastify.
3. **Migration is additive; the old name answers during grace.** nginx gains a `webchores.com` server block beside the old one (both → `127.0.0.1:3100`); `/etc/bwa/bwa.env` switches `BASE_URL`/`WEB_ORIGIN`; the old name keeps serving WITHOUT a redirect — a 301 would turn paired devices' POSTs into GETs and break every already-paired device at once. Paired devices carry `backendUrl` as a setting, so they keep syncing under the old name until they unpair + re-pair (which lands on the new origin of record).
4. **Known, documented consequence: connector re-link.** The MCP OAuth resource/issuer binding follows `BASE_URL` (decision-log 018), so connector grants issued under the old issuer must be re-added by their users after the switch; the setup guides say so, and the grace keeps the endpoints reachable until then.
5. **Repo side first, server side tracked in openspec.** The repo now names `webchores.com` everywhere it named the old origin (docs, deploy artifacts, `deploy/bwa.env.example`, the Caddyfile, extension build defaults in `wxt.config.ts` / `src/lib/config.ts` / `src/manifest.test.ts`); `seed-reviewer-account.ts` lists BOTH hosts in its production guard during grace. The server-side execution steps (Cloudflare zone, nginx, env, GitHub variables, retirement) live in `openspec/changes/move-to-webchores-domain`. Retirement criteria: a shipped extension build carries the new origin, pilot devices re-paired or confirmed inactive, connectors re-linked — only then does the old server block and DNS record go away.
6. **Store pipeline.** The GitHub repository variables `PROD_WEB_ORIGIN` / `BWA_DEFAULT_BACKEND_URL` switch to `https://webchores.com` before the next store package; the listing's privacy-policy URL is edited at submission time (`add-store-thin-build` shares the pipeline).

Revisit trigger: certbot renewal friction under the proxied zone (switch to a Cloudflare origin-CA cert); a pilot user objecting to Cloudflare (same trigger as decision-log 010); or the store review requiring the old origin to stay listed for the reviewed build — the grace period already covers that case.

## 021 — 2026-12-11 — decided — Production alerts go to a Telegram bot webhook; the §1.2 drill passed end to end (`close-pilot-hosting-gaps` 2.3 closed)

Facts and decisions:

1. **Channel: Telegram, not email.** `ALERTS_WEBHOOK_URL=https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=7251418485` (owner's private chat; bot `@siim_web_chores_alerts_bot`). Email alerts via `ALERTS_EMAIL` stay unused for now — they would need Postmark (§1.1) and add nothing over the phone push. The token lives in `/etc/bwa/bwa.env` (root, mode 600) only.
2. **Small adapter, committed (`856b2af`).** The webhook channel now detects a Telegram Bot API `sendMessage` URL and posts `{chat_id, text, disable_web_page_preview}` instead of the plain `{kind, message, details?, at}` JSON; the chat id rides in the URL query so the env var remains the single configuration. The never-throw contract is intact (missing `chat_id` = config error reported via onError, alert dropped), `deploy/alerts-webhook.mjs` mirrors it.
3. **`NODE_ENV=production` armed together with the channel** (as owner-tasks §8's note required): the boot-time alert-channel refusal is now ACTIVE — losing both `ALERTS_WEBHOOK_URL` and `ALERTS_EMAIL` refuses the boot instead of silently falling back to stderr. Deploy of `856b2af` + migration 0017 done the same day; the four deploy checks passed.
4. **Drill evidence (owner-tasks §1.2's done-when).** `scripts/alert-drill.ts --yes` fired a real `self-check-failed` through the production `WebhookAlerts` class; the owner confirmed the message arrived on their phone (Telegram, private chat), alongside the direct API test message. Boot line reads `alerts channel: webhook`.

## 022 — 2026-12-11 — decided — §6.2's Claude connector check passed end to end on production (route C verified from a real Claude account; `add-chat-connector` 5.3 closed)

The owner ran owner-tasks §6.2's full checklist against production (`https://webchores.com`, the origin of record) with a real Claude account, one day after deploying the connector (decision 018's build). Observed:

1. **The happy path worked as specified.** The connector was added via Claude's **Add custom connector** with `https://webchores.com/mcp`; OAuth sign-in + the consent page completed as designed (better-auth MCP plugin, DCR, decision 018). From a chat, "List my shared recordings and draft a workflow for the newest one" drove `list_shared_recordings` → `get_recording` → `get_drafting_guide` → `submit_draft`; the draft arrived in the paired extension as an **unapproved** version and was approved on the ordinary approval screen.
2. **The privacy promises held.** The retention sweep removed the shared recording (Claude no longer lists it); **Settings → Connected chat apps** listed Claude with a last-use time, and after **Revoke** the tool calls were refused; the workflow's History tab showed the "draft from your chat app" line.
3. **No anomalies against decision 018's facts.** Tool order, draft id semantics and the approval gate behaved as the spec says; nothing Claude-specific to amend.
4. **Clarified during the check (no code change):** "Draft in my chat" is **not** limited to freshly recorded jobs — any stored recording can be shared from its review screen (Recordings → Open → Draft with AI), and re-sharing the same workflow replaces the earlier share. The store build compiles the recorder/recordings UI out, so route C lives in the default build only (as reviewer-notes already assume).

Revisit trigger: Claude changes its connector UX or directory behaviour (re-verify per decision 018's triggers); a ChatGPT workspace check (§6.3) succeeding or failing differently reshapes route C's vendor claims before any marketing copy mentions ChatGPT.

## 023 — 2026-12-11 — decided — §1.10 restricted-site sign-off performed on the owner's instruction: all five entries confirmed against their live terms, one dead source URL fixed (Indeed), notes sharpened to quote the actual clauses

The owner delegated §1.10's check to the assistant; every entry was re-verified against its live source on 2026-12-11 and the list corrected where the claim or the source had drifted. The list is the one shipped in the build, so the corrections land with the next extension release (recurring re-check at every store release stays in owner-tasks §7).

1. **LinkedIn — confirmed, heading corrected.** The live User Agreement (effective 2025-11-03) prohibits in §8.2 "Don'ts" (items 2 and 13) scraping/copying the Services via software, crawlers, plugins or scripts, and bots or "other unauthorized automated methods" to access the Services. The old note said "§8.2 Restrictions" — no such heading; corrected to "Don'ts" with the clause quoted.
2. **Facebook — confirmed, source canonicalized.** `facebook.com/terms` redirects to `facebook.com/legal/terms`; the Terms of Service (effective 2025-01-01) §3.2 prohibits accessing/collecting data "using automated means (without our prior permission) … regardless of whether such automated access or collection is undertaken while logged-in" — the logged-in-or-not wording makes it unambiguous for our paired-extension shape.
3. **Instagram — confirmed via corroborated quotes.** The help-centre page (`help.instagram.com/581066165581870`) renders empty to plain fetches (scripting-only), so verification used quotes of the live Terms of Use §4.2 corroborated across Meta's own help-centre scraping article and the New York Attorney General's GBL §1102 report (ToU in its appendix): creating accounts or accessing/collecting information "in an automated way without our express permission" is prohibited, logged in or not. **Revisit trigger: new Instagram terms take effect 2027-01-20; the preview keeps the §4.2 prohibition unchanged.**
4. **Craigslist — confirmed, note strengthened.** The Terms of Use USE section prohibits copying/collecting content "via robots, spiders, scripts, scrapers, crawlers, or any automated or manual equivalent" — and, more broadly for our shape, prohibits ANY software interacting with CL except craigslist's own App and general-purpose web browsers, with liquidated damages (up to $3,000/day for content exploitation). The note now says both.
5. **Indeed — MATERIAL FINDING: the recorded source URL is dead.** `indeed.com/legal/eu-terms-of-service` returns 404 (as does `/legal/terms-of-service`); Indeed consolidated its terms at **`indeed.com/legal`** (country variants via query params; "Last Updated: 2026-09-29"). The live terms prohibit (D.21 Site Rules) "any automated system (bots, scrapers, spiders, AI or Agentic AI)" accessing or data-mining the Site without express written permission — and, directly on point for workflow automation, the Job Seeker terms prohibit "automation, scripting, or bots to automate the Indeed Apply process" outside Indeed's official vendors and tooling. Source moved; note now names both clauses. Indeed's "Permitted AI Connector" concept (approved third-party AI platforms only, prohibitions "remain in full effect") does not change the entry.

No entry was removed (all five defensible against their live text) and none added — additions remain the owner's call when a site they actually workflow on earns its place under the explicit-prohibition bar (design decision 3 of `harden-for-public-launch`).

## 024 — 2026-12-11 — decided — Workflows are built and edited through a guided AI session; the builder uses own key or hosted AI with one free hosted workflow; chat and copy-and-paste drafting retire after the builder's release check (amends 011)

The owner's direction for the final product: every workflow is created and edited through AI guidance on the live page, step by step, with no manual configuration. The design is the OpenSpec change `add-guided-builder`. What this decides:

1. **The guided builder replaces record-then-draft as the teaching path.**
   - **Step loop:** the AI proposes one step by page-outline id and the target is highlighted. Steps that only read or navigate run at once; anything that may send data runs only after the user approves. The product checks each step without a model call, then the user confirms. A done claim is accepted only when the goal checks pass, and a cold replay closes the session.
   - **Pointing:** the user can point at elements in pick mode, where a click selects and never reaches the page.
   - **Editing:** goes through the same conversation. Schedule, notifications, the late-run window and the name stay direct controls with no AI call.
   - **Recorder:** stays as the "show me" tool, for repair hand-over, and in the inspect view for hand-built pilot workflows.
2. **Builder routes: own API key (route B, unlimited, no account) or hosted AI (route A).** 011's routes C (chat connector) and D (copy and paste) are not offered for the builder. The owner judged drafting in a chat unusable for creation, and neither route can run a live step loop.
3. **Free plan: one hosted workflow.**
   - **The trial:** a paired account with a verified email builds its first workflow on hosted AI for free. The trial is used up when a workflow built on it is first approved. Abandoned sessions do not use it up, but every attempt draws on a per-account trial cost cap, and a global daily cap bounds all trials together.
   - **Repairs and edits:** hosted repairs of the trial workflow stay free within a monthly count, because a site change is not the user's doing. Hosted edits and further hosted builds need the `hostedAi` entitlement (Solo).
   - **Model:** the trial uses the same model as paid users, because a weak first workflow loses the user.
   - **Before launch:** while `BILLING_ENFORCED=false`, hosted AI is allowed as if entitled and the trial is only recorded.
4. **This amends 011's pricing model.** Free still covers everything local and unlimited runs. "Drafting and repair with the user's own AI" now means the own API key only. The 011 guards are unchanged: the free plan ships at launch, and the free-to-paid threshold check still applies.
5. **Routes C and D retire only after the builder passes its release check** (`add-guided-builder` task 7.1: at least as many working workflows as record-then-draft on the pilot's workflows, and no step run against the user's approval). Until then they keep working.
   - **Removed then:** route D, the connector's four drafting tools, and recording sharing (`shared_recordings` dropped after a 7-day notice).
   - **Kept:** the connector's OAuth server, consent and revocation code, behind `CONNECTOR_ENABLED=false`, for later read-only uses such as run results or statuses in chat. Connected apps are revoked with an email notice, because a connector with no tools would only confuse users.
6. **Token cost is measured, not guessed.** Every builder call records tokens and cost per step and per session. The owner decides after testing whether step-by-step use costs too much. The cap values are recorded as assumed in 025.
7. **Sequencing.** The build starts after the phase 2 pilot, so its findings shape the step loop.

Why: building on the live page lets the AI ask while the page is in front of both sides and checks every step before the next. That removes the main weakness of drafting from a recording after the fact. Runs still use no AI, so the product's difference from per-run AI assistants stays.

Revisit trigger:
- the token tests (task 6.2) show per-workflow cost the price cannot carry
- the builder fails its release check on the pilot's workflows
- the trial's free-to-paid share is far below 011's threshold
- a chat vendor offers a sanctioned way to drive a live browser session, which would reopen route C for building

## 025 — 2026-12-11 — assumed — Free-trial cost caps: 1 USD per account, 25 USD per day across all trials, 3 free repairs a month for the trial workflow

Starting values for decision 024's trial, set before measurement and confirmed or replaced by `add-guided-builder` task 6.2 (the owner's token tests).

- `AI_TRIAL_CAP_USD=1.00`: per-account trial cost cap across all attempts.
- `AI_TRIAL_DAILY_GLOBAL_USD=25`: total trial spend per UTC day across all accounts. When it is reached, trial requests answer `429 trial-capacity` and the panel offers the own-key route.
- `AI_TRIAL_REPAIRS_PER_MONTH=3`: hosted repairs of the trial workflow per calendar month without the entitlement.

The arithmetic, on route A's pinned model (decision 017: `google/gemini-3.5-flash`, 0.50 USD per million input tokens, 3.00 USD per million output tokens):

- **One builder step:** about 10–20k input tokens (page outline capped at about 24k characters, plus the conversation so far) and about 300 output tokens, so roughly 0.01 USD.
- **One finished workflow:** about 10 steps, plus rejections and one failed cold replay, so 15–25 calls and roughly 0.15–0.25 USD.
- **What the caps allow:**
  - 1 USD covers about 4–6 full attempts, enough for a user who struggles to still finish.
  - 25 USD a day is about 100+ trials a day, far above launch traffic. Its worst case is 750 USD a month.
  - A repair touches one step and costs about 0.02 USD, so 3 a month covers a site that changes often.

These are estimates that may be 2–3× off, because outline size varies by site. All three are env values, retuned from `ai_usage` data without a release.

Revisit trigger: task 6.2's measurements; the global cap binding on a normal day; trial costs per approved workflow above 0.50 USD at the median.

## 026 — 2026-12-14 — decided — Production pins DeepSeek Flash (OpenRouter's `~deepseek/deepseek-flash-latest`) at 0.026/0.26 USD per million tokens (amends 016/017's model and price pins; caps unchanged)

The owner switched the hosted-AI model pin and supplied current pricing on going live (2026-12-14). Verified against OpenRouter's public model metadata at pin time: the id is one of OpenRouter's **latest aliases** (`~` prefix — always redirects to the newest member of the family; `~deepseek/deepseek-flash-latest` resolved to `deepseek/deepseek-v4.1-flash-1017`, 1M context). The tilde is part of the id — the tilde-free spelling does not exist and would fail every call. Prices from the same metadata, confirmed by the owner: `AI_INPUT_USD_PER_MTOK=0.026`, `AI_OUTPUT_USD_PER_MTOK=0.26`.

Pinned production env (in `/etc/bwa/bwa.env`, installed via `deploy/enable-hosted-ai.sh`; the key lives only there, never in the repo):

- `AI_VENDOR=openrouter` (decision 017: EU in-region endpoint, ZDR pinned per request), `AI_MODEL=~deepseek/deepseek-flash-latest`.
- `AI_INPUT_USD_PER_MTOK=0.026`, `AI_OUTPUT_USD_PER_MTOK=0.26` — the ledger stores per-row prices, so a later price or alias move never rewrites history.
- `AI_MONTHLY_CAP_USD=5`, `AI_WORKFLOW_DAILY_ATTEMPTS=10` — unchanged from 016/017.
- Trial caps unset: 025's defaults apply (1 USD / 25 USD-day / 3 repairs).

At the new prices 025's arithmetic shifts ~20×: one builder step ≈ 0.0005 USD, one finished workflow ≈ 0.01 USD, so the 1 USD trial cap covers ~100 finished attempts. The caps stay as pinned until 6.2's token tests measure real usage — generosity is bounded by the global 25 USD/day, not the per-account cap.

Two accepted risks, recorded:

1. **The alias moves without a config change.** `latest` can jump to a newer, pricier or differently-licensed model with no deploy. The per-row ledger keeps exact costs so the shift is visible in `ai_usage`; a deliberate pin change is a decision-log line (this entry's own rule).
2. **EU endpoint eligibility is proven by the first real call, not at pin time.** Decision 017's rule stands: a model not on OpenRouter's EU in-region list fails closed (the request errors rather than leaving the region). The adapter pins `eu.openrouter.ai` + `provider.zdr: true`; the first production drafting turn is the eligibility proof — a region failure means this alias's underlying provider is not EU-listed and the pin must move to one that is.

Revisit trigger: the first hosted turn failing with a region/eligibility error; a ledger cost jump after a silent alias move; 6.2's measurements.

## 027 — 2026-12-14 — decided — Guided-builder turns are not attempts: a per-session turn cap replaces the 3/10 attempt limits for step turns; a failed expected-result check can be overridden by the user (amends 016's daily attempt cap for purposes build-step/edit, and add-guided-builder decision 3)

The owner's first real guided build (2026-12-14) showed the loop too rigid to finish a workflow: every AI turn counted as an attempt (3 per session on the device, 10 per workflow per day on device and server), so a session stopped after about three steps; and a step whose model-declared expectation had no automatic check (or a wrongly guessed one) could only be rejected, never kept. The add-guided-builder design (decision 7) meant the 3/10 limits for fixing a failed cold replay, not for step turns.

Decided by the owner:

1. **Step turns are bounded by a per-session turn cap, not by the attempt limits.** Device: `BUILDER_SESSION_MAX_TURNS = 60`; only a failed cold replay's feedback turn is an attempt (checked against and recorded in the 3-per-session / 10-per-day budget). Server: purposes `build-step` and `edit` are capped per session id (`AI_GUIDED_SESSION_MAX_TURNS`, default 60; 429 `ai-cap` scope `session`) and neither count toward nor are refused by `AI_WORKFLOW_DAILY_ATTEMPTS`. A loose backstop — `AI_GUIDED_WORKFLOW_DAILY_TURNS`, default 200 guided turns per workflow per rolling day (scope `workflow`) — stops a modified client from minting a fresh session id per call. Money stays bounded by the monthly and trial cost caps (one step ≈ 0.0005 USD at 026's prices).
2. **The user may keep a step whose only failed check is the expected result** ("It worked — keep this step anyway"); the model is told its expectation was wrong. A target not matched uniquely, or an open effect question, still blocks (a replay could not repeat the step). A step with no automatic check is no longer a failure: the user's confirmation is the check.

Fixed alongside (bugs, not decisions): the model's `expect.urlIncludes` was never evaluated (now checked by the background against the tab's address), and a click that loads a new page no longer reports "the page did not answer" — the background waits for the new page and checks the expectation there; a step that acted but missed its expectation reaches the confirm pane instead of being re-proposed as if nothing happened.

Revisit trigger: 6.2's token measurements; a session hitting 60 turns in normal use; abuse visible in `ai_usage` under the guided purposes.

## 028 — 2026-12-15 — assumed — A saved run stays in one tab: a tab the page opens after a run's click opens in the run's own tab; the replay check does not judge the page a click led to

A guided session follows a click into a new tab, but a saved run drives exactly one tab, and Chrome's popup blocker stops `window.open` when nobody is at the computer. So a workflow such as "credits page → View invoice (new tab) → download" could be built but not repeated.

1. **For 15 seconds after a run's own click, `window.open` and script-clicked new-tab links navigate the run's tab** (`content/openInTab.ts`, MAIN world, top frame, approved sites only). Outside that window the page's behaviour is untouched, the user's own browsing included.
2. **A guided workflow opens the page the session began on as its first step, and each open/click step expects the next step's target.** The recorder's "clicked element still present" is false once a click leads to another page.
3. **The cold replay marks the `page` check `skipped` after a click when the address differs**, because the run log keeps no addresses; the click's own expected result vouches for the page. Runs with no click before the step are judged as before.

Known limit: a page that needs both its own tab and the opened one at the same time cannot be repeated.

Revisit trigger: a real site whose opened page depends on `window.opener` or on the first tab staying open.

## 029 — 2026-12-15 — decided — "Did this step change anything on the site?" is asked only for requests that could change something

The observer counted every request within 1.2 s of a step, so almost every step on a modern site raised the question, data loading included. Decided by the owner: GET, HEAD and OPTIONS requests and GET forms no longer count as "sent data", and neither do requests to a short list of analytics and error-reporting hosts (`recorder/dataSent.ts`). Every other request, unclear ones included, still raises the question. This applies to guided sessions and the recorder alike, and is what "send data" means in their specs.

Accepted risk: a site that changes something through a plain GET is not caught by the question. The approval before non-navigation clicks, the money-wording block and the read-only rule of version 1 are unchanged.

Revisit trigger: a step found to have changed something without the question; sites that load data through POST (GraphQL) still asking too often.

## 030 — 2026-12-15 — assumed — A failed test run waits for the user; a fix goes back to the failing step and replaces it; a run repeats a click the page ignored

The owner's first complete build (2026-12-15) failed its test run, and the repair could not succeed: the AI could only add steps after the broken one, and its tab was gone.

1. **A failed test run holds the session (`replay-failed`) and shows what failed.** "Test again" repeats the same draft without an AI turn; "Let the AI fix it" is the attempt that 016/027 limit. Before, the AI started by itself. The report still returns to the model, when the user chooses the fix.
2. **A fix goes back.** The start page opens in a new tab, the steps before the failing one run again, and the failing step and everything after it leave the session and are redone.
3. **A session whose tab no longer answers continues** in the tab in front when it may read it, else in a new tab on the start page, and the model gets that page.
4. **A run repeats a click that had no effect at all** (`content/deadClick.ts`): buttons often show before the page reacts to them. Any sign of life — a handled event, a page change, a request, a new tab, leaving the page — ends it. Links and form fields are clicked once.

Fixed alongside (a bug, not a decision): a new run took up the tab an earlier run of the same workflow had left open and went on there without loading the page.

Revisit trigger: a site where a repeated click did something twice; users who always press the same one of the two buttons.

Follows from that bug fix: two runs waiting for one sign-in now each keep their own tab. One sign-in still resumes both: a resumed run whose tab shows the sign-in page loads its own page again.

## 031 — 2026-12-15 — assumed — A guided step keeps only the locators that meant exactly one element when it was confirmed

The engine refuses a step whose first answering locator matches several elements (harden-run-correctness decision 2, unchanged), while the builder accepted a step when ANY candidate was unique. A page with a "View Invoice" button in every row therefore built a workflow that could never run, and the AI's fix rebuilt the same one. Now building and running both act only through the candidates that matched exactly one element; among look-alikes the screen position is left out too.

Consequence: in a list, the remaining locator is often the element's place in the page ("the button in the first row"), so the step follows the POSITION, not the item. That is right for "the first invoice" and wrong for "the invoice of March"; the latter needs a `within` scope, which guided steps do not write yet.

Revisit trigger: a guided workflow that must find one particular row by its text.

## 032 — 2026-12-15 — assumed — A download step recognises its file by the page that started it, not only by the file's address

The watcher accepted only files from the same origin as the page or link, so a file served from another address (a file host, a payment provider) reached the disk while the step reported that nothing came. Now a download belongs to the step when it comes from the target's origin or when Chrome names the target's page as its referrer. One started by a different page, or by an extension, never belongs. A plain link to a file at another address is clicked and watched, because the page may only fetch from its own origin.

Consequence: a page can hide that it started a download. The first such download while the step waits is taken to be the step's file. A file the user starts in those same seconds from a page that also hides itself (or from the address bar) could be mistaken for it. The alternative, refusing it, would make every such site fail.

A file that neither the workflow nor the link names keeps the site's own name (numbered when the name is taken) instead of `file-<time>.bin`.

Revisit trigger: a run that reports a file the user downloaded by hand.

## 033 — 2026-12-15 — decided (owner) — A workflow without inputs needs no trial runs

The readiness check asked for two trials "with other input values" also when a workflow has none, so the owner did not know what to do. Such a trial only repeats the self-test. The criterion now passes by itself for a workflow without inputs; a result the user rejected still fails it. The readiness view also shows a started trial or self-test as under way, and names approval as the next step once everything passed.

Also changed: "Results defined" failed for every download the AI builder made (its steps carry no `expect`), with no way to fix it in the panel. A download already fails when no file arrives, so it now counts as defined.

Found on the way: no screen let the user choose a schedule. Solved by decision 034.

## 034 — 2026-12-15 — assumed — When a workflow runs by itself is a setting, chosen on its row

The owner asked how to make an approved workflow automatic; nothing in the panel could. The workflow's row now has "Schedule": only on demand, or every day, week or month at a time in the computer's timezone. It needs an approved version, and for taught workflows passed readiness checks; turning it off is always allowed.

Choosing a schedule edits the stored `trigger` in place instead of making a new version. The steps, sites and permissions the user approved do not change, so evidence, approval and autonomy level stay. This is an exception to "any content change bumps the version", which still holds for workflow files and for every other change. All stored versions get the same trigger, so restoring or approving another version does not change when the workflow runs. A restored older version therefore no longer brings back its old time, once the user has picked one.

Days 29 to 31 are not offered: cron skips the months that lack them.

Autonomy level 0 is shown in the panel as "On trial" instead of "Draft", because the owner read "Draft" as "not yet automatic". The web app still says "Draft" until its next change.

Revisit trigger: a user who needs several times a day, weekdays only or the last day of the month.

## 035 — 2026-12-15 — decided (owner asked for pages; the layout is assumed) — The side panel has three tabs and a page per workflow

Everything was on one long page: up to eleven sections, and nine buttons on every workflow. The owner asked for pages that hide what is less important but keep it one click away, for people who are not technical.

1. **Three tabs at the bottom.** Workflows: what waits for the user first, then a card per workflow. Activity: the runs, and "Stop everything". Settings: account, workflow files, recordings, the guide.
2. **A card says one thing and offers one action:** how the workflow is doing, and "Run now", or "Review" until a version is approved. A click on it opens the workflow's own page with everything else; deletion is last there.
3. **What needs the user is never hidden.** Sign-in requests, questions, notices and the stopped state are on the first page, and the Workflows tab shows their number on every page. A failed sync marks the way to Account.
4. **Tasks (building, approving, checks) take the whole panel, without tabs,** and return to the page they began on.

Plain words replace internal ones on these pages: "Stop everything" and "Resume" (was "Engage hold", "Release"), "Checks" (was "Readiness"), "Versions" (was "History"). The "active / scheduled / approved" chips on cards are gone; the state is said in words. "Review" is offered only for a version newer than the one in use; older unapproved ones are under Versions.

Revisit trigger: users who do not find a setting; a user with so many workflows that the cards need search or grouping.

## 036 — 2026-12-15 — decided (owner asked for it; the details are assumed) — A workflow remembers values and collects rows on the device; the whole file is written again, in Downloads only

The owner asked for two things: reading page 7 today and page 8 tomorrow, and building up one list of data over several days. Change `add-workflow-memory`.

1. **Memory is declared on the input**, not done by steps. `remember: { add: 1 }` or `remember: { from: "lastId" }` sits next to the input's default, so every `{{page}}` surface works unchanged and "only after a successful run" is visible in the document. A `remember` step and a `recall` step were rejected: a draft could put them in the wrong order.
2. **Memory changes only together with the `succeeded` record**, in one storage write, like the Watch seen-items. A failed run, a trial, a replay and a self-test change nothing, so a failed page is read again.
3. **The whole file is written again after each successful run.** Chrome lets the extension replace a downloaded file but not add to it, and the extension never reads files back. The device's copy of the rows is the truth, so the file can always be rebuilt; the price is that changes the user makes in the growing file are lost. The approval screen and the panel say so. The file is written before the run is recorded as `succeeded`, so a file that cannot be saved is a failed run and memory stays as it was.
4. **Downloads only.** The file goes in the Downloads folder or a subfolder of it. A folder outside Downloads needs a folder picker and a different permission; it is a later change.
5. **One unfinished run per workflow with memory.** Without it, a run waiting for a sign-in and the next day's run would read the same page.
6. **A workflow with a remembered input catches up once** (`latest`) and has no idempotency key: every missed run would read the same page, and the value tells one run from the next.
7. **Limits:** 10,000 rows and 2 MB per collection, never cutting a row. Rows stay on the device: not in the backup, the export, the run history, the logs or any email.
8. **The variable a `collect` step reads from is left out of the history record and the outbox too** (found by the end-to-end run: an `extract` variable holds the text of its first row, so it was a row in the history). Every other variable stays as before. A workflow that needs such a value in a later step keeps it for that run; only the saved record drops it.

Revisit trigger: a user who needs a file outside Downloads or XLSX; a user who edits the growing file on purpose; a collection that reaches its limit in normal use (then consider `unlimitedStorage` or IndexedDB); a site where the page number grows for ever without rows (an automatic stop).

## 037 — 2026-12-15 — decided (owner asked for it; the details are assumed) — "For each item" of a list, and going back to it

**Context:** The guided builder could open one item of a list and follow it into a new tab, but not return to the list or repeat the work for the other items. Built directly on the owner's request, without an OpenSpec change.

**Decision:**

1. **The user shows one item, the workflow does all.** The AI marks the click that opens an item (or a download in a row) with `"each": true`. The extension, not the AI, finds the other items, from what they share in the page's structure, name or test attribute. The card shows how many there are and the first names.
2. **The saved form is a loop over the list:** `loop.each` holds the list's locator and the step that opens an item aims at `nth={{<loop id>_item}}|<list locator>`. Items are addressed by position and counted again every time the run is back on the list.
3. **Going back loads the list's address again**, in the session and in a run. In the session the item's tab is closed first; a run uses one tab for everything (decision 028). It is not asked about, because the page was already part of the session. A list that is not there after loading its address (a lost search or filter) is found out in the session and does not become a step.
4. **At most 100 items in a run**, and 3 in a test run or trial. A longer list is cut with a warning in the run log.
5. **Nothing gets lost between items:** a file with a name that exists is saved next to it instead of replacing it, and values read for each item become the rows of one CSV file.
6. **One money-moving item blocks the repeat for the whole list.**
7. **A finished loop goes on behind its body.** Before, a body standing right after its loop ran once more.
8. **After a click, the run waits for the next page to answer** when it asks for the tab's address. A fast page change used to fail the run with "Receiving end does not exist".

**Limits:** one page of a list, no paging; no repeat inside a repeat; a list that changes during a run can shift the positions.

Revisit trigger: a user whose list has several pages; a list whose filter is not in its address; a list that reorders while a run works through it.

## 038 — 2026-12-15 — decided (owner asked for it; the details are assumed) — The user leads the guided builder one instruction at a time and ends the session (amends 024 and 037)

**Context:** The guided builder asked for the whole job up front and the AI planned every step towards it. People rarely describe a whole flow in advance but always know the next thing to do. The design is the OpenSpec change `add-user-led-builder-steps`.

**Decision:**

1. **The user leads (amends 024).** The start screen asks what should happen first. The AI carries out that one instruction, the user confirms each step as before, and the panel then waits and asks "What next?". While it waits, no AI request is sent.
2. **One instruction may take several steps.** The AI marks a step as the instruction's last with `"last": true`; confirming it sends nothing. `"done": true` now means "this instruction is finished", not "the goal is reached".
3. **The user ends the session (amends 024).** "That's everything" runs the goal checks on the device, without an AI call, and explains a refusal to the user. The AI can no longer claim the work is done.
4. **"Let AI suggest"** asks for one step towards the overall goal and then waits again. The goal is optional and only a hint.
5. **The user chooses the repeat (amends 037).** A confirmed click or download that is one of several similar items offers "Only this one" or "All N items" on the confirm card. The AI's `"each": true` only preselects. "Done with this item" ends an open repeat without an AI call.
6. **An instruction can be dropped;** confirmed steps stay. A page moved by hand while waiting is pointed out before the next instruction is sent.
7. **The standing questions are asked once,** at the end, before the test run, with nothing preselected for a new workflow.

**Unchanged:** turn caps and ledger (027), the schema, runs and the backend.

Revisit trigger: the token test (`add-guided-builder` 6.2) shows the extra turns of a wrong or missing `last` cost too much; users mostly type one long first instruction and never use "What next?".

## 039 — 2026-12-16 — decided (owner approved) — A left click on the extension icon opens the side panel

**Context:** The icon had no popup and no click behaviour, so a left click did nothing. The panel could only be opened from the icon's right-click menu or Chrome's side panel menu.

**Decision:**

1. **A click on the icon opens the side panel, and a second click closes it.** Chrome does this itself (`openPanelOnActionClick`), set on every worker start.
2. **No popup.** The side panel is the only interface, and a popup would take over the click.
3. **No new permission.** The click gives no access to the open site; approval works as before.
4. **The idle tooltip is "Open WebChores"**, so it says what the click does. Run, sign-in and recording tooltips are unchanged.

Revisit trigger: the icon needs a second action, or a part of the interface moves out of the side panel.

## 040 — 2026-12-16 — decided (owner asked for it; the details are assumed) — Conditions, rows, result pages and continuing long jobs (amends 036 and 037)

**Context:** A real session (filtered job ads, keep those whose "Töö tüüp" contains "osaline", save their addresses to a CSV, on all 41 result pages) could not be finished, and the builder claimed a file was saved when none was. The design is the OpenSpec change `add-builder-conditions-and-paging`.

**Decision:**

1. **A condition is `extract` plus `branch`, compared by the extension, never by the AI** (`beside=<caption>` finds a value by its caption; `extract.optional`; `branch.ignoreCase`). Conditions exist inside a repeat only.
2. **A row is an explicit step** and may hold the page's address (`{{page_url}}`, valid in `collect.values` only).
3. **Result pages belong to the repeat (amends 037, "one page of a list").** `loop.pages` goes to the next page by a next link or a pager number, at most 2 to 100 pages; the head's `rel="next"` is never used. The way back is `{{<loop id>_page_url}}`, not the list's fixed address. A repeat clears the body's variables at each item.
4. **The user picks the file for rows (amends 036, "Downloads only").** Rows are appended to a file the user created or chose with Chrome's file dialog, never rewritten as a whole. When the file cannot be written the run still succeeds and the rows wait on the device; one click writes them. Downloads stays possible. Whether Chrome keeps access across restarts is measured first (task 1.1).
5. **Failing items (amends 037).** One item that keeps failing is set aside and tried once more at the end; five in a row, or over 10 % once 50 were tried, stop the run with its progress kept. A run with left-out items is `succeeded` with a warning, not a new state.
6. **Long jobs continue.** Progress (finished items by identity, rows, left-out items) is saved together with each finished item. After a Chrome restart or lost tab the same run continues by itself for up to 7 days; a failed or stopped job can be continued, started over, or its rows saved by hand; the next scheduled run takes over unfinished progress. Finished items are recognised by their link, not their position.
7. **No false success.** A download step counts only when a file really started downloading; an instruction that added no step says so.

**Measured (task 1.1, 2026-12-16, Chrome for Testing 158 on Linux, a small test extension, real side panel and file dialog).** The handle was kept in IndexedDB and used from the offscreen document.

| Case | Result |
| --- | --- |
| (a) At once, new and existing file | Writes. Chrome showed no permission prompt of its own |
| (b) Side panel closed, 3 s and 90 s | Writes |
| (c) Service worker stopped, offscreen document still open | Writes |
| No page of the extension open at all (panel and offscreen document closed) | Access is lost at once (after 1 s), also without a restart |
| (d) After a Chrome restart | Access is lost: `queryPermission` says `prompt`, reading fails with `NotAllowedError`; the stored handle stays usable |
| Getting access back | One click in the panel (`requestPermission`), again without a Chrome prompt. Without a click it is refused, in the panel and offscreen |
| (e) "Allow on every visit" | Never offered, so access cannot be made to last over a restart |

**What follows:** (b) and (c) pass, so design decision 7 stands with one rule added: the offscreen document is opened when a file is chosen or access is given back, before the panel can close, and is never closed while a workflow has a chosen file. After each Chrome restart the rows of a scheduled run wait for one click, so Downloads is recommended for scheduled workflows. Not measured: Windows, macOS, and Chrome's stable build.

Revisit trigger: Chrome withdraws access to the chosen file at every restart (then recommend Downloads for scheduled workflows); a site that shows every item under one link; users who want to go on past a failing page of results.

## 041 — 2026-12-16 — decided (owner asked for it; the details are assumed) — A step starts with pointing: the user finds and corrects the group, and common steps need no AI (amends 037 and 038)

**Context:** A real session on 2026-12-16 used 43 AI turns and still checked "Töö aeg" instead of "Töö tüüp". Most misunderstandings are about which element is meant, and the group ("all 30 ads") was only learned after the step had run. The design is the OpenSpec change `add-point-first-building`.

**Decision:**

1. **The group is found and corrected while pointing (amends 037, "the user chooses the repeat").** Clicking an element outlines it and every similar one, with their number. "Only this one" or "All N similar" is chosen before anything runs. Clicking a missed element adds it, clicking a wrong one removes it, and the extension finds a rule that fits all clicks, or says that none does. The rule is saved, not the elements.
2. **The repeat is chosen while pointing (amends 038, point 5).** The confirm card states the chosen group and no longer asks again. The AI's `"each"` cannot change it.
3. **Steps without AI (amends 038).** For the element pointed at, the panel offers what fits (open, download, read, go on only if it contains a text) and builds the step on the device. Approval, effect question, money block and checks are the same as for an AI step. These steps do not count against the session's AI turns. A description in words always goes to the AI.
4. **Words are compared with captions.** When the words name a caption and the element belongs to another, the panel asks which is meant, without an AI request.
5. **Reading inside a row.** A target can be found inside the current item of a repeat (`target.item`), so a missing price in one row cannot move later prices up.
6. **Trying, removing, loose ends.** An open repeat's steps can be tried on other items (3, up to 10) without storing anything; any step can be removed; loose ends are named at "That's everything".

**Unchanged:** the schema's step vocabulary, no AI at run time, caps and ledger (027), the backend (it only validates the one new field).

Revisit trigger: the soak test (task 8.3) shows people still need the AI for most steps, or a rule that fits today's page often takes in new items tomorrow.

## 042 — 2026-12-16 — decided (details assumed while building `add-point-first-building`; owner to confirm) — How decision 041's trial, rows and loose ends work

**Context:** Building groups 6 and 7 of the change forced choices that the design left open. They are recorded here so they can be reversed; none changes the schema's step vocabulary.

**Decision:**

1. **Reading in rows is the user's choice, not a guess.** When a picked value has look-alikes (the price of every product), the panel offers "Read it in each of N rows" next to "Read the value". Only then does the session start a repeat over the rows, stay on the page and write `target.item`. Further fields are looked for inside the repeat's own rows; a field outside them, or one that two elements fit in its row, is refused with a plain reason. A locator that finds the field in one row only (a product's own title) is never used.
2. **A repeat on its own page ends without loading the page.** "Done with this item" adds a `wait_for` that the list is still there; the finished workflow ends each item with it. Reads in such a repeat are optional, so a row without the field gets an empty value; a field missing in every row is still a changed page.
3. **Trying runs on the page the session already has (amends the design's decision 7).** The design said to build a temporary document and run it through the test-run code. That code runs stored versions, so it would have needed a new run path. Trying instead runs the repeat's own steps on items 2 and on, one at a time, through the session's own step runner, and leaves the first item's page open again afterwards. It never downloads, saves rows or adds a step, and sends no request. Only numbers go to the AI with the next instruction; what was read stays in the session's record on the device (not in `chrome.storage.session`, as the design said: the session record already holds device-only values such as the last step's read value, and is deleted with the session).
4. **A row can be added without the AI.** The panel's "Save a row for each item" makes the row from the address and the values read, because "save the address" had no way to be taught by pointing only. It goes through the existing row card.
5. **Loose ends are one notice, not a refusal.** "That's everything" names values read outside a repeat that nothing saves or uses, a repeat that is open, and a repeat not tried on another item (a repeat that only downloads cannot be tried and is not named). "Go back" hides the notice; "Continue anyway" goes on. Removing a step renumbers the log's ids so a later step never takes an id that is in use.
6. **The caption finder no longer pairs a heading with a list of fields below it.** A heading followed by a short `dl`, `ul`, `table` or `form` took the whole list as its value, so "Töö tüüp" had no value of its own. Found by the end-to-end test in real Chrome.

**Unchanged:** decision 041 otherwise; what the AI is sent.

Revisit trigger: trying on the live page confuses people who then continue on the first item (reopening it fails on some sites); people want the final test run to do the trial, in which case the temporary-document design returns.

## 043 — 2026-12-16 — decided (owner asked for it; the details are assumed) — Every step starts with pointing, and the AI makes one step at a time (amends 038 and 041)

**Context:** The owner's cvkeskus.ee workflow of 2026-12-16 could not be finished. The AI ended the repeat before anything was done on the opened ad, removing "Back to the list" did not open the ad again, a row used values of an earlier repeat, and an ended repeat could not be tried although the panel asked for it. Pointing existed, but was optional and missing from the first step. The design is the OpenSpec change `add-pointing-led-steps`.

**Decision:**

1. **Pointing is the only way to begin a step (amends 041, where it was a choice).** Starting a session asks for a name and an AI route and points at once. After each confirmed step it points again by itself. The user can pause it.
2. **One description, one element, one step (amends 038, "one instruction may take several steps").** An answer about another element is refused. After two unusable answers the instruction ends and the user chooses again.
3. **The AI does not steer.** Going back, saving rows, result pages and ending a repeat are the user's buttons only.
4. **Nothing is sent before the first description.** A workflow made with the buttons alone needs no AI request. The preview of the first request moves to that moment.
5. **The step list shows the workflow as it will run:** numbered steps, the steps for each item in one block, one remove button each.
6. **Repeats have no dead ends.** An ended repeat can be tried and opened again; a repeat in which nothing was done cannot be ended; a row uses only values read in its own repeat; a condition the shown item does not meet is a warning.
7. **The test run allows for its own limits.** It does three items per page. Steps after a condition none of them meets are reported as skipped, not failed.

**Removed, and why:** the first instruction, the free text without an element and "Let AI suggest" (they let the AI choose the element, the main cause of wrong steps); the AI's repair of a failed test run and its attempt limit (showing the failing step again is certain and costs nothing); choosing a larger area with the mouse wheel (it would block scrolling now that pointing is always on; buttons replace it).

**Unchanged:** the workflow schema, the interpreter, the backend, approval of steps that may send data, the AI turn cap and the ledger (027).

Revisit trigger: things that cannot be pointed at (hover menus) stop real jobs; long form-like jobs take too many clicks.

## 044 — 2026-12-16 — decided (owner asked for the fix) — The startup heartbeat waits for the schedule rebuild

Browser start, extension update and service-worker revival wipe Chrome's alarms. The worker started the schedule rebuild and the heartbeat at the same time, so the heartbeat often looked before the alarms were back and reported healthy schedules as missing, which sent a `missing-schedule-alarm` alert for each. Now `runWorkerRecovery` calls `onSchedulesRebuilt` once the rebuild has settled, and the heartbeat starts from there. A schedule the rebuild could not re-arm is still reported. This amends the "loud on every beat before the heal" note in `heartbeat.ts` for the startup path only: alarms lost and restored in the same start are no longer reported.

## 045 — 2026-12-16 — decided (owner asked for it; the details are assumed) — Conditions with two paths, several tabs, and rows added to a Google file (amends 028, 036, 040 and the read-only rule of version 1)

**Context:** The owner's jobs need decisions and more than one place: compare a value, do one thing or another, collect data, put it into a Google file and go on in another tab. The design is the OpenSpec change `add-condition-paths-tabs-and-google-files`.

**Decision:**

1. **Conditions (amends 040, "conditions inside a repeat only").** A condition has up to ten comparisons joined by "all" or "any", compares numbers as numbers (`as: 'number'`, with the page's decimal sign), and may have two paths ("If yes", "Otherwise") that go on together. Conditions also work outside a repeat. No branch with paths inside a path, no mixing of "all" and "any".
2. **Tabs (amends 028, "one tab per run").** A `tab` step opens, names and switches between at most five tabs; `main` is the first. Each tab stays as it was left. Every tab opens in the automation window, which is never brought to the front. A clicked new-tab link still opens in the same tab (028 stays for the active tab).
3. **Google files (amends 036, "Downloads only", and 040.4, and the read-only rule).** `collect` may add rows to a Google Sheet, or lines to a Google Doc, that the user picked or had created. This is the **first exception to "read-only"** and it is narrow: rows are only added at the end, nothing in the file is changed or removed, a repeated attempt adds nothing twice, and the rows are sent once the run has succeeded. Every step on a website stays read-only; `permissions.writes` stays `false`.
4. **No Google token or row reaches our server.** Access is `chrome.identity.getAuthToken` with the scope `drive.file` only (optional permission `identity`); the file is picked on our page `/google-file`; the file's id stays on the device and never in the workflow document. One module may use Google's write addresses and a test enforces it.
5. **Release in three parts:** conditions, tabs, Google. The Google part waits for Google's verification and the claims audit; the store thin build ships without it.

**Details settled while building (assumed; owner to confirm):** (a) A path that leaves the page of its condition ends with a `navigate` back, and one that ends in another tab with a `tab` step back to the condition's tab; inside a repeat that opens each item only a moved page counts, never an address. (b) "Find one that goes this way" looks through at most ten items without saving anything, keeps the first fitting item open, and otherwise returns to the item shown and names the path as untested. (c) A `tab` step can be removed alone only when it is the last step. (d) The choice of a Google file is made on the workflow's page after the draft exists (the row card in the builder only chooses Sheet, Doc or file in Downloads), because step ids are fixed only then. (e) "Disconnect Google" revokes the token at Google and drops Chrome's cached copy and the codes still waiting for the file page; the chosen files (ids, no access) and the waiting rows stay. (f) The e2e build stands a fake Google server into the service worker (`__bwa_test.installFakeGoogle`); no other build can.

**Why:** Pasting into an open Sheet needs trusted key presses (`debugger` permission, ruled out) and cannot be checked; Google's interface adds rows atomically, checks the header and works with the file closed.

**Spikes still open (results are recorded below when done):** 1.1 a file picked on our page is usable by the extension's own client (if not, design decision 11 is revised before group 7); 1.2 two tabs in a background window stay responsive after 30 switches.

Revisit trigger: the picked file cannot be used by the extension's client; Google's verification is refused; background tabs stop drawing; people need nesting of conditions or dates.

## 046 — 2026-12-17 — decided (owner asked for it; the details are assumed) — Every step on the page is made by the AI, which also judges whether it moves money; open steps can be cancelled and confirmed steps changed (amends 037.6, 041.3, 043.3 and 043.4)

**Context:** The money check was a word list that looked at every name and at nearby text. One job ad called "Payment specialist" blocked a whole list of ads, and "Payment due" beside a "Download PDF" button blocked the download. The ready-made actions made steps that nothing judged, and an open step could not be given up while the AI was working. A wrong step in the middle could only be removed together with everything after it. The design is the OpenSpec change `add-ai-judged-steps`.

**Decision:**

1. **The AI judges, and a short fixed list stays (replaces the word list as the block).** Every click or download the AI proposes says whether it could pay, order, transfer or subscribe, with a reason. A step judged to move money ends with that reason. A button whose own name is a clear payment phrase ("Pay now", "Place order", "Kinnita makse") is refused whatever the AI says. Reading, waiting, links that lead to a web address, and text near the element are never blocked by the list.
2. **A name no longer limits a group (amends 037.6).** All similar elements can be chosen. Only when the step would click them is every name checked, on the device; the refusal names the element and the user can take it out of the group. The AI still never gets the other names.
3. **A run checks too.** Right before a run clicks a button, its name on the page is checked against the same list. A match is not clicked and the run fails; it is neither repaired nor tried again.
4. **Recordings:** clear payment buttons stay locked. Other money words on a button lead to the effect question instead of a lock. Old recordings keep their lock.
5. **Every step on the page goes through the AI (amends 041.3 and 043.4).** Point, describe, confirm. Because of that, a workflow with steps on a page now needs AI requests. Nothing is sent before the first description, as before. "Save a row for each item" stays a button, because it does nothing on the page.
6. **The AI may do what the removed buttons did (amends 043.3).** It may read in every row of a chosen group, add a comparison to an open condition, and add the result pages for a pager the user picked right after a repeat ended. It still cannot go back, end a repeat, save rows, or touch paths and tabs.
7. **"Cancel this step" is on every card of an open step,** also while the AI works. A late answer is ignored. The request still counts as a turn, because it was sent.
8. **A confirmed step can be changed.** Names, comparisons and file names are changed in place without AI. Otherwise the element is shown again; the new step takes the old one's place only when it is confirmed. Later steps are kept when they still work, and the user decides when they do not.

9. **A download by a button, and a link without an address, wait for approval (after the review of the money check).** Both used to run at once. An unlisted payment button must not be pressed on the AI's word alone. A download by a link to an address still runs at once. "Save the page" no longer clicks the element while building, as it never did in a run.

**Removed, and why:** the quick actions "Open", "Download", "Read the value", "Read it in each row", "Add a condition", "Add another comparison" and "Repeat for all result pages" on a picked element (nothing judged them, and two ways to make the same step made the card harder to read); the name suggested from the page for a value that is read (it belonged to the "Read the value" button; the AI names the value and the user can change it on the card); "Point at something else" (replaced by "Cancel this step", which also covers a picked element and a working AI); the block of a whole group because of one name (it stopped harmless lists).

**Accepted risks:** an unlisted payment button that the AI judges harmless and the user approves is pressed, also in a run; a plain link that buys at once is judged while building and not checked in a run; an approved workflow that clicks a listed button fails from now on.

**Unchanged:** the workflow schema, the backend, no AI at run time, approval of steps that may send data, the turn cap of 60 and the ledger (027), what the AI is told about a group (its size only).

Revisit trigger: ordinary workflows come near the turn cap; people miss a step type without AI; a payment button in another language gets through.

## 047 — 2026-12-17 — decided (owner asked for it; the details are assumed) — Saving data is one card in the builder: where, which file, which columns (amends 045, detail d, and 040.4)

**Context:** On 2026-12-17 the owner could not find out how to store data in a Google file while building. The saving button was only offered inside an open repeat, asked for a name instead of a file, and the file was chosen on another page after the workflow was finished. The design is the OpenSpec change `simplify-saving-data`.

**Decision:**

1. **The choice moves to the card (amends 045, detail d).** "Save data" is shown as soon as a value was read, inside or outside a repeat, and in an open repeat also before that (each item's address can be saved), and replaces "Save a row for each item". On its card the user chooses a new Google Sheet, an existing Google Sheet, a Google Doc or a CSV file in Downloads, and chooses or creates the file there and then, while the page with the values is open. The file page `/google-file` is still how an existing file is picked.
2. **Why detail d no longer holds.** It moved the choice to the workflow's page because step ids are fixed only when the draft is made. A slot `googleFile:<workflow>:draft` solves that: a workflow has at most one saving step, the card writes to the slot whatever the step's number is, and storing the draft copies the slot to the id of its `collect` step and empties it. Stopping the session removes it. Without this the user had to understand ids, and the owner could not find the choice.
3. **Columns can be seen and matched.** For an existing Sheet the card shows its real column names, suggests a match when the names are the same apart from case, accents, spaces, `_` and `-`, and lets the user change it. The matching is kept in the device's choice (`columns`), never in the document, a backup, a run result or an AI request. A name that is not matched is used as it is, so older choices work. A Sheet that is created gets the step's names as its header at once.
4. **One row for each run outside a repeat (amends 040.4).** A row made outside a repeat has no key and is added on every successful run, also with the same values. A row inside a repeat is still keyed by the page's address, so ads seen before are skipped.
5. **`run_date`** is a reserved value in a row: the day the run started, in the computer's time zone, written year-month-day and fixed at the start so a run over midnight keeps one date. An input or a read value with this name is refused. A Doc line reaches it through a column.
6. **Excel.** The file page says that `.xlsx` files are not listed and that "File", "Save as Google Sheets" turns one into a Sheet. Reading or writing `.xlsx` is not planned.

**Not included:** more than one saving step in a workflow, changing the header of an existing Sheet, a CSV file outside Downloads, a wider Google scope (`drive.file` stays).

**Open:** an existing Sheet depends on the real-account spike (task 1.1 of this change, and 1.1 of `add-condition-paths-tabs-and-google-files`). If a file picked on our page cannot be used by the extension's own access, the release offers only a new Sheet or Doc.

Revisit trigger: the picked file cannot be used by the extension; people need a second saving step; people keep a header that the user cannot edit.

## 048 — 2026-12-17 — assumed — What is read on every item is found by its label or as the page's main heading, not by its place or its words

**Context:** On cvkeskus.ee the owner picked the whole "Töö tüüp täistööaeg" field and the ad's title. The field was kept by its place (5th row on one ad, 4th on another, so another field was read), and the title by the first ad's own words (nothing found on the others).

**Decision:** A picked field that is only a caption and its value is found by the caption, as a picked value already was. An element that says exactly what the page's only visible `h1` says is found by `css=h1` first. When a trial on other items fails, or no item meets the condition, the panel offers "Point again for step N", which opens the change of that step (046.8). No AI repair of a trial: the AI sees neither the other items nor what was read there, and the cause is which element or locator was chosen.

Revisit trigger: steps that fail on other items for a reason pointing again does not solve.

## 049 — 2026-12-18 — decided (owner asked for it; the details are assumed) — Result pages wait for the new address; pauses; repeats three levels deep; Sheets filled while the run goes on (amends 037, 040.6 and 045.3)

**Context:** The owner's "cvk" workflow on cvkeskus.ee did only result page 1 and its Sheet stayed empty. The OpenSpec change is `add-nested-repeats-pauses-and-live-rows`.

**Decision:**

1. **Result pages.** After the click on the next page, the run waits until the address has changed before it compares addresses; if it never changes the repeat ends with "the next page did not open". A click inside a pager already used as result pages is not kept as a step.
2. **Pauses (new).** Every repeat pauses between items (2–6 s) and between result pages (5–15 s) by default, at random. The user can set an amount and a unit from seconds to months (month = 30 days, at most 365 days), fixed or as a range. Long pauses survive restarts. Test runs and trials cap a pause at 5 s.
3. **Nested repeats (amends 037).** Up to three levels. Each level has its own pages, pauses, way back and failure counts; a stopped job continues at the same item on every level. Run-wide limit 10,000 opened items.
4. **Sheets filled while the run goes on (amends 045.3).** Each value goes to its cell soon after it is read, in the row of the current item. A filled cell is never changed unless the user allowed that column. Rows stay when a run fails or is stopped; test runs, trials and building write nothing.
5. **Mixed languages.** No translation of captions; the user adapts the workflow.
6. **Week limit (amends 040.6).** Planned pauses do not count.
7. **Sheet check.** On choosing an existing Sheet the panel compares its header on the device. Header names (row 1 only) go to the AI only when the user presses "Let the AI suggest the matching"; nothing else of the Sheet does, ever.
8. **Overlap.** A scheduled occurrence that comes due while the same workflow's run goes on is recorded `skipped-duplicate`, naming the earlier run.

**Not included:** pagers that keep the same address; a repeat in a condition's path inside another repeat; `.xlsx`; renaming existing headers.

Revisit trigger: the default pause makes runs too slow; Sheet quota errors during long lists; people want the AI to see more than header names.

### 049 follow-up (2026-12-18): what the first build of live rows does

- An item keeps ONE row of a Sheet across runs: the row is found again by its mark (the item's identity), so a second run over the same ads fills only empty cells (and the columns the user allowed to be replaced) and adds no second row. A run over a new ad adds a row.
- A run that fails or is stopped keeps and saves the rows its finished items found (Downloads CSV, Doc lines); the page number and other remembered inputs still move only on success.
- "Let the AI suggest the matching" uses the session's own route with the existing `build-step` purpose; it is not yet tried against the hosted relay or a real model.

## 050 — 2026-12-18 — assumed — A repair sends the AI the whole workflow, and asks the user only what a user can know

**Context:** The owner's repair of "cvk" asked for "the full current workflow document" and for "exact locator syntax". The repair request demanded a full revised document but carried only the failed step, so the AI could not do it without asking.

**Decision:** The repair request contains the complete current document. Default values of inputs can be the user's own (the recorder stores what was typed), so they are replaced by a marker and put back on the device; `previous_month` is a keyword and is sent. The AI may ask only what a person can see on the page or wants, in plain words; when unsure it proposes the most likely fix, because the user approves it anyway. The questions page has "I don’t know, let the AI decide". For pages in several languages the AI is told to check for an element instead of one wording.

Revisit trigger: a repair still asks a technical question; proposals get worse because the AI no longer asks.

## 051 — 2026-12-19 — assumed (proposed by OpenSpec change `add-ai-led-building`; the measurement of 1.5 decides whether it ships) — The AI leads building: it proposes each step, the user answers "Yes" or "No" before anything is pressed (amends 034, 038, 043 points 1 to 3, 046 point 5 and 024 "which AI")

**Context:** The people this product is for are not technical and leave when it asks too much. Building today makes the user choose an AI, find every element, describe every step and decide about lists, pages and files. A new user without an account is promised a free first workflow and then refused at the first AI request with a text about a paid plan.

**Decision:**

1. **Reversed:** 043 points 1 to 3 (every step starts with pointing, the AI never chooses the element) and 046 point 5 ("point, describe, confirm"). The user writes one sentence; the AI proposes the next step, the element is marked on the page, and the panel asks "Yes" or "No". After "No" the user writes what is wrong, points at the right element, or both. Pointing stays available at any time.
2. **Why asking before makes the difference.** 043 took the lead away after a session in which the AI ended a repeat too early and chose wrong elements, and at that time steps ran before the user was asked, so every wrong choice had already happened on the page. Now nothing is pressed before "Yes": a wrong proposal costs one click, not a changed page. A read runs first because it changes nothing and its value is what the user can judge. The sentence on the card is made by the extension from the step and the element's name, so it says what will really happen even when page text misled the AI. Payment buttons stay blocked (046) and the whole job is shown and approved at the end.
3. **The AI also decides about lists, result pages, saving and the end**, each as a proposal the user confirms (`each`, `itemDone`, `nextPages`, `save`, `finished`). When it is stuck it says so and asks for help (`stuck`). The user always chooses where data is saved.
4. **Which AI (amends 024):** our AI is used without a choice; own keys, costs and request texts move to Settings, "Advanced", or behind one "Details" line. Existing key users keep their key.
5. **Measure first.** The script of task 1.4 replays at least 40 recorded decisions from 8 jobs. The bar: the right step in at least 80 % of them, a list or pager recognised in at least 90 % of the cases that have one, and no invented element ever shown to the user. The cheapest model that reaches it is used for `build-step`. If none does, the owner decides before the panel work (groups 4 to 8) starts. Groups 2 and 3 do not depend on it.
6. **Not changed:** the workflow schema, the interpreter, the backend's API and database, the payment checks, Chrome's permission prompts, the approval before a version runs.

**Not included:** AI at run time, AI-made conditions with two paths, AI opening named tabs, the thin Web Store build, extra trial runs for workflows that ask for a value.

Revisit trigger: the measurement misses the bar; users answer "Yes" without looking (wrong steps found at the final approval); more AI requests than the caps of 025 allow.

## 052 — 2026-12-19 — measured (owner allowed the key and asked for latest models) — The AI-led builder's model is `anthropic/claude-haiku-5.5` (task 1.5 of `add-ai-led-building`)

**How:** `pnpm --filter @bwa/drafting eval:led`, on `eu.openrouter.ai` with `zdr` and `data_collection: deny`, temperature 0. 40 decisions of 8 jobs (`eval/decisions.ts`) and 14 held-out ones (`eval/holdout.ts`). ALL pages are invented, none is recorded from a real site. Prices are OpenRouter's list on the day, USD per million tokens in/out.

**First run (first version of the prompt), right / lists and pagers:** deepseek-flash-latest (present) 68/86, claude-haiku-5.5 60/86, gpt-6-luna 55/79, mistral-5-flash 68/93. Nobody passed. The causes found in the replies were ours: decisions were replayed without the opening instructions, the prompt did not say that a finished repeat covered the list, and a few answer-key cases were not really impossible. The prompt got general rules, the steps of a repeat are marked open or finished, and two keys were corrected. The held-out set was written after the first run and before the second.

**Three runs after the fix (right % / lists %; x = misses the bar 80/90 and no invented element):**

| Model | Price | 40 decisions | 14 held out | USD per request |
| --- | --- | --- | --- | --- |
| `anthropic/claude-haiku-5.5` | 0.11/0.55 | 90/100, 92/100, 88/100 | 86/100 ×3 | 0.0004 |
| `mistralai/mistral-5-flash` | 0.115/0.33 | 95/93, 92/86 x, 95/93 | 79 x ×3 | 0.0004 |
| `openai/gpt-6-luna` | 0.12/0.6 | 85/79 x, 82/93, 88/93 | 79/67 x, 71/33 x, 79/67 x | 0.0003 |
| `~deepseek/deepseek-flash-latest` | 0.15/0.8 | 92/93, 90/93, 92/93 | 86/67 x, 71/67 x, 86/67 x | 0.0009 |

No model named an invented element in any run. Requests of the test pages are about 2,000 tokens in and 350 out for haiku; real pages are several times larger.

**Decision:** `claude-haiku-5.5` for `build-step`: the only one that passed both sets every time.

**Open before release:** (1) real masked pages (cvkeskus.ee) added to the set and measured again, because invented pages are cleaner than real ones; (2) the hosted relay has ONE `AI_MODEL` for drafting, repair and building, so either the model changes for all three or the relay gets a model per purpose; production is unchanged until then.

Revisit trigger: the real-page measurement misses the bar; the model is replaced or its price changes.

## 053 — 2026-12-19 — assumed (from the review of task 2.6) — The connect page gives a pairing code only to our own extension ids

**Context:** `/connect` takes the extension's id from its own address. Any extension may allow our site to message it, so a crafted link could have made a signed-in user hand a pairing code for their account to a stranger's extension.

**Decision:** on any host other than `localhost` the page sends the code only to ids listed in the build setting `VITE_EXTENSION_IDS`; with none listed it refuses. It also re-checks at the click that the signed-in account is the one it named, and the extension takes connection answers one at a time.

Revisit trigger: the store id is known (put it in the deploy), or people need to connect unpacked builds often.


## 054 — 2026-12-19 — assumed (add-ai-led-building tasks 3.6, 3.7, 4.1) — Three choices made while building

**The early-check switch is stored on the device, not in the workflow.** A change to the document would make a new version that needs approval again. The scheduler honours both the switch and `earlyCheck: false` in the document. The switch is not part of the backup.

**The forbidden-words test covers the new cards only.** The older building cards (pointing, approving a step) still say "element" and "session"; the AI-led cards replace them and join the test then.

**List and pager marks are sent only when asked for**, so the outline of the older flow is unchanged.

## 055 — 2026-12-19 — assumed (add-ai-led-building tasks 4–8) — Choices made while building the rest

**"The AI needs help" is not a new session status.** It is the pointing or next-step status with a reason beside it, so the older flow and stored sessions keep their statuses.

**The `questions` and `outline` answers stay in the contract**, because the specs require them.

**The AI is told once about values that were read and not saved**, before a repeat or the session ends; a row cannot be added after its repeat has closed.

**"Fix it" says its one question from the difference between the two versions**, made on the device: the new name when the new locator has one, otherwise a general sentence.

**The texts about the AI leading say that it is switched off by default**, because the privacy page shows the policy file as it is.

## 056 — 2026-12-19 — decided by the owner, measured — Building has its own model, `anthropic/claude-haiku-5.5`; drafting and repair stay on DeepSeek

**How:** optional `AI_BUILD_MODEL` with `AI_BUILD_INPUT_USD_PER_MTOK` and `AI_BUILD_OUTPUT_USD_PER_MTOK` in the backend, for the purposes `build-step` and `edit`; unset, `AI_MODEL` builds too. Set in the local `.env`, and on production since the deploy of 2026-12-19 (the owner asked). The older building flow uses the same purposes, so it moves with it wherever this is set.

**Measured again with the current prompt**, three runs each (right % / lists %). Three entries of the answer key (`opened-3`, `nested-3`, `h-inside-done`) still expected "item done" where the prompt now requires "save" first; they were corrected and the saved replies scored again.

| Model | 40 decisions | 14 held out | USD per request |
| --- | --- | --- | --- |
| `anthropic/claude-haiku-5.5` | 82/100, 82/100, 85/100 | 86/100, 79/100 x, 86/100 | 0.0005 |
| `~deepseek/deepseek-flash-latest` | 90/86 x, 90/100, 90/86 x | 79/67 x, 71/33 x, 79/67 x | 0.001 |

**Weak spot of haiku:** conditions. Inside a repeat it asks for `each` on a single value, and it reads a value on an item that fails the condition.

**Open:** real masked pages are still missing from the set. The production ledger prices DeepSeek at 0.026/0.26 (decision 026); OpenRouter's list on this day says 0.15/0.6, with double at some weekday hours.

## 057 — 2026-12-19 — decided by the owner, measured — DeepSeek is priced at 0.15/0.80 USD per million tokens (amends 026's prices; caps unchanged)

The server counted 0.026/0.26, so the spending caps counted several times too little. On `eu.openrouter.ai` the alias `~deepseek/deepseek-flash-latest` answered as `deepseek/deepseek-v4.1-flash-1017` from one provider at 0.15/0.80, with no time-of-day prices; a billed test request agreed. `claude-haiku-5.5` billed 0.11/0.55, as set (prompts of 100,000 tokens and more cost five times that). Usage rows written before keep their old price.

**Revisit trigger:** the alias moves to a newer model, or the EU provider or its price changes.

## 058 — 2026-12-19 — decided by the owner, measured — `activeTab` is a required permission, and the extension opens the side panel itself (amends 039, points 1 and 3)

**Context:** Chrome hides a tab's address until its site is allowed. The start screen needed the address before Start could ask for the site, so no workflow could be started on a new site. Typing the address was tried and rejected by the owner.

**Measured (Chromium for Playwright 1.65, click sent with `Extensions.triggerAction`):** with `openPanelOnActionClick` the click does not give `activeTab`; with `action.onClicked` and `sidePanel.open()` it does. The access stays within the same site and ends when the tab goes to another one.

**Decision:**

1. **`activeTab` joins the required permissions.** It shows no install warning. `tabs` ("Read your browsing history") and access to all sites stay out.
2. **The icon opens the panel through our own code.** A second click still closes it, unless that click gave access to a page the panel could not see; then it stays open.
3. **On a page Chrome hides, the start screen asks for a click on the icon.** Start still asks for lasting access to the site, because workflows run later without a click.

**Revisit trigger:** Chrome gives `activeTab` when it opens the panel by itself.

## 059 — 2026-12-19 — assumed, from the owner's cvkeskus.ee session (add-ai-led-building tasks 5.6–5.8) — The AI can go back a page

**What happened:** the AI first read the cards of the list "for each item", and then opened an ad inside that repeat. Such a repeat only reads rows, so every read on the ad's page was refused. The AI then needed to go back, had no answer for it, and asked the user to press the browser's button. The user did, but answers to questions were sent without the new page, and with the answer format of the older flow ("say done"), which the AI-led flow refuses.

**Decision:**

1. **`back` is an answer again, with a new meaning.** When the last step opened this page, that step is taken out, so the workflow and the page stay together. When steps were made here since, going back becomes a step. On an item of a repeat with work done, `itemDone` stays the only way. The user is asked first.
2. **It loads the address of the page before; it does not call the browser's history.** A run does the same. A page that only exists after sending a form does not come back this way.
3. **After the user went back by hand, the AI must answer `back` before any step**, so no step is recorded on the wrong page.
4. **A repeat that reads rows cannot open an item**; the AI is told to end it first.

**Open:** the prompt changed after the measurement of decision 056 and was not measured again.

**Revisit trigger:** a site where loading the address again does not show the same list.

## 060 — 2026-12-20 — decided by the owner — The AI looks at other items itself, and gets the short texts of the checked field (amends 055 and 059)

**What happened:** for "only full-time offers" on cvkeskus.ee the AI asked the owner which words mean full-time. The owner did not know and told it to open an English offer. It could not: the example became two steps of the repeat, and the read of "Töö tüüp" could not be widened to "Job type". The log also showed that ids of elements pointed at earlier were demanded on later pages, where they meant something else, and that a title was read as a caption.

**Decision:**

1. **The AI finds out wording by looking**, not by asking. Looking opens items of the list and adds no steps.
2. **The short texts of the one checked field go to the AI**, masked, at most 60 characters each, with counts. Nothing else that is read is sent. The owner agreed on 2026-12-20; the privacy policy names it.
3. **The user ticks which texts count.** The AI only preselects, and only among texts that were found.
4. **One read step holds every caption of the field**, and no position.
5. **The extension guards the order** (look before asking, try before ending a repeat), because a low-cost model forgets it.

6. **Going back by hand asks nothing in a session the AI leads.** The old question "go back or continue?" covered the help card; the AI is told with its next turn where the page is.
7. **A read with several captions waits for any of them itself** (up to 5 seconds), and the step before it does not wait for one. Found by the browser test: the finished workflow failed on every page in the other language.

**Open:** a text that first appears in a later run is skipped without a notice (task 9.8). The prompt was not measured again (task 9.9).

**Revisit trigger:** a site whose field has many different texts (towns, dates), where ticking is no help.

## 061 — 2026-12-22 — decided by the owner — At most 10 000 result pages and 1 000 items on a page (amends 037.4 and 040.3)

**Context:** The owner was asked "I will do the same on all of them, at most 100 pages" and found the limits too low for long result lists.

**Decision:**

1. **A repeat opens at most 10 000 result pages** (`loop.pages.max` 2 to 10 000; `MAX_RESULT_PAGES`). The run still ends at the last page.
2. **A run does at most 1 000 items on one result page** (`maxIterations`, already capped at 1 000 by the schema; `MAX_REPEATED_ITEMS`). A longer page is cut with a warning, then the run goes on to the next page.
3. **Test runs and trials are unchanged:** 2 pages and 3 items.
4. **Workflows made before keep their limits** (100 pages, 100 items) until they are built or changed again.

**Not looked at:** how a run of many thousands of items fares: the list of done items and page addresses grows with each item in the extension's storage, and the service worker must last that long.

**Revisit trigger:** a run that stops or fills the storage before its list ends.

## 062 — 2026-12-22 — decided by the owner — A run works in one tab and closes its tabs when it ends (amends 028 and the automation window of 006.3)

**Context:** A trial run that collected rows into a CSV opened at least five tabs in the automation window and left them open after it finished. Each `navigate` to another address opened a new tab, and a finished run only forgot its tabs.

**Decision:**

1. **A run's `navigate` loads the address in the run's own tab** when it already has one, also when going back or retrying a set-aside item. Named tabs (`tab` steps, 045.2) are unchanged.
2. **A run that ends closes every tab it opened**: succeeded, failed, stopped or skipped. A waiting run (sign-in, a question, a changed page) keeps its tab until it ends.
3. **The automation window closes with the last run tab**: its blank first tab is closed when no run holds a tab, and the next run opens a new unfocused window.

**Revisit trigger:** a user who wants to look at the page a failed run ended on.

## 063 — 2026-12-22 — decided by the owner — A build without a Google client id fails, and the AI knows when Google is missing (amends 045.4 and 047.1)

**What happened:** the owner asked the AI-led builder to save full-time offers on cvkeskus.ee to "a new Google Drive Excel file". The extension had been built without `BWA_GOOGLE_CLIENT_ID`, so it had no Google at all: the save card offered only a CSV file, and the AI, which did not know, promised a Google file. When the owner asked again after "finished", the AI dropped the saving step of the finished repeat and was stuck, because a new one could not join that repeat.

**Decision:**

1. **The build takes the client id from the environment, else from the repo-root `.env`, and fails without one.** Builds without Google say so: the store-thin build (`STORE_THIN=1`) and `BWA_NO_GOOGLE=1` (CI's default build). The e2e build passes its fake id. The manifest guard reads the id the same way (`src/buildConfig/googleClientId.ts`).
2. **In a build without Google every AI-led turn says so**, and that rows go to a CSV file that Google Sheets and Excel can open.
3. **"Google Drive", "Google Sheets", "Excel" or "a spreadsheet" mean `kind: "sheet"`**, and the card opens with "A new Google Sheet"; the user can still choose one they have.
4. **The kind of file of saved values is changed, never dropped.** "save" with the same values and another kind opens the card to change the step. Dropping a saving step of a finished repeat is sent back with that hint.

**Revisit trigger:** a release build that must ship without Google but not as the store-thin build.

## 064 — 2026-12-23 — decided by the owner — While building, the AI acts on its own, and the user has a Stop button (reverses 051 points 1 to 3, amends 046 and the Final Plan's payments row)

**Context:** The owner tried to build "new postings only, TypeScript, React or Node, European time zone, save to a Sheet" on a job list. It failed after 31 AI turns with 6 steps: each step needed a "Yes", the AI could not look at the preview it had opened, could not filter on long fields, and asked the user for help it could not use. The owner asked for full privileges for the AI and a Stop button, and chose "everything, also paying" for everyone, always on. OpenSpec change `ai-acts-and-investigates-on-its-own`.

**Decision:**

1. **Every step, repeat, result page and filter runs without a "Yes"**, for every user of AI-led building. The panel lists what was done; the user can take a step back or keep "only this one".
2. **Paying keeps one question from the person whose money it is.** This differs from what the owner chose ("also paying"): an AI reading a hostile or confusing page must not be able to spend another person's money in silence. One "Yes" allows one payment, a payment is never part of a workflow, and a run never presses a payment button (046 points 1 and 3 stay for runs). A per-user setting that drops the question can be added later, if the owner still wants it.
3. **Stop halts at once.** Every AI request, step, item and wait checks it first. It does not claim to undo anything.
4. **The AI looks before it asks:** it is told what each action did, may try a step without keeping it, and its first "stuck" or question after a failure is sent back once.
5. **What stays:** saved workflows are read-only; no AI at run time; no new sites without the user; the user chooses where data is saved; sign-ins and passwords are never typed; the whole job is approved before it runs.
6. **Added after the review of the build:** nothing is read or pressed on a site the user did not allow, also when a button or redirect moved the tab there; only words the user gave are typed, never a value read off a page; after a payment press with no answer, a new tab, or a restart during it, the AI waits for the user and a later payment question says one was already pressed; a "Yes" is for the words the button had when asked.

**Accepted risks:** page text can steer the AI into clicking something that changes data on the site (not money), and this happens before the user can object; a payment button the AI judges harmless and whose name is not on the list is pressed; more AI requests and page actions happen between two looks at the panel. The warning beside the start button and the privacy policy say that the AI acts on its own.

**Revisit trigger:** a report of an unwanted change on a site; users who want the question before every step back.

## 065 — 2026-12-23 — decided by the owner — The run's window is as large as the user's own (amends the automation window of 006.3)

**Context:** The window a run opened was much smaller than the window the user started it from.

**Decision:** The automation window is created with the size and place of the window the user last used. It still opens unfocused. Where Chrome names no size, or refuses the place, the window opens as before.

**Revisit trigger:** a user who wants the run's window out of the way.

## 066 — 2026-12-27 — TypeScript 7 for type checks and the backend build; 5.9 stays for lint and e2e

**Context:** `pnpm typecheck` took about 30 s on the owner's machine. TypeScript 7 has a native compiler that finds the same errors much faster, but its package no longer has the old programming interface. OpenSpec change `use-typescript-7-for-type-checks`.

**Decision:**

1. **`packages/*`, `apps/*` and `fixtures` use TypeScript 7.** They only call `tsc`. The backend's production build uses it too, so one compiler both checks and builds that code.
2. **The repo root and `e2e` stay on 5.9**, because they import `typescript` as a library: `typescript-eslint` accepts versions below 6.1 only, and `extension-pick-mode.spec.ts` calls `ts.transpileModule`.
3. **A package has one version, never both.** Both provide a command called `tsc`, so with two in one package it is unclear which one runs.
4. **Packages that need Node types name them** (`"types": ["node"]`), because version 7 does not include installed `@types` packages by itself.

**Revisit trigger:** `typescript-eslint` supports TypeScript 7. Then move the root, replace `ts.transpileModule` in the e2e test, and drop 5.9.

## 067 — 2026-12-29 — decided by the owner — Database backups leave out files and list items waiting to be emailed

**Context:** The privacy policy said run results carry no page content and no files. An email notice can carry an attached file or new and removed list items, which the server holds until the email is accepted, at most 72 hours. The daily dump took them too, and dumps are kept for up to 12 months.

**Decision:** The policy now says what an email can carry and how long it is kept. `deploy/backup-run.sh` leaves out the rows of `run_attachments` and `run_change_lines`; the tables are still dumped, so a restore gets them empty.

**Cost:** after a restore, a notice that was still waiting is sent without its file or items.
