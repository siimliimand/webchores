## Why

A review of the implemented `add-offline-aware-scheduling` and `add-recorder` changes (archived 2026-12-09) against their specs found five defects. Each lets a failure go silent, or lets an action that changes something pass as read-only. Those are the two things the product promises never to do.

1. **The heartbeat cannot detect a lost alarm.** `buildHeartbeatNextDue` (`apps/extension/src/host/heartbeat.ts`) computes each next due time from the stored schedule with `nextOccurrence`. It never looks at `chrome.alarms`, so a deleted alarm still reports a healthy due time. The design gives the heartbeat exactly this job ("covers lost alarms on a running Chrome"), and `harden-run-correctness` task 7.2 plans a "deleted alarm on a running Chrome" drill that cannot pass today.
2. **Reconciliation's stuck-awaiting rule is inverted.** The spec says an awaiting run becomes a discrepancy once the device "has made contact for over one hour" without delivering a state. `runReconciliation` (`apps/backend/src/jobs/reconcile.ts`) tests `now − lastSeenAt > 1h`, which means the device is offline again. A device that is back and heartbeating every 15 minutes, but never delivers the state, is never flagged. A device that returned briefly and went off again is flagged by mistake.
3. **An unanswered effect question counts as read-only.** The `recorder` spec requires any action beyond a plain page load to be confirmed with the user before it is treated as read-only. `draftBlockers` (`recorder/draft.ts`) refuses only money-locked, `write` and "changes" steps. A step that sent data with the question unanswered goes into the draft as `effect: read`. `refuseNonReadOnly` (`host/replay.ts`) replays it the same way.
4. **The money-wording list misses common phrasings.** `MONEY_WORDS` (`recorder/moneyWording.ts`) has `pay` but not `payment`, so "Submit payment" and "Make a payment" are not locked. "Send money" and "Wire" are missing too.
5. **An on-demand run waiting for sign-in expires after 2 days.** `signInExpiryWhen` (`host/runner.ts`) falls back to the old 2-day `lateWindowMs` for runs without an occurrence. The `run-observability` spec says an on-demand run "MUST wait until the user responds or stops it". This predates the offline change, which kept the fallback on purpose; it is a contract violation all the same.

## What Changes

- The heartbeat reports the alarm Chrome actually holds for each schedule, says which schedules had none, and re-arms them after reporting.
- The backend records when a device first makes contact after a run started awaiting it, and reconciliation measures the one-hour rule from that moment.
- A data-sent step with an unanswered effect question blocks both draft creation and replay, with a message that sends the user back to the question.
- The money-wording list gains `payment`, `send money`, `wire`, `pay bill` and `donate`, with tests for each phrasing.
- On-demand sign-in waits get no expiry alarm. They end only when the user signs in or presses stop.
- Out of scope: everything in `harden-run-correctness`, which is in progress and does not overlap.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `device-sync`: contact lists armed alarms and names missing ones; the stuck-awaiting rule counts from the device's return.
- `recorder`: an unanswered effect question blocks draft and replay; the money-wording examples are widened.
- `run-observability`: a scenario pins that an on-demand sign-in wait never expires by itself.

## Impact

- Extension: `host/heartbeat.ts` (reads alarms through `AlarmsDep.get`), `recorder/draft.ts`, `host/replay.ts`, `recorder/moneyWording.ts`, `host/runner.ts`.
- Backend: one migration (`expected_runs.device_returned_at`), stamped in the device auth path (`pairing.ts`); `jobs/reconcile.ts`; the heartbeat route accepts `missing`.
- Milestone: the follow-up to M1.4 and M2.3. It must land before the soak (`add-core-runner` group 10), because two soak drills depend on it: the deleted-alarm drill and the long-weekend drill. It runs in parallel with `harden-run-correctness`; both touch `heartbeat.ts` and `sync/heartbeat.ts`, so merge one after the other.
