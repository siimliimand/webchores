## 1. Sample and build

- [ ] 1.1 Choose the sample workflow's public site and author its JSON (read-only fetch with download checks); test it manually on three machines <!-- site chosen + JSON authored + live-verified (rfc-editor.org, docs/store/sample-test-checklist.md); the 3-machine manual pass is outstanding -->
- [x] 1.2 Ship the sample as a package file loaded through import; nothing in the build is pre-approved
- [x] 1.3 Surface the import and export UI unflagged: import through validate → approval → permissions; export to a JSON file
- [x] 1.4 Local-only mode: pairing offered and skippable; verify the full loop (schedule, run, file, sign-in badge, away summary after a missed due time) makes no backend call
- [x] 1.5 Tag and branch the store build; confirm the same artefact runs in the soak <!-- branch store-build + tag store/v1; soak parity = same-SHA check in docs/store/build-and-submission.md §4 + ci.yml e2e on the same commit -->
- [ ] 1.6 Keep paired backup restore enabled in the build; create a reviewer test account with one backed-up workflow, and verify restore arrives as an unapproved draft <!-- restore-as-draft proven (src/restore-review.test.ts); seed script ready (apps/backend/scripts/) — the staging account creation itself is outstanding -->
- [ ] 1.7 Switch production email from `MAILER=console` to Postmark before submission: SPF and DKIM on the product domain, the server token in `/etc/bwa/bwa.env`, then a live check that sign-up verification, a run notice and a missed-run email reach a real inbox. Sign-up requires email verification (`apps/backend/src/auth/auth.ts`), so with the console mailer nobody outside the team can create an account, and pairing, backup, restore and every email notice fail for real users; only the seeded reviewer account works around it <!-- in-repo halves done: backend is Postmark-complete (postmark-mailer.ts + MAILER env + email worker/email_log), smoke script `apps/backend/scripts/postmark-smoke.ts` (dry-run default, proven against the live API with a fake token), full runbook `deploy/postmark-live-check.md` (exact DKIM TXT + pm_bounces→pm.mtasv.net CNAME records, env switch, 3-email live check, email_log verification). OUTSTANDING (ops): DNS records, Postmark token into /etc/bwa/bwa.env, restart, the live inbox passes -->

## 2. Review materials

- [ ] 2.1 Write the reviewer notes: design summary, policy mapping, the import/edit/run walkthrough, and the pair/restore/approve walkthrough with the test account, with screenshots
- [ ] 2.2 Ask Chrome Web Store support for guidance on the design, in parallel with submission
- [ ] 2.3 Listing text, privacy policy URL and store assets (R3), stating that runs happen only while the computer and Chrome are on and catch up on return; audit every claim against a shipped feature and against the deployed configuration (a claim backed by code that production has switched off, such as email under the console mailer, is not shipped) <!-- listing/privacy/audit written; the deployed-configuration rule is implemented in docs/store/claims-audit.md (method + [deployed] rows L21/P9 + blocker B11). OUTSTANDING: store assets (promos + screenshots), policy hosting URL, and the B11/B6/B7/B8 evidence itself -->
- [ ] 2.4 Run the Extension Update Testing Tool and `getPermissionWarningsByManifest`; fix every finding

## 3. Submission and follow-up

- [ ] 3.1 Submit now (decision-log 008) with Unlisted visibility; log the submission date and item ID in the decision log
- [ ] 3.2 Monitor and respond to reviewer questions within the timebox; record every exchange in the decision log
- [ ] 3.3 On approval: tag the approved artefact; on objections: assess against the two-week fix budget, appeal if the objection misreads the design, and escalate rejection after appeal to the phase 1 gate as the stop-rule input
