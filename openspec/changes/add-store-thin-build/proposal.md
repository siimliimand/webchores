## Why

Chrome Web Store policy is the plan's top risk: a reviewer decides whether a workflow interpreter is allowed at all, and the whole extension route depends on the answer (Final Plan 2.6). The plan therefore submits a thin build early — at the end of week 7, once the runner host exists — so objections arrive while phase 1 can still react, and the phase 1 gate needs the store's answer.

## What Changes

- Prepare the thin build: the runner, scheduler, sign-in flow, downloads and side panel from `add-core-runner`, with no recorder and no AI.
- Workflows become portable files: export any workflow as a JSON file and import one through validate → approval screen → permissions. In a build without the recorder, import is the user-authoring path.
- The demo workflow ships as a JSON file in the package and loads through that same import path; nothing in the build is pre-approved.
- Local-only mode: the build is fully usable unpaired; pairing, backup and email notices are offered but never required. An unpaired device gets the free plan's terms (Final Plan 2.15).
- The server-to-device path is part of the review: paired backup restore ships enabled, and the reviewer notes walk through a restored document arriving as an unapproved draft. Submitted as an unlisted item.
- Reviewer notes: workflows are user-authored data, the step vocabulary is fixed and ships in the package, no logic is fetched from anywhere; a walkthrough has the reviewer import, edit and run the sample.
- Listing text, privacy policy URL and store assets consistent with what the build does; a pre-submission audit maps every claim to a shipped feature.
- Extension Update Testing Tool pass, submission, monitoring and responses; every exchange logged; outcome recorded in the decision log; rejection after appeal escalates to the stop rule at the phase 1 gate.
- Out of scope: recorder, AI drafting, billing, anything outside `add-core-runner` task groups 1 to 9.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `workflow-schema`: workflows are portable files — export and import with the document surviving unchanged; an import arrives as a draft version.
- `privacy-compliance`: the submitted build demonstrates its own design (a sample workflow loads through the same import and approval path, nothing pre-approved), and listing claims match the build.

## Impact

- Extension: import and export UI, build configuration and packaging for store submission.
- No backend changes; the build runs without an account.
- Milestone M3.3, submitted now in parallel with the demand test (decision-log 008); needs `add-core-runner` task group 4 (runner host, approval screen, import) and `add-offline-aware-scheduling` group 2 (the away summary is the local-only mode's missed-run notice). R3 provides listing text and the privacy policy URL.
