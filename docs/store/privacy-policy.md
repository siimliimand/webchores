# Privacy Policy — WebChores: Browser Workflow Automation

<!--
Internal notes for future editors (not rendered on the public page):

Publishable privacy policy for the Chrome Web Store listing (task 2.3 part 2). It
describes the submitted build only. Where a statement depends on the paired (optional)
backend, it reflects what the backend actually stores today; anything still open is marked
`TODO(submission):` and must be resolved before it goes live.

PUBLICATION STATE: this page has been LIVE at webchores.com/legal/privacy
since 2026-12-09 (the effective date below). All open items resolved:
the Contact line names support@webchores.com (2026-12-11, owner task §1.7;
the address is a real inbox — Cloudflare Email Routing forwarding to the
operator's mailbox).

The encryption-at-rest statements below describe the post-migration state; the
migration is complete (decision-log 012), so the page may stay published.
-->

This policy describes WebChores and applies to the extension as
submitted to the Chrome Web Store and — only if you pair — to the paired server side.
Statements about the server reflect what it stores today.

- This policy lives at [webchores.com/legal/privacy](https://webchores.com/legal/privacy)
  — that URL is the one in the Chrome Web Store listing.
- Effective date: 2026-12-09 (the day this page was first published).
- Last updated: 2026-12-29.
- Contact: [support@webchores.com](mailto:support@webchores.com).

## The short version

Your workflows, schedules, run history and settings live on your computer, in your
browser. Files your workflows save land in your Downloads folder. Nothing leaves your
computer unless you pair the device with our server — and pairing is optional. If you
pair, we store your account email, the workflow documents you chose to back up, and small
status metadata, so you can restore your own workflows on another computer and get email
notices. If a workflow you approved emails you a downloaded file or the changes on a list,
that file or those items pass through our server too (see below). If you buy a paid plan, the payment itself is handled by our merchant of record,
Paddle, and your card details go to Paddle's checkout, never to us (see Paying for a plan
below). We never sell data, never show ads, never track your browsing, and never run your
workflows anywhere but your own machine. If you also draft a workflow in your chat
app (see Drafting in your chat app below), the masked recording you share for it
rests briefly on our server — deleted when your draft arrives, when you delete the
share, or after 30 days.

## What stays on your device

The extension keeps the following in your browser's local extension storage. It never
leaves the device unless you pair, and even then not all of it does:

- Your workflow documents (the JSON files you authored or imported), including their
  versions and which versions you approved.
- Your schedules and the alarms that fire them.
- Your run history and step logs — what ran, when, and whether it succeeded.
- Your settings, including pairing state and the per-workflow notice preferences.
- Files your workflows save. These are saved by your browser into your Downloads folder.
  They do not reach us, unless you pair and approve a workflow that emails you the file.

If you never pair, the extension makes no calls to our server at all. The heartbeat and
every background sync loop check for a pairing first and do nothing without one (see
`apps/extension/src/host/heartbeat.ts`, `delivery.ts`, `schedule-sync.ts`,
`backup-sync.ts` in the source).

## Google files (only in builds that include them)

A workflow can add what it collected to a Google Sheet or Google Doc that **you** choose. A Sheet is filled **while
the run goes on**: each value is written into the row of its item soon after it is read, also in a run that fails or
is stopped later. A cell that already holds something is kept, unless you allowed that column to be replaced; a run
only adds to the file and never removes a row. A Doc gets its lines after a run has succeeded. Nothing is written
while you build a workflow or in a test. This is the one thing a workflow can change outside your computer; on websites it still only reads.
The store build that is submitted without a Google client does not include it.

- **Only when you ask.** The extension asks Google for access only after you choose a Google file as a destination
  or press "Connect Google" in Settings. Google's own consent window opens; scheduled runs never open it.
- **Only chosen files.** The access is Google's `drive.file` scope: the extension can open files you pick in
  Google's file picker and files it creates itself, and no other file in your Drive. It reads only what adding rows
  needs (the first row of a Sheet, the names of its sheets) and does not keep it.
- **Not through our server.** Rows, the Google access and the name or id of the file go from your device to Google
  directly. Our server never receives a Google token, a file name, a file id or a row, and nothing from a chosen
  file is sent to an AI. The file page on our website (`/google-file`) loads Google's picker in your browser and
  hands the choice to the extension; it makes no request to our server.
- **Column names stay here.** For a Sheet you already have, the panel shows its column names and which value you
  matched to which, so you can choose. The names and the matching stay on this device: they are not part of the
  workflow document, a backup, an export or a run result. They reach an AI **only if you press "Let the AI suggest the
  matching"**: then the names in the Sheet's first row (at most 50 names of 80 characters), the names of the step's
  columns and your own instruction are sent, and nothing else of the Sheet: never its title, its id, a row or the key
  column. The answer is shown for you to change and is used only when you confirm.
- **Kept on this device.** Which file a step uses is stored in your browser's extension storage, apart from the
  workflow document. While you build, the choice waits in a slot of the building session and is removed when the
  session stops. It is not part of a backup, an export, a run result or a log. A workflow restored on another
  computer asks you to choose the file again.
- **Disconnect.** Settings shows whether Google is connected. "Disconnect Google" withdraws the extension's access
  at Google and removes what the device keeps for it; your files and the rows still waiting stay.

## What leaves your device only if you pair

Pairing connects this browser to your account on our server. It is offered in the panel
and fully skippable. If you pair, the following reaches our server:

- **Your account email address**, used to sign in and — only if you choose it — to send
  you notices about your runs (a run finished, a run failed and needs you, a sign-in is
  waiting, a run was missed). Every notice category is about your own workflows.
- **Backups of your workflow documents**, so you can restore your own workflows on another
  computer. Restoring is something you click; a restored workflow always arrives on the
  new device as an unapproved draft that must be approved there before it can run. Each
  backed-up workflow version also carries a small record of where that version came from —
  recorded, AI-drafted (and by which drafting route), a repair, an import, the bundled
  sample or a restore — stored with the version on the server, and never part of the
  workflow document itself.
  <!-- The provenance record ships with the add-launch-metrics build; until it lands,
  the server stores versions without it. -->
- **Schedule metadata**: which schedules this device holds and the next due time of each
  (a small "heartbeat" contact about every 15 minutes while Chrome runs, plus the device's
  last-seen time). This lets the server know your computer is off rather than broken, and
  is information about your planned local runs — it never triggers a run remotely. Each
  heartbeat adds one to a per-day counter for your device (day and count only — the server
  never stores the time of any individual contact), so the service can tell how often
  devices like yours check in.
- **Run results**: statuses and timings (for example "succeeded at 09:04", or the step
  list of a failed run). Run results carry no page content and no files (what an email can
  carry is the next point). When a run pauses
  to ask you to sign in to one of the workflow's own sites, the server keeps that waiting
  period as metadata — which site (the site's address, like `https://bank.example`, never
  the page you were on), when the wait started and when it ended — so the service can
  measure how long a sign-in lasts. The step list of a download records which of the
  service's own transfer methods saved the file.
  <!-- The waiting-period origin, the per-day heartbeat counter and the download's
  capture method ship with the add-soak-evidence-report build; until it lands, the
  server stores run results without them. -->
- **What you asked to get by email.** A workflow can ask for more than a plain notice, and
  the approval screen says so before you approve it. If it emails you a file it downloads,
  that file (up to 10 MB) is uploaded to our server and attached to the email. If it watches
  a list and emails you the changes, the text of the new and removed items is sent to our
  server and put in the email. We delete our copy once our email provider (Postmark) accepts
  the message. A copy that is never sent is removed after 72 hours by an hourly clean-up.
  Our database backups leave both out.

## Your own AI key

<!--
  Ships with the add-own-ai-drafting build; it is not in the currently submitted thin
  build (the listing's "No AI" claim describes that build). Before this section goes
  live: add the provider-origin row to the permissions table above, and give the short
  version's "Nothing leaves your computer unless you pair" its own-AI exception.
-->

Drafting can also use AI you already have. You can copy the request into a chat of your
choice and paste the answer back, or store your own API key and let the extension call
the provider you chose directly. That provider is your choice, under your own agreement
with it — it is not our subprocessor or vendor, and we never see what is sent or what
comes back.

What the extension sends is only the masked recording — placeholders, never the values
behind them — plus your notes and your answers to the drafting questions. When you build
a workflow on the live page instead, every step you describe is sent: your words, which
element you pointed at, and an outline of the page (the names of its visible elements and
short texts near them). Values in form fields are replaced with placeholders and password
fields are left out, but text the page itself shows can be part of the outline. The
buttons for rows, tabs, removing and editing steps send nothing by themselves. A draft comes
back as an unapproved workflow version, like any import: nothing runs until you approve
it on this device.

If you store an API key, it lives only in your browser's local extension storage. It is
never synced, never included in backups, exports or uninstall data, and you can remove
it in one click. The optional site permission for the provider's API address is
requested when you add the key and released when you remove it.

## When the AI leads the building

<!--
  add-ai-led-building. Off by default: a development setting switches it on. This
  section goes live only when it becomes the way of building, and replaces the
  sentences about building on the live page above.
-->

This way of building is being tested and is off unless you switch it on in Settings.
You say what you want in one sentence, and the AI builds the workflow on the live page: **it
clicks and types there by itself, signed in as you, without asking before each step. It can
send, change or delete things on that site.** It asks you before it presses anything it
recognises as a payment (from the button’s own words or the AI’s judgement, which can miss
one), and it types only words you wrote. A “Stop” button stops it at any time; what it
already did on the site is not undone. Each request
to the AI holds your sentence, the address of the site, the steps you have confirmed, the
steps you refused and what you wrote about them, and an outline of the page (the names of
its visible elements and short texts near them). If you point at something, the request
says which element it was. A value that a step read is named but not sent as its result,
with one exception: when you want only some items of a list, the AI may look at up to 20
items and gets the short texts (at most 60 characters) that the one field you care about
has there, such as “Full-time”, with how often each was found, and the names of the fields
on items where it is missing. For a longer text it gets only which of the words you wrote are
in it, and on how many items. To get there it opens the items and repeats the steps that
show them; it adds no step. From these the AI
chooses which items count; the panel says which texts it chose, and you can take that back. What else those pages say stays on your device, and the file you save to and its column names stay on your device. Text the page itself
shows, which can include such a value, can be part of the outline. Values in form fields
are replaced with placeholders and password fields are left out. The start screen says that
page text is sent before anything is sent; with your own API key you can also open the
first request and read it. Choosing “Fix it” after a page changed sends the same things as
a repair, without asking you for notes.

## Hosted AI (paid plans)

<!--
  Ships with the add-hosted-ai-drafting build; like the own-AI section above it is not
  in the currently submitted thin build (the listing's "No AI" claim describes that
  build). This section goes live only when the hosted route is switched on in
  production (AI_VENDOR set) — never before, matching the subprocessor list's status.
-->

On a paid plan you can also draft with **hosted AI**: instead of your own key, the
extension sends the same masked recording — placeholders, never the values behind them
— plus your notes and your answers to our server, which forwards the request to our AI
vendor and returns the draft. Building a workflow on the live page sends the same things
as with your own key: your words for each step, the element you pointed at and the
outline of the page. Our vendor (OpenRouter) processes this for us as a named
subprocessor: requests go through its European endpoint, are processed in Europe, are
sent with zero-data-retention routing (your conversation is not stored after the
request and is never used for training), and fail rather than leave the region. The
details and one narrow legally-required screening exception are in our
[subprocessor list](https://webchores.com/legal/subprocessors).

Your conversation itself is never stored on our server: nothing about the request or
the answer is written to our logs or database except usage metadata — which workflow,
how many tokens, what it cost us — and it is deleted with your account. Before your
first hosted draft, the extension shows a disclosure naming the vendor and linking the
subprocessor list, and nothing is sent before you accept it. A hosted draft comes back
as an unapproved workflow version, like every draft: nothing runs until you approve it
on this device.

## Drafting in your chat app

<!--
  Ships with the add-chat-connector build; like the own-AI and hosted-AI sections above
  it is not in the currently submitted thin build (the listing's "No AI" claim describes
  that build). The claims audit gains the connector rows for this build; this section,
  the short version's sentence above and the two Deletion bullets below go live with it.
-->

A fourth drafting route lets a chat app you already use — Claude, or ChatGPT on its
Business, Enterprise or Edu plans — draft the workflow for you. It needs a paired
device. You pick "Draft in my chat" in the panel,
see exactly what will be uploaded ("This exact text will be uploaded — nothing else
leaves this device."), and only the Share click sends it. What is sent is the same
masked recording the other drafting routes use — placeholders, never the values behind
them — plus your notes and your answers. It is stored on our server under your account,
where only the chat app you connected can read it. What the chat reads is byte-for-byte
the text the preview showed you; the placeholder values are never uploaded.

The shared recording is short-lived: it is deleted when your draft arrives (within an
hour), when you delete the share, or after 30 days.

The chat app itself is your choice, under your own agreement with it — it is not our
subprocessor or vendor, the same as with your own AI key above. What is new here is the
stop along the way: the shared recording rests on our server for the short life
described above, on the same machine and behind the same parties named under Where
paired data is stored.

Connecting a chat app happens on a signed-in consent page that names the app by the
address it connects from (so an app cannot borrow another app's name, and any name the
app registered for itself is shown only as secondary text) and lists what the connector
can do (see the recordings you explicitly shared from the extension, read the workflow
drafting guide, send a drafted workflow to your computer as a draft for your approval)
and what it cannot do (approve or change anything; run or schedule workflows; read your
run results, files, credentials, or anything else in your account). Which chat apps can
connect at all is switched on our side one vendor at a time. You can revoke a
connected app at any time in the web app under Settings → Connected chat apps;
revoking signs it out immediately — its next request is refused.

A draft your chat sends is handled like every draft: it reaches your computer as an
unapproved workflow version, is validated on the device, and runs nothing until you
approve it there. Nothing your chat sends can approve, schedule or run anything.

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

| Permission                                                                      | Required or optional | Why                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`                                                                       | Required             | Keeps your workflows, schedules, run history and settings in your browser.                                                                                                  |
| `alarms`                                                                        | Required             | Fires your schedules while Chrome runs.                                                                                                                                     |
| `sidePanel`                                                                     | Required             | Shows the control panel where you manage and approve workflows.                                                                                                             |
| `scripting`                                                                     | Required             | Runs a workflow's steps on the pages it was approved to visit.                                                                                                              |
| `power`                                                                         | Required             | Keeps the computer awake only while a run is active. It cannot wake a sleeping computer.                                                                                    |
| `offscreen`                                                                     | Required             | Background page work some steps need, such as saving a file the page builds in memory.                                                                                      |
| `activeTab`                                                                     | Required             | When you click our icon, lets the extension see the page you are on, so a workflow can start there. It ends when that tab goes to another site or closes.                   |
| Access to a specific site                                                       | Optional             | Requested only when you approve a workflow that visits that site, inside the approval click. One site at a time — the extension never asks for all-sites access at install. |
| `downloads`                                                                     | Optional             | Requested only when you approve a workflow that saves a file, inside the approval click. Saved files go to your Downloads folder.                                           |
| `identity` (builds with Google files only)                                      | Optional             | Requested when you first connect Google. Lets the extension ask Google for access to the files you choose. Not present in the store build without Google files.           |
| Access to our server (`webchores.com`)                                     | Optional             | Requested in the click when you pair, sync or restore, so only paired devices talk to the server.                                                                           |
| `background`, `debugger`, `notifications`, `tabs`, `tabGroups`, `webNavigation` | Not used             | Not in the build. Closing Chrome pauses all work by design.                                                                                                                 |

## Where paired data is stored

The server lives at `webchores.com`, on a virtual private server in the European
Union, with the database (PostgreSQL) on the same machine and Cloudflare in front of it.
Traffic to and from the server is encrypted in transit (TLS).

Honest state of the storage, so this policy matches reality:

- Run results and their step logs on the server are kept for 30 days by default, then
  deleted; you can remove them yourself at any time (see Deletion below). Workflow
  backups are kept until you delete them or ask us to.
- The database volume is encrypted at rest: the PostgreSQL data lives on a
  LUKS-encrypted volume, and database backups are encrypted before they leave the server.
- The parties that can see server data are named in our public
  [subprocessor list](https://webchores.com/legal/subprocessors): Contabo (the
  hosting provider), Cloudflare (the TLS proxy — it sees every request it proxies),
  Postmark (email, from the day transactional email goes live), Paddle (payments,
  from the first production checkout — see Paying for a plan below), and OpenRouter
  (the AI gateway processing paid plans' hosted drafting requests in Europe, from the
  day that route is switched on; see Hosted AI above).

## Paying for a plan

<!--
  Ships with the add-billing build; it is not in the currently submitted thin build (no
  checkout exists in it). This section goes live with, or before, the first production
  checkout — update the effective date at the top when it does.
-->

The free plan covers everything local; the paid Solo plan adds what runs on our servers.
If you buy a plan, the sale itself is handled by our merchant of record, Paddle (Paddle.com
Market Ltd and its related entities). Paddle is our authorised reseller: it sells the plan
to you, so it — not us — is the seller on the payment; it calculates and remits the sales
tax or VAT your jurisdiction requires; and it issues your invoice and retains it, as tax
law requires of the merchant of record.

You give your name, email address, billing address and payment details to Paddle's own
checkout. Card details go to Paddle and never reach our servers; our server stores only
the Paddle customer and subscription ids for your account, so it knows which plan you are
on. Paddle is named in our
[subprocessor list](https://webchores.com/legal/subprocessors). Deleting your
account (below) cancels your subscription at Paddle first, before any data is deleted.

## Deletion

- On the device: removing the workflow in the panel, or removing the extension, deletes
  the on-device data. Uninstalling a paired device also tells the server to remove the
  device.
- On the server: if you paired, you can do all of this yourself. Sign in to the web app,
  open Settings and find the "Your data" section:
  - **Download my data** gives you a one-time JSON file of everything the server holds for
    your account: your profile, your devices, backed-up workflows and their versions, run
    results, step logs, settings, the recordings you shared with your chat app, and any
    chat-drafted workflows still waiting to arrive. It is built when you ask for it and is
    not stored on the server.
  - **Delete run history** removes every run result and step log the server holds, in one
    go. Upcoming scheduled runs keep being monitored; only the recorded history goes.
  - **Delete account** removes everything the server holds for you: your account, your
    devices, backed-up workflows and their versions, approvals, run results, step logs,
    schedule registrations, expected runs, the email log of notices we sent you, your
    settings, the recordings you shared with your chat app, and the chat-drafted
    workflows still pending. Every session, device token and connected chat app's
    access is revoked too, so nothing can sign in to your account afterwards. Because
    this cannot be undone, you type `delete my account` and re-enter your password
    (and your 2FA code, if you use one) before it happens.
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
