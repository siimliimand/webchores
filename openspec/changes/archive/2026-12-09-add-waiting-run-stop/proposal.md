## Why

The `run-observability` baseline says an on-demand run waiting for sign-in "MUST wait until the user responds or stops it", and `fix-offline-and-recorder-review` made such waits never expire. While implementing that fix it found that the side panel has no stop control for waiting runs: the kill switch deliberately holds them, so "ends on stop" is pinned only at the state-machine level and no user surface drives it. A waiting on-demand run therefore sits forever unless the user signs in. Queued and held runs have the same gap. In the pilot this turns into a support call.

## What Changes

- A **Stop** action on every waiting run (sign-in-requested, ask-human), queued run and held run in the side panel, with a one-step confirm.
- Stopping ends the run as `stopped-by-user`, reports that state to the backend like any terminal state, releases the run's sign-in request if no other run waits on that site, and clears its badge contribution.
- A stopped scheduled occurrence is not retried and is not reported as missed later.
- The kill switch keeps its current meaning (stop the active run, hold the rest).

Out of scope: stopping from the web app or from email.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `run-observability`: any waiting, queued or held run can be stopped from the side panel; the stop is a reported terminal state and closes the run's part of a sign-in request.

## Impact

- Extension: `host/runner.ts` and `host/scheduler.ts` (stop by run id, release sign-in request membership), `StatusSections.tsx` and `SignInRequestsSection.tsx` (Stop buttons), view-model, background message handler.
- Backend: none; `stopped-by-user` is already an accepted terminal state.
- Milestone: M1.7 follow-up (side panel hardening), before the pilot. Runs in parallel with `close-pilot-hosting-gaps`, `add-account-data-rights`, `add-version-history-and-diff`, `add-email-file-attachments` and `add-pilot-instrumentation`; touches no file they change except `view-model.ts`, where both it and `add-version-history-and-diff` add fields (merge either first).
