## Context

Five defects found by reviewing the archived `add-offline-aware-scheduling` and `add-recorder` implementations against their specs (see proposal). The specs were mostly right and the code drifted. Where a spec was ambiguous, this change sharpens it.

## Goals / Non-Goals

**Goals:** a lost alarm on a running Chrome is reported within one heartbeat; a returned device that does not deliver is flagged after an hour; nothing the user has not confirmed reaches a draft or a replay as read-only; an on-demand run waiting for sign-in never expires by itself.

**Non-Goals:** redesigning sign-in detection or the data-sent heuristic; anything in `harden-run-correctness`.

## Decisions

1. **The heartbeat reads the alarms, not the schedule store.** For every locally approved schedule, `AlarmsDep.get(workflowAlarmName(id))` gives the alarm's `scheduledTime`, and that time is reported as `nextDueTime`. Schedules with no alarm are listed in a new `missing` array. After the contact is sent, the device re-arms them from storage, so the backend learns the alarm was lost, and the schedule is healthy again before its next due time. The backend alerts on `missing` with the same alert kind as today's "absent from the list" check (`missing-schedule-alarm`).
   - Race: between an alarm firing and the scheduler arming the next one, there is no alarm. The scheduler already arms the next occurrence when it handles the alarm. Task 1.2 verifies that this happens before any `await` that can yield to a heartbeat; if it does not, the scheduler arms first.
   - `get` is optional on `AlarmsDep` today; the heartbeat makes it required, and the test fakes implement it.
   - Alternative rejected: re-arm silently and report nothing. The backend would never learn that alarms go missing, and the soak drill could not tell a healthy device from one that heals itself every 15 minutes.

2. **"Made contact for over one hour" counts from the device's return.** New column `expected_runs.device_returned_at`. In the device auth path (`requireDevice`, which already stamps `lastSeenAt`), one statement sets it to `now` on the device's rows that are `awaiting-device` and still null. Reconciliation flags an awaiting row when `device_returned_at` is set and older than `STUCK_LAG_MS`. It stays quiet when the column is null (the device has not returned). The detector does not change.

3. **The effect question is a gate.** `draftBlockers` and `refuseNonReadOnly` both refuse a step with `capture.dataSent === true`, no `effectAnswer` and no money lock. The message names the step and points to the review screen ("answer whether this action changes anything first"). Both functions share one predicate exported from `recorder/review.ts`, which already decides when the question is shown, so the gate and the question cannot disagree.

4. **Money wording: wider list, same matcher.** Add `payment`, `send money`, `wire`, `pay bill`, `donate`. Keep whole-phrase matching. `payment` also catches "Submit payment", "Make a payment" and "Payment details". A page that only shows a "Payment history" link will now ask the user to re-record without that click; this is accepted, because a false lock is loud and a missed one is silent.

5. **On-demand sign-in waits get no expiry alarm.** `signInExpiryWhen` returns `null` for runs without an occurrence, and both arming sites skip `null`. The run sits there until the user signs in or stops it, as the spec says. The legacy `lateWindowMs` fallback loses its last caller and `defaultLateWindowDays` is deleted. Correction found during implementation: the side panel lists waiting runs but has NO stop control for them today (the kill switch deliberately holds waiting runs) — "ends on stop" is pinned at the machine level (`@bwa/interpreter` machine.test.ts) but no user surface drives it yet. Surfacing a waiting-run stop is a follow-up, out of this fix's scope.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `device-sync` | Devices make regular contact (armed alarms, `missing`); reconciliation's awaiting rule | — |
| `recorder` | Effect classification gate; money wording | — |
| `run-observability` | Waiting on-demand runs never expire | — |

## Risks / Trade-offs

- [Heartbeat and `harden-run-correctness` both change the contact payload] → merge one after the other; the `missing` field is additive.
- [A stale `device_returned_at` after a second offline period] → the stamp is set once per awaiting row. If the device returns, goes off again and does not deliver, the row is flagged after an hour. That is correct: it had its chance.
- [More "Payment …" false locks] → loud and fixable by re-recording; tracked in the soak's locator log.

## Migration Plan

One Drizzle migration adding a nullable column. No device data migration; the heartbeat payload change is additive (`missing` defaults to empty on the backend).
