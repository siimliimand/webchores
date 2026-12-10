## Context

The schema already reserves `compare` (structurally valid, semantically rejected) and fixes `kind` to `"fetch"`. `extract` can read a list or table into a variable. The run host commits a run's terminal record to device storage, then delivers it through the outbox. Notices are decided on the device (`host/reporting.ts`, `noticeWanted`) and composed by the backend. `add-email-file-attachments` already built a transient server store (`run_attachments`, deleted after send, swept at expiry): changed lines reuse that pattern.

## Goals / Non-Goals

**Goals:** a scheduled check that reports each new item exactly once, survives restarts, never reports a broken page as "no changes", and keeps page content on the device unless the user chose otherwise.

**Non-Goals:** watching free text or numeric thresholds (such as "price below X"), background observation, repair, more than one `compare` per workflow.

## Decisions

1. **Compare works on items, not text diffs.** `source` names an `extract` variable holding a list (strings) or a table (rows of named fields). `key` lists the fields that identify an item, such as `["orderNumber"]`. When it is absent, the whole normalised item text is the key (whitespace collapsed, case kept). Keys are stored as SHA-256 hex, so the seen store holds no page text. The saved copy (for `new_and_removed` and the side panel) stores item text, on the device only.
   - Alternative rejected: line diff of the section's text. Reordering and timestamps make it noisy, and "the same item twice" cannot be defined.

2. **Seen items are committed with the terminal record.** `compare` computes the result against the store but does not write to it. The host writes the new keys and saved copy in the same `chrome.storage.local` write as the `succeeded` terminal record. A run that fails, is stopped, or dies after `compare` leaves the store untouched, so the next check reports the same items again (no lost alert). A restart after the commit cannot report them again (no duplicate).

3. **Store size.** At most 5,000 keys per workflow. On overflow, keys not present in the latest saved copy are evicted oldest first. An item that is still on the page is never evicted, so it cannot come back as "new".

4. **Baseline resets only when the compared thing changes.** The store records a fingerprint of (`source` extract step target and mode, `key`, `report`). An approved version with a different fingerprint starts with a baseline check. Any other new version keeps the store. The approval screen renders "The next check starts a new baseline" from the diff.

5. **Broken page always pauses.** The `extract` feeding `compare` must find its container. An empty list is a broken page unless `allowEmpty: true` (for inboxes that are legitimately empty). The failure reason `broken-page` ends the run as `failed-and-notified` and pauses the schedule regardless of `onFailure.then`, because the baseline requires "pause for repair".

6. **Catch-up is always `latest`; no idempotency key.** Checking a past due time reads today's page anyway. The validator rejects `catchUp: "each"` and an `idempotencyKey` on Watch workflows. The seen store replaces the key.

7. **Change lines are transient on the server.** When `includeChanges` is set, the run result carries at most 50 changed lines (10 KB, truncated with a "and N more" line) in `changeLines`. The backend stores them in `run_change_lines` (account-scoped, `expires_at` 72 h), attaches them to the notice, deletes them after the provider accepts the message, and never copies them into `runs` or `step_logs`. Without `includeChanges` only `changeCount` travels.

8. **Notice policy.** `noticeWanted` is true for every succeeded Watch run with `changeCount > 0`, and for baseline and no-change runs only under the default success-notice limit. A baseline notice says "Baseline saved: N items. You will hear about new ones."

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `watch-workflows` | All five requirements: baseline, seen items on device, compare against saved copy, broken page not "no changes", schedule-only monitoring | Repair of a broken page (repair flow) |
| `workflow-schema` | `compare` in the fixed vocabulary, `kind: watch` | — |
| `run-observability` | Non-default notice content: Watch changes | — |
| `run-scheduling` | "No background page watching in version 1" (honoured, unchanged) | — |
| `billing` | — | Plan gating of Watch emails (`add-billing`) |

## Risks / Trade-offs

- [Pages whose item text changes every load (relative times such as "3 min ago")] → `key` on stable fields; the inspect view shows the extracted rows so the author picks a stable key; soak a real Watch on one of the team's sites.
- [Changed lines contain personal data] → off by default, approval-screen wording, 72 h ceiling, subprocessor list unchanged (same Cloudflare/Postmark path as attachments).
- [Large lists slow storage writes] → 5,000-key cap; keys are 64-character strings, so roughly 320 KB per workflow at worst.

## Migration Plan

One additive migration (`run_change_lines`). Existing Fetch documents validate unchanged. The extension's seen store is new; nothing to migrate.
