## Why

The phase 3 gate is measured on the hosted route: "7 of 10 new users get a working Fetch workflow without our help, on the hosted route" (Implementation Plan phase 3; decision-log 011). Routes D and B shipped in `add-own-ai-drafting`, and route A was left out because it needed a vendor decision. Route A is also the Solo plan's headline feature, "AI included with no key or chat needed" (Final Plan 2.15), and the `hostedAi` entitlement already exists in `add-billing` with nothing behind it. Two baseline items are deferred to this route: "AI cost is recorded and capped" (`teaching-loop`) and the hosted-AI subprocessor listing (`privacy-compliance`).

## What Changes

- **Vendor decision first** (task 1.1, a decision-log entry in the style of 014): the AI vendor and model for route A, with EU data processing, a DPA, zero-retention or no-training terms, the data location, and prices per token. The backend calls it through an `AiVendor { complete(turns, opts) → {text, usage} }` interface, so the choice stays swappable.
- **Backend drafting relay** `POST /api/drafting/turn` (device-token auth): it takes the turn list that `packages/drafting` already builds plus `{workflowId, purpose: draft | repair, sessionId}`, checks the `hostedAi` entitlement (`402 plan-required` otherwise) and the caps, calls the vendor, and returns the raw text. The device parses and validates the answer exactly as on routes B and D. The relay is stateless: **no prompt or answer is stored or logged**, only usage metadata.
- **Cost ledger** `ai_usage`: account, workflow id, purpose, session id, vendor, model, input and output tokens, cost in micro-USD, and time. This is the "record AI cost per workflow and per repair from the first day" rule (Final Plan 2.13). An operator command `pnpm ai:costs` prints cost per account, per workflow and per purpose for any period.
- **Caps** (route A only; the values are set in the decision-log entry and kept in env): a server-side per-workflow daily attempt cap, which mirrors the device's 10 a day so a modified client cannot bypass it, and a monthly cost cap per account. At a cap the relay answers `429 ai-cap` with `{scope: workflow | month, resetsAt}`, and the panel says so plainly with the reset time and offers routes B and D.
- **Extension `HostedDraftingProvider`**, a third provider in the route picker, shown when the account is paired. Without the entitlement the panel shows the upgrade link at the moment the route is chosen. It works for drafting and, through `add-repair-flow`, for repair.
- **Privacy:** the vendor goes on `docs/legal/subprocessors.md` and the privacy policy. The first-use disclosure on route A says the masked recording goes to our server and our vendor (unlike routes B and D). Request bodies are excluded from server logs, with a test.
- **Route recorded:** drafts on this route carry provenance route `hosted` (field added by `add-launch-metrics`).

Out of scope: storing conversations, a web-app chat, streaming answers, using AI for anything other than drafting and repair, small models and `decide` steps (phase 5).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: hosted drafting behind the paid entitlement; server-enforced caps with plain messages; the relay keeps no content.
- `privacy-compliance`: the hosted vendor is a listed subprocessor with its own disclosure; drafting bodies never reach logs.

## Impact

- `apps/backend`: new `src/ai/` (vendor interface, one implementation, relay route, caps, ledger), migration (`ai_usage`), env (`AI_VENDOR`, `AI_API_KEY`, `AI_MODEL`, `AI_MONTHLY_CAP_USD`, `AI_WORKFLOW_DAILY_ATTEMPTS`), log redaction for `/api/drafting/*`, `scripts/ai-costs.ts`; account export includes `ai_usage` rows and deletion removes them.
- `apps/extension`: `src/drafting/hosted.ts` (provider), route picker entry and messages for `402` and `429 ai-cap` in `drafting-logic.ts`; no new permission (same origin as the backend).
- Docs: decision log (vendor), `docs/legal/subprocessors.md`, `docs/store/privacy-policy.md`, claims audit, reviewer notes (answers are data, validated on device).
- Milestone: phase 3 "hosted AI (route A, vendor contracted with an EU data processing agreement)" (Implementation Plan phases 3 to 6 outline; decision-log 011). Built ahead of the phase 2 gate on decision-log 008's reasoning. The vendor contract is signed before production use. Until then the route ships behind `AI_VENDOR` unset, which turns it off.
- **Runs in parallel with** `add-repair-flow`, `add-chat-connector`, `add-launch-metrics`, `add-onboarding` and `harden-for-public-launch`. **Depends on** `add-launch-metrics` task 1.1 for task 3.3 only. Shared files: `drafting-logic.ts` and the route picker (`add-chat-connector` adds its own entry, one line each), and the backend migration number (renumbered on rebase). `add-launch-metrics` reads `ai_usage` for the per-route cost line.
