#!/usr/bin/env bash
# move-to-webchores-domain — tasks 2.x + 3.x, run ON THE VPS as root:
#   sudo ./deploy/webchores-server-move.sh phase1   # nginx block + Let's Encrypt origin cert
#   sudo ./deploy/webchores-server-move.sh phase2   # /etc/bwa/bwa.env origin switch + restart + checks
#
# Mirrors the existing bwa.pagepocket.app block exactly (snippets/cloudflare-realip.conf,
# proxy-everything to 127.0.0.1:3100, LE cert + options-ssl-nginx.conf). ADDITIVE: the old
# server block is never touched, so paired devices keep working during the grace period
# (decision-log 020; openspec/changes/move-to-webchores-domain/tasks.md).

set -euo pipefail

DOMAIN=webchores.com
SITE=/etc/nginx/sites-available/webchores.com
ENVFILE=/etc/bwa/bwa.env
SERVICE=bwa-api

phase1() {
  # Gate: the HTTP-01 challenge needs the name resolvable (registrar NS propagated).
  if ! getent ahostsv4 "$DOMAIN" | grep -q .; then
    echo "FATAL: $DOMAIN does not resolve yet — the registrar NS change has not reached the registry."
    echo "Re-run this phase once the delegation shows up (dig +short NS $DOMAIN)."
    exit 1
  fi

  # 1. Port-80 block first: the certbot --nginx challenge target + plain-HTTP proxy
  #    (same contract as the old name's port-80 block).
  cat > "$SITE" <<'NGINX'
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
  ln -sf "$SITE" /etc/nginx/sites-enabled/webchores.com
  nginx -t
  systemctl reload nginx
  echo "[phase1] port-80 block live"

  # 2. Origin certificate. The challenge travels Cloudflare → this box's port-80 block.
  #    certonly --nginx records the nginx installer, so renewals reload nginx automatically
  #    (same pattern as the existing bwa.pagepocket.app cert).
  certbot certonly --nginx -d "$DOMAIN" -d "www.$DOMAIN" --non-interactive --agree-tos

  # 3. Prepend the 443 block (the port-80 block moves below it, untouched).
  TMP="$SITE.new"
  cat > "$TMP" <<'NGINX'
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

NGINX
  cat "$SITE" >> "$TMP"
  mv "$TMP" "$SITE"
  nginx -t
  systemctl reload nginx
  echo "[phase1] 443 block live (origin cert for $DOMAIN + www.$DOMAIN)"

  # 4. Origin-direct checks — bypass Cloudflare entirely (loopback resolve).
  echo "[phase1] origin-direct checks:"
  curl -sk --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/api/v1/health" && echo " <- health"
  curl -sk --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/" | head -3
  curl -sk --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/devices" | head -3
  echo "[phase1] PASS = health JSON + SPA index above. Then run: sudo $0 phase2"
}

phase2() {
  grep -q "^BASE_URL=" "$ENVFILE" || { echo "FATAL: BASE_URL missing in $ENVFILE"; exit 1; }

  echo "About to switch $ENVFILE BASE_URL/WEB_ORIGIN to https://$DOMAIN and restart $SERVICE."
  echo "Generated links (verification emails etc.) use the new origin from now on; the old"
  echo "origin keeps serving (grace). Continue? [y/N]"
  read -r ANSWER
  [ "$ANSWER" = "y" ] || { echo "aborted"; exit 1; }

  sed -i "s|^BASE_URL=.*|BASE_URL=https://$DOMAIN|; s|^WEB_ORIGIN=.*|WEB_ORIGIN=https://$DOMAIN|" "$ENVFILE"
  grep -E "^(BASE_URL|WEB_ORIGIN)=" "$ENVFILE"
  systemctl restart "$SERVICE"
  sleep 3
  systemctl is-active --quiet "$SERVICE" || { echo "FATAL: $SERVICE not active — check journalctl -u $SERVICE"; exit 1; }

  echo "[phase2] startup lines (expect trusted-proxy + alerts channel + jobs=on):"
  journalctl -u "$SERVICE" -n 40 --no-pager | grep -E "trusting X-Forwarded-For|alerts channel|jobs=on" || true

  echo "[phase2] through-Cloudflare checks:"
  curl -sm 15 "https://$DOMAIN/api/v1/health" && echo " <- health"
  curl -s "https://$DOMAIN/" | head -3
  curl -s "https://$DOMAIN/devices" | head -3
  echo "-- www redirect (expect 301 + Location https://$DOMAIN/…):"
  curl -sI "https://www.$DOMAIN/billing?plan=solo" | head -5
  echo "-- cache status on /api (expect BYPASS or no header, never HIT):"
  curl -sI "https://$DOMAIN/api/v1/health" | grep -i "^cf-cache-status" || echo "(no cf-cache-status header = bypassed)"
  echo "-- SPA asset cache header (HIT is FINE here):"
  curl -sI "https://$DOMAIN/" | grep -iE "^(cf-cache-status|cache-control)" || true

  echo "REMINDERS (manual):"
  echo "  1. GitHub repo variables PROD_WEB_ORIGIN + BWA_DEFAULT_BACKEND_URL -> https://$DOMAIN"
  echo "     (Settings -> Secrets and variables -> Actions -> Variables); next store package uses them."
  echo "  2. Connector re-link note is already in the setup guides; tell chat users to re-add the MCP URL."
  echo "  3. Postmark: POSTMARK_FROM moves to no-reply@$DOMAIN when email goes live (postmark-live-check.md)."
}

case "${1:-}" in
  phase1) phase1 ;;
  phase2) phase2 ;;
  *) echo "usage: sudo $0 phase1|phase2"; exit 2 ;;
esac
