## 1. Decisions

- [x] 1.1 Verify Claude's current custom-connector requirements (transport, OAuth flow, dynamic client registration or client metadata, callback hosts) and recheck ChatGPT and Gemini availability; record both in the decision log; choose between our own OAuth endpoints and a maintained better-auth plugin (decision-log 018: `@better-auth/mcp` found meeting design decision 2's list — the plugin is used; Claude callback hosts verified: claude.ai exact + Claude Code loopback port-agnostic; ChatGPT gated on RFC 9207 iss, Gemini US-only)

## 2. Backend

- [x] 2.1 Migration: `shared_recordings`, `connector_drafts`, `oauth_clients`, `oauth_tokens` (tokens hashed)
- [x] 2.2 OAuth 2.1: metadata endpoints, registration (rate limit, redirect allowlist), authorize (web session + 2FA), token (PKCE S256, rotation); tests for every refusal path
- [x] 2.3 MCP server at `/mcp` (official SDK, Streamable HTTP, stateless): the four tools, account scoping, validation feedback, submit limits; an SDK-client test proving no other tool exists
- [x] 2.4 Device endpoints: `POST /api/connector/recordings` (upload), `GET /api/connector/drafts`, `POST /api/connector/drafts/ack`; `pendingDrafts` in the heartbeat reply
- [x] 2.5 Retention sweep (acknowledged + 1 h, 30 days, workflow deleted); export and account deletion include the new tables; purge unused clients

## 3. Web app

- [x] 3.1 Consent page (what the connector can and cannot do) and Settings → Connected chat apps (list, last use, revoke)

## 4. Extension

- [x] 4.1 "Draft in my chat" route (paired only): the same preview builder as route D, upload, the connector URL and setup steps in the panel
- [x] 4.2 After a heartbeat with `pendingDrafts`: pull, validate, import as an unapproved draft, show the approval screen, acknowledge; invalid drafts acknowledged with a visible reason
- [x] 4.3 Drafts on this route carry provenance route `connector` (needs `add-launch-metrics` task 1.1)

## 5. Docs and verification

- [x] 5.1 Privacy policy (shared recordings, retention, chat vendor as the user's choice), claims audit, reviewer notes paragraph, `docs/connector/claude-setup.md`
- [x] 5.2 End-to-end: SDK client completes OAuth → lists → reads → submits an invalid draft (errors returned) → submits a valid one → the extension pulls it and shows approval → the recording is gone after the sweep
- [x] 5.3 Manual check from a real Claude account on production against the fixture portal recording; record the result in the decision log <!-- DONE 2026-12-11: owner-tasks §6.2 checklist passed end to end against webchores.com (decision-log 022): connector added via custom-connector OAuth, four tools drove the draft, unapproved draft approved in the panel, retention sweep + revoke + History line all verified -->
