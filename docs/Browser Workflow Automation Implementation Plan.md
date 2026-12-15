# Browser Workflow Automation: Implementation Plan

Nov 25, 2026 · @Siim Liimand

This plan implements the "Final Plan" in the same folder. It covers phases 0A, 0B, 1 and 2 in detail, and phases 3 to 6 as an outline. Phases 0A and 0B run in parallel and together take four weeks.

## Status and re-plan (Dec 9, 2026)

Engineering ran far ahead of this plan's week numbers: `add-core-runner` groups 1 to 9 are built and the backend is live, while the phase 0 gate has not been held and the demand test has not started (decision-log 008). The week numbers below are kept as the original plan; the order that now applies is:

1. **Launch the demand test now (phase 0A).** It is the critical path. Categories for gate B are fixed before launch (see phase 0A).
2. **Submit the thin build to the Web Store now, unlisted,** in parallel with the demand test (`add-store-thin-build`). It includes backup restore, so the reviewer sees the server-to-device path, not only local file import.
3. **Land `add-offline-aware-scheduling` and `harden-run-correctness`** before the soak.
4. **Run the soak** on sites from the poll, or on sites the team itself uses if the poll has not named five by the end of its first week.
5. **Phase 0 gate meeting,** then the pilot.

Work that needs calendar time (interviews, store review, soak, pilot) is never squeezed to make room for engineering. Production hosting deviations that must be closed before the first pilot user are listed in decision-log 010.

## Decisions locked in

| Decision | Value |
| --- | --- |
| Language and market | English first, global English-speaking audience, prices in USD |
| Team | Assumed: one developer with AI assistance, covering all three roles below (decision-log 009). The roles stay as a checklist of responsibilities |
| Demand-test gates | Fixed: 100 concrete tasks named; one group at 30% or more; 10 paid deposits; 8 fitting interviews |
| Deposit | $20, refundable at any time |
| Prices shown in the test | $15 a month (solo) or $39 a month (later pro tier), one per visitor |
| Stack | TypeScript everywhere, WXT for the extension, PostgreSQL, EU hosting |
| AI vendor | Open for the hosted route. Decided before phase 3 starts. EU data processing agreement required. Users may also bring their own AI: API key, chat connector (Claude, ChatGPT, Gemini) or copy and paste (decision-log 011) |

## Roles

Names are irrelevant; three roles are. A fourth person, if there is one, takes QA and the soak test.

| Role | Owns |
| --- | --- |
| R1, extension lead | Spike harness, extension runtime, interpreter, recorder, store submission |
| R2, full-stack | Backend, web app, run-result ingest, missed-run email, billing, deployment |
| R3, product | Demand test, interviews, pilot recruiting, support in the pilot, this document |

R3 does not write production code in phases 0 to 2. That is deliberate: the demand test and the pilot are full jobs. With one person holding all three roles (decision-log 009), the same rule applies as time: the R3 work keeps its full weekly hours, and engineering fills the rest.

## Working rules

- **Gates decide.** A gate is reviewed in a meeting with all roles present, against the numbers, and the result is written down. Anyone can call a stop.
- **Instrument before starting.** Every number a gate needs has a measurement in place before the phase begins.
- **Weekly 30-minute review**, same slot: metrics, blockers, gate forecast. During the pilot, the review's standing checklist includes "support log up to date" — the gate report prints the last support entry date per account (`docs/pilot/`), and a stale log means minutes are missing from the gate numbers.
- **Decision log:** one markdown file, append-only, one line per decision with date and reason.
- **Stop rules from the Final Plan (section 2.16) are authoritative.** This plan adds no new ones and removes none.

---

# Phase 0A: Demand test (weeks 1 to 4)

Owner: R3. Calendar-bound: interviews and deposit decisions take real time, so a bigger team does not shorten this phase.

## Goal

Answer four questions with numbers: do enough people name a concrete recurring task; does one group dominate; will 10 of them pay $20; does the group fit the product's shape.

## Week by week

**Week 1: build and launch the funnel**

- Landing page (English). Skeleton:
  - Headline: "Stop downloading the same report every month."
  - Subline: "Show a new browser tool the chore once. It repeats it in your own Chrome, checks its own work, and never sees your passwords."
  - Two honest paragraphs: what version 1 does (download reports and statements, watch pages) and what it cannot do yet (it cannot save or send anything on a website; it will sometimes ask you to sign in).
  - The poll: "What do you repeat in your browser every week or month?" Free text, with clickable examples (invoice downloads, monthly statements, dashboards, order pages).
  - Calls to action: join the waitlist; book a 15-minute interview; reserve a pilot place for a $20 refundable deposit. The deposit page states plainly that the deposit is refundable and shows one of the two prices.
- Privacy policy updated to cover the new product before any link goes live. Counters stay on the device.
- Web Page Downloader footer link live, tagged so clicks are distinguishable. Local counter of unique users who click.
- Analytics on the landing page: unique visitors, signups, poll completions, deposits. No analytics inside Web Page Downloader beyond the local counter.
- Interview scheduling live. Ask every poll respondent for 15 minutes.
- **Gate B categories fixed before launch** and written into the decision log: a job-type list (for example: invoice and bill downloads, bank and card statements, report or dashboard exports, government and tax documents, order and shipping data, page monitoring, other) and a customer-type list (bookkeeper or accountant, office manager, small-business owner, freelancer, developer, other). Two people tag every answer independently, or the same person twice a week apart; disagreements are settled by a written rule, not case by case. "Other" never counts as a group.

**Weeks 2 and 3: interviews and deposits**

- Run 15 to 20 interviews. Offer them in poll order, prioritising people whose answers name a concrete task.
- Record with permission. Tag each interviewee against the gate D criteria: monthly or more often, site with no API, willing to demonstrate.
- Ask every interviewee: "If your computer is off when the job is due, is it fine that it runs when you're back, or would you pay more for it to run while you're away?" Record the answer; it is the only input that reopens the cloud-browser question (decision-log 006).
- Offer the $20 deposit to everyone who demonstrates a real chore, at the end of the call. Do not discount it.
- Keep a running tally of answers by job type, so gate B is visible early.

**Week 4: decide**

- Write the one-page result: numbers vs gates, the job list ranked by frequency, the customer group if one exists, quotes that explain the "why".
- Gate meeting. Outcomes: go to phase 1, narrow the jobs and continue, or stop.

## Interview script (15 minutes)

1. What did you answer in the poll? Walk me through the task.
2. How often do you do it? When was the last time, and how long did it take?
3. Can you share your screen and show me? (Do it now if it is short.)
4. What is the most annoying part of it?
5. What do you do with the result afterwards? Where does the file go?
6. Have you ever tried to automate it? What happened?
7. Who else at your company does this, and how often?
8. If a tool did this every month without you, what would you want to check before trusting it?
9. The tool will sometimes ask you to sign in. How does that sound to you?
10. This would be $15 a month. What would you expect for that? Would a $20 refundable pilot place be fair?
11. Which AI tools do you already pay for (ChatGPT, Claude, Gemini, other)? Do you have an API key for any of them? (Records how many could use their own AI; it does not change any gate.)

## Measurements and gates

| Metric | Source | Gate |
| --- | --- | --- |
| Concrete recurring tasks named | Poll + interviews | 100 or more (A) |
| Share of the top job or group | Tally | 30% or more (B) |
| Paid $20 deposits | Deposit page | 10 or more (C) |
| Interviews passing gate D | Interview log | 8 or more (D) |

Secondary numbers to watch, for the forecast: unique users who saw the link, unique clickers, click-to-signup rate, signup-to-interview rate, interview-to-deposit rate. These replace the guesses in the Final Plan's distribution section.

## Artifacts produced

Landing page and copy, poll, interview script and log, deposit page and terms, one-page result, updated distribution forecast.

---

# Phase 0B: Feasibility spikes (weeks 1 to 4)

Owner: R1, supported by R2 for the download and background spikes. Runs while R3 does the demand test. Everything is throwaway except the findings.

## Goal

Learn, on five real sites, whether the core mechanics work, and produce the number that settles the `debugger` decision.

## Choosing the five sites

End of week 1, from poll answers: the five sites named most often. If the poll has not produced five by then, take defaults from common categories and swap later: a bank, a telecom or utility billing portal, an invoicing or accounting SaaS, a government filing portal, a shipping or e-commerce seller portal. Record the swap in the decision log.

## The spike harness

One throwaway WXT extension with three pages:

- **Recorder:** content scripts in all frames, shadow-DOM walk, locator capture with the ranked order from the Final Plan (role and name, label, attributes, nearby text, CSS, position), page-structure snapshot, note of whether an action made the page send data.
- **Replayer:** loads a captured recording as JSON, runs the steps with the same locator order, reports which locator matched and whether the expected result passed.
- **Test bench:** a checklist per site that a human clicks through.

## The spikes

| # | Spike | Weeks | Pass |
| --- | --- | --- | --- |
| 1 | Record and replay on all five sites | 1 to 2 | Four of five replay correctly with plain events, no `debugger` |
| 2 | Trusted input | 2 | A count: how many sites fail without `debugger`. This number decides section 2.6 of the Final Plan |
| 3 | Downloads: the three methods (page fetch, blob catch, `chrome.downloads` watch) on each site | 2 to 3 | A correctly named file captured on four of five sites, and we know which method each site needs |
| 4 | Session lifetime | 3, then continues into phase 1 | A table per site: hours or days signed in, idle vs visited weekly. This feeds onboarding copy |
| 5 | Background behaviour | 3 | Matrix filled in: window unfocused, covered, minimised; screen locked; service worker killed mid-run; Chrome restarted; laptop sleep and wake; `background` permission keeping Chrome alive on Windows and macOS |
| 6 | Store preparation | 3 to 4 | Thin-build plan and reviewer notes drafted. The actual submission happens in phase 1 |

Spike 4 needs weeks of wall time, so it starts early and its table keeps filling during phase 1.

## Deliverables

A findings document: per site, what worked, which locators held, download method, session lifetime so far, background matrix row, verdict (supported, supported with work, unsupported). The `debugger` decision is made in the phase 0 gate meeting from spike 2's count.

## Phase 0 gate meeting (end of week 4)

All of: gates A to D from 0A, spikes 1 and 3 passed, `debugger` decision made, target site list confirmed. If anything fails, the stop rules apply. If all pass, phase 1 starts in week 5 with no gap.

One case sits between the spike pass mark (four of five sites) and the stop rule (fewer than three): exactly three working sites. The meeting decides that case, and the decision log records why.

---

# Phase 1: Core runner (weeks 5 to 11)

Three parallel workstreams. Seven weeks including buffer; the store review timing is the least controllable part.

## Goal

Three real Fetch workflows, hand-written as JSON, running on schedule on our own computers for two weeks with no silent failure, backed by a minimal server. The store has accepted the thin build or given concrete objections.

## Repository layout

```
/ (pnpm monorepo)
  packages/workflow-schema   # workflow types, zod validator, generated JSON Schema, schedule occurrence computation, shared by all apps
  packages/interpreter       # pure step engine; page actions behind an interface, so it is unit-testable
  apps/extension             # WXT, Manifest V3
  apps/backend               # API, PostgreSQL, job queue on the database, email
  apps/web                   # account, billing, run list (deliberately minimal)
  fixtures/                  # local test portal and recorded pages for interpreter tests
  workflows/soak/            # hand-written workflow JSON for the soak, outside the extension bundle
```

## OpenSpec changes in this phase

Phase 1 is five OpenSpec changes:

| Change | Covers | Status |
| --- | --- | --- |
| `add-core-runner` | Workstreams 1 and 2, M3.4 and the soak | Groups 1 to 9 built; soak (group 10) pending |
| `add-recorder` | M3.1 and M3.2. Phase 2 needs it, so it does not wait for the soak | Proposed |
| `add-store-thin-build` | M3.3. Needs the runner host from `add-core-runner`. Submit now, unlisted (decision-log 008) | Proposed |
| `add-offline-aware-scheduling` | M1.4 and M2.3 follow-up: runs pause when the computer is off (decision-log 006, 007) | Proposed; lands before the soak |
| `harden-run-correctness` | Fixes from the Dec 9 review: ambiguous locators, scoped targets, idempotency keys, on-demand inputs, one device per schedule, workflow failure policy, notice volume, early-check timing | Proposed; lands before the soak |

The phase 1 gate needs the soak from the first, a recorder for the pilot from the second, the store's answer from the third, and the last two before the soak starts.

## Workstream 1: extension runtime (R1)

| Milestone | Week | Content |
| --- | --- | --- |
| M1.1 | 5 | Monorepo, schema package, WXT app skeleton, manifest with the permission list from the Final Plan, CI with typecheck and unit tests |
| M1.2 | 5 to 6 | Interpreter core: step engine, locator resolution with the ranked order and fallback logging, expected-result checks, resumable state machine with state saved after every step |
| M1.3 | 6 to 7 | Runner host: service worker first, offscreen document behind a flag. Waiting via page observers and alarms, not timer loops. One run at a time, queue. Step log and run states |
| M1.4 | 7 | Scheduler: local alarms, due time and late-run window, catch-up on Chrome start, `chrome.power` keep-awake during runs. Results delivered to the backend, queued while offline (pairs with M2.3) |
| M1.5 | 7 to 8 | Sign-in request: login-page detection, pause and save, badge and email, resume on expected page. Early session check at the start of the due day |
| M1.6 | 8 | Download step with the three methods from spike 3, per-workflow output to a Downloads subfolder, file type and size assertions |
| M1.7 | 9 to 10 | Side panel status view, remaining toolbar badge states, kill switch, hardening from the soak |

## Workstream 2: backend and web app (R2)

| Milestone | Week | Content |
| --- | --- | --- |
| M2.1 | 5 | Deployment, PostgreSQL, database schema: account, device, workflow, workflow_version, run, step_log. Migration tooling |
| M2.2 | 6 | Device pairing, workflow backup (versions, restore), authenticated API |
| M2.3 | 7 | Run-result ingest, expected-run schedule, missed-run detection and email. Email provider chosen (any EU-friendly transactional provider) |
| M2.4 | 8 | Web app: sign-in, device status, workflow list, run history. Billing: manual for now, deposit holders tracked |
| M2.5 | 9 to 10 | Operational hardening: error alerting, backup, the no-silent-failure audit job that reconciles expected runs against received results |

## Workstream 3: recorder and store track (R1 and R3 together; recorder is the priority)

| Milestone | Week | Content |
| --- | --- | --- |
| M3.1 | 5 to 6 | Production recorder grown from the spike harness: captures the same data the interpreter consumes, so a recording can be replayed immediately. Values replaced by placeholders on the device |
| M3.2 | 6 | Effect classification: per-action note of whether the page sent data, plus the user question "does this change anything, or only show results?" |
| M3.3 | 6 to 7 | Thin store build: the runner plus one demo workflow, reviewer notes explaining the user-made, device-approved design, privacy policy and listing text. It needs the runner host (M1.3), so it is submitted at the end of week 7; respond to questions in weeks 8 to 10. **Re-plan:** submitted now, as an unlisted item, with paired backup restore included so the reviewer sees workflow documents arriving from our server as unapproved drafts. That path, not local file import, is the one the store's "remote commands as data" rule is about, and the phase 3 AI drafts use it too |
| M3.4 | 9 to 10 | Hand-written JSON for the three pilot-candidate workflows; soak test begins |

## The soak test (weeks 9 to 11)

The phase 1 gate: three real Fetch workflows on our own machines, on schedule, for two weeks.

- At least one monthly job simulated by parameterised runs (run it with different months), and at least one weekly job.
- Every scheduled run must end in a backend-confirmed terminal state: succeeded, failed-and-notified, expired-missed, skipped-duplicate, skipped-superseded or stopped-by-user. A run whose device was off from the due time onwards may also be backend-confirmed as awaiting the device until the device returns (decision-log 007). While its late-run window is open it may be in a backend-confirmed waiting state: sign-in-requested or ask-human. Anything else is a silent failure and blocks the gate.
- Deliberately disruptive drills during the soak: kill the service worker mid-run, close Chrome overnight, let the laptop sleep through a due time, cover the automation window, close it mid-run, take the backend offline for a day, change a page's DOM slightly on a fixture copy of a portal and watch the repair-free failure path behave. Also: a long weekend with the computer off (no missed-run emails, a correct away summary), Chrome opened and closed inside a window (one missed-run email), working by hand in the same portal during a run, and one soak computer in a dedicated Chrome profile. The offline-aware semantics (`add-offline-aware-scheduling`) land before the soak starts.
- Correctness drills from `harden-run-correctness`: a statements table where the download link appears in every row (the run must pick the requested month or fail, never the first row); the same workflow restored on a second paired device (one schedule only); delete one workflow's alarm while Chrome stays open (the backend surfaces the missing schedule at the next contact, not after the late window); disable the extension while Chrome stays open (it reads as a switched-off computer and only the offline email follows: confirm that it does).
- **Soak sites.** From the poll if it has named five by the end of its first week; otherwise sites the team itself uses every month (its own bank, utility, telecom or SaaS invoices), recorded in the decision log. The soak does not wait for the full demand test.

## Testing approach

- Interpreter: unit tests against the pure core with a fake page adapter; fixture pages in `fixtures/` for locator and wait behaviour; Playwright end-to-end against the fixtures and the spike sites.
- Schema: one JSON Schema, validated on both ends; a test that the plain-language view the extension renders matches the steps.
- Backend: integration tests for pairing, ingest and the missed-run detector; a scheduled self-check that runs the audit job against synthetic runs.

## Phase 1 gate (end of week 11)

- Soak passed with zero silent failures.
- The store has accepted the build, or has given specific objections with a credible fix inside two weeks of work.
- Session-lifetime table has at least two weeks of data for the pilot sites.
- Decision: go to phase 2, extend the soak, or stop.

---

# Phase 2: Hand-built pilot (weeks 12 to 18)

Owner: R3 operates, R1 and R2 fix what the pilot finds. Seven weeks, calendar-bound.

## Goal

Five to ten paying pilot users run real workflows. We learn whether they pay a second month, whether workflows survive four weeks, and what support really costs.

## Setup (weeks 12 to 13)

- Convert deposit holders, best fit first, to at most 10 pilots. The $20 deposit is credited against the first month at $15; the $39 group stays at $39 if that is what they saw.
- Onboarding call per user (45 minutes): install, allow one site, watch them describe the job, take over their screen and build the workflow ourselves from a recording made with the production recorder. The user approves it on their device, as the product intends.
- Cap: three workflows per pilot user. Focus beats breadth.
- Instrumentation live from the first run: run outcomes, sign-in requests per site, repairs, support minutes per user, workflow liveness.
- **Notices in the pilot:** success notices for the first two runs of each workflow, then off; failure, sign-in and missed-run notices always on (`harden-run-correctness`). Daily jobs must not produce a daily email that people learn to ignore.
- **Price groups:** the $39 group gets the same product as the $15 group, because the pro features arrive in phase 5. Tell them so before they convert, offer them $15, and report the two groups separately at the gate. A $39 visitor who converts at $15 still counts as willing to pay at $39 for the demand-test record, not for the pilot gate.
- Before the first pilot user's data lands, close the hosting items in decision-log 010.

## Operation (weeks 14 to 17)

- Weekly 15-minute check-in per user. Ask one standing question: "What did it ask you to do this week that annoyed you?" In the first check-in also ask: "Where do you notice a message within 10 minutes?" Record the app named, and each time a user missed a notice; both feed the notice-channel options in Final Plan section 2.18.
- Every failure is triaged the same day: our bug, site change, or user error. Log it.
- Support minutes are logged in half-hour blocks, in two buckets: **setup** (onboarding, building the workflow, first runs) and **ongoing** (everything after the workflow is approved and scheduled). Only the ongoing bucket feeds the pricing gate; phase 3 is meant to remove most of the setup bucket, and the setup number is the baseline it is measured against.
- Nothing is silently fixed for a user: every fix becomes a workflow version with a note, mirroring the product's own rules.

## Gate metrics (week 18)

| Metric | Gate |
| --- | --- |
| Second-month payment | At least half of active pilots pay |
| Workflow liveness at four weeks | At least 70% of pilots' workflows still run on schedule |
| Ongoing support minutes per paying customer per month | Measured and compared against the price; the Final Plan's $12 example sets the ceiling. Setup minutes are reported next to it, not counted in it |
| Repairs per workflow per month | Measured; feeds the phase 4 self-service repair priority |

**Small numbers.** With five to ten pilots, "half pay" is decided by one or two people. The gate meeting reads every number together with the reasons each user gave (the check-in notes and cancellation answers), and a result within one user of the threshold is treated as undecided: extend the pilot by four weeks rather than pass or stop on it.

## Gate decision (week 18)

- Pass: start phase 3, with the AI vendor decision made in the same meeting.
- Weak pass (liveness good, payments weak): revisit price or group before building more.
- Fail: stop, or run one narrowed pilot repeat if a single clear cause explains it.

## What phase 2 must produce for phase 3

A library of real recordings with the questions we had to ask by hand. Those become the AI teaching loop's test set: the AI is ready when it asks no worse questions than we did.

---

# Phases 3 to 6: outline

Sizes assume the same team. Each keeps its gate from the Final Plan.

| Phase | Size | Key work | Gate |
| --- | --- | --- | --- |
| 3. AI teaching | 6 to 8 weeks | Recording analysis, drafting, self-test loop, at most three questions, readiness check, device approval screen. One drafting core behind a provider interface, delivered in this order: copy and paste (route D, cheapest, works with any chat), own API key (route B), hosted AI (route A, vendor contracted with an EU data processing agreement), then the Claude chat connector (route C: remote MCP server with OAuth). ChatGPT and Gemini connectors follow in phase 4 or later, when their availability allows. Every route is measured separately against the gate | 7 of 10 new users get a working Fetch workflow without our help, on the hosted route; the other routes report their own rate |
| 4. Repair, Watch, launch | 4 to 5 weeks | Repair flow with approval, Watch workflows, real billing, the free plan and its measurements (upgrade share, AI route per user, support minutes on free users), web app completion, security review, privacy documents (including the own-AI routes), public listing | Support minutes per paying customer are within what the price covers |
| 5. Write workflows | 6 to 7 weeks | Move with approvals, upload step, forwarded-email and webhook triggers (remember Gmail's verification link and sender checks), document reading | A pilot with no wrong or duplicate saves |
| 6. Options | By evidence | Companion extension, templates, Edge, integrations, more notice channels (cloud runs are not planned: decision-log 006) | Each option's own condition from Final Plan section 2.18 |

Public launch lands around week 27 to 29 after a clean run through phases 3 and 4 (phase 3 starts in week 19).

---

# What could change this plan

- **The poll scatters.** Gate B fails and there is no group. The honest response is stopping, not widening.
- **A spike fails badly.** For example, all five target sites need trusted input. That flips the `debugger` decision, which changes the permission story and the landing page claims. Handle it in the phase 0 gate meeting, not later.
- **The store is slow or refuses.** The submission in week 7 is early on purpose. If objections arrive, weeks 8 to 10 absorb them; if the appeal fails, the stop rule applies and the desktop-app alternative would be a new planning round.
- **Pilot users churn because of sign-ins.** That is data for the session-lifetime problem, and it would pull the password-manager hand-off forward (cloud runs would not help: a hosted browser asks for sign-in too). It is a pricing and positioning problem more than a build problem, so it goes back to the Final Plan's decisions rather than into silent scope creep.
