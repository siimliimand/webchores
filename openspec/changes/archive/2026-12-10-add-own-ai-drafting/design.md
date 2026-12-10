## Context

Recordings are masked on the device (`recorder/mask.ts`); the value mapping never leaves it. `recorder/draft.ts` turns a recording into a document deterministically, and `validateWorkflow` is the one validator. `add-readiness-check` provides `cases`, the self-test report and the readiness view. The extension must never fetch or execute remote logic: an AI answer is data, validated against the schema and approved on the device, exactly like a restored version.

## Goals / Non-Goals

**Goals:** a user with any chat, or with an API key, turns a recording into a validated draft without our help; the same core later serves hosted AI, the chat connector and repair.

**Non-Goals:** running AI during runs, AI in the background, storing prompts or answers on our server, supporting every model.

## Decisions

1. **One pure core, providers only move text.** `packages/drafting` owns the prompt, parsing, validation feedback and turn state. A provider only sends turns and returns text. That keeps route D testable (the user is the transport) and keeps routes A and C a provider swap.

2. **The schema guide is generated, not hand-written.** It is built from `schema.v1.json` at build time (step types, fields, enums, the rules list) and shipped in the package. A hand-written guide would drift from the validator.

3. **The answer format is a fenced JSON object.** It contains `{ "workflow": {...}, "questions": [...] }`. The parser takes the first fenced JSON block (or the whole text if it parses), ignores prose, and rejects more than three questions by keeping the first three and telling the model in the next turn. Validation errors are sent back verbatim with their paths. An answer that fails validation is never stored as a version.

4. **Standing questions belong to the product.** They are asked in the panel before the first model turn, and the answers fill `cases` directly. The model sees them as constraints. The model cannot drop them, and its three questions do not crowd them out.

5. **Route B key handling.** The key is stored under a dedicated storage key that the backup, export and uninstall payload builders explicitly exclude, with a test for each. The provider origin permission is requested on add and released on remove. The tested-model list is a constant in the package, and the panel shows the model in use. Anthropic is the first provider because it documents browser calls through an opt-in header. OpenAI and Google are added only after a recorded check of their CORS behaviour (task 5.1).

6. **Attempt limits.** At most 3 self-test attempts per drafting session and 10 per workflow per rolling day, counted on the device. On route D every paste counts as an attempt. Limits protect the user's quota and our support time; cost caps are route A's concern.

7. **Exactly what leaves the device.** Route D: the copy box contains everything that will leave the device, with nothing added on paste. Route B: the same text goes to the provider, and a "show what is sent" view displays it before the first call of each session. Placeholders stay placeholders. The mapping is never included.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `teaching-loop` | Drafts come from the recording and the conversation; the agent tests its own draft (retry loop on the readiness self-test); at most three questions | AI cost recorded and capped (route A) |
| `privacy-compliance` | Data leaves the device only by the user's choice (routes B and D); page text is data, never instructions (answers validated, never executed) | Hosted-AI subprocessor listing (route A) |
| `repair-and-autonomy` | — | Repair proposals on this core |

## Risks / Trade-offs

- [Weak models produce bad drafts and support time] → tested-model list, an untested-model warning, attempt limits, and a readiness gate that does not trust the model.
- [Prompt injection from recorded page text] → page text is quoted as data inside the request; the output is only ever a document that must validate and be approved on the device; no tool use, no URLs fetched.
- [Store review sees "AI" and worries about remote logic] → reviewer notes: the answer is a data document under the same import/approval path the reviewer already saw; nothing executable is accepted.
- [Users paste unmasked data into the chat themselves] → out of our control; the copy box makes clear what the product sends.

## Migration Plan

New package and UI; one new optional host permission (no install-time warning change). Nothing to migrate.
