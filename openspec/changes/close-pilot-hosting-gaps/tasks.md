## 1. Real client IP

- [x] 1.1 Add `TRUST_PROXY` (comma-separated addresses/CIDRs, unset by default) to `env.ts`; pass it to `Fastify({ trustProxy })` in `server.ts`; log the trusted set at startup
- [x] 1.2 Tests: pairing-failure limit keyed by forwarded client IP from a trusted peer; forwarded header ignored from an untrusted peer; two clients behind one edge address throttled independently
- [x] 1.3 Set `TRUST_PROXY=127.0.0.1` in production; confirm the nginx site forwards `X-Forwarded-For` built from the Cloudflare real-IP header; verify with a request from a known IP

## 2. Alerting

- [x] 2.1 Add the `ALERTS_EMAIL` channel through the mailer interface, rate-limited per alert kind (15 minutes); keep the no-throw contract
- [x] 2.2 Production startup fails without `ALERTS_WEBHOOK_URL` or `ALERTS_EMAIL`; tests for both and for the rate limit
- [x] 2.3 Configure one channel on production and run an alert drill (self-check failure) end to end <!-- 2026-12-11: Telegram webhook channel (decision-log 021, adapter in 856b2af), NODE_ENV=production armed; drill fired through the production class and seen by the owner on their phone -->

## 3. Encryption at rest

- [x] 3.1 Verify the VPS disk encryption state and record the method and result
- [x] 3.2 If unencrypted: write the sudo script that creates a LUKS volume, moves `bwa-pgdata` onto it with a keyfile unlock at boot; hand it to the user; run a restore drill afterwards
- [x] 3.3 Encrypt off-host backups with `age`; update the backup script and the restore runbook; run a restore from an encrypted backup

## 4. Published legal pages

- [x] 4.1 Write `docs/legal/subprocessors.md` (Contabo, Cloudflare, Postmark-when-enabled: purpose, data seen, location, since)
- [x] 4.2 Add public `/legal/privacy` and `/legal/subprocessors` routes to the web app, rendering the checked-in documents; route tests
- [x] 4.3 Resolve the hosting and URL `TODO(submission)` lines in `docs/store/privacy-policy.md`; link the subprocessor page; update the store listing's privacy URL

## 5. Close the decision

- [x] 5.1 Decision-log entry closing 010 item by item (subprocessors, encryption, trustProxy, alerting) and re-accepting blast radius with its revisit trigger
