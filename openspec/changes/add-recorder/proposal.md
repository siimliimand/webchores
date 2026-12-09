## Why

Phase 2 builds every pilot workflow from a recording made with the production recorder, and phase 3's AI teaching loop consumes the same recordings (implementation plan M3.1 and M3.2). `add-core-runner` deliberately left the recorder out so the soak's findings shape it. Without this change running in parallel, phase 2 cannot start on time.

## What Changes

- Add the recorder to the extension: capture the user's actions in all frames with a shadow-DOM walk, locators in the ranked order with all candidates, the page's accessibility structure, the URL, and whether each action made the page send data.
- Typed notes per step; the user can mark a captured value as a varying input during recording.
- Values are replaced by typed placeholders on the device before anything is stored; password fields are never captured; one masked screenshot only when the user agrees and the structure is ambiguous.
- Recordings are documents in the shared schema vocabulary, so the interpreter can replay one immediately through the real runner, with a per-step report of which locators matched and which checks passed.
- Effect classification: the recorder notes whether an action made the page send data and asks the user whether an ambiguous action changes anything or only shows results; the answer is stored with the step.
- A recording can be turned into a draft workflow version on the device, and an inspect view shows steps, locators and structure so versions can be finished by hand (pilot tooling; AI drafting is phase 3).
- Recordings stay on the device and are deleted with their workflow.
- Out of scope: AI drafting and repair (phase 3), uploading recordings to the backend (phase 3), saved test cases and ratings (repair change), the Web Store thin build (its own change, `add-store-thin-build`).

## Capabilities

### New Capabilities

(none — `recorder` exists in the baseline; this change implements it)

### Modified Capabilities

- `recorder`: adds recording-to-draft on the device, marking changing values as inputs during recording, skipping sign-in pages, and refusing to classify money-moving actions as read-only.
- `workflow-schema`: adds the recording document type, defined once in the shared package with the same step and locator vocabulary as workflow schema version 1.

## Impact

- Extension app: recorder UI in the side panel, capture content scripts, recording store.
- `packages/workflow-schema`: recording document types and validation.
- No backend changes; recordings stay local in this change.
- Milestones M3.1 and M3.2, in parallel with `add-core-runner`: capture is independent and starts in week 5; replay needs its task groups 2 and 3 (schema, interpreter).
