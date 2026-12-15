# Claude connector setup — WebChores: Browser Workflow Automation

This page describes the chat-connector drafting route ("Draft in my chat" in the
extension) with Claude. The panel shows a short version of these steps after you share
a recording; this page is the long form. Facts about Claude's own product here were
verified on 2026-12-10 (`docs/decision-log.md` 018) and can change on Claude's side —
the decision log's revisit triggers own re-checking them.

## What this is

You record a workflow as usual. Then you ask Claude to draft one from that recording.
The recording is uploaded to our server — only after you see and approve the exact
text — Claude reads it there, and the workflow it drafts lands back in your extension
as an **unapproved draft**: the same approval screen as on every route stands between
it and any run. Claude can never run, approve or schedule anything, and it cannot read
anything in your account beyond what you explicitly shared.

## Before you start

- Pair the extension with your account (side panel → **Account**). The route is
  paired-only: the recording passes through our server under your account, so there is
  nothing to share it from without a pairing.
- Record the workflow you want Claude to draft from (side panel → **Record**).

## 1. Share the recording

In the side panel, open the recorded workflow's drafting view and choose **Draft in my
chat**. The route's own hint names the honest data path: "Your chat app drafts it — no
key, no copy and paste. The masked recording is uploaded to our server for your
connected chat to read."

The panel then shows the exact text that will be uploaded — "This exact text will be
uploaded — nothing else leaves this device." Nothing is sent until you click **Share
with your chat app**.

What is uploaded is the masked recording: placeholders, never the values behind them,
plus your notes and your answers to the drafting questions. What Claude reads is
byte-for-byte the text you previewed.

Shared recordings are deleted when your draft arrives (within an hour), when you
delete the share, or after 30 days.

## 2. Connect Claude

> **Moved from `bwa.pagepocket.app`?** The connector now lives at `https://webchores.com/mcp`.
> Links added before the domain move must be re-added once (remove the old connector,
> add it again with the new URL, sign in) — connector authorizations are bound to the
> site address, so old grants stop matching after the move (decision-log 020).

1. In Claude: **Settings → Connectors → Add custom connector**.
2. Paste the connector URL. The panel shows it under "The connector URL to paste:" —
   it is the address of the site you paired against with `/mcp` after it, for example
   `https://webchores.com/mcp`.
3. Sign in when Claude asks. Claude opens a sign-in page on that same site; sign in
   with the account your extension is paired to — email and password, plus your 2FA
   code if you enabled one.
4. The consent page lists what the connector can and cannot do, and shows the address
   Claude sends you back to. Choose **Allow** (or **No thanks**).

What the connector can do:

- See the recordings you explicitly shared from the extension.
- Read the workflow drafting guide.
- Send a drafted workflow to your computer as a draft — for your approval.

What it cannot do:

- Approve or change anything.
- Run or schedule workflows.
- Read your run results, files, credentials, or anything else in your account.

## 3. Ask Claude to draft

Ask in plain language, for example: "Draft a workflow from my shared recording that
…". Claude reads the recording and the drafting guide, drafts one workflow document,
and submits it. If the draft fails the schema check, the connector's answer names the
errors and Claude fixes them in the same conversation — an invalid draft is never
stored.

When a valid draft is submitted it is sent to your extension — and, as above, the
shared recording is deleted once your draft arrives (within an hour). The draft
appears the next time the extension checks in with the server (about every 15 minutes
while Chrome runs): it arrives as an unapproved version of the workflow, validated
again on your computer. Review it — the approval screen shows every step, every site
and exactly which permissions it asks for — run the readiness self-test, then approve.
Until you approve, nothing runs and nothing is scheduled.

## Managing access

In the web app, open **Settings → Connected chat apps**. It lists the chat apps you
have allowed, with when you connected each and when it was last used. **Revoke** signs
an app out immediately — its next request is refused — and you can connect it again
from your chat app any time.

If you connected Claude before December 2026, when the site moved from
bwa.pagepocket.app to webchores.com, revoke it under **Settings → Connected
chat apps** and connect it again — a connection is tied to the exact site
address it was created under.

## Plans and availability

- On our side the route works on a free account: the draft passes through our server,
  so it needs no API key of your own and no paid plan here.
- On Claude's side, custom connectors are available on Free, Pro, Max and Ultra; on
  Team and Enterprise plans an Owner adds the connector for the organization and
  members connect individually. The Free plan allows one custom connector in total —
  if you already added one for something else, remove it first or use a paid plan.
  Claude's custom connectors work in the EU/EEA (decision-log 018, checked
  2026-12-10).
