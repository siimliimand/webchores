## 1. Heartbeat reports armed alarms

- [ ] 1.1 Make `AlarmsDep.get` required; implement it in the Chrome adapter and every fake
- [ ] 1.2 Verify the scheduler arms the next occurrence before any yield when an alarm fires; arm first if not
- [ ] 1.3 `buildHeartbeatNextDue` reads each approved schedule's armed alarm: report its `scheduledTime`; list schedules without one in `missing`; re-arm them from storage after the contact is sent
- [ ] 1.4 Backend heartbeat schema accepts `missing` (default empty); `checkSchedulerHealth` alerts `missing-schedule-alarm` for each entry
- [ ] 1.5 Tests: an alarm cleared on a running Chrome is listed as `missing` in the next contact, alerted by the backend, and re-armed; an alarm that just fired is not reported missing

## 2. Reconciliation counts from the device's return

- [ ] 2.1 Migration: nullable `expected_runs.device_returned_at`
- [ ] 2.2 Device auth path stamps `device_returned_at = now` on the device's `awaiting-device` rows where it is null
- [ ] 2.3 Reconciliation flags an awaiting row only when `device_returned_at` is older than `STUCK_LAG_MS`
- [ ] 2.4 Integration tests: device back and heartbeating for 61 minutes without delivering (flagged); device back for 30 minutes (not flagged); device never back (not flagged); device back briefly then off again for a day (flagged)

## 3. Recorder gates

- [ ] 3.1 Export one predicate from `recorder/review.ts` for "data sent, unanswered, not money-locked"; use it in `draftBlockers` and `refuseNonReadOnly` with a message pointing to the review screen
- [ ] 3.2 Add `payment`, `send money`, `wire`, `pay bill`, `donate` to `MONEY_WORDS`
- [ ] 3.3 Tests: unanswered data-sent step blocks draft and replay, and the same step after a "show-only" answer passes; "Submit payment", "Make a payment", "Send money", "Wire funds" lock; "payload" and "Paypal" still do not

## 4. On-demand sign-in waits

- [ ] 4.1 `signInExpiryWhen` returns `null` without an occurrence; both arming sites skip it; delete `defaultLateWindowDays` and the `lateWindowMs` no-window fallback
- [ ] 4.2 Tests: an on-demand run waiting for sign-in is still waiting after 3 days of fake time and ends on stop; a scheduled run still expires at its window end

## 5. Before the soak

- [ ] 5.1 Confirm the `harden-run-correctness` 7.2 drill "deleted alarm on a running Chrome" now expects a `missing` entry and an alert within 15 minutes
