# Postmark live check (task 1.7)

The store submission promises email notices (listing, privacy policy, reviewer
notes). Under `MAILER=console` those emails land in `journalctl`, not inboxes —
so nobody outside the team can even create an account (sign-up requires email
verification, `apps/backend/src/auth/auth.ts`), and pairing, backup, restore
and every notification email fail for real users. This runbook switches
production to Postmark and PROVES all three user-facing email paths with real
inbox deliveries. The claims audit (task 2.3,
`docs/store/claims-audit.md` blocker B11) requires the checkmarks at the end
of this file before submission.

Everything here happens on the live server and in the DNS/Postmark dashboards
— none of it is code. The backend is already Postmark-complete:
`apps/backend/src/auth/postmark-mailer.ts` (fetch-based, typed errors),
`MAILER=postmark` selection in `src/server.ts`, env validation in `src/env.ts`
(`POSTMARK_TOKEN` + `POSTMARK_FROM` required when `MAILER=postmark`), and the
email worker persisting every outcome to `email_log`.

## 1. DNS: authenticate the product domain (DKIM + Return-Path/SPF)

The product origin is `webchores.com` (origin of record since decision-log
020), and the sending
domain is the SAME `webchores.com` — the origin is no longer a subdomain of
a separate registrable domain. Postmark authenticates per SENDER DOMAIN, so
verify `webchores.com` itself; senders on that domain are then verified for
the whole domain.

1. Postmark dashboard → **Sender Signatures** → **Add Domain** → the product
   domain.
2. Open its **DNS Settings** page. Postmark shows TWO records; both go into
   the DNS provider for the domain:
   - **DKIM** — a **TXT** record. Hostname looks like
     `2023060112345pm._domainkey` (UNIQUE per domain — copy it verbatim from
     Postmark; do not invent one). Value: the long `v=DKIM1; k=rsa; p=…`
     key, pasted exactly (watch leading/trailing spaces).
   - **Custom Return-Path** — a **CNAME** record. Default hostname
     `pm_bounces` (must match what Postmark shows), value **`pm.mtasv.net`**.
     This CNAME is what makes SPF pass and align: its target carries
     Postmark's SPF record, so no root-domain SPF include is needed. (Legacy
     alternative `v=spf1 a mx include:spf.mtasv.net ~all` is explicitly NOT a
     substitute and is unnecessary here — Postmark docs 1092.) If the DNS is
     Cloudflare, set the CNAME to **DNS only** (grey cloud) — proxying breaks
     verification.
3. Back in Postmark, press **Verify** on both. Propagation takes minutes to
   48 h. Both must show Verified before continuing.
4. Optional but recommended while you are in DNS: a DMARC TXT record on the
   domain (e.g. `_dmarc  →  v=DMARC1; p=none; rua=mailto:ops@…`) so Gmail/Yahoo
   bulk-sender alignment is clean from day one.

Check: `dig +short TXT <dkim-hostname>.<domain>` returns the key;
`dig +short CNAME pm_bounces.<domain>` → `pm.mtasv.net`.

## 2. Postmark: server token and sender

1. Create/choose the Postmark **Server** (e.g. "BWA production") and copy its
   **Server Token** — this is `POSTMARK_TOKEN`.
2. The sender address: `POSTMARK_FROM=Browser Workflow Automation
   <no-reply@webchores.com>`. Once the domain is verified, ANY address on
   it may send — no separate signature needed.

## 3. Server env: switch the mailer

On the VM (deploy/README.md §3 conventions):

```sh
sudoedit /etc/bwa/bwa.env
#   MAILER=postmark                      (was: MAILER=console)
#   POSTMARK_TOKEN=<server token from §2>
#   POSTMARK_FROM=Browser Workflow Automation <no-reply@webchores.com>
sudo systemctl restart bwa-api
journalctl -u bwa-api -n 20        # boots clean; env validation in src/env.ts
                                   # refuses to start if token/from are missing
```

`deploy/bwa.env.example` already documents these three lines.

## 4. Smoke: one mail, real inbox

Before the three natural emails, verify transport alone:

```sh
cd /var/www/ai-browser-automation   # the live server checkout (agents.md)
export POSTMARK_TOKEN="$(sudo sed -n 's/^POSTMARK_TOKEN=//p' /etc/bwa/bwa.env)"   # do not `source` bwa.env:
export POSTMARK_FROM="$(sudo sed -n 's/^POSTMARK_FROM=//p' /etc/bwa/bwa.env)"     # its <…> From value breaks bash
pnpm --filter @bwa/backend exec tsx scripts/postmark-smoke.ts \
  --to <your-real-inbox> --yes
```

(Dry-run default: without `--yes` it only prints what it would send; the
token is always printed redacted.) The script drives the production
`PostmarkMailer` class directly — same endpoint, headers and error mapping as
the real emails. Open the inbox NOW: acceptance by the API is not delivery.
Postmark → Activity must show it **Delivered**; if it lands in spam, stop and
fix DNS/reputation before submitting.

## 5. The three live-check emails

Each natural path below uses REAL product behaviour — no test hooks. After
each, verify BOTH sides: the inbox (inbox, not spam) and the server
(Postgres runs in Docker on the live host: `docker exec -it bwa-postgres psql -U <user> <db> -c "select kind, recipient, status, failure_reason, created_at from email_log order by created_at desc limit 10;"` —
user and database name from `DATABASE_URL` in `/etc/bwa/bwa.env`). A `sent` row plus an inbox delivery is the pass mark.

- [ ] **Sign-up verification** — create a brand-new account through the web
  app (`https://webchores.com`) using a real inbox; the verification
  email must arrive and the link must verify the account. This is the
  gate the console mailer could never open. (Auth emails do NOT appear in
  `email_log` — Better Auth sends them through the mailer outside the
  worker, and the worker owns that table. The inbox plus the Postmark
  Activity entry IS the evidence.)

- [ ] **Run notice** — pair a real device (the store build) to that account,
  import + approve + run the bundled sample via "Run now". When the run
  reaches a terminal state the backend enqueues the notice
  (`notice:<runId>`); the email names the workflow and its outcome and must
  arrive at the account's inbox. (`email_log` row: `kind=run-notice`,
  `status=sent`. The notice cap from harden-run-correctness only limits
  REPEAT notices — a first run always notifies.)

- [ ] **Missed-run** — the missed-run email means "the device made contact
  inside the late-run window but produced no result" (the drill-verified
  recipe, add-core-runner 10.4 / add-offline-aware-scheduling): schedule the
  sample daily with a due time a few minutes out, keep Chrome CLOSED through
  the due time, then open Chrome INSIDE the late-run window and close it
  again before the run completes. Exactly ONE missed-run email must arrive.
  (`email_log`: `kind=missed-run`, `status=sent`. Contrast: if the device
  never contacts and the window expires, NO missed-run email fires — that
  case is the at-most-one-per-period offline-period email, kind
  `offline-device`.)

Record the date, inbox used and spam/not for each in the submission checklist
(`docs/store/submission-and-follow-up.md`). The reviewer account seed
(`apps/backend/scripts/seed-reviewer-account.ts`) needs all of this live too —
its account creation through the web app is the same sign-up path as above.

## 6. Rollback

`MAILER=console` in `/etc/bwa/bwa.env` + `sudo systemctl restart bwa-api`
returns to stderr-only mail (dev behaviour). Nothing else references the
token.
