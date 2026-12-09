## 1. Schema package

- [x] 1.1 Add optional `changeNote` (≤500 chars) to the workflow document; regenerate the JSON Schema artifact; extend the parity corpus (valid note, over-long note)
- [x] 1.2 Implement `diffWorkflows(a, b)`: step matching by id (added, removed, moved, per-field changed), sites, trigger, inputs, catch-up, failure policy; risk ordering; typed change records
- [x] 1.3 Render each change kind as a sentence through the plain-language renderer; extend the "every step type renders" test to change records
- [x] 1.4 Unit tests: identical documents (empty diff), locator-only change, effect change, site added, id rename, move, trigger change

## 2. Extension

- [x] 2.1 View-model: last version approved on this device per workflow; diff for the approval screen; history rows (version, note, approved at, change-log entries)
- [x] 2.2 Approval screen: "What changed since the version you approved" section with warnings first; author's note shown as plain text
- [x] 2.3 `VersionHistory` view from a "History" action in `WorkflowList`: version list, compare two versions, restore (approved → `restoreVersion`; unapproved → approval screen)
- [x] 2.4 Component tests: diff section present only with a prior approval; markup in a note rendered literally; restore of an unapproved version opens approval and schedules nothing

## 3. Pilot use

- [x] 3.1 Add `changeNote` to the soak workflows' next version bump and to the authoring guidance for pilot fixes
