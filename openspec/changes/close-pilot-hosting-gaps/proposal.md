## Why

Production went live on a shared EU VPS behind Cloudflare (decision-log 010). That setup is accepted for the soak and the store review only, and five items must close before the first pilot user's data lands. Two of them break the product contract today: the `privacy-compliance` baseline requires encryption at rest and a published subprocessor list, and neither exists. A third weakens a security control: `request.ip` is a Cloudflare edge address, so the pairing-failure rate limit throttles everyone behind the same edge node instead of the attacker.

## What Changes

- **Real client IP.** An env-gated `TRUST_PROXY` option in `apps/backend/src/server.ts` (a list of trusted proxy addresses or CIDRs, unset by default). Production trusts the local nginx only; nginx already sets `X-Forwarded-For` from Cloudflare's real-IP header.
- **Subprocessor list, published.** A public `/legal/subprocessors` page in the web app, generated from one checked-in list (`docs/legal/subprocessors.md`): Contabo (hosting), Cloudflare (TLS termination, sees every proxied request), Postmark (email, once enabled). The privacy policy links to it and its `TODO(submission)` lines for hosting and the policy URL are resolved; the policy is served at `/legal/privacy`.
- **Encryption at rest.** Verify and record whether the VPS disk is encrypted. If not, move the Postgres volume onto a LUKS-encrypted volume (or to managed Postgres per decision 004). A startup self-report logs the verified state; the runbook carries the check.
- **Alerting is mandatory in production.** The webhook channel already exists (`jobs/alerts-webhook.ts`). In production the backend refuses to start without `ALERTS_WEBHOOK_URL` or a new `ALERTS_EMAIL` channel, so alerts cannot silently fall back to stderr.
- **Blast radius** stays accepted; the decision log records it again for the pilot gate.
- Decision-log entry closing 010 item by item.

Out of scope: self-service account deletion (`add-account-data-rights`), moving off the VPS.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `privacy-compliance`: the subprocessor list names every party that terminates TLS, and is published before any pilot data lands; production refuses to run without encryption at rest recorded.
- `device-sync`: per-client limits key on the real client address behind trusted proxies; production alerts always reach a person.

## Impact

- Backend: `server.ts`, `env.ts`, `jobs/alerts.ts` (email channel), `rate-limit.ts` tests.
- Web app: two public routes (`/legal/privacy`, `/legal/subprocessors`) in `lib/router.ts` and two static pages.
- Deploy: `deploy/README.md` runbook, nginx snippet check, the encryption-at-rest step (needs sudo: handed to the user as a script, per `docs/production-server.md`).
- Docs: `docs/legal/subprocessors.md`, `docs/store/privacy-policy.md`, decision log.
- Milestone: closes the decision-log 010 items listed in the implementation plan's phase 2 setup ("before the first pilot user's data lands"). Runs in parallel with `add-account-data-rights`, `add-version-history-and-diff`, `add-email-file-attachments`, `add-pilot-instrumentation` and `add-waiting-run-stop`. Shares `docs/store/privacy-policy.md` with `add-account-data-rights` (that change adds one deletion paragraph; merge this one first) and the `ALERTS_*` env block with nothing else.
