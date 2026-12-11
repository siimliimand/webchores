## Context

The connector is `@better-auth/mcp` over the OAuth 2.1 provider plugin (decision 018), with DCR on, CIMD unadvertised, scopes `drafting` + `offline_access`, opaque rotation-strict refresh tokens, and a redirect-URI allowlist enforced at authorize time through `validateRedirectUri`. The allowlist already lists ChatGPT's stable callback, disabled. The consent page shows the client's self-declared `client_name` and the callback host.

## Goals / Non-Goals

**Goals:** ChatGPT workspaces can connect and draft exactly like Claude, switched on deliberately, with no change to Claude's path and no way for a look-alike client to borrow a vendor's name.

**Non-Goals:** Gemini, CIMD, directory listings, per-vendor tool sets.

## Decisions

1. **Only the stable callback.** ChatGPT uses `https://chatgpt.com/connector_platform_oauth_redirect` when the authorization server meets RFC 9207, and per-connector `…/connector/oauth/{callback_id}` URLs otherwise. We meet RFC 9207, so only the stable URL is allowed; a path pattern for `callback_id` would widen the allowlist for no gain.

2. **Vendors are switched by env, default Claude only.** `CONNECTOR_VENDORS` is a comma list validated at boot against known ids. An entry's `enabled` is derived from it, so the allowlist module stays the single place that holds the URLs, and turning ChatGPT on or off is a restart, not a release.

3. **Vendor identity comes from the matched callback.** `vendorForRedirectUri(uri)` returns the allowlist entry's vendor id. The consent page receives it from a small backend lookup (the page cannot trust its own parsing for this) and leads with "ChatGPT wants to draft workflows for you"; the client's `client_name` is shown below as "registered as …". Settings lists connected clients the same way.

4. **`iss` is tested, not assumed.** The plugin advertises `authorization_response_iss_parameter_supported: true`. Tests drive the authorize endpoint to success, user denial, and an invalid-scope error, and assert `iss` equals the metadata issuer on each redirect. A missing case is fixed with an after-hook on the authorize and consent endpoints.

5. **Annotations follow the tools' real effects.** `list_shared_recordings`, `get_recording`, `get_drafting_guide`: `readOnlyHint: true`. `submit_draft`: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`. It stores an unapproved draft and nothing more; approval stays on the device.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafting runs through a route the user chooses: route C on ChatGPT | Route C on Gemini (US-only, decision 018) |
| `privacy-compliance` | The user's AI provider is disclosed as their choice: ChatGPT named | — |

## Risks / Trade-offs

- [ChatGPT changes its callback or OAuth rules] → one allowlist entry and one env switch; the owner can turn ChatGPT off with a restart.
- [EU individuals cannot use it] → the setup guide and route picker say "ChatGPT Business, Enterprise or Edu workspaces"; nothing promises consumer ChatGPT.
- [Admin-gated setup means a workspace admin connects, members authorize individually] → each member still signs in to our consent page with their own account; tokens stay per account.
