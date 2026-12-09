## Why

A review of the plan against the built runner (Dec 9, 2026) found gaps where a run can do the wrong thing without anyone noticing, which is the one outcome the product promises never to allow:

1. **A locator that matches several elements takes the first one.** On a statements table every row has a "Download PDF" link. The run clicks the first row, the MIME and size checks pass, and the newest statement is filed under last month's name. This is the Final Plan's own example workflow (verified in `packages/interpreter/src/locators.ts`: the first visible match wins).
2. **An idempotency key that does not change with the due time blocks the workflow forever.** `report:{{account}}` succeeds once; every later occurrence ends as `skipped-duplicate`.
3. **On-demand runs cannot take inputs or deliberately re-fetch,** although `add-offline-aware-scheduling` relies on "run it on demand with the missed month" as its mitigation.
4. **Several paired devices each run the same workflow,** because idempotency keys live per device and nothing says a schedule belongs to one device.
5. **Which occurrences exist after approval, restore or a new version is unspecified,** so a restored `each` workflow could try to fetch backwards.
6. **`onFailure.then` (`stop` | `pause_and_notify`) is accepted by the schema but implemented nowhere.**
7. **Every successful run sends an email,** which for a daily job in the pilot is noise that trains people to ignore notices.
8. **The early sign-in check has no defined time,** no limit per site, and no way to switch it off on single-session sites.

## What Changes

- A locator that matches more than one element is an ambiguity failure, never a match, and the run does not fall through to structural locators.
- Targets may be scoped with `within` (a container role plus text it must contain, interpolated), resolved to exactly one container.
- Validation rejects an `idempotencyKey` that uses no time-relative input.
- The workflow failure policy `onFailure.then` is implemented: `stop` keeps the schedule, `pause_and_notify` pauses it until the user resumes.
- On-demand runs accept input values; re-running an occurrence whose key already succeeded asks for confirmation instead of silently skipping.
- Occurrences count only from the moment a schedule is enabled on a device; a pending occurrence runs the version current when it starts.
- A workflow's schedule is active on one device at a time; approving it on another paired device moves it there.
- Success notices go out for the first two successful runs of each approved version, then stop unless the user turns them on; failure, sign-in and missed-run notices are always sent.
- The early sign-in check runs at the first Chrome start of the due day, not before 06:00 in the workflow's timezone, at most once per site per day, outside the per-site run cap, and can be switched off per workflow with `trigger.earlyCheck: false`.
- Out of scope: billing (the unpaired-device rule waits for the pricing decision, Final Plan 2.15), money-moving wording in the recorder (`add-recorder`), heartbeat scheduler health and the catch-up derivation fix (`add-offline-aware-scheduling`).

Milestones: M1.2, M1.4, M1.5, M1.7 and M2.3 follow-ups. Runs after `add-core-runner` group 9 and before its soak (group 10), in parallel with `add-offline-aware-scheduling`, `add-recorder` and `add-store-thin-build`.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `workflow-interpreter`: ambiguous matches fail; scoped targets; workflow failure policy.
- `workflow-schema`: the `within` scope on targets; idempotency keys must vary with the due time; `trigger.earlyCheck`.
- `run-scheduling`: on-demand inputs and confirmed re-runs; occurrences start at enablement; version used by a pending occurrence.
- `device-sync`: one device per schedule.
- `run-observability`: success notices limited by default.
- `sign-in-handling`: early-check timing and opt-out.

## Impact

- `packages/workflow-schema`: `within` on targets, `trigger.earlyCheck`, idempotency key validation rule, renderer sentences for both.
- `packages/interpreter`: locator resolution counts matches, container scoping, `onFailure.then`.
- Extension: on-demand input form and re-run confirmation, schedule enablement time, paused-schedule state and resume, notice counter, early-check timing, device-move notice.
- Backend: schedule ownership per workflow (one device), withdrawal on the old device at its next contact, notice policy in the mailer.
- Soak workflows in `workflows/soak/` are re-validated; the monthly one gains a `within` scope.
- Archive order: after `add-core-runner`. Independent of `add-offline-aware-scheduling` except for shared files.
