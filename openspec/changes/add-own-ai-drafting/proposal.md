## Why

Phase 3's gate is "seven of ten new users get a working Fetch workflow without our help" (Final Plan 2.16). Today a recording becomes a workflow only by hand. Decision-log 011 orders the AI routes: copy and paste (D) first because it costs nothing and works with any chat, then the user's own API key (B), then hosted AI (A, which waits for the vendor decision), then the chat connector (C). Routes D and B need no backend, no vendor contract and no subprocessor, so they can be built now on one drafting core that A and C reuse later.

## What Changes

- **Drafting core (`packages/drafting`, pure).** It builds the request from the masked recording, the user's notes and marked inputs, a compact schema guide generated from the JSON Schema, and the drafting rules: an expected result on every page step, read effects only, inputs from the marked values, a `cases.item` step. It parses the answer: a workflow document, plus at most three questions. It validates the document with `validateWorkflow`, and on errors it sends the named errors back as the next turn.
- **Provider interface** `DraftingProvider { send(turns) → text }` with two implementations:
  - **Route D, copy and paste.** The panel shows the exact text that will be copied (the masked recording included) and a box for the answer. Works with any chat and any plan, unpaired.
  - **Route B, own API key.** Anthropic first, with its direct-browser-access opt-in header. The key is stored in `chrome.storage.local` only: never synced, never in the backup, the export or a run result, and removable in one click. The provider's API origin is an optional host permission requested when the key is added. There is a short list of tested models, and any other model shows a warning. OpenAI and Google are added only after their browser-call support has been checked and recorded.
- **Questions.** The two standing questions (nothing found, several matches) are always asked by the product and written into `cases` (`add-readiness-check`). The model may add at most three questions of its own per turn; the answers go into the next turn.
- **Self-test loop.** A valid draft is stored as a draft version (`origin: ai`), and the readiness self-test replays it. On a failure, the masked step report goes back to the model for a revised draft, up to 3 attempts per drafting session and 10 per workflow per day. When the limit is reached, the panel shows the draft and the failure report and never discards it.
- **Disclosure before the first draft on routes B and D:** the AI provider is the user's choice under their own agreement with it, not our subprocessor, and only masked data is sent. The privacy policy gets the same paragraph.
- **Approval is unchanged:** every draft lands as an unapproved draft version, and the approval screen is built from the document.

Out of scope: hosted AI (route A) and AI cost caps (they apply to route A only), the chat connector (route C), repair proposals (a later change on this core), and drafting Watch workflows.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: drafting through a user-chosen route, model questions capped and the standing two owned by the product, attempt limits per session and per day, and invalid answers never stored.
- `privacy-compliance`: what route D shows and route B sends, the own-AI disclosure, and own API keys that never leave the device.

## Impact

- New `packages/drafting` (prompt builder, schema guide generator, answer parser, turn loop; unit tests with recorded fixture answers, no network).
- `apps/extension`: provider implementations under `src/drafting/`; key storage, kept out of `host/backup-sync.ts`, the export and the uninstall payload; the optional host permission in the manifest (per-scheme `https://` pattern, soak finding 1); side-panel drafting view (route choice, copy box, paste box, key settings, questions, attempt counter, failure report); the draft enters through the existing recorder-draft/import path with `origin: ai`.
- `docs/store/privacy-policy.md` and the store claims audit: own-AI paragraph and permission justification.
- No backend change.
- Milestone: phase 3 "AI teaching", routes D then B (Implementation Plan phases 3 to 6 outline; decision-log 011). Built ahead of the phase 2 gate on decision-log 008's reasoning, and the phase 3 gate is still measured on the hosted route. Runs in parallel with `add-watch-workflows`, `add-ratings-and-autonomy`, `add-readiness-check` and `add-billing`. **Depends on** `add-readiness-check` group 1 (`cases` schema) before task 3.1, and on its self-test (group 3) before task 4.1. The rest proceeds in parallel against those interfaces.
