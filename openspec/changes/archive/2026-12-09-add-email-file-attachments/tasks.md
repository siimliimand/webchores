## 1. Schema

- [x] 1.1 Add `attach` to the output step; validator rule (earlier `download`/`save_page`, only on `email_notice`); renderer sentence including "passes through our server"; JSON Schema and parity corpus

## 2. Backend

- [x] 2.1 Migration: `run_attachments` (account-scoped, bytea, expires_at)
- [x] 2.2 `POST /api/v1/runs/attachments` with device auth: run belongs to the device's account, size ≤10 MB (413 otherwise), idempotent per run and step
- [x] 2.3 Email: compose attaches the file; Postmark mailer sends attachments; console mailer logs name and size only; delete the row after provider acceptance
- [x] 2.4 Notice waits up to 1 hour after the result for the attachment, then sends without it with the follow-up sentence; a late attachment goes out in a separate email
- [x] 2.5 Notice policy: workflows with `attach` always get success notices; watch-method and over-cap explanations in the notice text
- [x] 2.6 Cleanup job deletes expired rows; integration tests for upload, send-then-delete, expiry, cap, wrong account, late attachment

## 3. Extension

- [x] 3.1 Offscreen saver keeps bytes for attached steps in IndexedDB keyed by run id; skip for watch method and files over 10 MB, recording the reason in the step log
- [x] 3.2 Outbox delivers the attachment after the run result; delete the local copy on 2xx; retry on the flush cadence
- [x] 3.3 Unpaired device: no upload; the side panel says the attachment needs a paired account
- [x] 3.4 Approval screen wording for attachments
- [x] 3.5 Tests: fetch and blob methods upload once (including after an offline period), watch method uploads nothing, 12 MB file not uploaded; e2e against the fixture portal with the console mailer
