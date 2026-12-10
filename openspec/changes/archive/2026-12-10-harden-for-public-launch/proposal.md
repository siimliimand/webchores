## Why

Phase 4 lists a "security review" before the public listing (Final Plan 2.16; Implementation Plan phase 4 outline), and three Final Plan 2.14 measures have no implementation:

- **An audit log of workflow changes** is a baseline `privacy-compliance` MUST ("keep an audit log of workflow changes"). The device keeps a change log, but the server records nothing about who pushed, restored, approved or deleted a version. For a stolen account, the user cannot see what happened.
- **A warning on sites known to restrict automation** (2.14 "Site terms"; 2.17 "A site objects to automation"): nothing warns today.
- **Security headers on the production origin.** `deploy/Caddyfile` sets HSTS, but production runs behind nginx (decision-log 010), and the app itself sends no CSP, frame or referrer headers. Auth rate limits exist (better-auth), but nobody has verified that they key on the real client IP behind Cloudflare and nginx, as `TRUST_PROXY` does for pairing (decision-log 012).

The review itself, written down against every 2.14 row with evidence, is the deliverable that lets the phase 4 gate say "security review: done".

## What Changes

- **Server workflow audit log** `workflow_audit` (append-only): `version-backed-up`, `version-restored`, `version-approved-on-device`, `workflow-deleted`, `schedule-moved` (one device per schedule), and, when `add-chat-connector` lands, `connector-draft-submitted`. Each event records the actor (device id, web session or connector client) and the time, and never the document's content. It is shown per workflow in the web app (a "History" tab on the workflow runs page), included in the export, deleted with the account, and kept for the life of the workflow.
- **Restricted-site warning:** a bundled, versioned list `restricted-sites.json` of domains whose terms forbid automated access, shipped with the extension and never fetched. The warning appears when the user allows such a site and on the approval screen. The user may proceed (the terms of service make the customer responsible), and the warning links to our terms. The list is curated by hand, with the source of each entry recorded in the file.
- **Security headers from the app** (independent of the proxy): CSP with no inline script and `connect-src 'self'` (plus the payment provider's checkout script, only on the Billing page), `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and HSTS. Tested on the SPA and the API.
- **Auth abuse limits verified:** better-auth's rate limit keys on the real client IP behind `TRUST_PROXY`, and its store survives across requests in production. Sign-in, password reset, 2FA verification and verification-email resend each have a tested limit.
- **CI:** `pnpm audit --prod --audit-level high` fails the build. The extension bundle check asserts no `eval`, no `new Function` and no remote script URLs (Web Store "own logic only").
- **The written review** `docs/security/review-2026-12.md`: every Final Plan 2.14 row with its implementing code or test, the open items, and a threat walk-through of a stolen account, a compromised server and a malicious page.

Out of scope: penetration testing by a third party (a phase 4 gate discussion item, not a code change), SOC 2, bug bounty, and the `debugger` companion extension.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `privacy-compliance`: workflow changes are visible to the user; restricted sites are warned about; the app sends its own security headers; auth endpoints are rate-limited per real client.
- `device-sync`: backup, restore and approval reports write audit events.

## Impact

- `apps/backend`: migration (`workflow_audit`), writes in `sync/backup.ts`, `sync/registrations.ts`, the approval report path and deletion; `GET /api/workflows/:id/audit`; a security-headers hook in `server.ts` and `static-spa.ts`; better-auth rate-limit storage and IP source configuration; export and deletion.
- `apps/web`: History tab in `pages/WorkflowRuns.tsx`; CSP-compatible build (no inline scripts).
- `apps/extension`: `src/public/restricted-sites.json`, warning in the allow-site flow and the approval view; bundle check test.
- CI: `.github/workflows/ci.yml` audit step.
- Docs: `docs/security/review-2026-12.md`, terms-of-service clause on site terms, claims audit.
- Milestone: phase 4 "security review, privacy documents" (Implementation Plan phases 3 to 6 outline; Final Plan 2.14, 2.16).
- **Runs in parallel with** `add-repair-flow`, `add-hosted-ai-drafting`, `add-chat-connector`, `add-launch-metrics` and `add-onboarding`. No dependencies. The `connector-draft-submitted` event is wired by whichever of this change and `add-chat-connector` lands second. Shared files: the approval view (`add-onboarding` adds a separate line), export and deletion in `src/account/` (one table each), and the migration number.
