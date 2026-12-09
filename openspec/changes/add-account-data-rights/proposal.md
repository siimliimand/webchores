## Why

The `privacy-compliance` baseline requires deletion on request, and `add-core-runner` deferred self-service deletion to phase 4, with deletion "done by hand on request until then". The pilot puts paying users' data on the server in phase 2, and a by-hand path means running SQL against production, which is easy to get wrong and leaves no record. GDPR also gives every user the right to a copy of their data. Both are small, backend-centred features that can be built now, in parallel with the other pilot-readiness work.

## What Changes

- **Delete my account** in the web app's settings: re-authentication (password plus TOTP if enrolled), an explicit confirmation, then a deletion job that removes the account, devices, workflows and versions, approvals, runs, step logs, schedule registrations, expected runs and email log rows, and revokes every session and device token.
- **Delete my run history** as a separate, narrower action (the baseline makes run logs deletable on request).
- **Download my data**: a JSON export of everything the backend holds for the account (account profile, devices, workflow versions, runs, step logs, settings), produced on request and offered as a one-time download.
- **A deletion record without personal data**: an internal log entry (random id, time, row counts) so we can prove deletion happened without keeping who it was.
- **The device survives its account's deletion**: a paired extension that gets "account deleted" from the backend drops its pairing and keeps working in local-only mode, with a one-line notice; local workflows stay.
- Operator script for deletion by email request, using the same deletion job.

Out of scope: deleting data held by subprocessors' own logs (covered by their retention, listed on the subprocessor page from `close-pilot-hosting-gaps`), recordings on the server (none are uploaded before phase 3).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `privacy-compliance`: users delete their account or their run history themselves and can download their data; deletion is complete and recorded without personal data.
- `device-sync`: a device whose account was deleted unpairs itself and keeps running locally.

## Impact

- Backend: new routes under `/api/v1/account` (export, delete, delete-runs); a deletion job in `jobs/`; a `deletion_log` table (one migration); better-auth session and device-token revocation.
- Web app: `pages/Settings.tsx` gains a "Your data" section; no new routes.
- Extension: `lib/backend.ts` maps the new `410 account-deleted` reply; `AccountSection.tsx` shows the notice; sync loops stop.
- Docs: one paragraph in `docs/store/privacy-policy.md` (after `close-pilot-hosting-gaps` merges).
- Milestone: phase 2 setup (pilot readiness), pulled forward from phase 4. Runs in parallel with `close-pilot-hosting-gaps`, `add-version-history-and-diff`, `add-email-file-attachments`, `add-pilot-instrumentation` and `add-waiting-run-stop`. Its migration is generated last and renumbered on rebase if another change merged one first.
