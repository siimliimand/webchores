## 1. Decisions

- [x] 1.1 Confirm the payment provider (merchant of record; Paddle default) with its data location and DPA; decision-log entry; add it to `docs/legal/subprocessors.md` and the privacy policy
- [x] 1.2 Write the free-to-paid threshold and the enforcement launch date into the decision log (decision 011 guard)

## 2. Backend

- [x] 2.1 Migration: `subscriptions`, `billing_events` (unique event id), `backup_lapsed_at`; env (`BILLING_ENFORCED`, provider keys, webhook secret, price ids per group)
- [x] 2.2 `src/billing/`: provider interface, Paddle implementation, pure `entitlements()` with fixture tests for every state row
- [x] 2.3 Webhook route: signature check, idempotency, timestamp ordering, pilot invoices append `pilot_payments`; daily reconciliation for stale accounts
- [x] 2.4 Checkout and portal endpoints (session auth); deposit credit applied once at the price group seen
- [x] 2.5 Enforcement points: email worker (notices only), backup/restore, attachments, Watch change lines → `402 plan-required`; heartbeat reply carries plan and entitlements; never-gated list tested
- [x] 2.6 Lapsed-backup emails and the 90-day sweep; account deletion cancels at the provider first; export includes the subscription row

## 3. Web app

- [x] 3.1 Billing page: plan, upgrade (provider checkout), manage (portal), invoices; plan line in Settings; router entry

## 4. Extension

- [x] 4.1 `plan-required` backend error kind (never unpairs); cached plan from the heartbeat reply
- [x] 4.2 Upgrade prompts where a paid feature is chosen (email notices, backup, attachment, `includeChanges`); local runs never prompt

## 5. Verification

- [x] 5.1 Integration tests: enforced off → full features; free account → ingest works and no notice is sent; forged webhook rejected; duplicate event applied once; cancel → access until period end; deletion cancels first
- [ ] 5.2 Sandbox end-to-end with the provider's test mode: checkout with deposit credit, invoice webhook, `pilot_payments` row, gate report shows it — **TODO**: awaits Paddle sandbox credentials (vendor account, `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, price ids, `PADDLE_DEPOSIT_DISCOUNT_ID`); then run the backend with `BILLING_ENFORCED=true`, check out with a pilot account, pay with the provider's test card, and confirm the webhook applies, the `pilot_payments` row lands (`provider:<invoiceId>`) and the gate report counts it
