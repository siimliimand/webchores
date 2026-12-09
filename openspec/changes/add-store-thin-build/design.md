## Context

Re-planned on Dec 9 (decision-log 008): submitted now, in parallel with the demand test, instead of at the end of week 7, because the runner already exists and store review is the least controllable step. The store's rejection guide names "an interpreter to run complex commands fetched from a remote source". This build must let a reviewer conclude the opposite in minutes: workflows are local documents the user authors or imports as files, validated and approved on the device, executed by a fixed step vocabulary shipped inside the package.

The rule is about documents fetched from a remote source. Importing a local file is the safest way a workflow can arrive; the path that carries the risk is the server delivering workflow documents, which this product does for backup restore now and for AI drafts in phase 3. The build therefore includes paired restore, so the answer covers the path that matters.

## Goals / Non-Goals

**Goals:**

- A reviewer can import, edit, approve and run a workflow unaided.
- Zero surprises at install: no new permission warnings, no disabled-extension prompts.
- Claims that match behaviour, verified by an audit before submission.

**Non-Goals:**

- Recorder, AI, billing, or any feature outside `add-core-runner` task groups 1 to 9 (accounts and restore are included only as the optional paired path of decision 10).
- Getting the listing "perfect": it can be revised after approval; the reviewer notes carry the weight.

## Decisions

1. **What ships.** The runner as of week 7 (engine, host, scheduler, sign-in flow, downloads, observability, side panel), import and export, one bundled sample workflow. No account required: pairing is offered and skippable, and the core loop — schedule, run, file in Downloads — works fully offline.

2. **Import is the authoring story.** An explicit file pick (no URLs, no remote fetch of any kind), strict validation with named errors, then the normal approval screen with the permission requests. Reviewer notes frame it as opening a document: the data is the user's, the logic ships in the package. This is also the honest answer to "how do workflows get made?" in a build without the recorder.

3. **The sample workflow runs for real.** A read-only fetch on a stable public site (chosen from the target-site shortlist; a fixed public PDF report is the fallback), so the reviewer can grant one site, run it, and see the approval screen, the badge, and a file land in Downloads.

4. **Reviewer notes carry the design argument.** In the listing's notes field and on a page linked from the listing: a design summary, a policy mapping (each item of the rejection guide answered with a design fact), and the import/edit/run walkthrough with screenshots.

5. **Local-only mode is product behaviour, not a store trick.** The device is the source of truth; pairing adds backup and email. This keeps the review independent of backend uptime and matches the baseline's outage requirement. Without email, the device's "while you were away" summary (`add-offline-aware-scheduling`) is the missed-run notice, so the build needs that change's group 2.

6. **Manifest is warning-clean.** The `background` permission ships only if spike 5 supported it, and then only under `optional_permissions`, requested from an opt-in side-panel toggle ("Keep running when Chrome windows are closed"). It is never in the required set: closing Chrome is meant to pause the work (decision-log 006). Otherwise the build omits it. `externally_connectable` is a manifest key, not a permission — it adds no install warning — and it is needed only for the sign-in email link, which is optional in an unpaired build; include it only if that link ships. Warnings are checked with `chrome.management.getPermissionWarningsByManifest` and the Extension Update Testing Tool before submission.

7. **Reproducible build.** A store build tag and branch; the same artefact runs in the soak and is what reviewers see, so a review question can be answered from the soak build.

8. **Objection handling.** If review raises objections: assess against the plan's two-week fix budget, appeal if the objection misreads the design, and escalate a rejection after appeal to the phase 1 gate as the stop-rule input.

9. **The listing states where and when runs happen.** Runs happen only while the user's computer and Chrome are on, in the user's own Chrome. Missed runs catch up when the user returns. Nothing runs on our servers. This is both a claim the audit checks and the product's position (decision-log 006).

10. **Unlisted, with the remote path included.** The item is submitted with Unlisted visibility: it gets a full review, but strangers cannot find and install an import-only product. Paired backup restore (built in `add-core-runner` 9.4 and 9.13) ships enabled, and the reviewer notes show a restored document arriving from our server as an unapproved draft, validated and shown on the approval screen before anything runs. A test account is provided in the notes. Visibility changes to public only at launch (phase 4).

## Risks / Trade-offs

- [A reviewer reads "workflow interpreter" and rejects] → notes lead with the policy mapping; the sample makes the user-authored path visible; support is asked for guidance at the same time.
- [Import is read as a remote-command vector] → it is a local file pick; the build fetches no external resources; validation is strict; execution waits for on-device approval.
- [Review stalls past week 10] → the gate accepts "specific objections with a credible fix inside two weeks"; anything worse is the stop rule, decided at the gate meeting.
- [The sample site changes before review] → pick a stable document and re-test the sample during the review window.

## Migration Plan

The store build is a tagged configuration of the same extension. Approval or rejection changes nothing about the running soak build; reviewer feedback becomes tasks in the normal flow.

## Open Questions

- Which public site hosts the sample fetch; fallback chosen in task 1.
- Final listing copy (R3), due before submission.
