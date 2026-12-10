## Context

The backend has accounts (better-auth), device tokens, backup, ingest, the email worker with `email_log`, attachments, account deletion and export, and the pilot tables (`pilot_accounts`, `pilot_payments`, `support_log`) with the gate report. The extension works unpaired (store build local-only mode). Decision-log 011 defines the plans; the billing baseline predates it and still names a two-workflow free cap.

## Goals / Non-Goals

**Goals:** charge for server-side value without touching local runs; keep card data and tax off our books; keep the pilot's records and gate report intact; ship disabled and switch on at launch.

**Non-Goals:** our own invoicing, usage metering, team seats, multiple currencies beyond USD.

## Decisions

1. **Merchant of record, behind an interface.** A one-person team selling globally in USD should not register for VAT in every jurisdiction. A merchant of record (Paddle as default; Stripe's managed-payments offering as the alternative) sells to the customer, issues invoices and holds card data. `BillingProvider { checkoutUrl, portalUrl, cancelNow, verifyWebhook, parseEvent }` keeps the choice swappable. The decision-log entry records the choice, the provider's data location and its DPA.

2. **Entitlements are a pure function of state.** `entitlements(account, subscription, pilot, now, enforced)` → feature set. With `enforced=false`, everyone gets the full set. `pilot` accounts get the full set. `solo` gets it while `status ∈ {active, trialing, past_due ≤ 7 days, canceled-before-period-end}`. Otherwise `free`. All checks call this one function, and fixture tests pin every row.

3. **What is never gated.** Sign-up, verification, password and security emails; pairing; heartbeats; run-result ingest; account deletion and export. Ingest stays open, so the no-silent-failure record and the web run history never depend on payment. The missed-run detector still materialises expected runs for free accounts. It just does not email them, so a later upgrade starts from a complete history.

4. **402 is a feature answer, not an auth failure.** `plan-required` carries the missing entitlement name. The extension shows the upgrade link next to the action that needs it and never unpairs on it (unlike 401/410).

5. **Webhooks are the only source of subscription state.** Return URLs from checkout only show "processing". The webhook signature is verified with the provider secret, the event id is unique in `billing_events`, and events are applied in provider-timestamp order with stale events ignored. A pilot account's paid invoice appends a `pilot_payments` row (`note: provider:<invoice id>`), so the operator CLI and the webhook feed one gate report.

6. **Deposit credit.** The checkout for an account with a `pilot_accounts` row uses the price id of `price_group_seen` and applies a one-time credit of `deposit_dollars` (a provider discount scoped to the first invoice). The credit is recorded so it cannot apply twice.

7. **Lapsed backups.** When a paid period ends without renewal, backup rows are kept 90 days (`backup_lapsed_at`), with an email at lapse and 7 days before deletion; the retention sweep then deletes them. Devices keep everything locally, since the device is the source of truth.

8. **Deletion order.** `cancelNow` at the provider (idempotent; a provider outage fails the deletion job loudly and it retries) → existing deletion transaction, which also removes `subscriptions` and `billing_events` rows. Invoices stay with the merchant of record, as tax law requires, and the privacy policy says so.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `billing` | Plan limits (as modified: server features); local runs never metered; deposits credited at the price seen; payments through a provider with no card data; cancelling stops future charges; workflows never move money (already enforced by the schema, unchanged) | Free-plan workflow limit (only if the post-launch check triggers it) |
| `device-sync` | — (plan reply and 402 are deltas) | — |
| `privacy-compliance` | Subprocessor list stays complete | — |

## Risks / Trade-offs

- [Switching enforcement on surprises existing users] → `BILLING_ENFORCED` flips at launch with a dated email to non-pilot accounts 14 days before; reviewer and soak accounts are marked `pilot`.
- [Merchant-of-record fees are higher than raw card processing] → accepted for one person; revisit when revenue justifies a tax setup.
- [Webhook outage leaves state stale] → `past_due` grace of 7 days; a daily reconciliation pulls subscription state for accounts with an event older than 24 hours.

## Migration Plan

One migration (`subscriptions`, `billing_events`, `backup_lapsed_at` column). Existing pilot rows unchanged. Ships with `BILLING_ENFORCED=false`; production keeps today's behaviour until launch.
