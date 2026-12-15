## Context

Decision-log 010 lists five hosting deviations to close before the first pilot user. `docs/production-server.md` records the live setup: Cloudflare (orange cloud) → nginx on the VPS with `snippets/cloudflare-realip.conf` → backend on `127.0.0.1:3100`; Postgres 16 in Docker (`bwa-pgdata` volume); secrets in `/etc/bwa/bwa.env`; sudo needs a password, so privileged steps are scripts the user runs.

## Goals / Non-Goals

**Goals:** every decision-log 010 item is closed or explicitly re-accepted with a written reason; the privacy policy and subprocessor list are true and public; per-IP limits work behind the proxy chain; no production alert can be lost to stderr.

**Non-Goals:** migrating to managed Postgres unless the encryption check forces it; account deletion; Postmark rollout (still last, per `docs/production-server.md`).

## Decisions

1. **`TRUST_PROXY` is an explicit list, never `true`.** Fastify's `trustProxy` accepts addresses/CIDRs; with `127.0.0.1` trusted, `request.ip` becomes the right-most untrusted `X-Forwarded-For` entry, which is the client address nginx wrote from `CF-Connecting-IP`. `true` would let any client spoof its address with a header if the port were ever exposed. Unset keeps today's behaviour (dev, tests). The rate-limit tests gain a case with a forwarded header from a trusted and from an untrusted peer.
   - Alternative rejected: read `CF-Connecting-IP` directly in the app. It couples the app to Cloudflare and is spoofable whenever traffic bypasses Cloudflare.

2. **Cloudflare stays and is listed.** Turning the proxy off for `/api/*` would drop DDoS protection and the single origin (design 15 of `add-core-runner`). Listing Cloudflare as a subprocessor is cheaper and honest. Revisit if a pilot user objects.

3. **One checked-in list drives the published page.** `docs/legal/subprocessors.md` is the source; the web build imports it as text and renders it at `/legal/subprocessors`, so the page cannot drift from the reviewed file. Each entry: name, purpose, data seen, location, since date. Postmark is listed with status "from the date email goes live".

4. **Encryption at rest is verified, not assumed.** Task order: check `lsblk -f`/provider docs for disk encryption. Contabo VPS disks are not encrypted by default, so the expected path is a LUKS file-backed volume mounted for the Docker volume, unlocked at boot from a root-only keyfile; it protects against disk disposal and snapshot leaks, not a live-host compromise, and the decision log says so. If that proves fragile in a restore drill, fall back to managed Postgres (decision 004). Backups (`pg_dump`) are encrypted with `age` before they leave the box.

5. **Production requires an alert channel.** `env.ts` validation: when `NODE_ENV=production`, at least one of `ALERTS_WEBHOOK_URL`, `ALERTS_EMAIL` must be set or startup fails with a named error. `ALERTS_EMAIL` sends through the existing mailer interface (console mailer in dev), rate-limited to one email per alert kind per 15 minutes so a stuck job cannot flood the inbox; the webhook keeps its no-throw contract.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `privacy-compliance` | Encryption at rest (verified), published subprocessor list | Self-service deletion (`add-account-data-rights`); AI vendor on the list (phase 3) |
| `device-sync` | Pairing rate limit keyed by real client IP | — |
| others | — | unchanged |

## Risks / Trade-offs

- [LUKS keyfile on the same host] → protects disposed disks and stray snapshots only; recorded as such, revisited at the pilot gate together with blast radius.
- [Misconfigured `TRUST_PROXY` lets clients spoof IPs] → explicit list only, plus a startup log line naming the trusted set.
- [Alert email flood] → per-kind 15-minute rate limit.

## Migration Plan

No schema change. Deploy order: ship `TRUST_PROXY` and the alert-channel check with env set in `/etc/bwa/bwa.env` first, then the encryption move during a short maintenance window with a restore drill, then publish the legal pages and update the listing's privacy URL.
