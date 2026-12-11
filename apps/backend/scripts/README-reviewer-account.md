# Reviewer test account (task 1.6)

This seeds the **reviewer test account** referenced by the store submission:
an account whose backup contains exactly ONE workflow version — the bundled
sample document (`apps/extension/src/public/sample-workflow.json`, the same
file the walkthrough imports) — so the pair → restore → approve walkthrough
shows a document **delivered by our server** arriving as an unapproved draft
(add-store-thin-build design decision 10; privacy-compliance spec
"The review covers documents delivered by the server").

`seed-reviewer-account.ts` uses ONLY the pinned HTTP surface the extension
itself uses (Better Auth sign-in, `POST /api/v1/devices/pairing-code`,
`POST /api/v1/devices/pair`, `POST/GET /api/v1/sync/backup`). It never
touches the database directly, has no dependencies, and is a **dry run by
default**.

## What the script creates

| Artifact | How | Notes |
| --- | --- | --- |
| A session | `POST /api/auth/sign-in/email` | The account must ALREADY exist and be verified (see prerequisites). |
| One pairing code | `POST /api/v1/devices/pairing-code` | Session auth; single-use, expires after 10 minutes (`PAIRING_CODE_TTL_MS`). |
| One pseudo-device | `POST /api/v1/devices/pair` | The same call the extension makes; gets a fresh `deviceId` + 43-char `deviceToken`. Named "Reviewer seed (script)" by default. |
| One backed-up workflow | `POST /api/v1/sync/backup` | Body `{ workflows: [item] }` where item = `{ clientId: doc.id, name, versions: { "<v>": doc }, activeVersion: <v>, approvals: { "<v>": { approvedAt } }, testCases: [] }`. |

The `approvals` entry is the **seeding device's metadata**: the backup GET
aggregates approvals across the account's devices and returns them as
metadata only, and a restoring device must ignore them (`apps/extension/src/lib/restore.ts`
semantics; pinned by `apps/extension/src/restore-review.test.ts`). Seeding
it on purpose makes the walkthrough demonstrate the design point: the
payload says "approved", the device still shows a draft.

**The backup POST is a full-state account-level replace**: every workflow
the payload does not mention is deleted from the account's backup. Only run
this against the dedicated reviewer account — never against a real one.

## Prerequisites (operator, once per staging environment)

1. Staging deployed per `deploy/README.md` (one origin serves the API and
   the web app).
2. The reviewer account **created through the web app** (the script cannot
   do this step, deliberately: sign-up requires email verification):
   - Sign up with the reviewer email + password on the staging web app.
   - Click the verification link. With `MAILER=console` (typical staging)
     the link is printed to the API service log
     (`journalctl -u bwa-api | grep 'Verify your'`); with Postmark it
     arrives as real email.
3. No TOTP is enrolled on the account (the script signs in with
   email + password only).

## Runbook (staging)

From the repository root:

```bash
# 1. Dry run — prints the full plan (target, payload, steps), NO network.
pnpm --filter @bwa/backend exec tsx scripts/seed-reviewer-account.ts \
  --base-url https://<staging-backend-host> \
  --email <reviewer-email> \
  --password <reviewer-password>

# 2. Apply — performs sign-in → pairing-code → pair → backup POST → backup GET.
pnpm --filter @bwa/backend exec tsx scripts/seed-reviewer-account.ts \
  --base-url https://<staging-backend-host> \
  --email <reviewer-email> \
  --password <reviewer-password> \
  --yes
```

The final step reads the backup back with the new device token and prints
the exact payload a restoring device will receive (`workflows` with the one
sample version, `approvals` metadata, and the empty `scheduleOwnerByWorkflow`
map). Paste that output into the reviewer-notes walkthrough screenshots.

Re-running the script is safe and idempotent in content (it replaces the
account backup with the same single workflow), but each run pairs ANOTHER
pseudo-device; re-run only when you want a fresh device token (the token is
shown once, redacted, and is not recoverable later — the backend stores only
its hash).

## What the reviewer does with it

1. Install the submitted extension build (or point its backend URL at
   staging via settings — `settings.backendUrl` overrides the compiled
   `DEFAULT_BACKEND_URL`).
2. Sign in to the web app on staging with the reviewer account, open the
   pairing screen, and generate a pairing code (format `XXXX-XXXX`).
3. In the extension side panel → Account, enter the code → **Pair**.
4. Click **Restore from backup** ("Import every backed-up workflow from
   your account as unapproved drafts"). Expected summary:
   `Restored 1 workflow (1 version) as unapproved drafts — approve to schedule.`
5. The workflow list shows the sample as a **draft** (no approved version),
   despite the payload's `approvals` metadata. Run/schedule are refused
   until approval; the approval screen requests exactly the sample's site
   (`www.rfc-editor.org`) + `downloads`.
6. Approve → run → a file lands in Downloads. That completes the spec
   scenario "Reviewer restores a workflow".

## Safety notes

- **Dry run by default**; the dry run makes no network requests.
- **`--base-url` is required** — there is no default target.
- **Production is refused**: any host on `webchores.com` (the current
  origin) or `bwa.pagepocket.app` (the legacy origin, still serving during
  the migration grace period — decision-log 020) aborts unless
  `--allow-prod` is also passed (don't).
- `https` is enforced (plain `http` is accepted only for localhost).
- The device token is never printed in full (first 6 chars + length only).
- No database access of any kind; the script can only do what the API's own
  auth allows.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `sign-in refused (401/403)` | Account missing or email not verified — do the prerequisite web-app step, then retry. |
| `pair refused (401)` | The pairing code was already used or expired (10 min) — re-run the script (it issues a fresh code). |
| `pair refused (429)` | Pairing rate limiter tripped (5 bad codes / 10 min per IP) — wait and retry. |
| Backup GET shows `workflows: []` | Signed into a different account than the one seeded — check `--email`. |
| Extension restore says "not paired" | The reviewer must pair THEIR device with their own code; the script's pseudo-device is separate. |
| Restore summary mentions "1 version(s) failed validation" | Someone edited the seeded document; re-run the script to re-seed the pristine sample. |

---

## Credentials & placeholders for the reviewer notes

The reviewer-notes walkthrough (task 2.1) references exactly these values.
Fill them in before submission:

- TODO(submission): staging backend + web app origin (the `--base-url` used for seeding)
- TODO(submission): reviewer account email
- TODO(submission): reviewer account password
- TODO(submission): date the staging backup was (re-)seeded + seed output digest (screenshot source)
- TODO(submission): link/name of the reviewer-notes page that embeds the pair → restore → approve walkthrough
