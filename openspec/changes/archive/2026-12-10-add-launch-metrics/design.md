## Context

`pilot-metrics` has `gate-report` with fixed definitions (liveness, repairs, undecided within one user), `support_log` with setup and ongoing buckets, `pilot_accounts`, and `pilot_payments`. `add-billing` added `subscriptions` with history in `billing_events`. Decision 015 fixes the threshold at 2% of post-launch accounts and the launch date as a target. The extension's `WorkflowOrigin` is per workflow (first version only) and is never sent to the server.

## Goals / Non-Goals

**Goals:** the phase 3 and free-plan numbers come from one command, from data the product already has plus one metadata field, with definitions fixed before the numbers exist.

**Non-Goals:** device telemetry, per-user tracking beyond what backup already holds, a metrics UI.

## Decisions

1. **Provenance is per version, outside the document.** It sits next to `importedAt` in the version entry, so it cannot affect validation, the diff or approval. It is write-once: the setter refuses to overwrite. A restored version keeps the provenance from its backup, or gets `restore` if the backup has none.

2. **"New user" is an account, not a device.** The phase 3 gate counts accounts created in the report window, because the backend can see only paired users. Unpaired users of routes B and D are invisible, which is accepted and printed in the report.

3. **"Working" uses scheduled runs only.** On-demand and trial runs do not count, because the gate is about a workflow that runs on its own. The 14-day window is long enough for a monthly job's first occurrence only if it is due within 14 days. So monthly workflows whose first due time falls after the window are reported as "pending", not failed, and the share is computed over decided accounts only, with pending listed.

4. **"Without our help"** means no `support_log` entry in the setup bucket for the account dated before the first succeeded scheduled run. Ongoing-bucket minutes do not disqualify.

5. **Route per account** is the route of the first approved `ai` version that became working. An account with working workflows on two routes counts once per route, and the overall share counts it once.

6. **Free-plan share.** The denominator is post-launch, non-pilot accounts with a heartbeat in the last 30 days. The numerator is those accounts with any `billing_events` activation. The plan at a support entry's time is derived from subscription history.

7. **Same undecided rule** as `pilot-metrics`: within one account of the threshold → undecided.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `pilot-metrics` | Repairs per workflow from device history (deferred by `add-ratings-and-autonomy`), split by self-applied and approved | — |
| `device-sync` | — (provenance is a delta) | — |
| `teaching-loop` | — (AI cost is recorded by `add-hosted-ai-drafting`; this change reports it) | — |

## Risks / Trade-offs

- [Small numbers again: 10 new users] → the undecided rule and the per-account listing make every number auditable by name in the meeting, as in phase 2.
- [Provenance missing on old versions] → the read-time migration gives `import` or the workflow origin; the report lists versions with unknown provenance instead of guessing.
