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
construction, no CORS anywhere. The production origin throughout this runbook
is `https://webchores.com` — the SAME origin that
`apps/extension/src/lib/config.ts` (`DEFAULT_BACKEND_URL`) and
`wxt.config.ts` compile in as their defaults. Build/env overrides
(`PROD_WEB_ORIGIN`, `BWA_DEFAULT_BACKEND_URL`, `BASE_URL`/`WEB_ORIGIN`)
still exist and still take precedence, so a future origin move needs no code
change — it updates DNS, Caddyfile, `/etc/bwa/bwa.env`, the Postmark sender
domain, and the extension build command together.

## LIVE PRODUCTION NOTE (2026-12-09)

Production **runs** at `https://webchores.com` (moved from `bwa.pagepocket.app`
per decision-log 020; the old name keeps serving during the migration grace
until `openspec/changes/move-to-webchores-domain` task 6 retires it): a Contabo EU VPS
(Ubuntu 24.04) with **nginx** as the reverse proxy (NOT Caddy — it would
conflict with the nginx already serving PagePocket), the backend bound to
**127.0.0.1:3100** (port 3000 is PagePocket's), Postgres 16 as a **local
Docker container** (`bwa-postgres`, named volume `bwa-pgdata`) instead of
Ubicloud managed, everything behind **Cloudflare** (orange cloud). The
deviations are documented in `docs/production-server.md` and
decision-log 010. **§1–§2 below describe the blank-VM provisioning path** —
kept for reproducibility, not what exists today. The sections that apply to
the live host: **§3** (env contract), **§4** (backups), **§5** (alerts),
**§8** (encryption at rest).

## Files in this directory

| File | What it is |
|---|---|
| `README.md` | This runbook (provision → deploy → verify → restore drill). |
| `Caddyfile` | Automatic-HTTPS reverse proxy: `/api/*` → Node, static SPA for everything else. **The production serving mode.** |
| `bwa-api.service` | systemd unit for the backend (hardened, `Restart=always`). |
| `bwa-backup.service` + `bwa-backup.timer` | Daily `pg_dump` (custom format, gzipped, age-encrypted) to `/var/backups/bwa` with 30-daily + 12-monthly retention. |
| `backup-run.sh` | The dump + retention script the backup unit executes — dumps are age-encrypted at creation (`.dump.gz.age`; age setup: §4). |
| `restore-drill.sh` | Restores the latest backup (decrypting `.dump.gz.age` first) into a scratch database, checks migration state + row counts, prints PASS/FAIL. Exit codes are automation-clean. |
| `verify-disk-encryption.sh` | Read-only facts gatherer (no sudo): is the device chain holding the `bwa-pgdata` volume LUKS-encrypted? Prints a paste-ready `RECORD:` line for the decision log. §8 step 1. |
| `encrypt-postgres-luks.sh` | The privileged one-shot (sudo, maintenance window): LUKS2-encrypts the Postgres data on a file-backed volume, moves `bwa-pgdata` onto it, wires crypttab + fstab. §8 step 2. |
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
- [ ] **DNS**: one A record → `webchores.com`. No separate web record — one origin serves both (design 15). AAAA optional.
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
PROD_WEB_ORIGIN=https://webchores.com pnpm --filter @bwa/extension build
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
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile      # the domain (webchores.com) is already set
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy                        # first start: fetches the TLS cert
```

### Verify

```sh
curl -s https://webchores.com/api/v1/health          # {"ok":true}
curl -s https://webchores.com/ | head -3             # the SPA index
curl -s https://webchores.com/devices | head -3      # SPA fallback → index
curl -s -X POST https://webchores.com/api/auth/sign-up/email \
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
DATABASE_URL=postgres://<user>:<pass>@<db-host>:5432/<db>?sslmode=require
AUTH_SECRET=<openssl rand -base64 32>
BASE_URL=https://webchores.com               # public origin; Better Auth email links
WEB_ORIGIN=https://webchores.com            # trusted origin + notification-email links
PORT=3100                                    # nginx proxies 127.0.0.1:3100 on the live host (blank-VM path: 3000 behind Caddy)
NODE_ENV=production                          # arms the production rules — the boot REFUSES to start without an alert channel (below)
TRUST_PROXY=127.0.0.1                        # trust nginx on loopback ONLY; request.ip becomes the client IP nginx wrote from the
                                             # Cloudflare real-IP header (snippets/cloudflare-realip.conf). NEVER 'true' — clients
                                             # could then spoof X-Forwarded-For and dodge the per-IP rate limits.
MAILER=postmark
POSTMARK_TOKEN=<Postmark server token>
POSTMARK_FROM=WebChores <no-reply@webchores.com>
JOBS_ENABLED=true                            # crons below are pg-boss schedules (UTC)
JOBS_MISSED_RUN_CRON=*/10 * * * *
JOBS_RECONCILIATION_CRON=5 * * * *
JOBS_SELF_CHECK_CRON=45 3 * * *
JOBS_RETENTION_CRON=30 3 * * *
ALERTS_WEBHOOK_URL=https://hooks.example/…   # job alerts POST here (5 s timeout, never throws)
                                             # Telegram works too: https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<id>
ALERTS_EMAIL=ops@…                           # ops mailbox for job alerts (kind 'ops-alert', rate-limited: one email per alert
                                             # kind per 15 min) — requires MAILER=postmark in production
# At least ONE of ALERTS_WEBHOOK_URL / ALERTS_EMAIL is REQUIRED in production:
# unset both and the boot fails with a named error. Precedence: webhook > email > stderr.
# WEB_DIST only needed for the Fastify-static fallback mode; Caddy serves the dist itself
LOG_LEVEL=info
```

**Verifying trustProxy (once, after enabling it on the live host)**:

1. The startup log line `trusting X-Forwarded-For from: 127.0.0.1` must
   appear in `sudo journalctl -u bwa-api`.
2. From the VPS itself:
   `curl -H 'X-Forwarded-For: 203.0.113.9' http://127.0.0.1:3100/api/v1/health`
   — the peer (127.0.0.1) IS the trusted proxy, so this exercises the
   trusted-proxy code path.
3. The client-IP check that actually matters: from one external client send
   `PAIRING_MAX_FAILURES`+1 bad pairing codes → the next attempt returns
   **429 with a `retry-after` header**, while a DIFFERENT external client
   (desktop + phone on its hotspot = two IPs) still gets normal 401s for
   bad codes. That proves the per-IP rate limit keys on the real client IP,
   not a Cloudflare edge IP.

**The CSRF/origin contract**: Better Auth checks the browser's `Origin`
header against its trusted origins (`WEB_ORIGIN` + `BASE_URL`). Because
everything is one origin, the browser always sends `https://webchores.com`
and both envs name exactly that — no CORS config exists anywhere by design.
Do not add a second origin for the web app; if you ever split them, both
origins must be added to the trusted list and the manifest.

**Auth rate limits (harden-for-public-launch task 3.3)**: Better Auth's own
limits key on the SAME client address as the pairing limiter above — the
app hands Better Auth the server-resolved `request.ip` over an internal
header (`x-bwa-client-ip`, client-supplied copies are dropped first). The
pinned rules live in `apps/backend/src/auth/auth.ts`
(`AUTH_RATE_LIMIT_RULES`): sign-in 5/min, password reset 3/15 min,
verification-email resend 3/15 min, two-factor verify 10/5 min — each per
client IP, each covered by a test (`tests/auth-rate-limit.test.ts`).

## 3.5 CSP rollout — report-only, read violations, enforce (task 3.2)

The app sends its own security headers (CSP, `frame-ancestors 'none'`,
`Referrer-Policy: no-referrer` (`strict-origin` on `/google-file`, so that
Google can check the picker key's website restriction), `X-Content-Type-Options: nosniff`, HSTS)
from Fastify — independent of nginx/Caddy (task 3.1). The CSP's rollout is
three steps, all observable from this host:

1. **Report-only deploy.** Set `CSP_REPORT_ONLY=true` in
   `/etc/bwa/bwa.env` and restart: the policy ships under
   `Content-Security-Policy-Report-Only` — browsers evaluate it but do not
   block, and every violation is POSTed to `POST /api/v1/csp-report`,
   which LOGS the report (`cspViolation` in the journal). The SPA and API
   behave exactly as before.
2. **Read the violations.** After one deploy-cycle of real traffic:
   `sudo journalctl -u bwa-api | grep cspViolation | jq` (the report body
   names `document-uri`, `violated-directive`, `blocked-uri`). Expected
   content: none, or only the payment provider's script origin on
   `/billing` (it is already allow-listed there). Any OTHER third-party or
   inline script is either a bug to fix or, in the worst case, an XSS
   attempt — investigate before enforcing.
3. **Enforce.** Remove the `CSP_REPORT_ONLY` line (or set `false`) and
   restart: the same policy ships enforced as `Content-Security-Policy`.
   From here the header blocks what the report-only deploy showed.

The violation sink stays registered after enforcement (reports then only
arrive from browsers with extensions or oddities worth reading in the
logs).

## 4. Backups (bwa-backup.timer) — age-encrypted at creation

Daily (06:15 UTC by default, `OnCalendar` in the timer): `backup-run.sh`
runs `pg_dump --format=custom` (compressed internally; the file is also
gzipped on disk, integrity-verified with `gzip -t` + `pg_restore --list`),
then **age-encrypts the verified dump and deletes the plaintext**. Final
artifact: `/var/backups/bwa/bwa-<UTC-timestamp>.dump.gz.age` — encryption
at creation means any copy of the file (off-host sync, USB, anything) is
automatically safe. Then it prunes to **30 newest daily** + **the newest
dump of each of the last 12 months** (the retention glob also matches
legacy plaintext `.dump.gz` files, so pre-age backups keep pruning during
the transition). DATABASE_URL comes from the same EnvironmentFile. The rows of
`run_attachments` and `run_change_lines` (files and list items waiting to be
emailed) are left out of the dump (decision-log 067).

**One-time age setup (mandatory — the backup FAILS without it):**

```sh
sudo apt-get install -y age
sudo age-keygen -o /etc/bwa/backup-age.key        # prints the recipient public key
sudo chown bwa:bwa /etc/bwa/backup-age.key        # bwa-owned: the drill (below) runs as bwa
sudo chmod 600 /etc/bwa/backup-age.key
echo 'BACKUP_AGE_RECIPIENT=age1…' | sudo tee -a /etc/bwa/bwa.env   # the printed recipient
```

No timer restart needed — the EnvironmentFile is read per run, so the next
run picks the variable up. Verify after the first encrypted run:

```sh
systemctl list-timers bwa-backup.timer
ls -lh /var/backups/bwa/                          # files end in .dump.gz.age
file /var/backups/bwa/bwa-*.dump.gz.age | head    # "age encrypted data: file key …"
```

**THE OFF-HOST COPY RULE**: the age private key (`/etc/bwa/backup-age.key`)
must ALSO live off the host — password manager, separate machine, wherever
secrets live. **A backup you cannot decrypt is not a backup.** The on-host
copy exists only so the restore drill can run without fetching the key
first.

Restore drill (run it now, and after every maintenance window or at least
monthly — decision-log 004 makes this the proof, not a formality):

```sh
sudo -u bwa /var/www/ai-browser-automation/deploy/restore-drill.sh
```

The drill decrypts with the bwa-readable identity (`/etc/bwa/backup-age.key`,
override with `BACKUP_AGE_IDENTITY`; legacy plaintext `.dump.gz` backups
still work, with a warning), then: `pg_restore --list` integrity check →
restores into a scratch database (`bwa_drill_<ts>`) on the SAME server →
verifies the drizzle migration count against `apps/backend/drizzle/*.sql` →
verifies every known table exists → prints row counts → drops the scratch
database → prints `PASS`/`FAIL`. Exit 0/1 — wire it to a cron + alert.

## 5. Job alerts (the Alerts channel) — REQUIRED in production

Production REQUIRES a configured alert channel: **at least one of
`ALERTS_WEBHOOK_URL` or `ALERTS_EMAIL` must be set, or the backend REFUSES
to boot** with a named error (the pilot must not run silently broken).
Precedence: **webhook > email > stderr** (stderr remains the fallback where
nothing is configured — i.e. development).

- **Webhook** (`ALERTS_WEBHOOK_URL`): `WebhookAlerts`
  (`apps/backend/src/jobs/alerts-webhook.ts`) POSTs `{ kind, message,
  details?, at }` JSON with a 5 s timeout and **never throws** (failures
  are logged, alerts are dropped — the durable record stays in the
  database). A Telegram Bot API `sendMessage` URL
  (`https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<id>`) is
  detected and gets Telegram's `{chat_id, text}` shape instead — the
  bot token stays in the URL path, the chat_id in the query string.
- **Email** (`ALERTS_EMAIL`): sends through the Mailer to that address as
  kind `'ops-alert'`; **rate-limited to one email per alert kind per 15
  minutes** (a flapping detector must not become a mail bomb). Requires
  `MAILER=postmark` in production (half-configured fails at boot, never at
  first send).
- Both channels never throw. The startup log line `alerts channel: …`
  names the active channel — check it in `sudo journalctl -u bwa-api` after
  every config change.

`alerts-webhook.mjs` is the standalone mirror for ops: test the sink, or
relay one alert by hand:

```sh
echo '{"kind":"detector-gap","message":"drill"}' | ALERTS_WEBHOOK_URL=https://hooks… node deploy/alerts-webhook.mjs
```

Alert kinds (from the jobs wave): `detector-gap`, `stuck-expected-run`,
`notice-undelivered`, `self-check-failed`.

**Alert drill checklist** (prove delivery reaches a PERSON, not just that
the config parses):

1. Configure the channel in `/etc/bwa/bwa.env`, `sudo systemctl restart
   bwa-api`, confirm the `alerts channel: …` startup log line.
2. Prove real delivery — webhook: run the `alerts-webhook.mjs` relay
   one-liner above against the real sink and confirm it lands where a
   human sees it; email: follow **`postmark-live-check.md`** for a real
   inbox receive.
3. Record the date + result (ops notes / decision log).

**Note for the live host (2026-12-09)**: `MAILER` is currently `console`
(emails only appear in logs), so the **webhook channel is the one to
configure NOW** — the email channel only arms once Postmark goes live (per
`docs/production-server.md` ordering).

## 6. The extension side (Web Store upload time)

One build-time variable carries the production origin:

```sh
PROD_WEB_ORIGIN=https://webchores.com pnpm --filter @bwa/extension build
```

- The built manifest's `externally_connectable.matches` gains
  `https://webchores.com/*` **in addition to** the dev origins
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
  constant now lives only in `wxt.config.ts`, which runs in Node). The
  source defaults already name the real domain: `config.ts`'s
  `DEFAULT_BACKEND_URL` and `wxt.config.ts` compile `https://webchores.com`
  in, so an UNSET build still pairs; the `PROD_WEB_ORIGIN` /
  `BWA_DEFAULT_BACKEND_URL` build overrides exist for a future origin move
  (optional — settings override the default either way).

## 7. First-incident notes (from the jobs wave, for deploy)

- Email jobs dead-letter after 3 tries; dead letters + `email_log`
  `status='failed'` rows are the delivery-health signal.
- Reconciliation alerts fire only after a run is stuck past `grace + 1h`.
- pg-boss owns the `pgboss` schema (created on first boot; included in
  backups and restored by the drill — job state survives a restore).
- Run `pnpm db:migrate` explicitly after pulling new migrations; the server
  never migrates at boot.

## 8. Encryption at rest (decision-log 010 item 2)

The Postgres data volume must be encrypted at rest. The method (design
decision 4): a **LUKS2 file-backed volume** (`/var/lib/bwa/pgdata.img`)
unlocked at boot from a root-only keyfile, bind-mounted over the
`bwa-pgdata` Docker volume path. Threat model, honestly: this protects
**disposed disks and stray snapshots/volume leaks** — NOT a compromised
live host (after unlock the fs is plain ext4 to root). Escape hatch per
decision 004: if the drill disappoints, fall back to managed Postgres
(Ubicloud).

1. **Record the current state** (no sudo needed):
   `deploy/verify-disk-encryption.sh` — paste its `RECORD:` line into
   decision-log entry 012. On the live host this reports NOT-ENCRYPTED
   (plain ext4) until step 2 is done.
2. **Encrypt** (maintenance window; a few minutes of Postgres downtime —
   the script stops/starts `bwa-postgres` itself; PagePocket is
   unaffected). Without `--yes` it prints the plan and asks for a typed
   confirmation; rollback paths are in the script header and on any
   failure, and the original volume data is never deleted by the script:

   ```sh
   sudo /var/www/ai-browser-automation/deploy/encrypt-postgres-luks.sh 20G --yes
   ```

3. **Drill**: run the restore drill (§4) — the move must not have broken
   restorability.
4. **REBOOT once**, then re-run `deploy/verify-disk-encryption.sh` — this
   is the proof that the crypttab unlock + fstab mount + bind all came up
   BEFORE Docker (so the container found its data). Do not skip.
5. **Record** the method + result in decision-log entry 012 (the script's
   `RECORD:` line is paste-ready).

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
