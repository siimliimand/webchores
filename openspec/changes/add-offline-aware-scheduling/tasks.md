## 1. Shared schema

- [ ] 1.1 Add `trigger.catchUp` (`each` | `latest`) to the zod schema and the generated JSON Schema
- [ ] 1.2 Add `effectiveCatchUp(workflow)`: `each` when any input has a time-relative default, otherwise `latest` (a fixed-value input in the idempotency key does not count); an explicit value wins
- [ ] 1.3 Change the default late-run window in the occurrence function: the time until the next occurrence, capped at 7 days, when neither `lateRunDays` nor `lateRunHours` is set; update the validator message that names the 2-day default
- [ ] 1.4 Add `skipped-superseded` to the shared run-state types, with a `supersededBy` occurrence reference
- [ ] 1.5 Unit tests: derivation cases, explicit override, default window for daily, weekly, monthly and cron-weekday schedules, DST around the window end

## 2. Extension

- [ ] 2.1 Scheduler catch-up applies `effectiveCatchUp`: `each` as today; `latest` runs the newest occurrence inside its window and records older ones as `skipped-superseded` through the outbox
- [ ] 2.2 Heartbeat: contact the backend at service-worker start and from a 15-minute `chrome.alarms` alarm while paired, carrying the next due time per registered schedule; no-op when unpaired
- [ ] 2.3 "While you were away" summary in the side panel (ran late, superseded, expired, each linked to its run) and a badge mark until it is opened; works unpaired
- [ ] 2.4 Approval screen states the effective catch-up policy and the late-run window in plain words
- [ ] 2.5 Optional `background` permission behind a side-panel toggle, requested on the toggle click, only if spike 5 supports it (manifest decision stays with `add-store-thin-build` decision 6)

## 3. Backend

- [ ] 3.1 Record `lastSeenAt` on every authenticated device call (verify the existing update covers ingest and backup routes, not only pairing and the connectivity check)
- [ ] 3.2 Rework the missed-run detector (from `add-core-runner` task 9.7): at window end plus grace, email only if `lastSeenAt` is after the due time; otherwise mark the expected run as awaiting the device
- [ ] 3.3 Settle awaiting runs when a terminal state arrives, with no email; accept `skipped-superseded` in ingest
- [ ] 3.4 Reconciliation: an awaiting run is a discrepancy only once the device has made contact for over one hour without delivering a state
- [ ] 3.4a Scheduler health: compare each contact's next-due list with the registered schedules and surface a missing or unexpected schedule as a discrepancy at once
- [ ] 3.5 Offline-period email: daily job, account setting `offlineAlertAfter` (default 3 days, 1 to 14), one email per offline period, period id stored; settings field in the web app
- [ ] 3.6 Web app: run history shows `awaiting device` and `skipped-superseded`; the device list shows last contact and offers "remove device"
- [ ] 3.7 Integration tests: computer off (no email), computer on with no result (email), device returns with `expired-missed` (settled, no email), offline period (one email, then one again after the next period), heartbeat without one registered schedule (discrepancy surfaced)

## 4. Before the soak

- [ ] 4.1 Add drills to the soak plan (`add-core-runner` 10.4): a long weekend with the computer off (no missed-run emails, correct away summary, `latest` workflow fetched once); Chrome opened and closed inside a window (one missed-run email)
- [ ] 4.2 Re-validate the three soak workflows with the new default window and the derived catch-up policy; set explicit values where the derivation is wrong
- [ ] 4.3 Add an entry to the decision log for the heartbeat interval and the offline threshold once the soak has measured them
