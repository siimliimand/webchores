## 1. Backend

- [x] 1.1 Migration: `deletion_log`, `revoked_device_tokens` (hash, expires_at), expected-run state `deleted-by-user`
- [x] 1.2 Re-authentication helper: fresh password check plus TOTP when enrolled; reject stale or missing proof
- [x] 1.3 Account deletion job: cancel the account's pg-boss jobs, write revoked device-token hashes, delete in foreign-key order in one transaction, delete the better-auth user, write the deletion log entry
- [x] 1.4 Run-history deletion: delete runs and step logs, mark their expected runs `deleted-by-user`; detector and reconciliation skip that state
- [x] 1.5 Export: stream account data as JSON with an `about` section; nothing persisted
- [x] 1.6 Routes `POST /api/v1/account/export`, `POST /api/v1/account/delete`, `POST /api/v1/account/delete-runs`; device-auth path answers `410 account-deleted` for revoked token hashes; expiry job for the hash set
- [x] 1.7 Operator script for deletion by email request using the same job (`requested_via: operator`)
- [x] 1.8 Integration tests: every table empty for the account after deletion and another account untouched; stale session refused; history deletion produces no missed-run email or discrepancy; export contains only the account's data; revoked token gets 410, an unknown token still 401

## 2. Web app

- [x] 2.1 Settings "Your data" section: download my data, delete run history, delete account (typed confirmation, password, TOTP)
- [x] 2.2 After account deletion: sign out and show a confirmation page; component tests

## 3. Extension

- [x] 3.1 Map `410 account-deleted` in `lib/backend.ts`; clear pairing, stop sync loops, keep local stores; one-time notice in `AccountSection`
- [x] 3.2 Tests: device after deletion is unpaired, makes no backend calls, and its scheduled run still fires

## 4. Docs

- [x] 4.1 Privacy policy: self-service deletion, run-history deletion and export, replacing the by-hand wording
