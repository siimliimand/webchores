## 1. Audit log

- [x] 1.1 Migration `workflow_audit`; transactional writes in backup, restore, approval report, schedule move and deletion; tests per event, including the rollback case
- [x] 1.2 `GET /api/workflows/:id/audit` (session auth, account-scoped); web History tab ("as reported by your devices"); export includes it; account deletion removes it

## 2. Extension

- [x] 2.1 `src/public/restricted-sites.json` (domain, source, addedAt; initial entries only with explicit terms and a source URL) and registrable-domain matching
- [x] 2.2 Warning in the allow-site flow and on the approval screen; proceed/cancel; link to our terms
- [x] 2.3 Bundle check test: no `eval`, no `new Function`, no remote script URLs in the built extension

## 3. Backend and web hardening

- [x] 3.1 Security headers in a Fastify `onSend` hook (CSP, frame-ancestors, referrer, nosniff, HSTS); Billing-page script origin only there; tests on SPA and API responses
- [ ] 3.2 Deploy CSP report-only, read violations from production logs, then enforce
- [x] 3.3 better-auth IP source from `request.ip` under `TRUST_PROXY`; tested limits for sign-in, reset, 2FA verify and resend; the forwarded two-client test
- [x] 3.4 CI: `pnpm audit --prod --audit-level high` step

## 4. Review

- [x] 4.1 `docs/security/review-2026-12.md`: every Final Plan 2.14 row with code/test evidence, open items, and threat walk-throughs (stolen account, compromised server, malicious page)
- [x] 4.2 Terms-of-service clause on site terms; claims audit rows; reviewer-notes sentence on the bundled list
