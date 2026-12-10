## Context

`packages/drafting` builds turn lists and parses answers. Providers only move text (`DraftingProvider.send(turns) → string`). The device enforces 3 attempts per session and 10 per workflow per day. `add-billing` computes `hostedAi` in `entitlements()`, and the heartbeat reply carries it. The backend has device-token auth, the `plan-required` 402, Pino logging and the operator-script pattern (`scripts/gate-report.ts`).

## Goals / Non-Goals

**Goals:** route A works like route B from the panel's point of view; every cent of AI cost is attributable to a workflow and a purpose; a bad client cannot spend beyond the caps; no customer content rests on our server.

**Non-Goals:** prompt storage or replay, per-user model choice, fine-tuning, streaming.

## Decisions

1. **Relay, not agent.** The device keeps the turn loop, the parsing, the validation and the self-test. The server forwards one turn list and returns one answer. The server needs no drafting logic, every route behaves the same, and "AI output must validate against the workflow schema" stays enforced where approval happens.

2. **The vendor is behind an interface and chosen in task 1.1.** Criteria, in order: EU data processing with a DPA; no training on API data, and zero or short retention; the quality of drafts on the fixture set (`add-own-ai-drafting`'s recorded fixtures, replayed against the candidate model); and price. The entry records the location, the DPA URL, the retention terms and the per-token prices used by the ledger. A fake vendor (`ScriptedAiVendor`) backs every test.

3. **Usage is measured from the vendor's response, and cost is computed by us.** `cost_micro_usd = in_tokens × in_price + out_tokens × out_price`, with the prices from env and pinned in the decision log, and the price version stored on each row so a later price change does not rewrite history. If the vendor's response carries no usage, the request counts at the cap's worst case and an alert fires.

4. **Caps are checked before the call and recorded after it.** Before: the account's month-to-date cost plus a worst-case estimate (the max tokens for the request) must be ≤ the monthly cap, and the workflow's attempts in the rolling day must be < the daily cap. After: the actual usage is written. The checks run in one transaction with a per-account advisory lock, so parallel calls cannot overshoot by more than one request.

5. **No content at rest.** Request and response bodies on `/api/drafting/*` are excluded from Pino serializers and error reports. The ledger has no text columns. A test posts a body with a marker string and asserts that it is absent from the captured logs and from every table.

6. **Timeouts and errors** are mapped to the existing drafting error kinds (`network`, `quota`, `bad-answer`). Vendor 5xx is retried once server-side. A cap answer is never retried.

7. **Free and unpaired users** see route A in the picker as "Included with Solo" with the upgrade link, never hidden, because the plan's value should be visible where it applies.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | AI cost is recorded and capped (route A) | — |
| `privacy-compliance` | Subprocessor list includes the AI vendor (route A) | — |
| `billing` | The `hostedAi` entitlement gets its feature | — |

## Risks / Trade-offs

- [The vendor decision slips] → the code ships with the route off (`AI_VENDOR` unset → the picker entry is hidden for everyone). The gate measurement waits; routes B and D keep working.
- [The monthly cap is too low for a heavy setup month] → the cap is an env value, and the ledger shows real spend per workflow, so it is tuned from data and not guessed.
- [Turn lists carry large snapshots] → `packages/drafting` already caps the snapshot. The relay rejects bodies over 512 KB with `413`.
