## Context

The device keeps a per-workflow `changeLog`. The server keeps `workflow_versions`, `device_workflow_approvals` and `schedule_registrations`, but no event history. Production runs nginx → Fastify on 127.0.0.1:3100, behind Cloudflare, with `TRUST_PROXY=127.0.0.1` (decision-log 012). better-auth runs with `rateLimit.enabled`. Its default storage is in memory, which is fine for the single process but should be confirmed, and its IP header choice is not yet verified.

## Goals / Non-Goals

**Goals:** a user can see every server-side change to their workflows and who caused it; no security measure in Final Plan 2.14 is unimplemented without a written reason; production security does not depend on proxy config we might forget.

**Non-Goals:** a device-side audit UI beyond the existing change log, third-party testing, compliance certifications.

## Decisions

1. **Audit events are metadata only.** Columns: `account_id`, `workflow_id`, `version` (nullable), `event`, `actor_kind` (device | session | connector | system), `actor_id`, `at`. No document content, no diff. The diff is computed from versions when needed. Rows are written in the same transaction as the change they describe, so a change cannot exist without its event.

2. **Approval is device-reported.** The server cannot see approvals happen. It records `version-approved-on-device` when the device reports it (the existing approvals path), with the device as actor. A compromised server could forge rows, which is accepted: the device's own change log stays the authority, and the web view says "as reported by your devices".

3. **The restricted-site list is data shipped with the code.** It is JSON with `{domain, source, addedAt}`, matched on the registrable domain. Updating it means releasing the extension, never fetching. Initial entries are only those whose public terms explicitly prohibit automated access, each with its source URL. An empty-but-wired list is acceptable at first ship; the mechanism is the requirement.

4. **Headers are set in Fastify, not nginx,** with an `onSend` hook for every response. The SPA's CSP is computed at build: hashes are allowed if Vite emits any inline script, and the test fails on unknown inline scripts. The Billing page gets the payment provider's script origin through a route-specific header, so no other page can load third-party script.

5. **The rate-limit IP source.** better-auth's `advanced.ipAddress.ipAddressHeaders` is set to use Fastify's resolved `request.ip` (which already honours `TRUST_PROXY`), so the auth limits and the pairing limits agree on the client. The test is the same forwarded-client test as `close-pilot-hosting-gaps` 1.3, applied to sign-in.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `privacy-compliance` | Audit log of workflow changes (baseline, unimplemented until now); site-terms warning (Final Plan 2.14) | Third-party penetration test (gate decision) |
| `device-sync` | — (audit writes are a delta) | — |

## Risks / Trade-offs

- [The CSP breaks the web app in production] → the header ships in report-only mode for one deploy, violations are read from logs, then it is enforced; both steps are tasks.
- [The restricted-site list invites "why not site X?"] → only explicit terms count, with the source recorded. The warning never blocks.
