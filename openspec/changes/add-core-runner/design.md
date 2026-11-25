## Context

The product contract exists as ten capability specs under `openspec/specs/`; nothing is implemented. This change builds phase 1 of the implementation plan: the core runner plus the minimal backend, worked by three engineers in parallel workstreams (extension, backend, product support). It ends at the phase 1 gate: three real hand-written Fetch workflows running on schedule for two weeks with no silent failure. The Web Store submission and the production recorder are later changes; both depend on what this change proves.

Constraints that shape everything: read-only v1 (the interpreter refuses write steps), no AI at run time, no `debugger` permission, device is the source of truth, EU hosting, and workflows must stay user-authored data for Web Store policy.

## Goals / Non-Goals

**Goals:**

- A working end-to-end path: schedule fires → run executes with checks → result reaches the backend → missed runs get an email.
- Failure behavior you can trust: every run ends in an explicit terminal state; drills prove the resume paths.
- A test setup that makes the interpreter's rules cheap to verify (fixtures, no live Chrome for unit tests).
- A backend small enough to be understood by one person in an afternoon.

**Non-Goals:**

- Recorder, AI drafting, repair, teaching loop (next change and phase 3).
- Watch workflows, billing, web app beyond device/status/run history.
- Web Store listing, privacy policy publication, analytics.
- Any write capability, cloud runs, email/webhook triggers.

## Decisions

1. **pnpm monorepo, one repo.** `packages/workflow-schema`, `packages/interpreter`, `apps/extension` (WXT), `apps/backend`, `fixtures/`. Alternative — separate repos per app — was rejected because the schema is shared by extension and backend and schema drift is exactly the failure the parity requirement forbids. CI runs typecheck, unit tests and the parity test on every push; trunk-based development with short-lived branches.

2. **Interpreter is a pure core behind a `PageAdapter` port.** The step engine (state machine, locator ranking, expected checks, `onFail`) knows nothing about `chrome.*`; the extension supplies an adapter (open tab, dispatch events, read DOM, wait via observers). Why: the adapter is what makes fixture unit tests possible (spec requirement) and keeps the state machine honest. Alternative — Playwright everywhere — was rejected as too slow for the feedback loop the resumable state machine needs; Playwright is used at the integration layer against `fixtures/` static sites.

3. **Run state lives in `chrome.storage.local`, saved after every step.** Small payloads, survives service worker death and Chrome restarts, no schema migration burden. IndexedDB is the fallback if run payloads grow (large extracted tables), decided during the soak. The queue of pending runs is persisted the same way, which is what makes it restart-safe.

4. **Runner host: service worker first, offscreen document behind a flag.** Final Plan 2.6 names the offscreen document as the fallback if the spike shows steps being cut off. Building both paths from the start is cheap because all step execution already sits behind the adapter; a build flag switches the host. Spike 5 data decides which ships.

5. **Backend: Fastify + Drizzle + PostgreSQL, job queue on the database.** No Redis, no broker: the missed-run detector and reconciliation run on a database-backed scheduler with minute-level precision, which is all they need. Alternatives: NestJS (too much structure for a deliberately small backend), Redis/BullMQ (one more EU-hosted dependency for no gain). Migrations via Drizzle from day one.

6. **Hosting: one Hetzner VM in the EU for the API, managed PostgreSQL in an EU region (Neon or Hetzner-managed), transactional email from the product's own domain via Postmark or Resend (final choice at M2.3, hidden behind a mailer interface).** Alternatives: self-managed Postgres on the VM (rejected: backups and upgrades are someone's week), Fly.io (equally fine; Hetzner chosen for predictable cost and EU data residency).

7. **Accounts: email + password with TOTP two-factor; pairing via a one-time code typed into the extension.** The pairing code keeps the web app optional and makes "which device is this" explicit. Alternatives: magic-link-only (no second factor story), OAuth (heavier than needed for v1).

8. **Cron parsing with a library (croner) that handles timezones and DST.** Hand-rolled cron is a known trap; the schedule spec's timezone requirement makes DST correctness non-negotiable.

9. **The three soak workflows are hand-authored JSON in `apps/extension/workflows/`, loaded through a dev-only import command in the side panel.** The plan mandates hand-written workflows for phase 1; importing them through the real load path (validate → approve on device → schedule) exercises the whole pipeline a recorder will later feed. Alternative — build the recorder first — was rejected: the soak's findings (which locators hold, which download method applies) should shape the recorder, not the other way round.

10. **Fixture sites are static HTML in `fixtures/`, served by a tiny test server, mutated on purpose in tests.** A fixture with a deliberately drifted button verifies the fallback-warning path deterministically; HAR recordings were rejected as brittle and unreadable in review.

## Risks / Trade-offs

- [Service worker killed mid-run leaves half-applied state] → state is saved only at step boundaries; resume validates against the page; soak drills kill the SW deliberately.
- [Alarm throttling or loss leaves a schedule silent] → alarms are recreated from stored schedules on every start (spec requirement); the backend reconciliation catches a run that vanished anyway.
- [`chrome.downloads` watch method gives metadata only] → per-site method table maintained from soak results; MIME/size assertions use metadata where bytes are unavailable.
- [Database-backed queue lags under load] → irrelevant at pilot scale (dozens of runs/day); LISTEN/NOTIFY is the escape hatch.
- [Three people on a greenfield monorepo create drift] → CI gates (typecheck, unit, parity) on every push; decisions in this file; decision log per the working rules.
- [Sign-in email becomes noise] → grouped early check and badge-first design; emails only for state changes, not reminders.

## Migration Plan

Greenfield: no users, no data to migrate. The database starts on Drizzle migrations; the extension ships unpacked during the soak. Rollback is branch reverts; the only external state is the Postgres instance, which is disposable before the pilot.

## Open Questions

- Email provider: Postmark vs Resend, decided at M2.3 with deliverability and EU data processing as criteria.
- Does the offscreen host ship? Spike 5's background-behaviour matrix decides; the flag exists either way.
- Exact soak sites: chosen from demand-test poll answers in week 1 (Final Plan 2.16).
- Managed Postgres vendor: Neon vs Hetzner-managed, decided at M2.1 by backup tooling and restore drill results.
