## Context

Production serves ONE origin from the Contabo EU VPS (`docs/production-server.md` "Production server"): Cloudflare proxy (orange) → nginx 443 (Let's Encrypt origin cert, `snippets/cloudflare-realip.conf`) → backend on `127.0.0.1:3100`; Postgres in Docker; secrets in `/etc/bwa/bwa.env`. The name has been `bwa.pagepocket.app` since 2026-12-09 (decision-log 010). The repo now names `webchores.com` everywhere (defaults, runbook, docs — renamed alongside this change), and the webchores.com DNS zone is already on Cloudflare.

## Goals / Non-Goals

**Goals:** `webchores.com` serves the product through Cloudflare with the same security properties as today (real client IP, HSTS/CSP from the app, strict edge-to-origin TLS); no paired device, connector grant or store build breaks except where a re-link/re-pair is explicit and documented; the old origin retires on written criteria, not on a guessed date.

**Non-Goals:** new hosting provider; splitting web/API origins (design 15 stays); Postmark go-live; Cloudflare features beyond proxy + one cache rule; changes to the app itself (the move is env + infra; code defaults are already renamed).

## Decisions

1. **Apex `webchores.com` is the origin of record; `www` is a redirect.** One proxied A record → the VPS; a Cloudflare redirect rule sends `www.webchores.com` → `https://webchores.com`. Alternative rejected: a product subdomain (`bwa.webchores.com`) — a second name level buys nothing on an apex we own and lengthens every URL forever.
2. **TLS stays Let's Encrypt on the origin, behind Full (strict).** certbot issues the cert for `webchores.com` (nginx plugin, same pattern as the live cert); the zone's SSL mode is Full (strict) so the edge validates the origin certificate. Alternative noted: a 15-year Cloudflare origin-CA certificate removes renewal work but departs from the rehearsed certbot path — revisit if renewal friction appears.
3. **Grace: both names answer, no redirect.** nginx gains a new server block for `webchores.com` while the old `bwa.pagepocket.app` block stays untouched; both proxy to `127.0.0.1:3100`. `BASE_URL`/`WEB_ORIGIN` switch to the new origin (generated links + Better Auth trusted origins), while requests arriving under the old name keep working. The `seed-reviewer-account.ts` production-host guard lists BOTH names during grace. Why not a 301 on the old name: fetch semantics turn redirected POSTs into GETs — every already-paired device would break instantly; answering, not redirecting, is the only safe grace behaviour. Retirement criteria are written in tasks 6.x and verified before the old block is removed.
4. **Cloudflare settings, not app changes.** One cache rule bypasses `/api/*` (HTML already carries the app's own no-store headers; hashed SPA assets may cache). The real-IP snippet is zone-agnostic and unchanged; `TRUST_PROXY=127.0.0.1` unchanged; HSTS/CSP still ship from Fastify. WAF/bot settings stay at defaults.
5. **Connector re-link is expected and documented, not hidden.** The MCP OAuth resource/issuer binding follows `BASE_URL` (decision-log 018), so grants issued under the old issuer stop matching the metadata after the switch. The grace period keeps the endpoints reachable so existing tokens stay usable/revocable until re-link; the setup guides gain a one-line note telling users to re-add the connector. Devices are unaffected — pairing uses device tokens, not the OAuth resource.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `production-origin` | NEW capability: apex origin contract, Cloudflare edge rules, client-IP continuity, previous-origin grace + retirement | `www` handling beyond the redirect rule |
| `privacy-compliance` | Published URLs (policy, subprocessors, listing) match the origin of record; documents describe the chain truthfully | Postmark sender-domain verification at go-live (`postmark-live-check.md`) |
| `device-sync` | Extension defaults to the origin of record; origin moves never strand paired devices | — |

## Risks / Trade-offs

- [DNS, proxying or cert issuance fails mid-migration] → every step is additive (new record → new cert → new server block → env switch); the old origin keeps serving throughout; rollback = remove the new block/record.
- [Cloudflare caches the API or stale SPA HTML] → cache rule bypasses `/api/*`; HTML carries the app's no-store headers; verified with `cf-cache-status` checks in tasks.
- [Users' connector grants fail silently after the issuer switch] → documented re-link note in both setup guides; the grace keeps old-name endpoints answerable in the meantime.
- [Per-IP limits key on the edge again] → the realip snippet + `TRUST_PROXY` chain is name-agnostic; task 3.3 re-runs the `close-pilot-hosting-gaps` client-IP proof against the new name.

## Migration Plan

Additive order: Cloudflare record + TLS mode → origin cert → new nginx server block → verify both names → switch `/etc/bwa/bwa.env` + restart → verify (health, SPA, sign-in email link, pairing, IP-limit) → GitHub repo variables → store listing URL at submission → retire the old name per criteria → archive. No schema change; no backend code change (env only); extension defaults already renamed in the repo commit.
