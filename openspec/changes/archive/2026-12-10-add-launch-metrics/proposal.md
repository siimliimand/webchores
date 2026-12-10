## Why

The working rule is "instrument before starting: every number a gate needs has a measurement in place before the phase begins" (Implementation Plan). The next two gates have no measurement yet:

- **Phase 3 gate:** "7 of 10 new users get a working Fetch workflow without our help, on the hosted route; the other routes report their own rate". Nothing records which route produced a workflow. The extension knows only `origin: ai`, and the backup does not carry even that.
- **The free-plan check, three months after launch** (Final Plan 2.15; decision-log 015): the free-to-paid share of post-launch accounts against the fixed 2% threshold, the share of free users on each AI route, and support minutes spent on free users.

The phase 2 gate report also needs repairs split into self-applied and approved once `add-repair-flow` lands, and it needs AI cost per working workflow on route A for the pricing numbers (Final Plan 2.13).

## What Changes

- **Version provenance** (task 1.1, small and first, because three other changes write to it): every stored version carries `provenance: { source: recording | ai | repair | import | sample | restore, route?: paste | own-key | hosted | connector, autoApplied?: boolean }`. It is set once when the version is created and never changed. It is included in the backup push and stored on `workflow_versions`, and it is never part of the workflow document, so the approval screen and validation are unchanged. Versions stored before the field existed are migrated from `WorkflowOrigin` (first version) or `import`.
- **`pnpm launch-report`** (operator command, sibling of `gate-report`):
  - **Phase 3 section, per route:** new accounts in a period (`--since`), the accounts with a *working* Fetch workflow, and the share. Working means a fetch workflow whose first approved version has source `ai`, with at least one succeeded scheduled run within 14 days of that approval. *Without our help* means no setup support minutes logged for the account before that success. The hosted route is marked as the gate route, and the existing undecided rule (within one user of 7 of 10) applies.
  - **Free-plan check section:** for accounts created after the launch date (decision 015; pilot accounts excluded), active accounts (a heartbeat in the last 30 days), the share ever on a paid subscription, and the comparison against the 2% threshold, with the undecided rule. It also shows the share of free accounts by the AI route of their latest drafted version, and support minutes on free versus paid accounts (plan at the time of the entry).
  - **Cost line:** route A AI cost per working workflow and per repair, from `ai_usage` when that table exists (`add-hosted-ai-drafting`), otherwise "not measured".
- **Phase 2 report addition:** repairs per workflow per month split into self-applied and approved, using provenance `repair` (`add-repair-flow`). The existing repair definition stays authoritative.
- **Report honesty:** the report states its blind spot. Unpaired devices send nothing (usage counters stay on the device), so free users who never pair are not counted, and the report prints that sentence.

Out of scope: any new telemetry from the device beyond the provenance field on backed-up versions, product analytics, dashboards in the web app, and the free-plan workflow limit itself (only if the check triggers it, decision 011).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `pilot-metrics`: the phase 3 gate numbers per route, the free-plan check numbers, the repair split and the cost line, each with a fixed definition.
- `device-sync`: backed-up versions carry their provenance.

## Impact

- `apps/extension`: `lib/stores.ts` (`VersionProvenance` on `WorkflowVersionEntry`, migration on read, `WorkflowOrigin` kept as the derived accessor), `host/backup-sync.ts` (send provenance), drafting/import/restore call sites set it (`recording`, `ai`+`paste`/`own-key`, `import`, `sample`, `restore`). Routes `hosted`, `connector` and source `repair` are written by their own changes.
- `apps/backend`: migration (`workflow_versions.provenance jsonb null`), backup route accepts and stores it, export includes it; `scripts/launch-report.ts`; `scripts/gate-report.ts` repair split; tests with seeded fixtures for every definition.
- Docs: `docs/pilot/gate-report-template.md` (repair split), new `docs/pilot/launch-report-template.md`, privacy policy sentence (provenance is stored with backed-up versions).
- Milestone: instrumentation for the phase 3 gate (Implementation Plan phase 3 outline: "every route is measured separately against the gate") and for phase 4's free-plan measurements (Final Plan 2.15; decision-log 011, 015).
- **Runs in parallel with** `add-repair-flow`, `add-hosted-ai-drafting`, `add-chat-connector`, `add-onboarding` and `harden-for-public-launch`. **Task 1.1 should land first.** It is small, and `add-repair-flow` 4.3, `add-hosted-ai-drafting` 3.3 and `add-chat-connector` 4.3 each depend on it. Everything else in those changes proceeds without it. Shared files: `lib/stores.ts` and `host/backup-sync.ts` (both have uncommitted edits in the working tree today, so land those first), and the migration number.
