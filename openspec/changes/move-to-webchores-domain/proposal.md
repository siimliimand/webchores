## Why

Production lives at `bwa.pagepocket.app` — a subdomain borrowed from the separate PagePocket zone (decision-log 010). The project now owns **`webchores.com`**, and its DNS is already on Cloudflare. Moving the origin of record to `webchores.com` gives the product its own name for the store listing, the Postmark sender domain, the legal pages and the connector URLs, while keeping Cloudflare as the edge exactly as accepted when production went live. Every product URL that names the old origin must move with it — and already-paired devices plus any in-flight store-review build must not break during the move.

## What Changes

- **Origin of record:** `https://webchores.com` (apex) serves the SAME one-origin contract — `/api/*` → backend, everything else the static SPA (design 15 of `add-core-runner`). `www.webchores.com` redirects to the apex. The repo side is already renamed in this change's commit: docs, deploy artifacts, `deploy/bwa.env.example`, the Caddyfile and the extension build defaults (`wxt.config.ts`, `src/lib/config.ts`, `manifest.test.ts`).
- **Cloudflare in the middle** (already the edge for the old name): the new zone is proxied (orange), SSL/TLS Full (strict) against a Let's Encrypt origin certificate on nginx, one cache rule bypasses `/api/*`, and the real-client-IP chain (CF real-IP header → nginx → `TRUST_PROXY=127.0.0.1`) is unchanged — per-client limits keep keying on the client.
- **Continuity during migration:** nginx serves BOTH names (same backend on `127.0.0.1:3100`) for a grace period. No redirect on `/api/*` — a 301 would turn paired devices' POSTs into GETs and break them. Retirement of the old name happens only when the written criteria in tasks hold.
- **Server env:** `/etc/bwa/bwa.env` switches `BASE_URL`/`WEB_ORIGIN` to the new origin (Better Auth trusted origins + every generated link); `POSTMARK_FROM` moves when Postmark goes live. Consequence, documented: MCP connector grants issued under the old issuer must be re-linked by their users (the OAuth resource binding follows `BASE_URL`, decision-log 018).
- **Store pipeline:** GitHub repository variables `PROD_WEB_ORIGIN` / `BWA_DEFAULT_BACKEND_URL` → `https://webchores.com`; the listing's privacy-policy URL is edited at submission time.
- Decision-log entry 020 records the decision; `docs/production-server.md` carries the live-server note.

Out of scope: changing hosting providers or the serving architecture; splitting web/API origins; Postmark go-live itself (only the sender-domain records are prepared); anything beyond the listed criteria for retiring `bwa.pagepocket.app`.

## Capabilities

### New Capabilities

- `production-origin`: the public serving contract — one origin at `https://webchores.com`, the Cloudflare edge rules, client-IP continuity, and the previous-origin grace with written retirement criteria.

### Modified Capabilities

- `privacy-compliance`: the published legal pages and the store listing's privacy URL agree with the origin of record, and the checked-in documents describe the serving chain truthfully.
- `device-sync`: extension builds default to the origin of record, and an origin move never strands a paired device.

## Impact

- Server (executed on the live VM per `docs/production-server.md`; sudo steps handed to the user as scripts): nginx site config (new server block + cert), `/etc/bwa/bwa.env`, Cloudflare zone settings for `webchores.com`.
- Extension: no source change beyond this commit's renamed build defaults; GitHub repo variables updated before the next store package (`add-store-thin-build`'s pipeline reads them).
- Backend: `seed-reviewer-account.ts` lists BOTH production hosts in its `PROD_HOSTS` guard during grace.
- Docs: deploy runbook, store docs, legal pages, connector setup guides — renamed in this commit; the setup guides gain the connector re-link note.
- Milestone: launch ops under the implementation plan's store-submission / public-launch track. Runs in parallel with `add-store-thin-build` (shares the GitHub origin variables and the manifest guard), `add-billing` (Paddle return URLs are checked in the verify tasks) and the still-open `close-pilot-hosting-gaps` (shares the `/etc/bwa/bwa.env` contract and the nginx/Cloudflare chain — that change put Cloudflare in front; this one moves which name it fronts).
