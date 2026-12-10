## Context

Routes D and B exist (`add-own-ai-drafting`). Restored versions already arrive on the device as unapproved drafts, which is the path the Web Store reviewer sees in the thin build. better-auth handles accounts, with sessions and 2FA. The heartbeat reply already carries the plan and entitlements. No content-bearing recording has ever been stored on the server; this change introduces that, so retention is explicit from the start.

## Goals / Non-Goals

**Goals:** a Claude user drafts a workflow by chatting, with nothing to copy; the connector cannot do anything except read what the user shared and submit drafts; a stolen connector token cannot make anything run.

**Non-Goals:** a chat UI of our own, connector access to run data, multi-account connectors, repair through the connector (yet).

## Decisions

1. **The MCP transport and SDK.** We use the official TypeScript MCP SDK's Streamable HTTP server, mounted inside Fastify at `/mcp` and stateless per request (no long-lived sessions to keep in memory on the single VPS). The protocol version is pinned and tested against the SDK's client in CI.

2. **OAuth 2.1 via the first-party `@better-auth/mcp` plugin — task 1.1's escape hatch fired.** Design said "ourselves rather than as a better-auth plugin, unless task 1.1 finds a maintained plugin that meets the same list". Task 1.1 (decision-log 018, checked 2026-12-10) found exactly that plugin: `@better-auth/mcp` (1.7.30, better-auth's own, published 2026-12-07) provides RFC 8414 authorization-server metadata, RFC 9728 protected-resource metadata, dynamic client registration (opt-in, rate-limited), PKCE S256-only, rotating refresh tokens with reuse-family revocation, RFC 7009 revoke, resource-bound access tokens (RFC 8707, `aud` = our `/mcp` URL), tokens and client secrets hashed at rest. The endpoints therefore live under the better-auth base path (`/api/auth/oauth2/*`), not the design's original `/oauth/*` — only the text changed, the behavior list is the same. Configuration that keeps it inside this design: no `@better-auth/cimd` (CIMD stays unadvertised, so Claude's documented fallback is DCR), DCR enabled with UNAUTHENTICATED registration allowed but scopes narrowed to `drafting` + `offline_access` (the plugin's DCR default of "all scopes" is never acceptable), `refreshTokenReuseInterval: 0` (the plugin's 30-second reuse window would break "revoked means the next call is refused"), redirect URIs validated against the vendor allowlist in a plugin hook, and the `jwt()` plugin added only to give the stable signing key/JWKS with its own `/token` route and header disabled. Revocation still meets the spec's "the next tool call answers 401" because the MCP route checks the caller's grant against the revocation state per request (JWTs verified against the JWKS alone would stay signature-valid after a revoke). The Claude callback hosts (verified 2026-12-10): `https://claude.ai/api/mcp/auth_callback` exactly, plus Claude Code's loopback callbacks `http://localhost/callback` / `http://127.0.0.1/callback` matched port-agnostically (RFC 8252); no `claude.com` or `console.anthropic.com` callback exists. ChatGPT's callback (`https://chatgpt.com/connector_platform_oauth_redirect`) additionally requires the RFC 9207 `iss` response parameter — structured for, not enabled until that connector ships. Consent is the plugin's consent redirect to our own page (`/connector/consent`), so task 3.1 is unchanged.

3. **Tools are thin and account-scoped.** Every tool resolves the account from the token and reads only that account's `shared_recordings`. `submit_draft(recordingId, document)` runs `validateWorkflow`; on errors it returns them as text so the chat model fixes them in the same conversation (this mirrors the validation-feedback turn in `packages/drafting`). On success it stores a `connector_drafts` row (pending) and returns "sent to your extension; approve it there". At most 20 submits per recording per day, and at most 5 pending drafts per recording, with the oldest replaced.

4. **What gets shared.** The upload is the exact masked payload that route D would put on the clipboard (the same builder), so the preview the user sees is literally what is stored. The device never uploads the placeholder-to-value mapping (unchanged rule).

5. **The pull path reuses restore.** `pendingDrafts > 0` in the heartbeat reply → `GET /api/connector/drafts` → the device validates each draft, imports it through the same `importWorkflow(doc, 'ai')` path that drafting uses, then `POST .../ack`, and the server deletes acknowledged drafts. A draft whose `id` matches no local workflow becomes a new workflow record, still unapproved. A draft that fails device validation is acknowledged and discarded, and the reason is shown in the panel; it is never imported.

6. **Retention.** A shared recording is deleted when the first draft for it is acknowledged (one more hour is kept so the chat can submit a fix), or when the user deletes it or its workflow, or after 30 days. A daily sweep enforces this. Pending drafts are deleted when acknowledged or after 30 days.

7. **Revocation.** Settings → Connected chat apps lists the clients with their last use. Revoking deletes the tokens immediately; the next tool call answers 401.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts come from the recording and the conversation (route C) | Repair through the connector |
| `privacy-compliance` | Recording deletion on the server (deferred by `add-account-data-rights`); Final Plan 2.14 "Chat connector" row | — |
| `device-sync` | Server-drafted versions arrive unapproved (deferred by `add-core-runner`, now for route C) | — |

## Risks / Trade-offs

- [Claude's connector requirements change] → task 1.1 verifies against the current docs, and the e2e test uses the SDK client, so a protocol bump is a test failure, not a user report.
- [Dynamic client registration is abused for spam] → per-IP rate limit (behind `TRUST_PROXY`), a redirect-host allowlist, and clients unused for 30 days are purged.
- [Content stored on our server is a new exposure] → the content is masked, explicit, short-lived and per account, deleted when the draft arrives, and named in the privacy policy. The subprocessor list is unchanged (same hosts).
- [The Web Store sees a new remote-document path] → it is the same unapproved-draft path as restore, which the thin build already shows the reviewer. The reviewer notes add one paragraph.
