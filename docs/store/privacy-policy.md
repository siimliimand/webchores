# Privacy Policy — Browser Workflow Automation

Publishable privacy policy for the Chrome Web Store listing (task 2.3 part 2). It
describes the submitted build only. Where a statement depends on the paired (optional)
backend, it reflects what the backend actually stores today; anything still open is marked
`TODO(submission):` and must be resolved before this page goes live.

- `TODO(submission):` host this policy at a public URL (for example
  `https://bwa.pagepocket.app/privacy`) and put that URL in the listing.
- Effective date: `TODO(submission):` set on publication.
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
  deleted; workflow backups are kept until you delete them or ask us to.
- We are finishing a pre-launch checklist for the server before any real customer data
  lands beyond your own backups: confirming disk/volume encryption at rest, publishing the
  subprocessor list (hosting provider and Cloudflare, which terminates TLS and therefore
  sees requests to the server), and per-account deletion tooling. See decision-log 010 in
  the project's decision log for the exact list.
  - `TODO(submission):` before this policy is published, verify and update this section —
    state plainly whether encryption at rest is in place; do not claim it before it is
    confirmed (decision-log 010 item 2).

## Deletion

- On the device: removing the workflow in the panel, or removing the extension, deletes
  the on-device data. Uninstalling a paired device also tells the server to remove the
  device.
- On the server: `TODO(submission):` name the self-service route (web app account
  deletion) and the email route once the contact address above exists. Deletion covers
  your account, backed-up workflows, run results and the email log of notices we sent you.

## Changes to this policy

Material changes will be announced in the extension's update notes and on this page, with
a new effective date.
