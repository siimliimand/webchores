## Why

The `billing` baseline is a contract only, and phase 4 ("billing, public listing") cannot launch without it. Decision-log 011 also changed the model since the baseline was written: free covers everything local with no workflow cap, and Solo sells what runs on our servers (email notices, missed-run and offline emails, backup and restore, attachments, Watch emails, hosted AI later, personal support). So enforcement belongs on the server features, not on local runs. Today the pilot is billed by hand (`pilot_payments`, written by an operator CLI), which works for ten people and not for a public listing. The free plan ships at launch, not before (011 guards), so everything here sits behind one switch that stays off until launch.

## What Changes

- **Payment provider behind an interface,** with a merchant of record recommended so that global VAT and sales tax, invoices and card data stay with the provider. Paddle is the default candidate; the choice is confirmed and recorded in the decision log as task 1.1. The backend stores only provider customer and subscription ids, never card data.
- **Plans and entitlements.** `free`, `solo` and `pilot` (operator-assigned, Solo features, billed as today). The backend computes entitlements from subscription state: `emailNotices`, `backup`, `attachments`, `watchEmails`, `hostedAi`. Local runs are never metered.
- **Enforcement switch.** With `BILLING_ENFORCED=false` (the default until public launch), every account keeps today's full features and the plan is only reported. When it is on: email notices other than account and security emails are sent only with `emailNotices`; backup and restore endpoints answer `402 plan-required` without `backup`; attachment upload and Watch change lines are refused without their entitlement; ingest and heartbeats always work, so run history and the no-silent-failure record never depend on a plan.
- **Checkout and cancel** happen in the web app's new Billing page: the provider's checkout, its customer portal for card changes and cancellation, and invoice links. The provider's script loads in the web app only, never in the extension. Cancelling stops future charges, and access lasts until the period ends.
- **Webhooks:** signature verified, idempotent by event id, append-only `billing_events`, and a `subscriptions` table per account. For pilot accounts, each paid invoice also appends a `pilot_payments` row, so the gate report keeps working.
- **Deposit credit:** a pilot's first checkout uses the price group they saw (`pilot_accounts.price_group_seen`) with the deposit credited once against the first invoice.
- **Device:** the heartbeat reply carries `plan` and `entitlements`. The extension caches them, shows the plan, and at the moment a paid feature is used offers the upgrade path (a link to the web app). A new `plan-required` backend error is never treated as an unpair.
- **After a paid period ends,** stored backups are kept for 90 days and then deleted, and the user is told both when the period ends and 7 days before deletion.
- **Account deletion** cancels the subscription at the provider before any data is deleted.
- **Subprocessor list and privacy policy** add the payment provider.

Out of scope: team plans, Pro (phase 5), usage pricing of any kind, hosted-AI caps (with route A), the free-plan workflow limit (only if the post-launch check triggers it, decision 011).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `billing`: plan limits sit on server-side features; a payment webhook is trusted only when signed and is applied once; the enforcement switch; backups kept 90 days after a paid period; pilot payments recorded automatically.
- `device-sync`: `plan-required` answers, plan and entitlements in the heartbeat reply, ingest and heartbeats regardless of plan.
- `privacy-compliance`: the payment provider is a listed subprocessor; deleting an account cancels its subscription first.

## Impact

- `apps/backend`: new `src/billing/` (provider interface, Paddle implementation, entitlement function, webhook route), env (`BILLING_ENFORCED`, provider keys, webhook secret, price ids per group), migration (`subscriptions`, `billing_events`), entitlement checks in the email worker, `routes/sync.ts`, `routes/attachments.ts` and the Watch change-line path, heartbeat reply fields, account deletion (cancel first; this shares `jobs/account-deletion.ts`, which currently has uncommitted edits in the working tree), export includes the subscription row, a retention sweep for lapsed backups.
- `apps/web`: `pages/Billing.tsx`, router entry, plan line in Settings.
- `apps/extension`: `lib/backend.ts` `plan-required` kind; cached plan in storage; upgrade prompts at the email toggle, pairing backup, attachment and `includeChanges` choices.
- Docs: `docs/legal/subprocessors.md`, `docs/store/privacy-policy.md`, store claims audit, decision log (provider choice, and the free-to-paid threshold to fix before launch per 011).
- Milestone: phase 4 "real billing, the free plan" (Implementation Plan phases 3 to 6 outline; Final Plan 2.15). Built ahead of the phase 2 gate on decision-log 008's reasoning, and enforcement stays off until launch. Runs in parallel with `add-watch-workflows`, `add-ratings-and-autonomy`, `add-readiness-check` and `add-own-ai-drafting`. It shares the attachment and change-line paths with `add-watch-workflows` (that change adds the path and this one adds the check; whichever lands second wires them together). Its migration is renumbered when rebased.
