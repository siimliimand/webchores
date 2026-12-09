## Context

Product position (decision-log 006): runs happen only while the user's computer and Chrome are on. A computer switched off at the end of the day pauses the work, and the work resumes when the user returns. There is no cloud browser. The extension runs in the user's normal Chrome profile, in its own unfocused window, so the user keeps working alongside it. A dedicated profile is supported but not the default.

`add-core-runner` already built the device side of this: local alarms, late runs, catch-up oldest first, `expired-missed`. The backend side (task 9.7) emails at the end of every late-run window without a result. This change makes the backend aware of whether the device was there to run anything, and fixes the two catch-up and default-window gaps that the "pause" position exposes.

## Goals / Non-Goals

**Goals:**

- A switched-off computer produces no alarm email; a switched-on computer that fails to run produces one, as before.
- No silent loss survives: a computer that never comes back is still reported, once.
- The user sees what happened while they were away the moment they return, paired or not.
- Catch-up never produces wrong files (today's data under a past date).

**Non-Goals:**

- Running anything while the computer is off (no cloud browser, no wake-from-sleep).
- Working hours or quiet hours.
- Changing sign-in handling: sign-in emails are still sent while the device is online and waiting.

## Decisions

1. **Device contact is a fact the backend records, not something the device claims.** Every authenticated device call already updates `devices.lastSeenAt`. Chrome may run for hours without a result to send, so the extension also sends a lightweight contact call from a `chrome.alarms` alarm every 15 minutes while Chrome runs, and once at service-worker start. No new permission, no push channel. The contact call carries, per registered schedule, the next due time the device's scheduler holds. The backend compares it with its own expected runs: a device that keeps making contact while a registered schedule is missing, or points to a due time the backend did not expect, is a discrepancy surfaced at once, not after the late window. This covers lost alarms on a running Chrome. An extension that is disabled while Chrome stays open still sends nothing and reads as offline; only the offline-period email covers it, which is the accepted limit. Alternative rejected: the device reporting "I was off from X to Y" on return. It arrives too late to decide whether to email, and the backend cannot verify it.

2. **Classification at window end (plus the existing grace period).** For an expected run without a result:
   - The device was seen at any moment after the due time → **missed while online**: email now, exactly as task 9.7 does today.
   - The device was not seen since before the due time → **awaiting device**: no email. The row waits for the device to deliver a state.
   "Seen after the due time" is the right test: if Chrome was open at any point inside the window, the late run should have started then, so its absence is a real problem.

3. **The device settles awaiting rows when it returns.** On Chrome start the scheduler already computes every missed occurrence: it runs those inside their window and records the rest as `expired-missed`. All of them reach the backend through the outbox. An awaiting row that gets a terminal state is settled with no email. Reconciliation counts a row as a discrepancy only if the device has been seen for more than one hour and the row is still unsettled.

4. **One email per offline period.** An offline period starts at the first missed contact and ends at the next contact. A daily job checks every device that has registered schedules and is unseen for longer than the account's `offlineAlertAfter` (default 3 days, a setting in the web app). If at least one of its expected runs is awaiting device, the job sends one email per period ("Your computer has been offline since …; N runs are waiting"). The period's id is stored, so the email is not sent twice. Unpairing or uninstalling (uninstall URL) withdraws the schedules, so a retired computer stops at most one email after the fact.

5. **The away summary is built on the device.** On Chrome start, after catch-up is computed, the side panel shows "While your computer was off: X ran late, Y skipped as superseded, Z expired", with links to each run, and the badge shows a dot until it is opened. This needs no backend, so it works in the unpaired local-only build (`add-store-thin-build`).

6. **Catch-up policy: `each` or `latest`, derived by default.**
   - `each` (today's behaviour): every missed occurrence inside its window runs once, oldest first, each with its own due-time inputs.
   - `latest`: only the newest missed occurrence inside its window runs. Older ones end as `skipped-superseded` and carry the id of the occurrence that superseded them.
   - Default: `each` if any declared input has a time-relative default, whether steps or the idempotency key use it; otherwise `latest`. An input with a fixed value (an account number) does not count, even when the key references it: such a key does not change between occurrences (and `harden-run-correctness` rejects it). The rule is computed by one function in `packages/workflow-schema` and shown on the approval screen in plain words ("If your computer was off, each missed month is fetched" / "If your computer was off, it runs once when you return"). An explicit `catchUp` in the document overrides it.
   - `skipped-superseded` is a new terminal state, not a reuse of `skipped-duplicate`: the reports and the audit must not call a deliberate skip a duplicate.

7. **Default late-run window: the gap to the next occurrence, capped at 7 days.** For example: a daily job gets 1 day, a weekly job 7 days, a monthly job 7 days. It is computed by the shared occurrence function, so extension and backend agree. Explicit `lateRunDays` or `lateRunHours` still win. Existing documents without either field change behaviour, which is acceptable because there are no users yet (soak workflows only); the soak workflows are re-checked in task 4.2.

8. **`background` permission is opt-in, if it ships at all.** It keeps Chrome running after the last window closes and starts it at login. That contradicts "closing Chrome pauses the work" if it is on by default. If spike 5 supports it, it ships as an optional permission behind a side-panel toggle, "Keep running when Chrome windows are closed", requested on the toggle click. It is never in the required set. (Recorded here because it is the same user expectation; the manifest work stays in `add-store-thin-build` decision 6.)

**Rejected: working hours per device.** A device setting such as "Mon–Fri 08–18" was considered. It adds a second schedule concept on top of cron and still needs offline detection for days the computer is not turned on. Cron already expresses "weekdays at 09:00", and offline-aware notifications remove the noise that working hours would have hidden. Revisit only if pilot users ask for it.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `run-scheduling` | Modified: catch-up policy, default window | — |
| `device-sync` | Modified: missed-run email condition; added: device contact, offline-period email | — |
| `run-observability` | Modified: terminal states; added: away summary | — |
| `workflow-schema` | Added: `trigger.catchUp` and its derived default | — |
| others | — | unchanged |

## Risks / Trade-offs

- [A device is on but its scheduler is broken] → the heartbeat's next-due list exposes missing alarms while Chrome runs. A disabled extension looks exactly like a switched-off computer; the offline email after the threshold is the only net, and the web app's device list shows the last contact.
- [The heartbeat keeps the service worker awake] → alarms wake it briefly every 15 minutes and it ends at once. Measured during the soak.
- [The device is "seen" for a moment (Chrome opened and closed at once) and gets an email] → this is the true signal: Chrome was open inside the window and the run did not start. Accepted.
- [The clock on the device is wrong] → classification uses server-side `lastSeenAt`, not device time. The existing grace period absorbs skew on due times.
- [A computer that is never turned on again keeps its schedules registered] → the one offline-period email tells the user, and the web app's device list offers "remove device". A second email is not sent until the device returns.
- [The derived `catchUp` default guesses wrong] → it is shown in plain words on the approval screen, and the document can set it explicitly.
- [The offline email is later than its threshold for slow schedules] → it fires once a waiting run has passed its window, so a device with only a monthly job (7-day window) is reported after about 7 days, not 3. Accepted; the device list shows last contact.
- [The 7-day cap means a monthly statement missed over a two-week holiday expires] → the away summary and the run history show it, and the user can run it on demand with the missed month as input (on-demand inputs: `harden-run-correctness`). Users who travel can set `lateRunDays` higher.

## Migration Plan

No users yet. The backend gains a column for the offline period's id and an awaiting state on expected runs (one Drizzle migration). The soak workflows are re-validated with the new default window before the soak starts.

## Open Questions

- Heartbeat interval: 15 minutes proposed; the soak decides whether 30 is enough.
- `offlineAlertAfter` bounds: 1 to 14 days proposed.
