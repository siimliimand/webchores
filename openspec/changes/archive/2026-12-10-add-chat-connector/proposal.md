## Why

Route C is the last of decision-log 011's four drafting routes: the user adds our remote MCP server as a connector in their chat app and asks the chat to draft the workflow there. It lets someone who already pays for a chat subscription get a drafted workflow without an API key and without copy and paste, and it is the sanctioned way to "connect your Claude" (signing in with a chat subscription inside our product is rejected, 011). Claude is first: custom connectors on every plan, one on Free, and it works in the EU (Final Plan 2.13). Two baseline items wait on it: recordings that pass through our server, with their deletion (`privacy-compliance`, deferred by `add-account-data-rights`), and the chat-connector rules in Final Plan 2.14.

## What Changes

- **Remote MCP server** on the backend at `/mcp` (Streamable HTTP), with **OAuth 2.1** so that the chat app signs the user in to their account with us: authorization code + PKCE, dynamic client registration, protected-resource metadata, and a consent screen in the web app that lists exactly what the connector can do. Tokens are scoped to `drafting` and revocable from Settings.
- **Four tools, nothing more:** `list_shared_recordings`, `get_recording` (the masked recording, the notes, the marked inputs and the standing answers), `get_drafting_guide` (the schema guide and drafting rules from `packages/drafting`), and `submit_draft` (it validates with `validateWorkflow` and returns the named errors so the chat can fix them, and stores a valid document as a pending draft). No tool can approve, schedule, run, read run results or read another account's data. Tool descriptions say that page text is data.
- **Sharing a recording is explicit.** In the side panel, "Draft in my chat" shows exactly what will be uploaded (the same view as route D), then uploads the masked recording. The upload is held until a draft for it is picked up, the workflow is deleted, the user deletes it, or 30 days pass. Account export includes the shared recordings and account deletion removes them.
- **Drafts reach the device on its next contact.** The heartbeat reply carries a `pendingDrafts` count, and the device pulls them, validates them again, and imports each as an unapproved draft version (provenance route `connector`). It then shows the approval screen and runs the readiness self-test as on every route. The server deletes a draft once the device acknowledges it.
- **Free accounts can use it** (Final Plan 2.15: route C needs a free account because the draft passes through our server). It costs us no AI money. `submit_draft` is rate-limited per recording.
- **Claude first.** Its connector setup is verified end to end. ChatGPT and Gemini are documented as later, when their availability allows (Implementation Plan phase 3 outline).
- **Privacy:** the chat vendor is the user's choice under their own agreement (as on routes B and D), stated in the disclosure and the privacy policy. Our server holding shared recordings is new, so retention and deletion are written down.

Out of scope: ChatGPT and Gemini connectors, a connector tool for repair (a later change once `add-repair-flow` lands), any tool that reads run results or files, and OAuth for anything other than this connector.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: drafting through a chat connector, its four tools only, and server-side validation feedback to the chat.
- `privacy-compliance`: explicit sharing of masked recordings, their retention and deletion, revocable connector access, and the chat vendor as the user's choice.
- `device-sync`: connector drafts are announced in the heartbeat reply and pulled and acknowledged by the device.

## Impact

- `apps/backend`: new `src/connector/` (MCP server via the official TypeScript SDK, tools, OAuth authorization server endpoints, token store), migration (`shared_recordings`, `connector_drafts`, `oauth_clients`, `oauth_tokens`), heartbeat reply field, retention sweep (30 days), export and deletion, rate limits.
- `apps/web`: `pages/ConnectorConsent.tsx`, plus a "Connected chat apps" section in Settings (list and revoke).
- `apps/extension`: "Draft in my chat" in the route picker (paired only), upload with a preview, a pull-and-acknowledge step after the heartbeat, import as a draft with provenance route `connector`, and setup instructions in the panel (the connector URL to paste into Claude).
- Docs: privacy policy, claims audit, reviewer notes (a connector draft is a remote document handled exactly like a restored version: an unapproved draft, validated and approved on the device), `docs/connector/claude-setup.md`.
- Milestone: phase 3 "the Claude chat connector (route C: remote MCP server with OAuth)" (Implementation Plan phases 3 to 6 outline; decision-log 011; Final Plan 2.13). Built ahead of the phase 2 gate on decision-log 008's reasoning.
- **Runs in parallel with** `add-repair-flow`, `add-hosted-ai-drafting`, `add-launch-metrics`, `add-onboarding` and `harden-for-public-launch`. **Depends on** `add-launch-metrics` task 1.1 for task 4.3 only. Shared files: the route picker in `drafting-logic.ts` (one entry each with `add-hosted-ai-drafting`), the heartbeat reply schema (one new field), export and deletion in `src/account/` (one table each, also touched by `add-hosted-ai-drafting` and `harden-for-public-launch`), and the migration number.
