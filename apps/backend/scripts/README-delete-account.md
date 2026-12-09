# Account deletion — operator runbook (task 1.7)

`scripts/delete-account.ts` deletes ONE account, chosen by email, straight
against the database named by `DATABASE_URL`. It runs the **same
`runAccountDeletion` code path** the backend's account-deletion job runs
(`requestedVia: 'operator'`) — identical deletion logic, identical receipt —
so an operator-executed deletion is exactly what the user's own
"Delete my account" button does, minus the HTTP round trip.

## What the deletion removes

| Where | What | Notes |
| --- | --- | --- |
| App tables | `step_logs`, `runs`, `expected_runs`, `schedule_registrations`, `device_workflow_approvals`, `workflow_versions`, `workflows`, `devices`, `email_log`, `account_settings`, `pairing_codes` | Explicit FK order, per-table counts captured and written to `deletion_log`. |
| Better Auth tables | `user` (LAST), cascading `session`, `account` (the password hash), `two_factor`, `verification` | The user-row delete also sweeps any table added later with an account FK. |
| Job queue | The account's **pending** `email` jobs are cancelled BEFORE any row dies | A pending email cannot go out after deletion. Already-`active` jobs (milliseconds' race window) may still finish their send. |
| Device tokens | The account's device-token hashes move into `revoked_device_tokens` | Paired extensions get `410 account-deleted` for `REVOKED_DEVICE_TOKEN_DAYS` (default 90) days, then the rows are purged by the nightly retention sweep. |
| Receipt | One `deletion_log` row (kind `account`, `requested_via: 'operator'`, per-table counts jsonb) | No account id, email or token on it — by design nothing identifiable remains. |

A dry run prints exactly these counts for the chosen account and writes
nothing.

## Prerequisites

1. `DATABASE_URL` exported in your shell pointing at the target database
   (staging: `deploy/bwa.env`; dev: `postgres://bwa:bwa@localhost:54321/bwa_dev`).
2. The account's **email address** (the script resolves the `user` row by it).
   Emails are matched exactly (case-insensitive, trimmed).

## Runbook (staging)

```bash
# 1. Dry run — prints the plan + per-table counts, NO writes.
pnpm --filter @bwa/backend exec tsx scripts/delete-account.ts \
  --email <account-email>

# 2. Execute.
pnpm --filter @bwa/backend exec tsx scripts/delete-account.ts \
  --email <account-email> \
  --yes
```

Sample dry-run output:

```
account deletion — plan
  account  : goner@example.com (goner)
  id       : 4f7c...
  verified : true
  database : postgres://bwa:***@db.example.invalid:5432/bwa_staging
  rows that the deletion removes (counts per table):
    user                       1
    devices                    1
    workflows                  3
    ...
  plus (cascaded with the user row): session, account (password hash),
  two_factor, verification; the account's pending pg-boss email jobs are
  cancelled and its device tokens answer 410 account-deleted for
  90 days.

DRY RUN — nothing was written. Re-run with --yes to delete.
```

## Safety notes

- **Dry run by default**; `--yes` is the only way anything is written.
- **`--email` is required** — there is no default account and no "all
  accounts" mode.
- The script refuses to run without `DATABASE_URL`; the URL is printed
  password-redacted.
- pg-boss is started only to cancel pending emails; if the target database has
  no `pgboss` schema (a dev DB that never ran with jobs), the script logs the
  skip and proceeds with the deletion (the row removal is the hard
  requirement).
- There is NO undo. The data is deleted, not archived; the only artifact left
  behind is the anonymous `deletion_log` receipt.

## Related surfaces

- The user-facing routes (`POST /api/v1/account/export`,
  `POST /api/v1/account/delete-runs`, `POST /api/v1/account/delete`) live in
  `src/routes/account.ts`; deletion goes through the `account-deletion` pg-boss
  queue (worker: `src/jobs/account-deletion.ts`).
- Support entries and payments for pilot accounts (`pilot_accounts`,
  `pilot_payments`, `support_log`) are swept by the same user-row cascade —
  record any pilot bookkeeping BEFORE deleting a pilot's account, because the
  rows (and their account id) are gone afterwards.
