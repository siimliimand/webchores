## Context

`add-core-runner` groups 1 to 9 are built. The Dec 9 review (decision-log 008) found eight gaps listed in the proposal. Each is small, but four of them let a run fetch the wrong thing, skip work forever, or run twice, without a report. They land before the soak so the soak exercises the corrected behaviour.

## Goals / Non-Goals

**Goals:**

- No step acts on an element it cannot identify uniquely.
- No validation-passing document can silently disable its own schedule.
- The user can always fetch a specific occurrence on purpose.
- One workflow, one schedule, one device.

**Non-Goals:**

- Repair proposals for ambiguous targets (phase 4); the run reports, the user or we fix the document.
- Autonomy levels (phase 4); the notice rule here is a stand-in until they exist.
- Billing and plan limits.

## Decisions

1. **Ambiguity stops the step; it does not fall through.** Locators are still tried in order. A locator that matches nothing passes to the next one, as now. A locator that matches more than one visible element ends the step with an ambiguity report naming the locator and the count. It does not fall through to later locators, because the later ones are structural (CSS path, position) and were captured on the recorded item: on a table they point at the recorded row, which is the wrong row next month. Rejected alternative: take the first match and warn (silent wrong fetch); fall through (same problem one level down).

2. **Which targets must be unique.** Acting steps (`click`, `type`, `select`, `check`, `download`) and single-value `extract` and `assert` targets. A list or table `extract` names its container, which must be unique; its rows are the expected multiplicity.

3. **`within` scope.** `target.within = { role, containsText }`. Candidates are visible elements with that role whose text content contains the interpolated text; there must be exactly one, otherwise the step fails with an ambiguity or not-found report. The target's locators then resolve inside it, with the same uniqueness rule. One level only; no nested scopes in schema 1. The plain-language view renders it ("in the row that contains 'October 2026'").

4. **Idempotency keys must use a time-relative input.** Validation rejects a key whose placeholders include no input with a time-relative default. A workflow that fetches "the current report" simply has no key. This also keeps the catch-up derivation in `add-offline-aware-scheduling` honest.

5. **On-demand inputs and re-runs.** The run button opens a small form with the workflow's inputs, prefilled with the values the next occurrence would use. If the resolved key already succeeded, the side panel asks "Already fetched on …. Fetch again?"; confirming runs it and records the run as on-demand with `rerun: true`. Scheduled runs never bypass the key.

6. **Occurrences start at enablement.** Each schedule stores `enabledAt` (approval of a new, restored or imported workflow, or resuming a paused one). Catch-up considers only due times at or after `enabledAt`. A pending occurrence (queued, waiting or not yet started) runs with whatever version is current when it starts; its due-time inputs stand. A new version's changed trigger applies to due times after its approval.

7. **Workflow failure policy.** After the step's own `onFail` and the workflow's `retry` are exhausted, `onFailure.then` applies: `stop` ends the run as `failed-and-notified` and the schedule continues; `pause_and_notify` ends it the same way and pauses the schedule until the user resumes it in the side panel. Due times while paused are not occurrences (decision 6 sets `enabledAt` again on resume). Default when absent: `stop`.

8. **One device per schedule.** The backend stores one owning device per workflow schedule. When a device registers a schedule another device owns, the approval screen on the new device has already said "This workflow is scheduled on <device>; approving moves it here." The backend moves ownership and, in the old device's next contact response, lists the workflow as withdrawn; the old device disables its local schedule and shows a notice. Accepted edge: an old device that runs a catch-up before its first successful contact can still run once; the backend stores that result and flags it as a duplicate-device run.

9. **Notices.** The device counts successful runs per approved version. The first two send a success notice; after that success notices are off unless the user turns them on for that workflow. Failure, sign-in and missed-run notices are always sent. Phase 4's autonomy levels replace this rule.

10. **Early check timing.** At the first service-worker start on a due day (workflow timezone) at or after 06:00, or at 06:00 if Chrome is already running, one check per site per day across all workflows. If the due time comes first, the run is the check. Checks do not count toward the per-site hourly cap. `trigger.earlyCheck: false` turns it off for a workflow; onboarding suggests that for single-session sites, where the check can end the user's own session.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `workflow-interpreter` | Added: ambiguity failure, scoped targets, workflow failure policy | Repair of ambiguous targets (phase 4) |
| `workflow-schema` | Added: `within`, idempotency-key rule, `trigger.earlyCheck` | — |
| `run-scheduling` | Added: on-demand inputs and confirmed re-runs, occurrences from enablement, version of a pending occurrence | — |
| `device-sync` | Added: one device per schedule | — |
| `run-observability` | Added: success-notice limit | Autonomy-based notices (phase 4) |
| `sign-in-handling` | Added: early-check timing and opt-out | — |
| others | — | unchanged |

## Risks / Trade-offs

- [Strict uniqueness fails workflows that worked by luck] → that luck is exactly the silent wrong fetch; failures are loud and the fix is a `within` scope. The recorder flags ambiguous candidates at capture time (`add-recorder` task 2.3a).
- [`containsText` matches too much, such as a month label also present in a header row] → uniqueness applies to the container too, so it fails loudly.
- [Ownership moves surprise a user with two computers] → the approval screen says so before the move, and the old device shows a notice.
- [Success notices off by default hides a slow drift] → fallback-locator warnings and failures still notify; run history shows every run.

## Migration Plan

No users. Soak workflows are re-validated; any key without a time-relative input is removed or fixed, and the monthly workflow gains a `within` scope. One Drizzle migration for schedule ownership.

## Open Questions

- Whether `containsText` needs a "starts with" or exact form after the soak.
- Whether the early-check 06:00 floor should be an account setting.
