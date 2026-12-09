## Context

The runner keeps one active run; waiting runs give up the slot (`add-core-runner` 4.6), sign-in requests are keyed by site and joined by every run waiting on that site (6.2), and the kill switch stops the active run and holds queued and waiting ones (4.11). The interpreter machine already allows `waiting → stopped-by-user` (pinned in `machine.test.ts`).

## Goals / Non-Goals

**Goals:** every non-terminal run the panel shows can be ended by the user; ending it is reported and leaves no orphaned sign-in request, badge or alarm.

**Non-Goals:** pausing or rescheduling a run; changing kill-switch semantics.

## Decisions

1. **One host operation, `stopRun(runId)`**, used for waiting, queued and held runs. It writes the terminal state through the same path as the kill switch (step log entry "stopped by user", outbox delivery), deletes the run's watchdog and expiry alarms, and removes it from the queue.

2. **Sign-in request membership is recomputed, not decremented.** After the stop, the request for that site stays open if any other run still waits on the site and closes otherwise; the badge is derived from open requests as today. This avoids counter drift.

3. **Stopped scheduled occurrences stay stopped.** Catch-up and the reconciler treat `stopped-by-user` as terminal for that occurrence (already true for terminal states); a test pins that the next scheduler start does not re-run it.

4. **Confirm in place.** A two-click inline confirm, like the existing delete-workflow action, not a modal.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `run-observability` | The user-stop half of "Waiting is a reported state, not an ending" | — |
| others | — | unchanged |

## Risks / Trade-offs

- [User stops a run that is about to resume after sign-in] → the stop wins if it is written first; a resume for a run already terminal is ignored (machine refuses the transition).

## Migration Plan

None.
