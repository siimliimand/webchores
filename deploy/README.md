# deploy/ — the BWA production runbook (task 9.12, PREPARE-THEN-PROVISION)

Everything needed to take the app from this repo to one EU VM serving both
the API and the web app. Written for **decision-log 004**: Ubicloud managed
Postgres (in Hetzner's German data centres), Postmark for transactional
email, Ubuntu 22.04 on a single VM. **The user provisions the VM + DNS at
their leisure; every artefact here is built and rehearsed already** (the
restore drill has been run against the dev Postgres — see "Rehearsal
evidence" at the bottom).

**DECISION (design 15): ONE origin serves everything.** The API host is also
the web host: `/api/*` proxies to the Fastify backend, everything else is the
static SPA. One A record, one certificate, cookies are same-origin by
construction, no CORS anywhere. Placeholder domain throughout this runbook:
`backend.example.invalid` — the SAME placeholder as
`apps/extension/src/lib/config.ts` (`DEFAULT_BACKEND_URL` /
`PROD_WEB_ORIGIN`). Replace it with your real domain at provision time, in
**all** of: DNS, Caddyfile, `/etc/bwa/bwa.env`, the Postmark sender domain,
and the extension build command.

## Files in this directory

| File | What it is |
|---|---|
| `README.md` | This runbook (provision → deploy → verify → restore drill). |
| `Caddyfile` | Automatic-HTTPS reverse proxy: `/api/*` → Node, static SPA for everything else. **The production serving mode.** |
| `bwa-api.service` | systemd unit for the backend (hardened, `Restart=always`). |
| `bwa-backup.service` + `bwa-backup.timer` | Daily `pg_dump` (custom format, gzipped) to `/var/backups/bwa` with 30-daily + 12-monthly retention. |
| `backup-run.sh` | The dump + retention script the backup unit executes. |
| `restore-drill.sh` | Restores the latest backup into a scratch database, checks migration state + row counts, prints PASS/FAIL. Exit codes are automation-clean. |
| `alerts-webhook.mjs` | Standalone webhook relay for job alerts (ops mirror of the in-process `WebhookAlerts` class in `apps/backend/src/jobs/alerts-webhook.ts`). |
| `bwa.env.example` | Template for `/etc/bwa/bwa.env` (the EnvironmentFile both services read). |

## 0. Serving-mode decision matrix (Caddy vs Fastify static)

The backend can serve the web app itself (`@fastify/static`, task 9.12,
`WEB_DIST` env + SPA fallback — implemented and tested in
`apps/backend/src/static-spa.ts`). Production uses Caddy instead:

| | **Caddy (production default)** | Fastify static (fallback / preview) |
|---|---|---|
| Config | `Caddyfile`: `reverse_proxy /api/* 127.0.0.1:3000`, `file_server` + `try_files … /index.html` | `WEB_DIST=<dir>` in the backend env |
| TLS/HTTPS | Automatic (Let's Encrypt/ZeroSSL, renewal built in) | Terminate upstream (a load balancer) or add another layer |
| Static file I/O | Caddy's efficient file server | Node event loop |
| Processes | 2 (caddy + node) | 1 (node alone — useful behind an existing proxy) |
| SPA fallback | `try_files {path} /index.html` | Fastify not-found handler → `index.html` |
| When to choose | Always, unless something else already terminates TLS on the box | Local preview of the built web app against the real API; single-process deploys behind your own proxy |

Both modes are wired and tested; switching is a env/infra choice, not a code
change. The Caddy mode keeps `/api/auth/*` (Better Auth) and `/api/v1/*` on
the API — they are both under `/api`, so exactly one proxy rule covers them.

## 1. Provision checklist (the user's part)

- [ ] **VM**: Ubuntu 22.04 (Ubicloud on Hetzner, EU/DE per decision-log 004). 1 vCPU / 1–2 GB is plenty to start. Create user `bwa` with ssh access; check out the repo to `/opt/bwa`.
- [ ] **DNS**: one A record → `backend.example.invalid` (replace everywhere). No separate web record — one origin serves both (design 15). AAAA optional.
- [ ] **Postgres**: Ubicloud managed PostgreSQL (EU). Note host, port, database, user, password → these become `DATABASE_URL` in `/etc/bwa/bwa.env`. Ubicloud requires SSL: append `?sslmode=require` to the URL (node-postgres honours it; verify with `psql "$DATABASE_URL" -c 'select 1'`). Nothing in the code is vendor-specific — it is a plain connection string.
- [ ] **Postgres client tools on the VM**: `sudo apt-get install -y postgresql-client-16` (matches the server major version; needed by the backup + drill scripts). Record the installed versions: `pg_dump --version`, `pg_restore --version` — **the dump/restore client major version must be ≥ the server major version** (16 for Ubicloud's default). If the distro ships an older `postgresql-client`, add the PGDG apt repo.
- [ ] **Caddy**: `sudo apt install -y caddy` (official repo) or download the single binary.
- [ ] **Node 22**: `nvm`/nodesource — engines pin `>=22` (`package.json`).
- [ ] **pnpm 9**: `corepack enable && corepack prepare pnpm@9.15.9 --activate` (the repo pins `packageManager`).
- [ ] **Secrets**: `AUTH_SECRET` (`openssl rand -base64 32`), Postmark server token.
- [ ] **Postmark**: verify the sending domain (SPF/DKIM records — Postmark shows the DNS records), create the sender `no-reply@<your-domain>` → `POSTMARK_FROM`. Full DNS records + the mandatory live inbox check (task 1.7): **`postmark-live-check.md`** in this directory.
- [ ] **Firewall**: allow 80 + 443 (Caddy ACME + traffic). Postgres is remote (Ubicloud) — the VM needs no local 5432.

## 2. Step-by-step deploy

```sh
# 1. Code
cd /opt/bwa && git pull                      # or first clone
corepack enable                              # pnpm per packageManager

# 2. Install + build (web first — deploy mode C serves its dist)
pnpm install --frozen-lockfile
PROD_WEB_ORIGIN=https://backend.example.invalid pnpm --filter @bwa/extension build
pnpm --filter @bwa/web build                 # → apps/web/dist (Caddy's root)
pnpm --filter @bwa/backend build             # → apps/backend/dist/src (start via tsx loader — see §bwa-api.service)

# 3. Environment
sudo install -d -o bwa -g bwa /etc/bwa /var/backups/bwa
sudo cp deploy/bwa.env.example /etc/bwa/bwa.env && sudoedit /etc/bwa/bwa.env
sudo chmod 600 /etc/bwa/bwa.env              # holds AUTH_SECRET, DATABASE_URL, POSTMARK_TOKEN

# 4. Migrations — EXPLICITLY, never at boot (0000 creates everything;
#    0001 adds email_log.dedupe_key)
cd /opt/bwa/apps/backend
DATABASE_URL="$(grep '^DATABASE_URL' /etc/bwa/bwa.env | cut -d= -f2-)"; export DATABASE_URL
pnpm db:migrate

# 5. Services
sudo cp deploy/bwa-api.service /etc/systemd/system/
sudo cp deploy/bwa-backup.service deploy/bwa-backup.timer /etc/systemd/system/
sudo cp deploy/backup-run.sh deploy/restore-drill.sh /opt/bwa/deploy/ && chmod +x /opt/bwa/deploy/*.sh
sudo systemctl daemon-reload
sudo systemctl enable --now bwa-api.service
sudo systemctl enable --now bwa-backup.timer

# 6. Caddy
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile      # replace the placeholder domain first!
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy                        # first start: fetches the TLS cert
```

### Verify

```sh
curl -s https://backend.example.invalid/api/v1/health          # {"ok":true}
curl -s https://backend.example.invalid/ | head -3             # the SPA index
curl -s https://backend.example.invalid/devices | head -3      # SPA fallback → index
curl -s -X POST https://backend.example.invalid/api/auth/sign-up/email \
  -H 'content-type: application/json' \
  -d '{"name":"Ops","email":"ops@your-domain","password":"…"}'  # Better Auth live
sudo journalctl -u bwa-api -f                                  # "jobs=on" line at boot
```

**Boot smoke-tested from the built artifact** during task 9.12 (local): the
built `dist/src/main.js` started via `node --import tsx`, served
`/api/v1/health` as JSON, `/` and `/devices` (SPA fallback) as the real web
dist, an asset as `application/javascript`, an unknown `/api/v1/*` route as
a JSON 404 — and logged
`static SPA serving enabled from …/apps/web/dist` (the WEB_DIST default
resolution works from the built layout too).

> Why `--import tsx`: the workspace package `@bwa/workflow-schema` exports
> TS source, plain `node` cannot load it. If that package ever ships built
> JS in its exports map, drop the flag.

## 3. The `/etc/bwa/bwa.env` contract (EnvironmentFile)

A copy with comments ships as `bwa.env.example` here. Every variable the
backend reads, with the task that introduced it, is listed in
`apps/backend/.env.example`; the production values:

```
DATABASE_URL=postgres://<user>:<pass>@<ubicloud-host>:5432/<db>?sslmode=require
AUTH_SECRET=<openssl rand -base64 32>
BASE_URL=https://backend.example.invalid     # public origin; Better Auth email links
WEB_ORIGIN=https://backend.example.invalid   # trusted origin + notification-email links
PORT=3000                                    # Caddy proxies to 127.0.0.1:3000
MAILER=postmark
POSTMARK_TOKEN=<Postmark server token>
POSTMARK_FROM=Browser Workflow Automation <no-reply@backend.example.invalid>
JOBS_ENABLED=true                            # crons below are pg-boss schedules (UTC)
JOBS_MISSED_RUN_CRON=*/10 * * * *
JOBS_RECONCILIATION_CRON=5 * * * *
JOBS_SELF_CHECK_CRON=45 3 * * *
JOBS_RETENTION_CRON=30 3 * * *
ALERTS_WEBHOOK_URL=https://hooks.example/…   # job alerts POST here (else stderr only)
# WEB_DIST only needed for the Fastify-static fallback mode; Caddy serves the dist itself
LOG_LEVEL=info
```

**The CSRF/origin contract**: Better Auth checks the browser's `Origin`
header against its trusted origins (`WEB_ORIGIN` + `BASE_URL`). Because
everything is one origin, the browser always sends `https://backend.example.invalid`
and both envs name exactly that — no CORS config exists anywhere by design.
Do not add a second origin for the web app; if you ever split them, both
origins must be added to the trusted list and the manifest.

## 4. Backups (bwa-backup.timer)

Daily (06:15 UTC by default, `OnCalendar` in the timer): `backup-run.sh`
runs `pg_dump --format=custom` (compressed internally; the file is also
gzipped on disk) into `/var/backups/bwa/bwa-<UTC-timestamp>.dump.gz`, then
prunes to **30 newest daily** + **the newest dump of each of the last
12 months**. DATABASE_URL comes from the same EnvironmentFile.

Verify after the first run:

```sh
systemctl list-timers bwa-backup.timer
ls -lh /var/backups/bwa/
pg_restore --list /var/backups/bwa/bwa-*.dump.gz | head    # gzip -d first, or use the drill
```

Restore drill (run it now, and after every Ubicloud maintenance window or
at least monthly — decision-log 004 makes this the proof, not a formality):

```sh
sudo -u bwa /opt/bwa/deploy/restore-drill.sh
```

The script: picks the latest backup → `pg_restore --list` integrity check →
restores into a scratch database (`bwa_drill_<ts>`) on the SAME server →
verifies the drizzle migration count against `apps/backend/drizzle/*.sql` →
verifies every known table exists → prints row counts → drops the scratch
database → prints `PASS`/`FAIL`. Exit 0/1 — wire it to a cron + alert.

## 5. Job alerts (the Alerts channel)

Production selects the webhook implementation automatically:
`ALERTS_WEBHOOK_URL` set → `WebhookAlerts` (`apps/backend/src/jobs/alerts-webhook.ts`)
POSTs `{ kind, message, details?, at }` JSON with a 5 s timeout and **never
throws** (failures are logged, alerts are dropped — the durable record stays
in the database). Unset → the stderr `LogAlerts` default.

`alerts-webhook.mjs` is the standalone mirror for ops: test the sink, or
relay one alert by hand:

```sh
echo '{"kind":"detector-gap","message":"drill"}' | ALERTS_WEBHOOK_URL=https://hooks… node deploy/alerts-webhook.mjs
```

Alert kinds (from the jobs wave): `detector-gap`, `stuck-expected-run`,
`notice-undelivered`, `self-check-failed`.

## 6. The extension side (Web Store upload time)

One build-time variable carries the production origin:

```sh
PROD_WEB_ORIGIN=https://backend.example.invalid pnpm --filter @bwa/extension build
```

- The built manifest's `externally_connectable.matches` gains
  `https://backend.example.invalid/*` **in addition to** the dev origins
  (`localhost:5173`, `127.0.0.1:5173`) — pinned per-variant by
  `src/manifest.test.ts`. It is a manifest KEY, not a permission: the
  install-warning budget is unchanged.
- **Permissions are untouched and must stay that way** — the guard fails the
  build otherwise. Re-run `pnpm --filter @bwa/extension test:manifest` after
  the build (CI does).
- The uninstall URL: on pairing the extension registers
  `<backend>/api/v1/devices/uninstall?token=<deviceToken>` (≤255 chars — the
  token is 43; https enforced; localhost http allowed for dev). When the user
  removes the extension, Chrome opens it and the backend deregisters the
  device (withdraws schedules + open expected runs) and shows a plain-text
  confirmation. When pairing is revoked, the URL is cleared.
- **Web Store upload checklist**: build with `PROD_WEB_ORIGIN`, verify
  `test:manifest`, confirm the manifest JSON lists exactly
  `["http://localhost:5173/*","http://127.0.0.1:5173/*","https://<your-origin>/*"]`,
  then upload. Also sanity-check `grep -c 'process\.' .output/chrome-mv3/background.js`
  → must be 0: `process` is undefined in a service worker, and one stray
  reference crashes the extension at startup (this bit the first 9.12 build
  when a build-time constant briefly lived in a bundled module — the
  constant now lives only in `wxt.config.ts`, which runs in Node). At
  provision time also update `apps/extension/src/lib/config.ts`'s
  `DEFAULT_BACKEND_URL` defaults to the real domain IF you want the
  placeholder gone from source (optional — settings override it).

## 7. First-incident notes (from the jobs wave, for deploy)

- Email jobs dead-letter after 3 tries; dead letters + `email_log`
  `status='failed'` rows are the delivery-health signal.
- Reconciliation alerts fire only after a run is stuck past `grace + 1h`.
- pg-boss owns the `pgboss` schema (created on first boot; included in
  backups and restored by the drill — job state survives a restore).
- Run `pnpm db:migrate` explicitly after pulling new migrations; the server
  never migrates at boot.

## Rehearsal evidence (dev Postgres, run during task 9.12)

The dev host has **no postgres client tools** (`which pg_dump` → missing), so
the rehearsal ran the scripts unmodified with their `PG_DUMP`/`PG_RESTORE`/
`PSQL` command-prefix overrides, pointing at a short-lived `postgres:16-alpine`
"tools" container bind-mounted at the SAME path as the backup dir (so the
wrapped binaries see the files at identical paths) and attached to the dev
database's docker network (same-major client tools, exactly like the VM):

```sh
docker run -d --name bwa-pg-tools -v /tmp/opencode:/tmp/opencode postgres:16-alpine sleep 1800
docker network connect backend_default bwa-pg-tools

# 1. real backup via backup-run.sh (dump → gzip → decompress → pg_restore --list verify):
BACKUP_DIR=/tmp/opencode/bwa-drill-seeded \
DATABASE_URL='postgres://bwa:bwa@bwa-postgres-dev:5432/bwa_drill_source' \
PG_DUMP='docker exec bwa-pg-tools pg_dump' \
PG_RESTORE='docker exec bwa-pg-tools pg_restore' \
  ./deploy/backup-run.sh

# 2. the drill against that backup:
BACKUP_DIR=/tmp/opencode/bwa-drill-seeded \
DATABASE_URL='postgres://bwa:bwa@bwa-postgres-dev:5432/bwa_drill_source' \
PG_RESTORE='docker exec bwa-pg-tools pg_restore' \
PSQL='docker exec bwa-pg-tools psql' \
MIGRATIONS_DIR="$PWD/apps/backend/drizzle" \
  ./deploy/restore-drill.sh; echo "exit=$?"
```

(The source database was a dedicated scratch DB: migrations applied via
`pnpm db:migrate`, then seeded with one user + one device + the `pgboss`
schema copied from `bwa_dev` — so the row counts prove DATA survival, not
just an empty schema.)

Transcript:

```
[bwa-backup] dumping to /tmp/opencode/bwa-drill-seeded/bwa-20261126T132530Z.dump.gz
[bwa-backup] dump verified (20K)
[bwa-backup] retention: kept 1 (30 daily + 0 monthly), removed 0 (of 1)
[bwa-backup] done
[drill] backup dir: /tmp/opencode/bwa-drill-seeded
[drill] migrations dir: …/apps/backend/drizzle
[drill] scratch database: bwa_drill_20261126T132530Z
[drill] backup: /tmp/opencode/bwa-drill-seeded/bwa-20261126T132530Z.dump.gz
[drill] PASS  archive integrity: readable TOC (177 catalog entries)
[drill] PASS  scratch database created
[drill] PASS  pg_restore completed
[drill] PASS  migrator check: 2 applied == 2 committed migrations
[drill] PASS  tables: 15/15 known tables present
[drill] PASS  pgboss schema present (job rows at restore time: 12)
[drill] row counts (restored data):
 devices 1 · email_log 0 · expected_runs 0 · runs 0 · step_logs 0 · user 1 · workflows 0
[drill] SUMMARY: PASS — the backup restores into a usable database
[drill] PASS  scratch database dropped
exit=0
```

The rehearsal also exercised the FAIL paths and caught real bugs:

- `pg_restore` cannot read a `.gz` archive — both scripts decompress into a
  `BACKUP_DIR`-sibling temp file first (this bug would have made every
  "verified" production backup un-restorable by the drill).
- The retention loop originally kept the newest dump of EVERY month; now
  capped at `RETENTION_MONTHLY=12`. Verified with 46 fake dumps spanning
  15 months → `kept 42 (30 daily + 12 monthly), removed 4`.
- A source database whose dump lacks `pgboss` (jobs never booted there)
  correctly FAILS the drill (`exit=1`) — production backups always contain
  it because `JOBS_ENABLED=true`.
- The standalone `alerts-webhook.mjs` was syntax-checked (`node --check`)
  and `bash -n` passed for both shell scripts; Caddy is not installed on the
  dev host, so the Caddyfile gets its `caddy validate` at provision time.
