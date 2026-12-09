## Why

The `workflow-schema` baseline says the extension MUST show what changed between two versions; `add-core-runner` deferred that "diffable" part to a pilot-readiness change, and the side panel deliberately has no restore-older-version control (`WorkflowList.tsx`), although the store supports it (`restoreVersion`). The pilot makes this urgent: "nothing is silently fixed for a user: every fix becomes a workflow version with a note". Without a diff and a note, the user approving version 4 sees the whole workflow again and cannot tell what we changed or why, which turns approval into a rubber stamp.

## What Changes

- **Structural diff in the shared schema package:** `diffWorkflows(a, b)` returns changes in plain-language terms (steps added, removed, moved, changed field by field; sites added or removed; trigger, inputs, catch-up and failure policy changes), rendered with the same renderer the approval screen uses.
- **Approval screen shows "What changed since the version you approved"** above the full plain-language view whenever an earlier approved version exists. Added sites and any step whose effect changed are highlighted first.
- **Optional `changeNote` on the workflow document** (short plain text, at most 500 characters), shown on the approval screen and in the history. Hand-authored pilot fixes carry one.
- **Version history view** per workflow in the side panel: every version with its number, note, approval date and change-log entries; compare any two versions; restore an earlier approved version (the existing store call, now surfaced). Restoring a version that was never approved on this device routes to the approval screen instead.

Out of scope: diffs in the web app; AI-generated change notes (phase 3).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `workflow-schema`: the change note field; a defined diff whose output names every changed site, step and policy; the approval screen leads with the diff.

## Impact

- `packages/workflow-schema`: new `diff.ts` + tests; `changeNote` in `schema.ts` (additive; JSON Schema artifact and parity corpus regenerated); renderer gains change sentences.
- Extension: `ApprovalScreen.tsx` diff section; new `VersionHistory.tsx`; `WorkflowList.tsx` gets a "History" action; view-model additions.
- Backend: none (the validator is shared, so `changeNote` is accepted on backup automatically).
- Milestone: phase 2 setup (pilot readiness: version notes). Runs in parallel with `close-pilot-hosting-gaps`, `add-account-data-rights`, `add-email-file-attachments`, `add-pilot-instrumentation` and `add-waiting-run-stop`. Shares `schema.ts` with `add-email-file-attachments` (different object: top-level vs output step) and `WorkflowList.tsx` with nothing; merge either schema change first and regenerate the JSON Schema artifact on rebase.
