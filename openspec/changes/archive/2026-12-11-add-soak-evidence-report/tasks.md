## 1. Wire and storage (phase 1, before the soak starts)

- [x] 1.1 Check the step log and waiting-entry wire: does a download step's entry carry the capture method, and does a waiting entry carry the site origin? Record the answer here; add only the missing fields (interpreter `runState.ts` / extension mapping / backend `stepLogEntrySchema`), with contract tests on both ends

  **The answer (checked 11 Dec 2026):** BOTH fields were missing. The capture method existed only as the free-text note `download method: fetch` (`machine.ts` `logger.note`, merged into the entry's `warnings` — the backend had to parse prose), and neither the interpreter's `waiting` record nor any wire shape carried a page origin. Added: `StepLogEntry.captureMethod` (`runState.ts`, set by the download executor via the outcome, mapped in `runCurrentStep`); `waiting.origin` — scheme + host only (`machine.ts` `waitForUser`/`waitingOriginOf`, all four wait sites); extension `RunResultOutboxEntry.waitingOrigin` + wire `StepLogEntry.captureMethod` (`stores.ts`, `reporting.ts`, `lib/backend.ts`); backend `stepLogEntrySchema.captureMethod` (enum, rejected on non-download steps) and `runResultEntrySchema.waitingOrigin` (rejected on non-waiting statuses). Contract tests: interpreter `machine.test.ts`/`downloads.test.ts`, extension `backend.test.ts`/`reporting.test.ts`, backend `soak-storage.test.ts` (400s on misuse, stored columns).
- [x] 1.2 Migration: `run_waits` (run id, kind, site origin, started, ended), `device_contact_days` (device, day, count), `step_logs.capture_method`; retention job prunes the first two with run history

  `0017_thankful_justice.sql` (plus the partial unique index `run_waits_run_kind_open_unique` — one OPEN wait per run and kind). Retention deletes waits opened before the cutoff and contact-day rows strictly before the cutoff's day, beside the step logs (`src/jobs/retention.ts`, pinned in `retention.test.ts`).
- [x] 1.3 Ingest opens and closes waits (`src/ingest/apply.ts`), idempotent on re-delivery; tests for wait→success, wait→expired, double delivery, out-of-order delivery

  A waiting entry opens the run's row for its kind unless one already exists (re-delivery is a no-op) or the run was already terminal (stale, out-of-order); any other status closes the open rows. Arrival instants are the wait's start/end. Tests in `soak-storage.test.ts`.
- [x] 1.4 Heartbeat route upserts the day counter; test that no per-contact time is stored

  `src/routes/sync.ts` upserts `device_contact_days (device_id, day, count)` with `count + 1` first thing in the handler. The test asserts one row after three contacts and checks `information_schema.columns` for the table: exactly `device_id`, `day`, `count` — no timestamp column exists.

## 2. Definitions and report

- [x] 2.1 `src/soak/`: pure definitions — silent failure, signed-in span (expired waits start none, open spans, the too-few median), method counts, contact rates — pinned by seeded fixture tests, one per scenario in the delta specs

  `src/soak/types.ts` (plain input rows) + `src/soak/metrics.ts` (auditExpectedRuns, siteSessionStats, downloadMethodTable, deviceContactStats, offlineEmailCounts; `MEDIAN_MIN_SPANS = 3`, `CONTACTS_PER_DAY_AT_CADENCE = 96`). Fixture tests `tests/unit/soak-metrics.test.ts` — one per spec scenario (one unsettled run, device switched off, two requests a week apart, too few spans, mixed methods, idle Chrome for a day) plus expiry/open-span/per-account-and-site/withdrawn/unattributed cases and the retention refusal.
- [x] 2.2 `scripts/soak-report.ts` (`pnpm soak-report --since --until [--account] [--csv]`): loads rows, calls `src/soak`, renders Markdown and CSV; refuses windows older than retention with a named error

  `pnpm --filter @bwa/backend soak-report --since <date|iso> [--until <date|iso>] [--account <email>] [--csv] [--out <path>]` (script entry in `apps/backend/package.json`). `--account` resolves the email exactly like the pilot CLIs; the refusal names the retention limit and the oldest reportable start. Renders are exported for the fixture tests; the direct-run guard keeps imports DB-free.
- [x] 2.3 Integration test: a two-week synthetic soak (three workflows, a sign-in wait, a switched-off weekend, an expired run) reproduces a hand-computed report

  `tests/soak-report.test.ts`: 14 days, 14 expected runs (one silent failure, one awaiting-device, one withdrawn), the week-apart sign-in pair (closed 7-day span + one open), the expired wait (no span), 4 fetch + 1 watch vs 2 blob-catch vs 3 unattributed downloads, 12×96 contacts across a switched-off weekend plus a sparse second device, one offline email — asserted through the script's own loader and both renderers.

## 3. Docs and hand-off

- [x] 3.1 `docs/pilot/soak-report-template.md`; point `add-core-runner` 10.3, 10.5 and 10.6 at the command; privacy policy sentence on daily contact counts and wait origins

  The template mirrors the Markdown render section by section with the definitions footnoted and the run commands. `add-core-runner` 10.3/10.5/10.6 carry HTML comments naming the command and which section feeds which number. The privacy policy's "What leaves your device only if you pair" now states the per-day heartbeat counter (day and count, never per-contact times), the waiting-period record (site address only, start and end) and the download's capture method — each marked as shipping with this build.
- [x] 3.2 Owner-tasks §5: run the report weekly during the soak and attach it to the gate report

  New owner task 5.3a (why: retention deletes the detail after 30 days; the report itself refuses shrunken windows) with the exact server command; 5.6 now says to attach the weekly reports as the gate evidence.
