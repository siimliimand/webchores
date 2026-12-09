## Context

Pilots are converted by hand from deposit holders; billing is manual (M2.4: "deposit holders tracked"). The backend already stores runs with terminal and waiting states, expected runs per occurrence, and per-device approval records (`device_workflow_approvals`), which identify each approved version. The phase 2 gate reads support minutes in two buckets and treats results within one user of a threshold as undecided.

## Goals / Non-Goals

**Goals:** every phase 2 gate number is produced by one command from recorded data; the definitions are code with tests, fixed before the pilot starts; the $15 and $39 groups are reported separately.

**Non-Goals:** dashboards, a web admin, user-facing metrics, automated payment capture.

## Decisions

1. **CLI over SSH, no admin HTTP surface.** A web admin would need its own auth, roles and audit for five to ten accounts. Scripts run on the server with the production env (`agents.md` deploy flow) and need no new attack surface.

2. **Append-only operator records.** Support entries and payments are never updated; a correction is a negative or superseding entry with a note. The report sums entries, so the history of a number is visible.

3. **Repairs = approved versions after the first.** Every pilot fix becomes a new version with a note (`add-version-history-and-diff`), approved on the device. Counting approvals per workflow, minus one, gives repairs without a new event type. Versions approved within the setup period (before the pilot start date) count as setup, not repairs.

4. **Liveness reads expected runs, not runs.** Expected runs carry the backend-confirmed state for every scheduled occurrence; a workflow can only be judged on what it was expected to do. `expired-missed` and `failed-and-notified` in the window make it not live; awaiting-device is neutral if later delivered.

5. **Sign-in requests per site** come from runs that entered `sign-in-requested`, attributed to the workflow's declared sites (the run does not record which host asked; with one declared site per pilot workflow this is exact, otherwise the report lists the site set).

6. **Definitions are pinned by fixture tests** built from synthetic accounts, so a later code change cannot silently move a gate number.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `pilot-metrics` | Whole capability | — |
| `billing` | Deposit and price group recorded for manual crediting | Invoices and provider integration (phase 4) |
| others | — | unchanged |

## Risks / Trade-offs

- [Operator forgets to log support time] → the weekly review checklist includes "support log up to date"; the report shows the last entry date per account.
- [Small numbers] → the report prints raw counts next to every percentage and the undecided flag.

## Migration Plan

One migration with three account-scoped tables. No backfill: the pilot has not started.
