## Context

The product contract exists as the baseline capability specs under `openspec/specs/` (thirteen, three of them contract-only for later phases); nothing is implemented. This change builds the runner and backend parts of phase 1 of the implementation plan (workstreams 1 and 2, plus M3.4 and the soak). It ends with the soak half of the phase 1 gate: three real hand-written Fetch workflows running on schedule for two weeks with no silent failure.

Two other phase 1 tracks are separate changes that run in parallel with this one, not after it:

- The Web Store thin build (M3.3). The plan submits it early on purpose, because store policy is the top risk. It needs task group 4 of this change.
- The production recorder (M3.1 to M3.2). Phase 2 builds pilot workflows from its recordings, so it cannot wait for the soak to finish. The soak's findings still feed it.

Preconditions, all outputs of the phase 0 gate: demand gates A to D passed; spikes 1 and 3 passed; the five target sites are known; the `debugger` decision came out as "ship without it"; spike 5 produced the background-behaviour matrix. If the `debugger` decision flips, the interpreter's "plain page events only" requirement and the permission set must be changed before implementation starts.

Constraints that shape everything: read-only v1 (the interpreter refuses write steps), no AI at run time, device is the source of truth, EU hosting, and workflows must stay user-authored data for Web Store policy.

## Goals / Non-Goals

**Goals:**

- A working end-to-end path: schedule fires → run executes with checks → result reaches the backend → missed runs get an email.
- Failure behavior you can trust: every run ends in an explicit terminal state, nothing waits or hangs forever, and drills prove the resume paths.
- A test setup that makes the interpreter's rules cheap to verify.
- A backend small enough to be understood by one person in an afternoon.

**Non-Goals:**

- Recorder and Web Store submission (parallel changes), AI drafting, repair, teaching loop (phase 3).
- Watch workflows and the `compare` step, billing, email with the file attached, the version diff view.
- Web app beyond sign-in, pairing, devices, workflow list and run history.
- Any write capability, cloud runs, email or webhook triggers.

## Decisions

1. **pnpm monorepo, one repo.** `packages/workflow-schema`, `packages/interpreter`, `apps/extension` (WXT), `apps/backend`, `apps/web`, `fixtures/`, `workflows/soak/`. Alternative, separate repos per app, was rejected because the schema is shared and drift between the ends is exactly what the parity requirement forbids. Trunk-based development with short-lived branches.

2. **Interpreter is a pure core behind a `PageAdapter` port.** The step engine (state machine, locator ranking, expected checks, `onFail`) knows nothing about `chrome.*`; the extension supplies the adapter. Three test layers follow from this: the engine against a fake adapter; the DOM-side locator library against fixture HTML in jsdom; the packaged extension against the fixture portal in Playwright. Alternative, Playwright everywhere, was rejected as too slow for the state machine's feedback loop.

3. **One validator, written in zod, shared by both ends.** The package exports `validateWorkflow()`: structural rules in zod, then semantic rules a JSON Schema cannot express (locator order, effects on acting steps, unique step ids, `navigate` URLs inside the declared domains, placeholders that name declared inputs, a required iteration cap on `loop`). The JSON Schema file is generated from the zod source for documentation and, later, for constraining AI output. Extension pages forbid `eval` and `new Function`: zod 4 probes for it and logs a policy violation, so the package sets `jitless` before any schema is built. Ajv's runtime compilation is ruled out for the same reason.

4. **Device state lives in `chrome.storage.local`.** Workflow store (versions, approval records, change log), run queue, active run state saved after every step, succeeded idempotency keys, and the outbox of undelivered results. Payloads are small and the default quota is about 10 MB. IndexedDB is the fallback if extracted tables grow, decided during the soak.

5. **Runner host: service worker first, offscreen document behind a build flag.** The engine does not care which context hosts it. Offscreen documents only get the `runtime` API, so under the offscreen host every `chrome.*` call of the adapter is forwarded to the service worker over runtime messaging; the flag costs one message bridge, not a second runner. An extension can hold one offscreen document at a time, so the file saver of decision 11 and the optional host share it. Spike 5 decides which host ships.

6. **Every step is armed with a watchdog alarm.** Waiting happens in the page, but a frozen, discarded or closed tab never reports back. Each step therefore also sets a `chrome.alarms` deadline (step time limit plus a margin; alarms resolve to 30 seconds at best). When it fires first, the run fails. Interruptions (Chrome restart, tab gone) restart the run from step 1, at most twice.

7. **One run state model, one occurrence identity.** Terminal: `succeeded`, `failed-and-notified`, `expired-missed`, `skipped-duplicate`, `stopped-by-user`. Waiting: `sign-in-requested`, `ask-human`. A waiting run gives up the device slot and keeps its tab. A scheduled occurrence is identified by workflow id plus scheduled due time; the queue, the result, the backend's expected run and the idempotency check all use it. Occurrence times are computed by one function in `packages/workflow-schema` (croner for cron, timezones and DST), used by the extension for alarms and by the backend for expected runs. Time-relative inputs resolve against the occurrence's due time. Hand-rolled cron was rejected: DST is a known trap.

8. **Permissions are requested in the approval click.** `chrome.permissions.request` only works inside a user gesture and cannot be called from the service worker, so the side panel works out the needed origins and the `downloads` permission before the button is shown and requests them directly in the approve handler, with no other asynchronous work in front. A scheduled run can only check (`permissions.contains`); a missing permission fails the run with a named reason.

9. **Site boundary is enforced twice.** The engine refuses a `navigate` whose resolved URL is outside the workflow's domains, and the adapter injects nothing into a tab whose origin is outside them. Chrome also enforces it, because the extension holds host access only for approved sites.

10. **Sign-in detection, one request per site, and the way back to the window.** A sign-in signal is a sign-in form on the page (password field, or a username field with sign-in autocomplete hints) or the tab leaving the workflow's sites; heuristics are tuned on the soak sites. Requests are keyed by site. The bring-forward action is a button in the side panel; the email links to a web-app page that messages the extension through `externally_connectable` when opened in the same Chrome, and otherwise tells the user to open Chrome on their computer. An email cannot focus a window by itself.

11. **Files are saved through `chrome.downloads`, for all three methods.** Only `chrome.downloads` can place a file in a Downloads subfolder under a chosen name, so the optional `downloads` permission is needed by every download step, not just the watch method. Order per step: fetch if the target is a plain link; otherwise arm the blob catcher (main-world script) and the downloads watcher, click, and take whichever fires. Captured bytes go to the offscreen document, which creates the blob URL (service workers cannot) and saves with `conflictAction: overwrite`. The watch method renames in `onDeterminingFilename`. The method that worked is recorded per step and per site.

12. **Backend: Fastify + Drizzle + PostgreSQL, jobs on the database (pg-boss).** No Redis, no broker: missed-run detection, reconciliation and retention need minute-level precision at most. The extension authenticates with a per-device token, the web app with a session cookie. Alternatives: NestJS (too much structure), Redis/BullMQ (one more EU-hosted dependency for no gain).

13. **Hosting (as designed; production deviates, see decision-log 010): one Hetzner VM in the EU for the API and the web app, managed PostgreSQL from a separate EU-region provider.** Hetzner Cloud has no managed PostgreSQL product, so the candidates are Neon (EU region) and Ubicloud (managed Postgres in Hetzner's German data centres); decided at M2.1 by backup tooling and a restore drill. Self-managed Postgres on the VM was rejected: backups and upgrades are someone's week. Transactional email from the product's own domain via Postmark or Resend, behind a mailer interface.

14. **Accounts through an auth library, not hand-rolled.** Email and password, email verification, password reset, optional TOTP with recovery codes. Better Auth selected (verified: all of these are built in, including the two-factor plugin with backup codes and the Drizzle adapter with the pg provider; it integrates with Fastify and is ESM-only). Task 9.2 confirms it inside our codebase. Pairing: the signed-in web app shows a short-lived one-time code; typing it into the side panel exchanges it for a device token. The extension never sees the account password and needs no login form. Alternatives: magic link only (no second factor), OAuth (heavier than v1 needs).

15. **React for the side panel and for `apps/web`.** One UI framework for three people. The web app is a small Vite single-page app served as static files by the API host.

16. **The soak workflows are hand-authored JSON in `workflows/soak/`, outside the extension bundle, loaded through a file-import command behind a developer flag.** Import runs the real path: validate → approval screen → permissions → schedule. The same command is how hand-built workflows reach pilot devices in phase 2. Alternative, building the recorder first, was rejected: the plan mandates hand-written workflows for phase 1.

17. **The fixture portal is a small server, not only static HTML.** It needs a sign-in page with an expiring session, a statements list, the three download styles (plain link, script-built blob, form post), a control that reacts only to trusted events, a captcha placeholder, and drifted variants of each page. HAR recordings were rejected as brittle and unreadable in review.

## Baseline Coverage

The baseline specs describe all of version 1. This change implements part of them; `/opsx-verify` should check only the "implemented" column plus this change's own deltas.

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `workflow-schema` | All requirements, except as noted | Version diff view (pilot-readiness change); masking of recorded values (recorder change) |
| `workflow-interpreter` | All requirements | Hand-off of a failed step to repair (phase 4): the run only reports |
| `run-scheduling` | All requirements | — |
| `sign-in-handling` | All requirements | — |
| `file-capture` | Three methods, naming, checks, `save_page`, no disk reads | Email attachments (later change) |
| `run-observability` | All requirements | — |
| `device-sync` | Pairing, backup and restore of versions, results, missed runs, reconciliation, outage behaviour | Saved test cases (phase 3); server-drafted versions (phase 3) — restored versions already arrive unapproved |
| `privacy-compliance` | No credentials, default data minimisation, on-device approval, own logic only, minimal permissions, EU hosting, TLS, encryption at rest, per-account separation, 30-day run-log retention | Reviewer notes (store change); subprocessor list and self-service deletion (phase 4; deletion is done by hand on request until then); AI-related rules (phase 3) |
| `recorder` | — | Whole capability (recorder change) |
| `watch-workflows` | — | Whole capability (phase 4); a workflow with a `compare` step is refused |

## Risks / Trade-offs

- [Service worker killed mid-run leaves half-applied state] → state is saved only at step boundaries; resume checks the tab; soak drills kill the worker deliberately.
- [A tab freezes and the run never ends] → watchdog alarm per step (decision 6); the backend's missed-run detection is the second net.
- [Alarm loss leaves a schedule silent] → alarms are rebuilt from stored schedules on every service worker start, on `onStartup` and on `onInstalled`; reconciliation catches a run that vanished anyway.
- [Sign-in heuristics misjudge a page] → a missed signal fails the run with a report, which is loud; a false signal costs one needless request. The engine treats ANY navigation off the workflow's declared sites as a potential sign-in provider (not only recognizable login hosts), so third-party error/CDN pages can raise a needless request — accepted here, tuned on the soak sites.
- [`chrome.downloads` watch method gives metadata only] → MIME and size assertions use metadata; the per-site method table records the capture method that worked (cleared when a narrowed attempt fails), so "where bytes are unavailable" shows up as an absent entry rather than a stored one.
- [Large files cross extension messaging as serialised chunks] → measure on the spike 3 sites; fall back to the watch method above a size limit.
- [A result is queued on an offline device and the backend emails "missed"] → the email says no result was received, not that the run failed; a late result corrects the history. A short grace period after the window end absorbs clock skew. **Superseded by `add-offline-aware-scheduling`:** a device that made no contact since the due time is not emailed at all; its runs wait for the device, with one email per offline period as the safety net (decision-log 006).
- [An uninstalled extension keeps producing missed-run emails] → the uninstall URL deregisters the device; unpairing withdraws its schedules.
- [`background` changes the install prompt] → `externally_connectable` is a manifest key, not a permission, and adds no warning (verified against the permission documentation); `background` ships only if spike 5 supports it, and then only as an optional permission behind an opt-in toggle, never in the required set: closing Chrome is meant to pause the work (decision-log 006). Run the manifest through the Extension Update Testing Tool before the thin build is submitted.
- [Three people on a greenfield monorepo create drift] → CI gates on every push; decisions in this file and in the decision log.

## Migration Plan

Greenfield: no users, no data to migrate. The database starts on Drizzle migrations; the extension is loaded unpacked during the soak. Rollback is branch reverts; the only external state is the Postgres instance, which is disposable before the pilot.

## Open Questions

- Email provider: **settled** — Postmark (decision-log 004); SPF/DKIM on the product domain at deploy.
- Managed Postgres vendor: **settled** — Ubicloud on Hetzner (decision-log 004); Neon stays the fallback.
- Does the offscreen host ship? Spike 5's matrix decides; the flag exists either way.
- Exact soak sites: chosen from the demand-test poll answers (Final Plan 2.16).

- How long a `stopped-by-user` hold may last before the side panel reminds the user.

(The late-run window unit question is settled: decision-log entry 002 — `lateRunDays` XOR `lateRunHours`. Its 2-day default is superseded by decision-log 007: the time until the next occurrence, capped at 7 days.)
