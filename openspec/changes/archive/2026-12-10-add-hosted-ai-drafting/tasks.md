## 1. Decisions

- [x] 1.1 Choose the route A vendor and model (EU processing, DPA, no training, retention, location, per-token prices; draft quality on the recorded fixture set); decision-log entry; set the cap values (monthly USD per account, daily attempts per workflow)

## 2. Backend

- [x] 2.1 Migration `ai_usage` (no text columns); env (`AI_VENDOR`, `AI_API_KEY`, `AI_MODEL`, prices, caps); `AI_VENDOR` unset → route off
- [x] 2.2 `src/ai/`: `AiVendor` interface, the chosen implementation, `ScriptedAiVendor` for tests; error mapping; one server-side retry on 5xx
- [x] 2.3 `POST /api/drafting/turn`: device auth, `hostedAi` entitlement (402), caps under an advisory lock (429 `ai-cap` with scope and `resetsAt`), 512 KB body limit, ledger write; tests for every refusal
- [x] 2.4 Log redaction for `/api/drafting/*` with the marker-string test across logs and tables
- [x] 2.5 `scripts/ai-costs.ts` (`pnpm ai:costs --since --until`): per account, workflow and purpose; export includes `ai_usage`; account deletion removes it

## 3. Extension

- [x] 3.1 `src/drafting/hosted.ts` (`HostedDraftingProvider`) and a route picker entry; hidden when the backend reports the route off; "Included with Solo" + upgrade link without the entitlement
- [x] 3.2 Panel messages for `429 ai-cap` (scope, reset time, other routes) and `402`; first-use disclosure for route A
- [x] 3.3 Drafts on this route carry provenance route `hosted` (needs `add-launch-metrics` task 1.1)

## 4. Docs and verification

- [x] 4.1 `docs/legal/subprocessors.md`, privacy policy, claims audit, reviewer notes
- [x] 4.2 End-to-end on the fixture portal with `ScriptedAiVendor`: record → hosted draft → self-test → approval; the cap reached mid-session shows the message and keeps the last draft
