# Submission and follow-up — operational log and playbook

Tasks 3.1–3.3 scaffolding. This file is the working log; the durable decisions (submission
date, item ID, artefact tag, outcome) are recorded in `docs/decision-log.md` **at
submission time** — this file only carries the template and the playbook, it does not
replace that update. Ground rules from design decisions 7, 8 and 10 and decision-log 008:
one tagged artefact that is both the store build and the soak build; Unlisted visibility;
objections assessed against the two-week fix budget; rejection after appeal is the phase 1
gate's stop-rule input.

## 1. Submission entry (template)

Fill one block per submission attempt. Do not change the artefact between filling this in
and uploading.

```
Date submitted:
Item ID:                 (from the developer dashboard, after first upload)
Visibility:              Unlisted (decision-log 008; public only at launch, phase 4)
Artefact tag/branch:     (store build tag per task 1.5; the same artefact runs in the soak)
Build variant:           store (STORE_THIN=1 → .output/chrome-mv3-store, recorder-free) — NOT the default, NOT the e2e variant, NOT OFFSCREEN_HOST
Build env:               PROD_WEB_ORIGIN=https://webchores.com
                         BWA_DEFAULT_BACKEND_URL=https://webchores.com
Manifest name/version:   WebChores: Browser Workflow Automation / (version from the build)
Pre-submission gates:    docs/store/claims-audit.md gate blockers — all closed, INCLUDING the deployed-configuration checks (date: )
                         Email live in production — deploy/postmark-live-check.md all boxes ticked (date: )  [tasks 1.7, 2.3; B11]
                         Extension Update Testing Tool pass — clean (date: )   [task 2.4]
                         getPermissionWarningsByManifest — no warnings (date: ) [task 2.4]
                         Sample walkthrough executed on the tagged artefact     [B10]
Reviewer notes URL:      (TODO(submission))
Privacy policy URL:      https://webchores.com/legal/privacy (live since 2026-12-09; contact address added 2026-12-11)
Support request sent:    (date — docs/store/cws-support-request.md)
Decision-log entry:      (NNN + date, added at submission — not by this file)
```

### Submission 1: 2026-12-29

```
Date submitted:          2026-12-29
Item ID:                 aboifodmflmednmfmnoemjgafnbnhfjf
Visibility:              Unlisted was the plan (not confirmed from the dashboard)
Artefact tag/branch:     none yet: built from 2aa9fcc plus the uncommitted version 1.0.0 and manifest description
Artefact file:           apps/extension/dist-store/submitted-1.0.0.zip (git-ignored, on the owner's computer)
                         sha256 48633e64a2892e5cc3679fa98e7a099d40068ce003235b93cad0761dce4444ff
Build variant:           store (STORE_THIN=1)
Build env:               PROD_WEB_ORIGIN=https://webchores.com
                         BWA_DEFAULT_BACKEND_URL=https://webchores.com
Manifest name/version:   WebChores: Browser Workflow Automation / 1.0.0
Pre-submission gates:    not all closed. Known at submission: the first screen mentions showing a chore, Settings > Account
                         mentions building with AI (neither is in this build), and the privacy policy does not say that
                         email notices can carry list items or files
Privacy policy URL:      https://webchores.com/legal/privacy
```

Item public key (public; the ID above is derived from it):

```
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA6V6Ll72enkc5g8Iprm3beeQp2jp6m19iz54/XIiaM917u8N9GCJRemH9bJb9DaywMCRfFeyesXUvvWCkmMg8Rc475YAhUCubUB9etxLfz0QAN1iiws/ki91722pnCnTl0yIxtIFLJHfxmqaRgm5tXDArFL6LaQU0Q/lMV+EQ9TYCOaRvq/SHjOXQmQwk5/62NMbNGUBxCnzsgoc6q8YIfA70DO3wuHptVEQMjaWP/nY8Gg2aQ1SldRLAmQTA/s8HE9pYXTJYGO/iU3ANxQ/i1lKuNBoe827f5dTDyC/qWHDexm7/2rFYRwudVAiHpnnGTjTIYwpjx9/mltNe51stlwIDAQAB
```

## 2. Monitoring and response plan

- Check the developer dashboard and the developer-account email **daily** while the item
  is in review; CWS correspondence arrives only there.
- Timebox: answer any reviewer question within **2 business days**; aim for same-day.
  If a question needs engineering input, acknowledge within the timebox and give a date
  for the full answer. Objections are assessed against the plan's **two-week fix budget**
  (design decision 8) — say so only internally; never negotiate budgets with the store.
- Every exchange, in both directions, gets a row in the exchange log below **and** a
  running note; the consolidated outcome is what later lands in the decision log.
- Keep the reviewer test account paired, seeded and working for the whole review window
  (task 1.6), and keep the sample site healthy: RFC pages are immutable, but re-run
  Walkthrough A weekly until the verdict (design.md risk: "The sample site changes before
  review").

### Exchange log (template)

| # | Date | Direction | Channel | Summary | Artefact/link | Outcome / follow-up |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | | store → us / us → store | dashboard / email / support ticket | | | |
| 2 | | | | | | |

## 3. Approval path

1. Record the verdict date and the exchange-log references.
2. Tag the approved artefact so the approved bytes are recoverable:
   `TODO(submission):` fill the exact command at tag time, shape:
   `git tag store-approved/<YYYY-MM-DD> <commit-of-artefact-tag> && git push origin store-approved/<YYYY-MM-DD>`
3. Keep visibility Unlisted. Going public is the phase 4 launch decision, not a side
   effect of approval (decision-log 008).
4. Update the decision log with the outcome (approval) — the entry this file's section 1
   block reserved.

## 4. Objection path

1. **Assess against the two-week fix budget** (design decision 8): can the objection be
   answered with a change that fits two weeks of work? Write the assessment into the
   exchange log before responding.
2. **Appeal if the objection misreads the design.** The appeal cites the reviewer notes'
   policy mapping (`docs/store/reviewer-notes.md`): local file-pick imports, fixed
   in-package interpreter, per-site in-gesture permission grants, restore-as-unapproved-
   draft, nothing fetched from a remote source by the build. Point at the walkthrough
   step that demonstrates the misread part.
3. **Rejection after appeal escalates to the phase 1 gate** as stop-rule input
   (design decision 8; Final Plan 2.6: "Treat rejection after appeal as a stop signal for
   the extension route"). The gate meeting decides; no re-submission "to try something"
   outside that decision.
4. Whatever the outcome, the soak build keeps running unchanged (see section 5), and any
   accepted reviewer feedback becomes normal backlog tasks — not hot-fixes to the store
   artefact mid-review.

## 5. What NOT to change while the item is in review (soak parity)

The store artefact and the soak artefact are the same build (design decision 7), so the
following stay frozen until the verdict:

- The manifest permission set (required seven; optional downloads; optional host
  permissions) — anything added re-triggers review and can invalidate the soak's
  permission story. Guarded by `apps/extension/src/manifest.test.ts`.
- `sample-workflow.json` (its id, steps, expectations) — the reviewer may run it any day.
- The import → validate → approve → run path and its user-facing wording.
- Paired backup restore semantics (unapproved drafts, approvals ignored).
- The heartbeat cadence and the unpaired no-op behaviour.
- Listing claims: no copy edit that adds a capability mid-review; every claim change would
  need a new claims-audit row first.

Allowed during review: soak observations, backend fixes that do not touch the extension
artefact, and re-running the walkthroughs.
