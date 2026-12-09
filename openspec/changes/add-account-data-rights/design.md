## Context

Every app table is account-scoped (`add-core-runner` task 9.1), auth uses better-auth with the TOTP plugin, devices authenticate with a bearer device token, and the retention job already deletes run logs older than 30 days. The extension treats `401` on a device call as "token revoked" and stops retrying.

## Goals / Non-Goals

**Goals:** a user can delete everything we hold about them without contacting us; a user can see everything we hold; deletion cannot be triggered by a stolen session cookie alone; we can prove deletions happened.

**Non-Goals:** soft-delete or grace periods with undo (a user who deletes by mistake can re-pair and restore from the device, which is the source of truth); deletion of on-device data (the extension already deletes on uninstall).

## Decisions

1. **Re-authentication gate.** Deletion and export require a fresh password check, plus a TOTP code if enrolled, within the request (not a session older than 5 minutes). A stolen cookie must not be able to download all run history or destroy the account.

2. **Hard delete in one transaction, ordered by foreign keys.** The deletion job deletes child rows first (step logs → runs → expected runs → schedule registrations → approvals → versions → workflows → devices → email log → settings) and then the better-auth user, which cascades sessions, accounts and two-factor rows. One transaction: either everything is gone or nothing is. pg-boss jobs keyed to the account are cancelled first, so a pending email cannot go out after deletion.
   - Alternative rejected: `ON DELETE CASCADE` everywhere. Safer to read, but a stray cascade elsewhere would delete silently; explicit order is testable table by table.

3. **Deletion log keeps counts, not identity.** `deletion_log(id uuid, deleted_at, kind 'account'|'runs', counts jsonb, requested_via 'self'|'operator')`. No email, no account id. Enough to answer "did deletion happen and how big was it" for an audit.

4. **`410 Gone` with `code: account-deleted`** for device calls whose token belonged to a deleted account. The token table row is deleted, so the device-auth path cannot know the account; instead the deletion job writes the SHA-256 of each device token to a short-lived `revoked_device_tokens` set (kept 90 days, no account link) and the auth path answers 410 for those. The extension clears its pairing, stops sync and shows "Your account was deleted. This computer keeps running your workflows locally." Plain `401` keeps its current meaning.

5. **Export is synchronous JSON, streamed.** Pilot accounts are small (≤3 workflows, 30 days of run logs), so the export is built on request and streamed as `bwa-export-<date>.json`. No export file is stored on the server. Schema documented in the file's `about` field.

6. **Run-history deletion** removes runs and step logs and marks their expected runs as `deleted-by-user` so reconciliation never flags them as missing.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `privacy-compliance` | Deletion on request (self-service and operator), run logs deletable on request, data export | Recording deletion on the server (phase 3, when recordings are uploaded) |
| `device-sync` | Device behaviour after account deletion | — |
| others | — | unchanged |

## Risks / Trade-offs

- [Irreversible deletion by mistake] → re-auth plus typed confirmation ("delete my account"); the device keeps every workflow, so re-pairing and backup restore the essentials.
- [Expected-run state `deleted-by-user` is new] → reconciliation and the detector skip it; one test each.
- [Revoked-token set grows] → 90-day expiry; sized in dozens of rows during the pilot.

## Migration Plan

One Drizzle migration: `deletion_log`, `revoked_device_tokens`, and the new expected-run state value. Generated after rebasing on whichever parallel change merges first.
