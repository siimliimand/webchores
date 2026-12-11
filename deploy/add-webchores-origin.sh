#!/usr/bin/env bash
# add-webchores-origin.sh — the sudo, on-host nginx half of
# move-to-webchores-domain (tasks 2.1 + 2.2; it also prints task 2.3's
# verification). The live origin bwa.pagepocket.app moves to webchores.com
# (that zone is already on Cloudflare). During the grace period BOTH names
# serve the same backend with NO redirect — a 301 would turn paired
# devices' POSTs into GETs and break them — so this script only ADDS.
#
# Run this with sudo AFTER the Cloudflare dashboard half (task 1.1: the
# proxied A webchores.com → 185.213.25.5 and the www record exist). If
# "Always Use HTTPS" answers the plain-HTTP probe with a redirect, the
# script refuses and tells you to grey-cloud the two records for the
# duration.
#
# What it does: writes a temporary port-80-only server block so certbot's
# nginx plugin can answer the HTTP-01 challenge, issues the ECDSA origin
# cert for webchores.com + www.webchores.com, replaces the temp block with
# the production server block (EXACT same contract as the live
# bwa.pagepocket.app block: 443 ssl http2 + 80, cloudflare-realip, same
# ssl options, same proxy headers, same 127.0.0.1:3100 upstream; no
# origin-side redirect — www→apex happens at the Cloudflare edge), then
# `nginx -t` + reload and verification through Cloudflare on BOTH names
# (health, SPA root + fallback, JSON 404, cf-cache-status not a HIT).
#
# Every step is additive and rollback is trivial: delete
# /etc/nginx/sites-enabled/webchores.com + /etc/nginx/sites-available/
# webchores.com and reload nginx. The live bwa.pagepocket.app files are
# NEVER written by this script. Secrets are NEVER handled here — the
# backend env switch (BASE_URL / WEB_ORIGIN) is tasks 3.1/3.2, deliberately
# not part of this script.
set -euo pipefail
export PATH="/home/siim/.nvm/versions/node/v22.24.0/bin:$PATH"
cd /var/www/ai-browser-automation

OLD_AVAIL=/etc/nginx/sites-available/bwa.pagepocket.app
NEW_AVAIL=/etc/nginx/sites-available/webchores.com
NEW_ENABLED=/etc/nginx/sites-enabled/webchores.com
NEW_CERT=/etc/letsencrypt/live/webchores.com/fullchain.pem

echo "== preconditions =="
[ -f "$OLD_AVAIL" ] \
  || { echo "FATAL: $OLD_AVAIL not found — this is not the production origin VPS; nothing to do here."; exit 1; }
for name in webchores.com www.webchores.com; do
  resolved="$(getent hosts "$name" || true)"
  if [ -z "$resolved" ]; then
    echo "FATAL: $name does not resolve — add the records first (task 1.1, Cloudflare dashboard → DNS):"
    echo '  proxied (orange) A record  webchores.com → 185.213.25.5'
    echo '  plus the www record        www.webchores.com → 185.213.25.5'
    exit 1
  fi
  echo "  $name resolves to: $(echo "$resolved" | awk '{print $1}' | tr '\n' ' ')"
done
echo '  note: Cloudflare-proxied (orange) records resolve to Cloudflare edge IPs — expected; the HTTP probe below is the real gate.'

# The ACME HTTP-01 challenge follows redirects, but it cannot pass a
# redirect to HTTPS while the origin holds no valid certificate for the new
# name (Full (strict) would then fail the origin handshake — the loop never
# closes), so a redirect on plain HTTP is a hard stop.
probe_code="$(curl -s -o /dev/null -m 20 -w '%{http_code}' http://webchores.com/.well-known/acme-challenge/probe || true)"
echo "  HTTP probe http://webchores.com/.well-known/acme-challenge/probe → ${probe_code}"
case "$probe_code" in
  301|302|308)
    echo 'FATAL: the probe is redirected to HTTPS — Cloudflare "Always Use HTTPS" is on.'
    echo 'Fix: temporarily set BOTH records (webchores.com AND www.webchores.com) to DNS-only (grey cloud) in the Cloudflare dashboard — or turn Always Use HTTPS off — then rerun this script.'
    echo 'Re-orange (proxy) both records after the script finishes (see the manual checks at the end).'
    exit 1
    ;;
esac
echo '  probe is not a redirect — plain HTTP gets through, the ACME HTTP-01 challenge can proceed.'

echo "== task 2.1: let's encrypt origin cert via certbot nginx (staged) =="
if [ -f "$NEW_AVAIL" ]; then
  echo "$NEW_AVAIL already exists — not overwriting it with the temp block (idempotent rerun)"
else
  cat > "$NEW_AVAIL" <<'NGINX'
# TEMPORARY port-80-only block — exists only so certbot's nginx plugin can
# answer the HTTP-01 challenge for webchores.com / www.webchores.com.
# Replaced by the production block in task 2.2 below.
server {
    listen 80;
    server_name webchores.com www.webchores.com;
    include snippets/cloudflare-realip.conf;

    location / {
        return 404;
    }
}
NGINX
  echo "temporary port-80-only block written to $NEW_AVAIL"
fi
ln -sfn "$NEW_AVAIL" "$NEW_ENABLED"
nginx -t || { echo 'FATAL: nginx -t rejected the temporary block — fix or roll it back:'; echo "  sudo rm $NEW_ENABLED $NEW_AVAIL && sudo nginx -t && sudo systemctl reload nginx"; exit 1; }
systemctl reload nginx

if [ -f "$NEW_CERT" ]; then
  echo 'certificate already present at /etc/letsencrypt/live/webchores.com/ — skipping certbot (idempotent rerun)'
else
  if ! certbot certonly --nginx -d webchores.com -d www.webchores.com --non-interactive --agree-tos --key-type ecdsa; then
    echo 'FATAL: certbot failed — the temporary port-80 block is LEFT IN PLACE (harmless: it only answers 404 on port 80).'
    echo 'Rollback: remove the file + symlink and reload:'
    echo "  sudo rm $NEW_ENABLED $NEW_AVAIL && sudo nginx -t && sudo systemctl reload nginx"
    exit 1
  fi
fi
ls -l /etc/letsencrypt/live/webchores.com/

echo "== task 2.2: webchores.com server block (same contract as bwa.pagepocket.app) =="
# $OLD_AVAIL is NEVER written below — the change is purely additive;
# rollback = remove the two webchores.com files and reload nginx.
cat > "$NEW_AVAIL" <<'NGINX'
server {
    listen 443 ssl http2;
    server_name webchores.com www.webchores.com;
    include snippets/cloudflare-realip.conf;

    ssl_certificate /etc/letsencrypt/live/webchores.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/webchores.com/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
server {
    listen 80;
    server_name webchores.com www.webchores.com;
    include snippets/cloudflare-realip.conf;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
NGINX
echo 'production block written — www→apex redirecting happens at the Cloudflare edge, not here: the origin answers both names during grace (no origin-side redirect)'
ln -sfn "$NEW_AVAIL" "$NEW_ENABLED"
if ! nginx -t; then
  echo 'FATAL: nginx -t rejected the new webchores.com block — NOT reloading; the old bwa.pagepocket.app block still serves everything.'
  echo 'Fix in place (sudoedit /etc/nginx/sites-available/webchores.com) or roll back:'
  echo "  sudo rm $NEW_ENABLED $NEW_AVAIL && sudo nginx -t && sudo systemctl reload nginx"
  exit 1
fi
systemctl reload nginx
[ -f "$OLD_AVAIL" ] \
  || { echo "FATAL: $OLD_AVAIL disappeared — it must stay untouched for the whole grace period. Investigate before continuing."; exit 1; }
echo 'nginx reloaded — old bwa.pagepocket.app block untouched; both names now terminate TLS on the new cert and proxy to 127.0.0.1:3100'

echo "== task 2.3: verify through Cloudflare on BOTH names (old name must STILL answer — grace contract) =="
curl -s -m 15 https://webchores.com/api/v1/health && echo ''
curl -s -m 15 https://bwa.pagepocket.app/api/v1/health && echo ''
curl -s -o /dev/null -m 15 -w 'SPA root https://webchores.com/ → %{http_code} (expect 200)\n' https://webchores.com/
curl -s -o /dev/null -m 15 -w 'SPA fallback https://webchores.com/devices → %{http_code} (expect 200)\n' https://webchores.com/devices
curl -s -m 15 -w '\nunknown API route → %{http_code} (expect a JSON 404 from the backend, not an HTML/nginx error page)\n' https://webchores.com/api/v1/definitely-not-a-route
echo 'cache status on /api/v1/health — must NOT be a HIT (the zone cache rule bypasses /api/*):'
curl -sI -m 15 https://webchores.com/api/v1/health | grep -i cf-cache-status \
  || echo '  cf-cache-status missing/unreadable — check the zone cache rule (task 1.3)'

cat <<'EOF'
== REMAINING MANUAL CHECKS (record results in openspec/changes/move-to-webchores-domain) ==
1. Re-orange (proxy) BOTH records — webchores.com AND www.webchores.com —
   if you grey-clouded them for the ACME challenge. Full (strict) now
   passes: the origin presents a valid certificate for both names.
2. The env switch is deliberately NOT part of this script (tasks 3.1/3.2):
     sudoedit /etc/bwa/bwa.env   →   BASE_URL=https://webchores.com
                                     WEB_ORIGIN=https://webchores.com
     sudo systemctl restart bwa-api
   The startup log must show the trusted-proxy line + the alerts channel,
   then sign in through https://webchores.com (Better Auth trusted-origin
   contract). Tick 2.1–2.3 with the results above before moving to task 3.
EOF
echo '== webchores origin done =='
