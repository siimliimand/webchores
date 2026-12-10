## 1. Provenance (land first)

- [x] 1.1 Extension: `VersionProvenance` on `WorkflowVersionEntry` (write-once setter, read-time migration from `WorkflowOrigin`), set at the recording, paste, own-key, import, sample and restore call sites; backup push carries it; tests per call site
- [x] 1.2 Backend: migration `workflow_versions.provenance`; the backup route stores it and restore returns it; export includes it

## 2. Reports

- [x] 2.1 `scripts/launch-report.ts` phase 3 section: new accounts per route, working and without help, pending monthly jobs, the hosted route marked as the gate, the undecided rule; seeded-fixture tests for every definition
- [x] 2.2 Free-plan section: post-launch non-pilot active accounts, ever-paid share against the threshold (decision 015), the route share of free accounts, support minutes by plan at the time of the entry, the unpaired blind-spot sentence
- [x] 2.3 Cost line from `ai_usage` when present (`add-hosted-ai-drafting`), otherwise "not measured"
- [x] 2.4 `gate-report` repair split (self-applied and approved) from provenance `repair`

## 3. Docs

- [x] 3.1 `docs/pilot/launch-report-template.md`; gate-report template repair split; privacy policy sentence on provenance
