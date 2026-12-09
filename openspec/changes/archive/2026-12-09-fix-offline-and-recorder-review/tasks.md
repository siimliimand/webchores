## 1. Heartbeat reports armed alarms

- [x] 1.1 Make `AlarmsDep.get` required; implement it in the Chrome adapter and every fake
- [x] 1.2 Verify the scheduler arms the next occurrence before any yield when an alarm fires; arm first if not
- [x] 1.3 `buildHeartbeatNextDue` reads each approved schedule's armed alarm: report its `scheduledTime`; list schedules without one in `missing`; re-arm them from storage after the contact is sent
- [x] 1.4 Backend heartbeat schema accepts `missing` (default empty); `checkSchedulerHealth` alerts `missing-schedule-alarm` for each entry
- [x] 1.5 Tests: an alarm cleared on a running Chrome is listed as `missing` in the next contact, alerted by the backend, and re-armed; an alarm that just fired is not reported missing

## 2. Reconciliation counts from the device's return

- [x] 2.1 Migration: nullable `expected_runs.device_returned_at`
- [x] 2.2 Device auth path stamps `device_returned_at = now` on the device's `awaiting-device` rows where it is null
- [x] 2.3 Reconciliation flags an awaiting row only when `device_returned_at` is older than `STUCK_LAG_MS`
- [x] 2.4 Integration tests: device back and heartbeating for 61 minutes without delivering (flagged); device back for 30 minutes (not flagged); device never back (not flagged); device back briefly then off again for a day (flagged)

## 3. Recorder gates

- [x] 3.1 Export one predicate from `recorder/review.ts` for "data sent, unanswered, not money-locked"; use it in `draftBlockers` and `refuseNonReadOnly` with a message pointing to the review screen
- [x] 3.2 Add `payment`, `send money`, `wire`, `pay bill`, `donate` to `MONEY_WORDS`
- [x] 3.3 Tests: unanswered data-sent step blocks draft and replay, and the same step after a "show-only" answer passes; "Submit payment", "Make a payment", "Send money", "Wire funds" lock; "payload" and "Paypal" still do not

## 4. On-demand sign-in waits

- [x] 4.1 `signInExpiryWhen` returns `null` without an occurrence; both arming sites skip it; delete `defaultLateWindowDays` and the `lateWindowMs` no-window fallback
- [x] 4.2 Tests: an on-demand run waiting for sign-in is still waiting after 3 days of fake time and ends on stop; a scheduled run still expires at its window end

## 5. Before the soak

- [x] 5.1 Confirm the `harden-run-correctness` 7.2 drill "deleted alarm on a running Chrome" now expects a `missing` entry and an alert within 15 minutes
