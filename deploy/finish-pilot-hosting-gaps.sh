#!/usr/bin/env bash
# finish-pilot-hosting-gaps.sh — the on-host finisher for the last mile of
# close-pilot-hosting-gaps (deploy/README.md §3 trustProxy + §5 alert drill).
#
# Run this with sudo AFTER BOTH of:
#   1. the shared-file half of the change has landed and been deployed to
#      /var/www/ai-browser-automation (the normal rsync flow per docs/production-server.md) —
#      the script refuses to run against code without trustProxy;
#   2. the Postmark sender domain shows Verified in the dashboard
#      (DKIM TXT + pm_bounces CNAME — deploy/postmark-live-check.md §1).
#
# What it does: builds web + backend, applies pending migrations explicitly,
# restarts bwa-api, verifies the boot lines (trusted proxies + alerts
# channel), functionally proves forwarded-IP keying on the trusted peer, and
# prints the remaining manual checks (postmark smoke + alert drill + publish
# checklist for the legal pages).
#
# Secrets are NEVER handled here: NODE_ENV, MAILER, POSTMARK_TOKEN,
# POSTMARK_FROM and ALERTS_EMAIL must already be in /etc/bwa/bwa.env
# (sudoedit) — the script refuses to run without them, because
# NODE_ENV=production makes the backend refuse to boot without an alert
# channel (that refusal is the feature).
set -euo pipefail
export PATH="/home/siim/.nvm/versions/node/v22.24.0/bin:$PATH"
cd /var/www/ai-browser-automation

echo "== preconditions =="
grep -q 'trustProxy' apps/backend/src/server.ts \
  || { echo 'FATAL: apps/backend/src/server.ts has no trustProxy — the shared-file half of close-pilot-hosting-gaps is not deployed yet. Deploy the repo first (rsync per docs/production-server.md).'; exit 1; }
grep -q '^NODE_ENV=production' /etc/bwa/bwa.env \
  || { echo 'FATAL: /etc/bwa/bwa.env has no NODE_ENV=production — add it (with the alert channel; the boot refuses without one). sudoedit /etc/bwa/bwa.env:'; echo '  NODE_ENV=production'; exit 1; }
grep -q '^ALERTS_EMAIL=' /etc/bwa/bwa.env \
  || { echo 'FATAL: /etc/bwa/bwa.env has no ALERTS_EMAIL — the production alert channel. sudoedit /etc/bwa/bwa.env:'; echo '  MAILER=postmark'; echo '  POSTMARK_TOKEN=<server token>'; echo '  POSTMARK_FROM=WebChores <no-reply@webchores.com>'; echo '  ALERTS_EMAIL=<ops mailbox that receives the alerts>'; exit 1; }
command -v pnpm >/dev/null 2>&1 || { corepack enable; corepack prepare pnpm@9.15.9 --activate; }

echo "== build =="
pnpm install --frozen-lockfile 2>&1 | tail -2
pnpm --filter @bwa/web build 2>&1 | tail -2
pnpm --filter @bwa/backend build 2>&1 | tail -2

echo "== migrations (explicit, never at boot) =="
( cd apps/backend && set -a && . /etc/bwa/bwa.env && set +a && pnpm db:migrate 2>&1 | tail -2 )

echo "== restart + boot verification =="
systemctl restart bwa-api
sleep 8
systemctl is-active bwa-api
journalctl -u bwa-api -n 60 --no-pager -o cat | grep -E 'trusting X-Forwarded-For|alerts channel|backend listening' | tail -4

echo "== functional: forwarded-IP keying on the trusted peer =="
# Six bad pairing codes from loopback (peer 127.0.0.1 = THE trusted proxy)
# carrying X-Forwarded-For 203.0.113.9 → the limiter must key on that
# forwarded address: 401 x5 then 429. A different forwarded address must be
# an independent budget: 401 (NOT 429).
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w '%{http_code} ' -X POST http://127.0.0.1:3100/api/v1/devices/pair \
    -H 'content-type: application/json' -H 'X-Forwarded-For: 203.0.113.9' -d '{"code":"AAAA-BBBB"}'
done
echo '(expect 401 401 401 401 401 429)'
curl -s -o /dev/null -w 'different forwarded IP: %{http_code} (expect 401)\n' -X POST http://127.0.0.1:3100/api/v1/devices/pair \
  -H 'content-type: application/json' -H 'X-Forwarded-For: 203.0.113.8' -d '{"code":"AAAA-BBBB"}'

echo "== public health =="
curl -s -m 15 https://webchores.com/api/v1/health && echo ''

cat <<'EOF'
== REMAINING MANUAL CHECKS (record results in decision-log 012 / the change) ==
1. Postmark smoke (one real inbox mail):  cd /var/www/ai-browser-automation
     pnpm --filter @bwa/backend exec tsx scripts/postmark-smoke.ts --to <your-inbox> --yes
   Postmark Activity must show Delivered; check the inbox AND spam.
2. Alert drill end to end (task 2.3): the self-check or any real alert kind
   must land in the ALERTS_EMAIL inbox. Fastest true end-to-end: restart
   once — if Postmark is misconfigured you will SEE the delivery-failure log
   line (alerts email delivery failed) instead of a silent drop. Then record
   date + result.
3. Publish gate for the legal pages: /legal/privacy renders the checked-in
   policy — fill its two remaining TODO(submission) bullets (effective date,
   support email) BEFORE sharing the URL or putting it in the store listing.
4. Check spam folder for the drill mail before declaring the channel good.
EOF
echo '== finisher done =='
