# @bwa/backend

Fastify + Drizzle + PostgreSQL + pg-boss API for Browser Workflow Automation
(decisions 12–14). This scaffold (tasks 9.1–9.3) owns: the database schema +
migrations, accounts (Better Auth: email+password, email verification, password
reset, optional TOTP with backup codes), device pairing, and the pinned
`/api/v1` contract with typed validation. Ingest/sync/missed-run/email/retention
logic lands in waves 9.4–9.9 on top of THIS scaffold.

```
src/
  env.ts              zod-parsed environment (DATABASE_URL, AUTH_SECRET, …)
  server.ts           buildApp(): Fastify + Better Auth + routes + (opt) pg-boss
  main.ts             listen() entry (pnpm dev / node dist)
  boss.ts             pg-boss lifecycle + queue names (no workers yet)
  pairing.ts          code gen/hash/single-use + device-token issuance/lookup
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
    devices.ts        pairing + device list + unpair (+ added ping route)
    ingest.ts         POST /api/v1/ingest      → validated, handler TODO(9.6) → 501
    sync.ts           sync/schedules, sync/backup → validated, TODO(9.4/9.5) → 501
    health.ts         GET /api/v1/health
tests/
  helpers/test-db.ts  per-FILE throwaway Postgres database + migrations
  helpers/test-app.ts buildTestApp with capturing ConsoleMailer
  helpers/totp.ts     RFC 6238 generator (the fake authenticator app)
  auth-flow.test.ts   signup→verify→login, reset, TOTP + backup codes
  pairing.test.ts     pair/ping/401/rate-limit/reuse/unpair-withdrawal/scoping
  contract.test.ts    the pinned contract (validation + honest 501s)
  jobs.test.ts        pg-boss boots, queues exist, off by default
  unit/pairing.test.ts code/token/limiter units (no DB)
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
# with a database: full suite (26 tests, ~3s)
docker compose -f apps/backend/docker-compose.dev.yml up -d postgres
TEST_DATABASE_URL=postgres://bwa:bwa@localhost:54321/bwa_dev \
  pnpm --filter @bwa/backend test

# without: units run, the 4 DB-backed files skip LOUDLY (sentinel test explains)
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
| 5 | `/api/v1/ingest` | POST | device | `{ entries: [...] }` (below) | 200 `{ accepted: n }` in 9.6 · **501 `{ error: 'not-implemented' }` now** · 400 validation |
| 6 | `/api/v1/sync/schedules` | POST | device | `{ schedules: [{ workflowClientId, workflowName, trigger, workflowVersion }], withdrawn: string[] }` | 200 `{ ok: true }` in 9.5 · **501 now** |
| 7 | `/api/v1/sync/backup` | POST | device | `{ workflows: [{ clientId, name, versions, activeVersion, approvals, testCases }] }` | 200 `{ ok: true }` in 9.4 · **501 now** |
| 8 | `/api/v1/sync/backup` | GET | device | — | account's backup in 9.4 · **501 now** |
| + | `/api/v1/devices/ping` | GET | device | — | 200 `{ deviceId, accountId, name, lastSeenAt }` — added diagnostic route; refreshes `lastSeenAt` |
| + | `/api/v1/health` | GET | none | — | 200 `{ ok: true }` |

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
  log: StepLogEntry[] }`
- sign-in request: `{ id, kind: 'sign-in-email', payload: { sites: string[],
  reason: 'run'|'early-check', raisedAt } }`
- `StepLogEntry = { stepId, type, status, startedAt, finishedAt,
  locatorMatched: string|null, checks: [{ name, passed, expected? }],
  error? }` — NO page content anywhere (privacy spec). Body limit 10 MiB for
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

- **9.4 backup/restore** → implement `src/routes/sync.ts` handlers (currently
  `501 { error: 'not-implemented' }`). POST = full replace of the ACCOUNT's
  workflows/versions; approvals stay device-scoped. GET = restore payload.
- **9.5 schedules** → same file; full-state replace per DEVICE +
  expected_runs computed with the shared occurrence code
  (`packages/workflow-schema`). Registration route guards live in
  `requireDevice`.
- **9.6 ingest** → implement `src/routes/ingest.ts`; dedupe on
  (device_id, client_run_id); match expected_runs by workflow + scheduled due
  time within the account.
- **9.7 detector / 9.9 retention** → pg-boss workers on the queues already
  created (`QUEUES` in `src/boss.ts`: `missed-run-detection`, `reconciliation`,
  `email`, `retention`). Start boss with `JOBS_ENABLED=true`.
- **9.8 Postmark** → new `Mailer` implementation next to
  `src/auth/console-mailer.ts`, selected by `MAILER=postmark` in
  `src/server.ts`; log outcomes into `email_log`.
- **9.10 web app** → sign-up/sign-in/TOTP against `/api/auth/*`, pairing-code +
  device management against routes 2–4 (session cookie).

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
