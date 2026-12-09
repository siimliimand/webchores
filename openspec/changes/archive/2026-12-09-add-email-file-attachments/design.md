## Context

Downloads are captured by three methods (`add-core-runner` group 7): fetch and blob hand bytes to the offscreen saver; the `chrome.downloads` watch method sees metadata only. Run results go through the outbox (queued while offline). Run notices are composed in `apps/backend/src/email/compose.ts` and sent by the email worker through the mailer interface; the default notice carries no content. The success-notice limit sends only the first two success notices unless the user turns them on.

## Goals / Non-Goals

**Goals:** a user who chose it gets the fetched file in the run email; the file is on our server for the shortest possible time; no file is attached that the extension could not read; a missing attachment is always explained.

**Non-Goals:** cloud storage links instead of attachments; attaching more than one file; encrypting the email.

## Decisions

1. **Attachment is declared in the document, not a device setting.** `output { kind: 'email_notice', attach: 's7' }`. The approval screen must show it (data leaves the device), and the approval screen is built from the document, so the document is where it belongs. The validator requires `attach` to name an earlier `download` or `save_page` step and to appear only on `email_notice`.

2. **Bytes are kept on the device until delivered.** The offscreen saver writes the file to Downloads as today and, for steps named by an `attach`, also stores the bytes in IndexedDB keyed by run id. The outbox delivers the run result first, then the attachment (`POST /api/v1/runs/attachments` with run id, step id, filename, MIME, bytes); the IndexedDB copy is deleted on a 2xx. Offline: both wait; the result's notice waits for the attachment for at most 1 hour after the result arrives, then goes out without it and says the file follows in a separate email if it arrives later.
   - Alternative rejected: re-reading the file from Downloads. The extension cannot read from disk (`file-capture` baseline).

3. **Server-side storage is transient.** `run_attachments(id, account_id, run_id, step_id, filename, mime, size, bytes bytea, expires_at)`; deleted by the email worker right after the provider accepts the message, and by a cleanup job at `expires_at` (72 hours). Account-scoped like every table. Bytea is fine at pilot volume (≤10 MB × a few runs a day); object storage is a later concern.

4. **10 MB cap, checked on both ends.** Postmark rejects messages above 10 MB total. The extension does not upload a larger file; the backend rejects it with 413 as a second guard. The notice says "The file was larger than 10 MB and was not attached; it is in your Downloads folder as <name>."

5. **Watch-method files get an explanatory notice.** When the method that worked was the watch method, no upload happens and the notice says the file could not be attached on this site and where it was saved. The approval screen cannot know the method in advance, so it says "if the site allows it".

6. **Attachment notices bypass the success-notice cap.** The user asked for the file; suppressing it after two runs would be a silent loss. Implemented as a rule in the notice policy: a workflow with `attach` counts as "success notices on".

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `file-capture` | "Email attachments require file bytes" | — |
| `run-observability` | Non-default notice content: the attached file | Watch changes in notices (phase 4) |
| `workflow-schema` | Attachment declaration | — |
| `billing` | — | Plan gating of attachments (phase 4) |

## Risks / Trade-offs

- [File content on our server] → stored only until sent, at most 72 hours; listed in the privacy policy; Cloudflare sees the upload (subprocessor list from `close-pilot-hosting-gaps`).
- [Large bytea rows] → cap plus immediate deletion; revisit with object storage if attachment volume grows past the pilot.
- [Email providers flag PDFs from new senders] → SPF/DKIM already set; deliverability tracked in `email_log`.

## Migration Plan

One migration for `run_attachments`. Schema field is additive. Extension IndexedDB store is new; no data migration.
