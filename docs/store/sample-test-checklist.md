# Sample workflow — manual 3-machine test checklist

Manual half of task 1.1 of `add-store-thin-build` (the automated half lives in
`apps/extension/src/sample-workflow.test.ts`). Before submission — and again
during the review window — run the bundled sample end-to-end on **three
machines** with different Chrome/OS combinations, so a reviewer's first run on
their own machine cannot be the first time the sample ever ran.

- Sample document: `apps/extension/src/public/sample-workflow.json` (ships at
  the extension output root as `sample-workflow.json`, via WXT's public dir).
- Target: `https://www.rfc-editor.org/rfc/rfc2324.txt` (RFC 2324, plain text).
- Design: `openspec/changes/add-store-thin-build/design.md` decisions 2–3 —
  the sample runs for real: one site granted, one run, one file in Downloads.
- Risk covered: design.md — "The sample site changes before review → re-test
  the sample during the review window" (see the last section).

---

## Why this site

- **RFCs are immutable once published.** RFC 2324 (HTCPCP/1.0 — "418 I'm a
  teapot", April 1998) has been byte-stable for decades; the content cannot
  silently change under review, unlike any product or news page.
- **No sign-in.** HTTPS, no cookies, no login wall, no bot checks — the run
  never raises a sign-in request, which keeps the reviewer walkthrough to
  exactly one interaction (the approval click).
- **Read-only by construction.** The sample declares
  `permissions: { domains: ["www.rfc-editor.org"], writes: false }`, its steps
  are only `navigate` + `save_page` (kind `text`), and every step in the fixed
  vocabulary it uses ships inside the package. Nothing on the site can be
  affected by running it.
- **Right size.** ~19.6 KB of `text/plain` — comfortably above the step's
  `minBytes: 2000` check (so a stub or error page fails loudly) and small
  enough to download on a slow connection.

## Live-target reference values

The sample is only as good as the target. Record a fresh check here before
each round of machine testing (the review-window section repeats these exact
checks):

| Check | Expected | Last verified |
| --- | --- | --- |
| `GET https://www.rfc-editor.org/rfc/rfc2324.txt` | HTTP 200 | 2026-12-09 |
| Content-Type | `text/plain` (observed `text/plain;charset=utf-8`) | 2026-12-09 |
| Body size | ~19,610 bytes (step's `minBytes` is 2000) | 2026-12-09 |
| Expect string `Hyper Text Coffee Pot Control Protocol` present in body | yes (title line) | 2026-12-09 |

Quick check: `curl -sS -w '%{http_code} %{content_type}\n' -o /dev/null
https://www.rfc-editor.org/rfc/rfc2324.txt && curl -sS
https://www.rfc-editor.org/rfc/rfc2324.txt | wc -c`

**If any check differs: STOP. Do not edit the sample silently.** Report the
change to the sample's owner; only if the URL is dead AND a verified
replacement exists should the sample JSON and its facts be updated (and the
automated tests + this checklist re-aligned with them).

---

## Per-machine procedure

Do this on each of the three machines, from a clean profile (a fresh Chrome
profile is fine; no pairing/backend needed — the core loop is local-only).

1. **Get the store build onto the machine.**
   - Checkout the store-build tag/branch (design decision 7: the same
     artefact runs in the soak — use the tagged artefact, not a local ad-hoc
     build, when one exists).
   - Build: `pnpm install && pnpm --filter @bwa/extension build` →
     `apps/extension/.output/chrome-mv3`. For machines that cannot run pnpm,
     zip that directory (`zip -r bwa-store.zip chrome-mv3`) and transfer it.
2. **Load unpacked.** `chrome://extensions` → enable Developer mode → "Load
   unpacked" → select `chrome-mv3` (or unzip the transfer and load it).
   Confirm no new permission warning appears at install (design decision 8:
   zero surprises; `downloads` and site access are requested later, at
   approval).
3. **Open the side panel.** Toolbar icon → "Open side panel".
4. **Import the sample.** Panel → Settings → Workflow files → pick
   `sample-workflow.json` (it is at the root of the loaded build directory).
   - Expected: the approval screen opens for "Sample: save a public document"
     version 1, and the workflow is on the Workflows tab, waiting for its
     review. No run happens, nothing downloads.
   - Negative check (once, on any one machine): re-import a hand-edited copy
     with one corrupted field (e.g. step type `call_server`) — the panel must
     refuse with a named validation error, never silently accept.
5. **Approve.** On the workflow's approval screen, review the requests —
   exactly one site (`www.rfc-editor.org`) plus the `downloads` permission —
   and click approve; Chrome then shows its own permission prompt(s). Grant
   them. Nothing runs yet: approval only enables the workflow.
6. **Run.** "Run now" on the workflow. Confirm the toolbar badge shows the
   run in progress and then success.
7. **Verify the file.** Downloads must contain **`Samples/rfc2324.txt`**
   (subfolder `Samples` inside the Downloads folder), `text/plain`, size
   ~19.6 KB (reference values above; `minBytes: 2000` is the hard floor — a
   few-KB file means something went wrong even if the run reports success).
   Open it: it is the HTCPCP memo, first line "Hyper Text Coffee Pot Control
   Protocol (HTCPCP/1.0)" near the top.
8. **Verify the run report.** The workflow's last run in the panel reads
   success, with the step log showing `s1 navigate` and `s2 save_page`
   passing (log shows checks/status, never page content).

### Record per machine

| Field | Value |
| --- | --- |
| Date | |
| Chrome version (`chrome://version`) | |
| OS + version | |
| Build artefact (tag/zip, built by) | |
| Imported cleanly (step 4) | pass / fail |
| Corrupted copy refused (step 4 negative check) | pass / fail |
| Approval granted site + downloads (step 5) | pass / fail |
| "Run now" → badge + report success (steps 6/8) | pass / fail |
| `Downloads/Samples/rfc2324.txt`, ~19.6 KB, plain text (step 7) | pass / fail |
| Any new permission prompt at install? (should be none) | |
| Notes / screenshots ref | |

Overall verdict per machine: **pass / fail**. All three must pass before
submission; a failure is a blocker for task group 1, not a note.

---

## Re-test during the review window

Design risk: "The sample site changes before review → re-test the sample
during the review window." RFC content is immutable, but DNS, TLS
certificates or the rfc-editor.org server itself can still break. Re-run the
**live-target checks** (table above) on review submission day, then at least
weekly until approval, and immediately if a reviewer asks anything about the
sample:

1. HTTP status is 200 and Content-Type is still `text/plain`.
2. Body size is still ~19,610 bytes (any drift at all is a signal — the
   document is not supposed to change; verify byte-for-byte, e.g.
   `sha256sum`, against the copy saved with the submission materials).
3. The string `Hyper Text Coffee Pot Control Protocol` still appears (it is
   the sample's `expect.textVisible` — if it ever stops matching, the run
   fails at step s1 and every reviewer hitting "Run now" sees a failure).
4. Once per review window (any one machine): repeat the full per-machine
   procedure above on the tagged artefact, so the tested path is the path a
   reviewer sees.

If a check fails, report it prominently to the sample's owner the same day:
reviewers may be importing the sample that week. Never patch the sample
quietly mid-review — the reviewer notes, screenshots and the automated tests
all cite its exact facts (site, expect string, file name).
