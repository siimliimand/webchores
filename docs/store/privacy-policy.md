# Privacy Policy — Browser Workflow Automation

<!--
Internal notes for future editors (not rendered on the public page):

Publishable privacy policy for the Chrome Web Store listing (task 2.3 part 2). It
describes the submitted build only. Where a statement depends on the paired (optional)
backend, it reflects what the backend actually stores today; anything still open is marked
`TODO(submission):` and must be resolved before it goes live.

PUBLICATION STATE: this page has been LIVE at bwa.pagepocket.app/legal/privacy
since 2026-12-09 (the effective date below). The ONE remaining open item is the
Contact line's support address — insert it before the store submission.

The encryption-at-rest statements below describe the post-migration state; the
migration is complete (decision-log 012), so the page may stay published.
-->

This policy describes Browser Workflow Automation and applies to the extension as
submitted to the Chrome Web Store and — only if you pair — to the paired server side.
Statements about the server reflect what it stores today.

- This policy lives at [bwa.pagepocket.app/legal/privacy](https://bwa.pagepocket.app/legal/privacy)
  — that URL is the one in the Chrome Web Store listing.
- Effective date: 2026-12-09 (the day this page was first published).
- Contact: `TODO(submission):` insert the support email address before publication.

## The short version

Your workflows, schedules, run history and settings live on your computer, in your
browser. Files your workflows save land in your Downloads folder. Nothing leaves your
computer unless you pair the device with our server — and pairing is optional. If you
pair, we store your account email, the workflow documents you chose to back up, and small
status metadata, so you can restore your own workflows on another computer and get email
notices. We never sell data, never show ads, never track your browsing, and never run your
workflows anywhere but your own machine.

## What stays on your device

The extension keeps the following in your browser's local extension storage. It never
leaves the device unless you pair, and even then not all of it does:

- Your workflow documents (the JSON files you authored or imported), including their
  versions and which versions you approved.
- Your schedules and the alarms that fire them.
- Your run history and step logs — what ran, when, and whether it succeeded.
- Your settings, including pairing state and the per-workflow notice preferences.
- Files your workflows save. These are saved by your browser into your Downloads folder;
  we never see them.

If you never pair, the extension makes no calls to our server at all. The heartbeat and
every background sync loop check for a pairing first and do nothing without one (see
`apps/extension/src/host/heartbeat.ts`, `delivery.ts`, `schedule-sync.ts`,
`backup-sync.ts` in the source).

## What leaves your device only if you pair

Pairing connects this browser to your account on our server. It is offered in the panel
and fully skippable. If you pair, the following reaches our server:

- **Your account email address**, used to sign in and — only if you choose it — to send
  you notices about your runs (a run finished, a run failed and needs you, a sign-in is
  waiting, a run was missed). Every notice category is about your own workflows.
- **Backups of your workflow documents**, so you can restore your own workflows on another
  computer. Restoring is something you click; a restored workflow always arrives on the
  new device as an unapproved draft that must be approved there before it can run.
- **Schedule metadata**: which schedules this device holds and the next due time of each
  (a small "heartbeat" contact about every 15 minutes while Chrome runs, plus the device's
  last-seen time). This lets the server know your computer is off rather than broken, and
  is information about your planned local runs — it never triggers a run remotely.
- **Run results**: statuses and timings (for example "succeeded at 09:04", or the step
  list of a failed run). Run results carry no page content and no files.

## What we never do

- We never read, store or type your passwords, cookies or 2FA codes. Sign-ins to your
  sites happen in your own Chrome profile, when a workflow you approved needs one and asks
  you.
- We never sell your data, share it for advertising, or show ads.
- We never track your browsing history. The extension acts only in tabs its own runs
  opened.
- We never execute your workflows on our servers. Runs happen only on your computer, only
  while it and Chrome are on. Missed runs catch up when you return.
- We never run a workflow version you have not approved on that device — including
  versions that arrive from our server in a backup.

## Permissions this extension uses

| Permission | Required or optional | Why |
| --- | --- | --- |
| `storage` | Required | Keeps your workflows, schedules, run history and settings in your browser. |
| `alarms` | Required | Fires your schedules while Chrome runs. |
| `sidePanel` | Required | Shows the control panel where you manage and approve workflows. |
| `scripting` | Required | Runs a workflow's steps on the pages it was approved to visit. |
| `power` | Required | Keeps the computer awake only while a run is active. It cannot wake a sleeping computer. |
| `offscreen` | Required | Background page work some steps need, such as saving a file the page builds in memory. |
| Access to a specific site | Optional | Requested only when you approve a workflow that visits that site, inside the approval click. One site at a time — the extension never asks for all-sites access at install. |
| `downloads` | Optional | Requested only when you approve a workflow that saves a file, inside the approval click. Saved files go to your Downloads folder. |
| Access to our server (`bwa.pagepocket.app`) | Optional | Requested in the click when you pair, sync or restore, so only paired devices talk to the server. |
| `background`, `debugger`, `notifications`, `tabs`, `tabGroups`, `webNavigation` | Not used | Not in the build. Closing Chrome pauses all work by design. |

## Where paired data is stored

The server lives at `bwa.pagepocket.app`, on a virtual private server in the European
Union, with the database (PostgreSQL) on the same machine and Cloudflare in front of it.
Traffic to and from the server is encrypted in transit (TLS).

Honest state of the storage, so this policy matches reality:

- Run results and their step logs on the server are kept for 30 days by default, then
  deleted; you can remove them yourself at any time (see Deletion below). Workflow
  backups are kept until you delete them or ask us to.
- The database volume is encrypted at rest: the PostgreSQL data lives on a
  LUKS-encrypted volume, and database backups are encrypted before they leave the server.
- The parties that can see server data are named in our public
  [subprocessor list](https://bwa.pagepocket.app/legal/subprocessors): Contabo (the
  hosting provider), Cloudflare (the TLS proxy — it sees every request it proxies),
  and Postmark (email, from the day transactional email goes live).

## Deletion

- On the device: removing the workflow in the panel, or removing the extension, deletes
  the on-device data. Uninstalling a paired device also tells the server to remove the
  device.
- On the server: if you paired, you can do all of this yourself. Sign in to the web app,
  open Settings and find the "Your data" section:
  - **Download my data** gives you a one-time JSON file of everything the server holds for
    your account: your profile, your devices, backed-up workflows and their versions, run
    results, step logs and settings. It is built when you ask for it and is not stored on
    the server.
  - **Delete run history** removes every run result and step log the server holds, in one
    go. Upcoming scheduled runs keep being monitored; only the recorded history goes.
  - **Delete account** removes everything the server holds for you: your account, your
    devices, backed-up workflows and their versions, approvals, run results, step logs,
    schedule registrations, expected runs, the email log of notices we sent you, and your
    settings. Every session and device token is revoked too, so nothing can sign in to
    your account afterwards. Because this cannot be undone, you type `delete my account`
    and re-enter your password (and your 2FA code, if you use one) before it happens.
- After account deletion, a paired device learns on its next contact with the server that
  the account is gone. It unpairs itself, keeps your local workflows, schedules and run
  history, and shows a one-time notice that it continues in local-only mode.
- Each deletion leaves one internal record on the server: when it happened and how many
  rows were removed. It contains no personal data — no email, no account id. It is kept
  for up to 90 days, so a device whose token was revoked can still be told its account is
  gone (and show the notice above); then the record expires.
- If you cannot use the web app, you can still ask us to delete your account by email to
  the support address above. We carry that out with the same machinery as the self-service
  route.

## Changes to this policy

Material changes will be announced in the extension's update notes and on this page, with
a new effective date.
