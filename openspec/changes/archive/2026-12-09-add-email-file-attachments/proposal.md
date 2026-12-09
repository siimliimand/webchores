## Why

Attaching the fetched file to the email is the one output that turns "a file appeared in Downloads" into "the bookkeeper got the statement", and it is part of the paid plan (Final Plan 2.8 and 2.15: "files attached to emails"). The baselines already constrain it (`file-capture`: only bytes captured by the fetch or blob method may be attached; `run-observability`: nothing attached unless the user chose it), but `add-core-runner` deferred the feature. It is self-contained and can be built now, so the pilot can offer it to users whose chore ends with forwarding a file.

## What Changes

- **Schema:** an `email_notice` output step may name one `download` or `save_page` step whose file it attaches (`attach: "<stepId>"`). The validator checks the reference and that the attached step comes earlier.
- **Approval screen** says plainly that this workflow's file passes through our server to the user's email address, and the step is skipped (with a notice) on an unpaired device.
- **Extension:** after a run whose attached step captured bytes by fetch or blob, the file is uploaded once with the run result (from the offscreen saver's buffer, kept in IndexedDB until delivered); the watch method yields a notice without the file and a sentence saying why.
- **Backend:** an upload endpoint that accepts the file for a specific run, stores it only until the notice is sent (or 72 hours, whichever is first), attaches it in the run-notice email, then deletes it. A size cap of 10 MB per file; larger files send the notice without the attachment and say so.
- The attachment notice is a success notice, so the notice-volume limit from `harden-run-correctness` does not suppress it: choosing attachments means the user wants every file.

Out of scope: attaching Watch-workflow changes (phase 4), multiple attachments per notice, plan enforcement (billing change, phase 4; the pilot is all-paid).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `workflow-schema`: `attach` on the email output step and its validation.
- `file-capture`: attached bytes are uploaded once, stored only until delivery, capped in size; on the watch method or over the cap, the notice explains the missing file.
- `run-observability`: a workflow with an attachment gets its notice on every successful run.

## Impact

- `packages/workflow-schema`: `outputStepSchema` field, validator rule, renderer sentence; JSON Schema and parity corpus.
- Interpreter/extension: the attached step's captured bytes kept until upload; outbox carries an attachment reference; upload call in `lib/backend.ts`; approval screen wording.
- Backend: `run_attachments` table (bytea, expires_at) and migration; `POST /api/v1/runs/attachments` (device auth); `email/compose.ts` and the email worker attach and then delete; cleanup job for expired rows; Postmark attachment support in `postmark-mailer.ts` (console mailer logs name and size only).
- Milestone: phase 2 pilot offer; the Final Plan's version 1 output list. Runs in parallel with `close-pilot-hosting-gaps`, `add-account-data-rights`, `add-version-history-and-diff`, `add-pilot-instrumentation` and `add-waiting-run-stop`. Shares `schema.ts` with `add-version-history-and-diff` (different object) and adds a migration (renumber on rebase). `add-account-data-rights` must include `run_attachments` in its deletion order; whichever merges second adds it.
