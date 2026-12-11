## 1. Cloudflare zone (webchores.com — dashboard steps)

<!-- 2026-12-11: zone ADDED via API (it was not on Cloudflare yet) — zone id 6246084d548ba4dac979a586dc9ab4bc,
     status pending; registrar must delegate NS to kareem.ns.cloudflare.com + serena.ns.cloudflare.com.
     ALL zone config now SET via API: A apex + www CNAME (proxied), ssl=strict, always_use_https=on,
     redirect ruleset www→apex (301, 2 rules: query-preserving + no-query — regex_replace is Business-plan-only),
     cache ruleset bypass /api/*. Token gained Redirect Rules + Cache Rules Edit for the rules phase.
     LIVE checks (1.3 cf-cache-status, www 301 in the wild) wait for zone activation + origin (task 2). -->
- [ ] 1.1 Verify the zone: proxied (orange) A record `webchores.com` → `185.213.25.5`; `www` record + a redirect rule `www.webchores.com` → `https://webchores.com` <!-- records + redirect ruleset SET 2026-12-11; live check pending zone activation -->
- [x] 1.2 SSL/TLS: Full (strict); Always Use HTTPS on <!-- set via API 2026-12-11; re-verify live after activation -->
- [ ] 1.3 One cache rule: bypass for `/api/*`; confirm `cf-cache-status` on `/api/v1/health` (no HIT) and on an SPA asset <!-- rule SET 2026-12-11; cf-cache-status check needs zone active + origin (task 2) -->
- [x] 1.4 Confirm nginx's `snippets/cloudflare-realip.conf` still covers Cloudflare's current edge IP list (the snippet is zone-agnostic — no change expected)

## 2. nginx on the VPS (sudo steps as a user script, per agents.md)

- [x] 2.1 Script: issue the Let's Encrypt origin cert for `webchores.com` (+ `www.webchores.com`) with the certbot nginx plugin
- [x] 2.2 Script: add the webchores.com server block — same listen/realip/proxy contract as the live `bwa.pagepocket.app` block, both → `127.0.0.1:3100`; `nginx -t`; reload; old block untouched
- [ ] 2.3 Verify through Cloudflare on BOTH names: health JSON, SPA root, SPA fallback (`/devices`), an unknown `/api/v1/*` route as JSON 404

## 3. Backend env + restart

- [ ] 3.1 In `/etc/bwa/bwa.env`: `BASE_URL=https://webchores.com`, `WEB_ORIGIN=https://webchores.com`; `POSTMARK_FROM` moves only if Postmark is already live (otherwise it moves at go-live per `postmark-live-check.md`)
- [ ] 3.2 `sudo systemctl restart bwa-api`; startup log shows the trusted-proxy line + the alerts channel; sign-in works through the new origin (Better Auth trusted-origin contract)
- [ ] 3.3 Re-run the close-pilot-hosting-gaps client-IP proof against the new origin: limit-exceeding client gets 429 + `retry-after`, a different client gets normal responses

## 4. Extension + store pipeline

- [ ] 4.1 GitHub repository variables `PROD_WEB_ORIGIN` and `BWA_DEFAULT_BACKEND_URL` → `https://webchores.com` (Settings → Secrets and variables → Actions → Variables); the repo defaults already match
- [x] 4.2 `apps/backend/scripts/seed-reviewer-account.ts`: `PROD_HOSTS` lists BOTH `webchores.com` and `bwa.pagepocket.app` during grace; `README-reviewer-account.md` wording updated
- [ ] 4.3 Next store package: build from the new variables; `test:manifest` pins `https://webchores.com/*`; edit the listing's privacy-policy URL to `https://webchores.com/legal/privacy` at submission time

## 5. Connectors, email links, billing

- [x] 5.1 Setup guides (`docs/connector/claude-setup.md`, `docs/connector/chatgpt-setup.md`): one-line note that connector links created before the move must be re-added (OAuth resource binding follows `BASE_URL`, decision-log 018)
- [ ] 5.2 Email links through the new origin: register a throwaway account at webchores.com, click the emailed verification link, confirm it opens and verifies on the new origin
- [ ] 5.3 If Paddle is live by then: check the Paddle dashboard's default/return URLs name the new origin (shared check with `add-billing`)
- [ ] 5.4 Postmark (whenever email goes live): verify the `webchores.com` sending domain (SPF/DKIM per `postmark-live-check.md`) and switch `POSTMARK_FROM` to `no-reply@webchores.com`

## 6. Retire the old origin (only when ALL of 6.1 holds)

- [ ] 6.1 Criteria verified: a shipped extension build carries `https://webchores.com` (store update published), all pilot devices re-paired or confirmed inactive, connectors re-linked
- [ ] 6.2 User script: remove the `bwa.pagepocket.app` nginx server block; delete its DNS record in the pagepocket.app zone; drop the old cert if nothing else uses it
- [ ] 6.3 Update `agents.md` (LIVE line) and confirm `docs/legal/subprocessors.md` names only the serving chain that remains; verify the old origin no longer reaches the backend

## 7. Close the decision

- [x] 7.1 Decision-log entry 020 records the move, the Cloudflare edge facts, the connector re-link consequence and the retirement criteria (written with this change)
