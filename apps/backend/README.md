# @bwa/backend

Fastify + Drizzle + PostgreSQL + pg-boss API for WebChores: Browser Workflow Automation
(decisions 12–14). The scaffold (tasks 9.1–9.3) owns: the database schema +
migrations, accounts (Better Auth: email+password, email verification, password
reset, optional TOTP with backup codes), device pairing, and the pinned
`/api/v1` contract with typed validation. Waves 9.4–9.9 added sync/backup,
schedule registration + expected runs, ingest, the missed-run detector and
email/retention jobs on top of it.

```
src/
  env.ts              zod-parsed environment (DATABASE_URL, AUTH_SECRET, …)
  server.ts           buildApp(): Fastify + Better Auth + routes + (opt) pg-boss
  main.ts             listen() entry (pnpm dev / node dist)
  boss.ts             pg-boss lifecycle + queue names (no workers yet)
  pairing.ts          code gen/hash/single-use + device-token issuance/lookup
  device-removal.ts   the ONE remove-device-and-withdraw path (9.12) — shared by
                      unpair (session DELETE) + uninstall (capability GET)
  static-spa.ts       @fastify/static SPA serving when the dist dir exists (9.12)
  rate-limit.ts       fixed-window failure limiter (pairing 429s)
  auth/
    auth.ts           Better Auth instance (emailAndPassword, emailVerification, twoFactor)
    mailer.ts         Mailer INTERFACE (console today; Postmark in 9.8)
    console-mailer.ts logs emails to stdout; captures .sent for tests
  db/
    client.ts         createPool/createDb factories (no import-time env)
    schema.ts         drizzle-kit entry → re-exports schema/auth.ts + schema/app.ts
    schema/auth.ts    Better Auth tables (user, session, account, verification, two_factor)
    schema/app.ts     product tables (devices, pairing_codes, workflows, runs, …)
    migrate.ts        `pnpm db:migrate` — applies ./drizzle SQL files
  routes/
    helpers.ts        requireUser (session), requireDevice (bearer), validateBody (zod), HttpError
    schemas.ts        the pinned request schemas (zod) — contract source of truth
    devices.ts        pairing + device list + unpair (+ ping + uninstall capability route)
    ingest.ts         POST /api/v1/ingest      → applyIngestEntries (9.6)
    sync.ts           sync/schedules (9.5), sync/backup GET+POST (9.4)
    workflows.ts      GET /workflows, /workflows/:id/runs, /runs/:id (session, account-scoped)
    health.ts         GET /api/v1/health
  sync/
    backup.ts         account backup replace + restore payload (9.4)
    registrations.ts  per-device full-state schedule registration (9.5)
    horizon.ts        extendExpectedRunHorizon — registrations → expected_runs (9.5)
  ingest/
    apply.ts          run-result/sign-in entry application (9.6)
  jobs/
    alerts.ts         the Alerts INTERFACE + LogAlerts default (9.7)
    alerts-webhook.ts WebhookAlerts — POSTs alerts to ALERTS_WEBHOOK_URL (9.12)
tests/
  helpers/test-db.ts  per-FILE throwaway Postgres database + migrations
  helpers/test-app.ts buildTestApp with capturing ConsoleMailer
  helpers/totp.ts     RFC 6238 generator (the fake authenticator app)
  helpers/sync-fixtures.ts  verified account/device + ingest entry factories
  auth-flow.test.ts   signup→verify→login, reset, TOTP + backup codes
  pairing.test.ts     pair/ping/401/rate-limit/reuse/unpair-withdrawal/scoping
  uninstall.test.ts   the capability route (9.12): remove+withdraw, 401s, idempotence, limit
  static-spa.test.ts  SPA serving + fallback + API-untouched + missing-dir boot (9.12)
  contract.test.ts    the pinned contract (validation + implemented handlers)
  sync-backup.test.ts backup round trip, full-state replace, device-scoped approvals
  sync-schedules.test.ts  registration → expected runs, withdrawal, revival, scoping
  sync-horizon.test.ts    horizon units: DST edges, idempotence, caps, scope
  ingest.test.ts      run/log storage, expected-run matching, notices, idempotency
  workflows-read.test.ts  session read routes: scoping, pagination, logs
  jobs.test.ts        pg-boss boots, queues exist, off by default
  unit/pairing.test.ts code/token/limiter units (no DB)
  unit/alerts-webhook.test.ts WebhookAlerts units with fake fetch (no DB, 9.12)
  database-skip.test.ts loud sentinel explaining DB skips
drizzle/              generated SQL migrations (committed, never push-at-boot)
docker-compose.dev.yml  postgres 16 (+ optional adminer via `--profile tools`)
```

## Setup

```sh
docker compose -f apps/backend/docker-compose.dev.yml up -d postgres
cp apps/backend/.env.example apps/backend/.env   # then export or direnv it
pnpm --filter @bwa/backend db:migrate            # apply committed migrations
pnpm --filter @bwa/backend dev                   # tsx watch, listens on :3000
```

Environment (see `.env.example`): `DATABASE_URL` (plain Postgres string —
production is Ubicloud on Hetzner, nothing vendor-specific in code),
`AUTH_SECRET` (≥32 chars), `BASE_URL`, `PORT`, `MAILER=console|postmark`,
`WEB_ORIGIN`, `JOBS_ENABLED` (starts pg-boss + creates queues; deploy wave 9.12
owns production), `LOG_LEVEL`, `PAIRING_MAX_FAILURES`, `PAIRING_FAILURE_WINDOW_MS`.

Scripts: `dev` · `build` (tsc → dist/) · `typecheck` · `test` ·
`db:generate` (drizzle-kit, writes drizzle/*.sql — commit the result) ·
`db:migrate` · `db:studio`.

## Tests

```sh
# with a database: full suite (108 tests, ~5s)
docker compose -f apps/backend/docker-compose.dev.yml up -d postgres
TEST_DATABASE_URL=postgres://bwa:bwa@localhost:54321/bwa_dev \
  pnpm --filter @bwa/backend test

# without: units run, the DB-backed files skip LOUDLY (sentinel test explains)
pnpm --filter @bwa/backend test
```

Mechanism: every test file creates its own throwaway database
(`bwa_test_<label>_<rand>`) against the `TEST_DATABASE_URL`/`DATABASE_URL`
server — drop → create → apply `./drizzle` migrations → teardown. No shared
state, no truncation races, parallel forks are isolated. Sign-up flows drive
the real HTTP surface via `app.inject()`; the ConsoleMailer captures
verification/reset tokens in `mailer.sent`; a local RFC-6238 implementation
plays the authenticator app for TOTP.

## The API contract (pinned — the extension wave builds against this EXACTLY)

All routes under `/api/v1`. Device routes take
`Authorization: Bearer <deviceToken>`; the token is 32 random bytes base64url
(43 chars), issued once at pairing, stored sha256-hex with a unique index, and
identifies the account for every device-scoped query. Web routes take the
Better Auth session cookie.

| # | Route | Method | Auth | Request | Response |
|---|-------|--------|------|---------|----------|
| 1 | `/api/v1/devices/pair` | POST | none | `{ code }` | 200 `{ deviceToken, deviceId }` · 401 invalid/expired/used · 429 too-many-attempts (per-IP failures) |
| 2 | `/api/v1/devices/pairing-code` | POST | session | — | 200 `{ code: 'XXXX-XXXX', expiresAt }` — single use, 10 min, stored HMAC-hashed |
| 3 | `/api/v1/devices` | GET | session | — | 200 `{ devices: [{ id, name, createdAt, lastSeenAt, status }] }` |
| 4 | `/api/v1/devices/:id` | DELETE | session (owner) | — | 200 `{ ok: true }` — marks removed + withdraws registrations & expected runs · 404 unknown/foreign/already-removed |
| 5 | `/api/v1/ingest` | POST | device | `{ entries: [...] }` (below) | 200 `{ accepted: n }` — per-entry tx (9.6) · 400 validation (strictObject, extra field = contract drift) |
| 6 | `/api/v1/sync/schedules` | POST | device | `{ schedules: [{ workflowClientId, workflowName, trigger, workflowVersion }], withdrawn: string[] }` | 200 `{ ok: true, withdrawnWorkflows: [{ clientId, name, withdrawnAtIso }] }` — full-state replace per device + horizon extension (9.5); one owning device per workflow (design decision 8): registering moves ownership, stale re-registrations of moved schedules are dropped and returned; invalid trigger shape → 400 |
| 7 | `/api/v1/sync/backup` | POST | device | `{ workflows: [{ clientId, name, versions, activeVersion, approvals, testCases }] }` | 200 `{ ok: true }` — full-state replace of the ACCOUNT's backup (9.4) |
| 8 | `/api/v1/sync/backup` | GET | device | — | 200 `{ workflows: [...], scheduleOwnerByWorkflow: { [clientId]: { deviceId, deviceName } } }` restore payload — item shape mirrors the POST body; approvals are METADATA; the map names the owning device per scheduled workflow (decision 8, approval screen), unscheduled = absent; POST-back is `{ workflows: response.workflows }` |
| 9 | `/api/v1/workflows` | GET | session | — | 200 `{ workflows: [{ id, clientId, name, activeVersion, lastRun: { id, status, startedAt, finishedAt } \| null }] }` — live (non-deleted) workflows; `activeVersion` = highest stored version |
| 10 | `/api/v1/workflows/:id/runs` | GET | session (owner) | `?limit=1..200 (default 50)&before=<ISO startedAt>` | 200 `{ runs: [RunWithLogs] }` newest first (startedAt DESC, id DESC), keyset on `before` · 404 foreign/unknown/deleted · 400 bad query |
| 11 | `/api/v1/runs/:id` | GET | session (owner) | — | 200 one `RunWithLogs` · 404 foreign/unknown |
| + | `/api/v1/devices/ping` | GET | device | — | 200 `{ deviceId, accountId, name, lastSeenAt }` — added diagnostic route; refreshes `lastSeenAt` |
| + | `/api/v1/devices/uninstall` | GET | capability token in query | `?token=<deviceToken>` | 200 tiny plain-text page — device removed + registrations/expected runs withdrawn (task 9.12); idempotent for a removed device · 401 `{error}` unknown token (rate-limited like pairing) · 429 too many failures |
| + | `/api/v1/health` | GET | none | — | 200 `{ ok: true }` |

`RunWithLogs = { id, clientRunId, deviceId, status, triggerKind, scheduledDueTime,
startedAt, finishedAt, logs: [{ seq, stepId, type, status, startedAt, finishedAt,
locatorMatched, checks, error }] }` — logs are metadata only (no page content,
privacy spec), ordered by `seq`. Keyset caveat: two runs started at the exact
same millisecond can straddle a page boundary (documented in
`src/routes/workflows.ts`).

Better Auth is mounted catch-all under `/api/auth/*` (sign-up
`POST /api/auth/sign-up/email`, sign-in `POST /api/auth/sign-in/email`,
verify-email link `GET /api/auth/verify-email?token=…`, reset
`POST /api/auth/request-password-reset` + `POST /api/auth/reset-password`,
2FA `POST /api/auth/two-factor/enable|verify-totp|verify-backup-code`).

**Ingest entries** mirror the extension outbox union exactly (zod-validated,
`strictObject` — extra fields 400 so contract drift surfaces immediately):

- run result: `{ id, kind?: 'run-result', runId, workflowClientId,
  workflowName, status: 'succeeded'|'failed-and-notified'|'expired-missed'|
  'skipped-duplicate'|'stopped-by-user'|'sign-in-requested'|'ask-human',
  startedAt, finishedAt: string|null, scheduledDueTime: string|null,
  triggerKind: 'schedule'|'on-demand', noticeWanted: boolean,
  log: StepLogEntry[] }` — statuses 'sign-in-requested'/'ask-human' are the
  WAITING states (the run is not over; no run notice yet, the terminal entry
  for the same `runId` follows later and last-write-wins).
- sign-in request: `{ id, kind: 'sign-in-email', payload: { sites: string[],
  reason: 'run'|'early-check', raisedAt, extId?: string } }` — `extId` is the
  device's extension id for the sign-in email's bring-forward deep link.
  OPTIONAL: the extension does NOT send it yet (a follow-up extension wave
  adds it); the backend accepts and forwards it verbatim into the email job.
- `StepLogEntry = { stepId, type, status, startedAt, finishedAt,
  locatorMatched: string|null, checks: [{ name, passed, expected? }],
  error? }` — NO page content anywhere (privacy spec; strictObject rejects
  page-content-shaped extras at validation). Body limit 10 MiB for
  offline catch-up batches.

Error shape: every failure is JSON — `{ error: '<code>', details? }` with codes
`unauthorized` (401), `invalid-or-expired-code` (401), `too-many-attempts`
(429, plus `retry-after` header), `device-not-found` (404), `validation-error`
(400, `details.issues[]`), `not-implemented` (501), `not-found` (404),
`internal-error` (500).

## Data model (what later waves must know)

All rows are account-scoped (directly or via device); all instants are
`timestamptz`; ids are `uuid default gen_random_uuid()`. Migration 0000 creates
everything.

- **Better Auth tables** (`schema/auth.ts`, generated with `auth generate` for
  better-auth 1.7.28): `user`, `session`, `account`, `verification`,
  `two_factor`. Property names are load-bearing for the adapter. Feature code
  never touches these directly — go through `auth.api.*`.
- `devices` — id, **account_id** (FK user), name, **token_hash** (unique;
  sha256 hex of the bearer token), status ('active'|'removed'), created_at,
  last_seen_at, removed_at. Unpair flips status (token lookup filters
  `active`), never deletes — run history survives.
- `pairing_codes` — id, account_id, code_hash (HMAC-SHA256 keyed with
  AUTH_SECRET; codes are short human secrets), expires_at, used_at, created_at.
  Redemption is an atomic conditional `UPDATE … WHERE used_at IS NULL` inside a
  transaction.
- `workflows` — id, account_id, **client_id** (device-local workflow id),
  name, deleted_at; unique (account_id, client_id).
- `workflow_versions` — id, workflow_id, version int, doc jsonb, imported_at;
  unique (workflow_id, version).
- `device_workflow_approvals` — (device_id, workflow_id, version) unique,
  approved_at. **Approvals are device-scoped on purpose**: a restored workflow
  arrives unapproved on the new device (9.4 must not copy approvals).
- `runs` — id, device_id, workflow_id, **client_run_id**, status (the 7
  terminal/waiting states), started_at, finished_at, scheduled_due_time,
  trigger_kind, notice_wanted, occurrence_identity, notice_sent_at; unique
  **(device_id, client_run_id)** ← ingest idempotency key (9.6).
- `step_logs` — id, run_id, seq, step_id, type, status, started_at,
  finished_at, locator_matched, checks jsonb, error; unique (run_id, seq).
  Retention job (9.9) deletes these after 30 days.
- `schedule_registrations` — id, device_id, workflow_id, trigger jsonb,
  workflow_version, **withdrawn_at**; unique (device_id, workflow_id). Live row
  = withdrawn_at null. Re-registration revives the row (9.5 does full-state
  replace per device: withdraw missing, upsert present).
- `expected_runs` — id, schedule_registration_id, workflow_id, device_id,
  due_time, **identity**, late_window_end, state
  ('expected'|'received'|'missed-notice-sent'|'received-after-notice'), run_id,
  **withdrawn_at**; unique (device_id, identity). The detector (9.7) sweeps
  `state='expected' AND late_window_end < now − grace AND withdrawn_at IS NULL`.
- `email_log` — id, account_id, recipient, kind
  ('run-notice'|'failure'|'sign-in'|'missed-run'|'grouped-sign-in'), subject,
  provider_message_id, status ('sent'|'failed'), failure_reason, created_at.
  Written by the mailer wave (9.8).

## Where the later waves plug in

- **9.4 backup/restore — DONE** → `src/sync/backup.ts`
  (`replaceAccountBackup` / `getAccountBackup`), handlers in
  `src/routes/sync.ts`. Envelope + approval semantics below.
- **9.5 schedules — DONE** → `src/sync/registrations.ts`
  (full-state replace) + `src/sync/horizon.ts`
  (`extendExpectedRunHorizon` — also called hourly by the reconciliation
  sweep; see the Jobs section).
- **9.6 ingest — DONE** → `src/ingest/apply.ts` (`applyIngestEntries`),
  handler in `src/routes/ingest.ts`. Idempotency model below.
- **9.10 web app** → sign-up/sign-in/TOTP against `/api/auth/*`, pairing-code +
  device management against routes 2–4 (session cookie), workflow/run
  dashboards against routes 9–11 (session cookie, account-scoped; shapes in
  the table above).

## Sync & ingest waves (9.4–9.6) — wire-format decisions

**Backup (9.4, `src/sync/backup.ts`).** POST is a FULL-STATE replace at the
ACCOUNT level: submitted workflows are upserted by (accountId, clientId) with
ALL their versions (rows whose version is absent from the payload are
deleted); account workflows the payload does NOT mention are soft-deleted
(`deletedAt`, history survives, a reappearing clientId revives). Because the
schema is frozen (no testCases / activeVersion columns), each version's jsonb
`doc` stores an ENVELOPE `{ doc, testCases, active?: true }` — the workflow
document verbatim (the device is the source of truth; the backend does not
re-validate doc shape), the workflow-level test cases, and the device-reported
active version as a marker on that version's row. GET unwraps the envelope and
returns the POST wire shape, so a restore response can be POSTed back
unchanged. Approvals are stored DEVICE-scoped (replacing only the calling
device's rows) and returned on GET as METADATA — latest `approvedAt` per
(workflow, version) aggregated across the account's devices: **restored
versions arrive unapproved on the new device; the restoring device decides
approval.**

**Schedules + expected runs (9.5, `src/sync/registrations.ts` +
`src/sync/horizon.ts`).** POST is full-state per DEVICE: payload schedules
upsert registrations (trigger validated with the shared `scheduleTriggerSchema`
→ 400 on drift, stored verbatim), registrations absent from the payload or
listed in `withdrawn` are stamped `withdrawnAt` together with their still-open
expected runs; re-registration revives the row and un-withdraws its still-open
expected runs. Disabled/deleted workflows need no server rule — the device
simply stops sending them (absent → withdrawn). After the replace, the
horizon extension expands every live registration into `expected_runs` rows
(`state='expected'`, `lateWindowEnd` from the trigger's late window) with the
SHARED occurrence code in the trigger's timezone — the exact instants the
device arms alarms for. Horizon rules: window `[from, now + 7 days)`, where
`from = max(now, the registration's highest materialized due time)` — a
per-registration watermark, so calls only APPEND; bounded by
`maxOccurrencesPerRegistration` (default 1000, for `* * * * *` crons);
inserts are `ON CONFLICT (device_id, identity) DO NOTHING`, so the function is
idempotent (the hourly reconciliation sweep calls
`extendExpectedRunHorizon({ db, now })`).

**Ingest (9.6, `src/ingest/apply.ts`).** Per entry, one transaction:
workflow upsert by (accountId, clientId) → `runs` upsert by
(deviceId, clientRunId) LAST-WRITE-WINS (waiting entry then terminal entry
for the same runId updates the row) → `step_logs` replaced wholesale (seq =
array index) → expected-run match. There is NO processed-entry table (schema
frozen): re-delivery of the same entry — or the whole batch — is safe because
every effect is naturally idempotent (upsert, delete+insert, conditional
state flips, the `noticeSentAt` marker, queue-level dedupe). Matching uses
the pinned seam: an entry with `scheduledDueTime !== null` matches
`expected_runs` by `(deviceId, occurrenceIdentity(workflowClientId,
dueIso))` — the same identity function the device schedules with; both sides
normalize the instant through `Date.toISOString()` so the identity strings
match byte-for-byte. `state 'expected' → 'received'`;
`'missed-notice-sent' → 'received-after-notice'` (a late real outcome still
lands after a missed-run notice went out); no match (or on-demand) → just
stored. Email jobs enqueue AFTER the entry's transaction commits, through the
jobs wave's `enqueueEmailJob` into the `email` queue (skipped when
JOBS_ENABLED is off; a pending job with the same dedupeKey is never
duplicated):

- terminal run-result entry with `noticeWanted: true` (the email worker sets
  `runs.noticeSentAt` after sending — ingest skips enqueue when it is set):
  `{ kind: 'failure' | 'run-notice', accountId, runId: <stored run uuid>,
  dedupeKey: 'notice:<runId>' }` — `'failure'` iff status is
  `failed-and-notified`. Waiting statuses (`sign-in-requested`,
  `ask-human`) never enqueue here.
- sign-in-email entry: `{ kind: 'sign-in' | 'grouped-sign-in', accountId,
  sites, extId?, dedupeKey: 'signin-email:<entryId>' }` — `'sign-in'` for
  reason `'run'`, `'grouped-sign-in'` for `'early-check'`; empty `sites`
  enqueue nothing (the worker would reject the payload).
- (`missed-run` jobs are the 9.7 detector's — see the Jobs section.)

**Read routes (9.10's data source, `src/routes/workflows.ts`).** Shapes are
in the contract table (rows 9–11). Two honest compromises on the frozen
schema: `activeVersion` in GET /workflows is the highest STORED version (the
device-reported value lives only in the backup envelope), and pagination is a
`startedAt` keyset (same-millisecond runs can straddle pages).



## Gotchas (learned the hard way, encoded here)

- **Fastify 5 route hooks must be async functions** — a sync `preValidation`
  hook hangs `app.inject` (wrapThenable receives undefined). All hooks in this
  backend are async and wrapped in arrays.
- Better Auth's Drizzle adapter maps columns by *property name* — regenerate
  `schema/auth.ts` with `pnpm dlx auth generate` after adding plugins, and keep
  property names stable.
- drizzle-kit `generate` never connects; `db:migrate` applies
  `./drizzle/*.sql`. Deploy (9.12) runs migrations explicitly — never at boot.
- pg-boss creates/migrates its own `pgboss` schema on first `start()`; its
  tables are intentionally NOT in `./drizzle`.
- Pairing codes hash with HMAC(key=AUTH_SECRET) because 8 human chars are
  brute-forceable offline; device tokens (256-bit) use plain sha256.
- `devices.name` is the constant "Browser extension" — the pinned schema has
  no name column on pairing_codes; if device naming is wanted, add a
  `device_name` column in a NEW migration (never edit `0000_*.sql`).

## Jobs (tasks 9.7–9.9, 9.11 — the jobs wave; read-on for 9.12 deploy)

All job code lives in `src/jobs/*`; the email bodies in `src/email/compose.ts`
and the Postmark transport in `src/auth/postmark-mailer.ts`. pg-boss workers
register in `src/jobs/register.ts` (`startWorkers`), called by `buildApp`
right after `startJobs()` whenever jobs are on. Business logic sits in the
exported `run*` functions (`runMissedRunDetection`, `runReconciliation`,
`runSelfCheck`, `runRetention`, `processEmailJob`) — the worker handlers are
thin shells, so tests drive the exact production path synchronously.

### Worker registration pattern

```
startJobs(databaseUrl, onError)          # src/boss.ts — lifecycle + QUEUES
  └─ startWorkers(boss, { db, mailer, env, alerts?, log? })
       ├─ registerEmailWorker   → boss.work(QUEUES.email,        { batchSize: 1 }, …)
       ├─ boss.work(QUEUES.missedRunDetection)  → runMissedRunDetection
       ├─ boss.work(QUEUES.reconciliation)      → kind 'reconcile' | 'self-check'
       ├─ boss.work(QUEUES.retention)           → runRetention
       └─ boss.schedule(...) for each cron below (upsert per (name, key))
```

`buildApp` returns `workers` on `AppHandle`; `close()` stops workers before
boss. The four queue names from the scaffold are unchanged.

### Crons (pg-boss `schedule`, all env-tunable, UTC)

| Queue | Payload | Env | Default |
|---|---|---|---|
| `missed-run-detection` | `{kind:'sweep'}` | `JOBS_MISSED_RUN_CRON` | `*/10 * * * *` |
| `reconciliation` | `{kind:'reconcile'}` | `JOBS_RECONCILIATION_CRON` | `5 * * * *` |
| `reconciliation` | `{kind:'self-check'}` | `JOBS_SELF_CHECK_CRON` | `45 3 * * *` |
| `retention` | `{kind:'sweep'}` | `JOBS_RETENTION_CRON` | `30 3 * * *` |

Other job envs: `JOBS_MISSED_RUN_GRACE_MINUTES` (default 15 — a run may still
arrive this long past its late window before it is reported missed),
`JOBS_RETENTION_LOG_DAYS` (default 30, the privacy-spec default).

### Detector (9.7) and its transactional enqueue

Sweeps `expected_runs` with `state='expected' AND withdrawn_at IS NULL AND
late_window_end < now − grace`, then per row: a conditional
`UPDATE … WHERE state='expected'` claims the row (concurrent passes cannot
double-fire) and the email job is enqueued **in the same SQL transaction**
via pg-boss's `fromDrizzle(tx, sql)` adapter — flip + enqueue commit together
or not at all. Received states are ingest's (9.6), never touched here.
Missed-run payloads: `{kind:'missed-run', accountId, expectedRunId,
dedupeKey:'missed-run:<expectedRunId>'}`.

### Reconciliation (9.7)

Hourly; first extends the expected-run horizon by calling the sync wave's
`extendExpectedRunHorizon` (discovered lazily from `src/sync/horizon.js` —
the file exists since the sync wave landed; the candidate list lives in
`src/jobs/horizon.ts` if the export ever moves). Then it sweeps expected runs
past `window + grace + 1h` (STUCK_LAG_MS — the detector's own lag) and checks
each against: a received/linked run (accounted), or a **sent** missed-run
notice — an `email_log` row with `dedupeKey='missed-run:<id>'` and
status 'sent'. Everything else alerts:

- `detector-gap` — state still 'expected' (detector missed it / enqueue lost)
- `notice-undelivered` — state 'missed-notice-sent' but no SENT row (only
  'failed' attempts count as undelivered: the spec says a *sent* notice
  accounts for a run)

### The Alerts interface (9.7)

```ts
interface Alerts { alert(a: { kind: 'detector-gap' | 'stuck-expected-run'
  | 'notice-undelivered' | 'self-check-failed'; message: string;
  details?: Record<string, string|number|null> }): Promise<void> }
```

v1 default is `LogAlerts` — loud greppable stderr lines
(`[jobs:alert] kind=… message=…`). **9.12 should pass an `Alerts` implementation
that forwards to a webhook/pager** via `startWorkers(boss, { alerts })` —
the interface is the only thing to implement.

### Email worker (9.8)

Consumes the `email` queue. Flow: dedupe check → resolve recipient (the
account's `user.email`) → compose from stored rows → send → `email_log` row →
`runs.noticeSentAt` for run-notice/failure. Emails go FROM the configured
`POSTMARK_FROM` (product domain, SPF/DKIM — deploy sets that in Postmark) TO
the account's user email. Bodies carry only workflow name, times, outcome,
failure summary and links — never page content, never attachments.

Dedupe + retries on the pinned `(account_id, dedupe_key)` partial unique
index (migration `0001_panoramic_stellaris.sql` — `dedupe_key text NULL` +
`CREATE UNIQUE INDEX … WHERE dedupe_key is not null`): one row per send
identity, written by the WORKER. First attempt of a job with an existing row
skips ("already sent or attempted"); a pg-boss retry (jobs send with
`retryLimit: 2, retryDelay: 300, retryBackoff` — 3 tries total) re-attempts
when the existing row is 'failed' and UPDATES it — so retries are never
blocked by their own earlier failure, and a permanently failing send always
leaves its 'failed' row with recipient + provider reason (visibility beats
delivery). Success of a run-notice/failure sets `runs.noticeSentAt` — the
marker ingest checks before enqueueing.

Postmark transport: plain `fetch` to `POST https://api.postmarkapp.com/email`,
`X-Postmark-Server-Token`, `Tag = email kind`, `MessageStream: outbound`.
Every API/transport error maps to `PostmarkDeliveryError` (code + provider
message) — that message is what lands in `email_log.failure_reason`.
`PostmarkMailer.deliver()` resolves `{ messageId }` (→ `email_log.provider_message_id`);
`send()` satisfies the pinned `Mailer` interface. Unit tests inject a fake
fetch — no network in the suite.

### Compose templates (who gets what)

| kind | subject | body | links |
|---|---|---|---|
| `run-notice` | `Workflow "X" ran — <outcome>` | name, outcome, when | web app mention |
| `failure` | `Workflow "X" failed` | name, stored failure summary (failed check name / step error from step_logs), when | web app mention |
| `sign-in` | `Sign-in needed for <site>` | sites + bring-your-session-forward instruction | `${WEB_ORIGIN}/bring-forward?ext=<extId>&site=<site>` when extId present, else plain `WEB_ORIGIN` |
| `grouped-sign-in` | `Sign-in needed for N sites` | all sites | same rule, first site |
| `missed-run` | `Workflow "X" did not run` | name, due time (UTC), "no result arrived" | none |

Times render as explicit UTC (`2026-11-26 14:05 UTC`) — the server does not
know the user's zone. Text and simple HTML come from the same lines.

### Self-check (9.11)

Daily (`JOBS_SELF_CHECK_CRON`): inserts a synthetic chain (ids prefixed
`selfcheck-`, user `selfcheck-<uuid>@selfcheck.invalid`), expected run already
past window + grace, runs ONE detector pass scoped to it (plus
`parkNoticeMs` so the notice job is parked 6h — no worker races the check),
asserts state flip + enqueue, then deletes the parked job and the synthetic
account (cascades). Failure → `self-check-failed` alert. The suite drives the
same `runSelfCheck` function.

### Retention (9.9)

Daily: deletes `step_logs` older than `JOBS_RETENTION_LOG_DAYS` (30) by
`started_at`, reports the true deletion count (`RETURNING`). **Run rows stay
as the history skeleton** (status, times, identity, noticeSentAt); only the
per-step logs expire — the privacy spec's "Run logs MUST be kept 30 days" is
about the logs, not the runs. Deletion-on-request needs nothing here: the
user FK cascade already removes everything.

### For deploy (9.12) — configure

1. `JOBS_ENABLED=true` (+ the four cron envs if the defaults are not wanted).
2. `MAILER=postmark`, `POSTMARK_TOKEN`, `POSTMARK_FROM` (verified sender on
   the product domain with SPF/DKIM in Postmark; env parsing refuses a
   half-configured mailer at boot).
3. `WEB_ORIGIN` — sign-in links point here (`/bring-forward` route is the web
   wave's; without `extId` the email links the plain origin and the page
   degrades honestly).
4. Alerts: set `ALERTS_WEBHOOK_URL` and the webhook `Alerts` implementation
   (`src/jobs/alerts-webhook.ts`, 9.12) is selected automatically in
   startWorkers — JSON POST `{ kind, message, details?, at }`, 5 s timeout,
   never throws; unset keeps the stderr `LogAlerts` default.
5. Run migrations (`0001` adds `email_log.dedupe_key`) — never at boot.
6. Ops notes: email jobs expire after 1h and dead-letter after 3 tries —
   dead letters + `email_log` status='failed' rows are the delivery-health
   signal; reconciliation alerts fire only after a run is stuck past
   `grace + 1h` to avoid storming during normal detector lag.

## Deploy (task 9.12) — the runbook lives in `deploy/`

Everything deployable was built and rehearsed in this task; the user
provisions the EU VM + DNS when ready (decision-log 004:
PREPARE-THEN-PROVISION). **Read `deploy/README.md` first** — it is the whole
runbook: provision checklist (VM, DNS, Ubicloud Postgres + SSL, pg client
versions), step-by-step deploy (node 22 → pnpm install → build web +
backend → migrate 0000+0001 explicitly → systemd → health check), the
CSRF/origin contract, the backup timer + restore drill, and the
extension-side origin list for Web Store upload.

Key decisions encoded there:

- **ONE origin** serves API + web app (design 15): `https://<origin>`
  proxies `/api/*` to this backend and serves `apps/web/dist` for everything
  else with an SPA fallback. `WEB_ORIGIN` and `BASE_URL` both name that
  origin; there is no CORS anywhere.
- **Serving modes**: Caddy static + API proxy is the production default
  (`deploy/Caddyfile`); this backend ALSO serves the SPA itself when the
  dist directory exists (`src/static-spa.ts`, `WEB_DIST` env, tested in
  `tests/static-spa.test.ts`) — the single-process fallback/preview mode.
- **Uninstall deregistration**: `GET /api/v1/devices/uninstall?token=<deviceToken>`
  (capability URL — the token itself authorizes because at uninstall time the
  extension's service worker is gone and nothing else can call). It reuses
  the unpair semantics verbatim (`src/device-removal.ts`: device removed,
  registrations + open expected runs withdrawn) and answers a tiny
  plain-text page. The extension registers it via
  `chrome.runtime.setUninstallURL` while paired and clears it on revocation
  (`apps/extension/src/lib/uninstall.ts`; Chrome requires https + ≤255
  chars — the 43-char token fits).
- Backups: daily `pg_dump` custom format + gzip (`deploy/bwa-backup.timer`,
  30 daily + 12 monthly to `/var/backups/bwa`), proven by
  `deploy/restore-drill.sh` (rehearsed against the dev Postgres — transcript
  in `deploy/README.md`).
- Environment: every variable with its task attribution is in
  `.env.example`; production template in `deploy/bwa.env.example`.
