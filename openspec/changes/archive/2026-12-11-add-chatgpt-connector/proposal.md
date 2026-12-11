## Why

Route C (draft in your own chat app through our connector) shipped for Claude in `add-chat-connector`. The Final Plan's order is Claude first, then "ChatGPT and Gemini connectors follow in phase 4 or later, when their availability allows" (Implementation Plan, phase 3 outline; decision-log 011). Decision-log 018 verified the ChatGPT facts and left the work ready to start: the callback `https://chatgpt.com/connector_platform_oauth_redirect` is already in the allowlist but disabled, our authorization server already advertises RFC 9207 issuer identification, and `offline_access` is already in the metadata. What is missing is the switch, the proof that ChatGPT's flow passes end to end, and the honesty around it: ChatGPT custom MCP is web-only, Business/Enterprise/Edu and admin-gated, and its availability for individual EU accounts is unconfirmed.

Gemini stays out: its custom apps are US-only (decision 018), so there is nothing to build against.

## What Changes

- **Re-verify first (task 1.1).** Decision 018's revisit trigger says ChatGPT's plan gating and EU availability are re-checked before this work starts. The result goes into the decision log; if ChatGPT's OAuth facts changed, the design is updated before any code.
- **Per-vendor switch.** Allowlist entries gain a vendor id (`claude`, `chatgpt`). ChatGPT's callbacks are enabled only when `CONNECTOR_VENDORS` includes `chatgpt`. The default stays `claude`, so production changes nothing until the owner turns it on.
- **Issuer identification on every authorization response.** ChatGPT selects its stable callback only when the server returns `iss` on every authorization response, errors included. A test pins it for success, consent denial and an invalid request; if the plugin misses a case, a small response hook adds it.
- **Vendor named by the callback, not by the client.** A dynamically registered client chooses its own `client_name`, so anyone can register a client called "ChatGPT". The consent page and the Settings list of connected apps name the vendor from the allowlist entry its redirect URI matched, and show the self-declared name only as secondary text.
- **Tool annotations.** The four tools carry MCP annotations: listing, reading and the guide are read-only; `submit_draft` is not, so chat apps that ask before write actions (ChatGPT does) ask before it. Claude's behaviour is unchanged.
- **Setup guide for workspace admins.** `docs/connector/chatgpt-setup.md`: who can add it (Business, Enterprise, Edu admins), web only, what members then do, how revocation works, and the EU availability statement as verified in 1.1.
- **Disclosure.** The drafting route picker and the privacy policy name ChatGPT as a chat app the user may choose; it is the user's provider, not our subprocessor (the existing own-AI disclosure rule).

Out of scope: Gemini, CIMD (still unadvertised, per decision 018), ChatGPT's app directory listing, any new tool.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `privacy-compliance`: the consent screen names the chat vendor from the verified callback; chat vendors are switched on one at a time.
- `teaching-loop`: connector tools declare which of them change anything.

## Impact

- `apps/backend`: `src/connector/redirect-allowlist.ts` (vendor ids, env-gated enablement, vendor lookup), `src/env.ts` (`CONNECTOR_VENDORS`), `src/auth/auth.ts` (issuer on every authorization response, if needed), `src/connector/mcp.ts` (annotations), `src/connector/settings.ts` (vendor per connected client); tests.
- `apps/web`: `lib/connectorConsent.ts` and `pages/ConnectorConsent.tsx` (vendor from callback), Settings connected-apps list.
- `apps/extension`: drafting route picker copy names Claude and ChatGPT for route C.
- Docs: `docs/connector/chatgpt-setup.md`, privacy policy, store claims audit row, owner-tasks §6 entry (turn on `CONNECTOR_VENDORS=claude,chatgpt` and run the manual check from a real ChatGPT Business workspace), decision-log entry from task 1.1.
- Milestones: phase 3 outline, route C, second vendor; phase 4 public listing claims.
- **Runs in parallel with** `add-soak-evidence-report` and `fix-save-page-visible-text` (no shared files, no migration), and with the in-flight changes. It must not change Claude's flow: `add-chat-connector`'s manual production check (owner-tasks §6.2) may still be running, so every Claude test from that change must pass unchanged.
