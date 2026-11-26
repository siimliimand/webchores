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
