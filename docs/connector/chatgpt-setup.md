# ChatGPT connector setup — WebChores: Browser Workflow Automation

This page describes the chat-connector drafting route ("Draft in my chat" in the
extension) with ChatGPT. The panel shows a short version of the sharing steps after you
share a recording; this page is the long form, and it covers the ChatGPT-specific
parts: who can connect it, what a workspace admin does, and what members then do.
Facts about ChatGPT's own product here were verified on 2026-12-11
(`docs/decision-log.md` 019) and can change on OpenAI's side — the decision log's
revisit triggers own re-checking them. The Claude variant of this page is
`claude-setup.md`; the sharing and approval mechanics are the same on both.

## What this is

You record a workflow as usual. Then you ask ChatGPT to draft one from that recording.
The recording is uploaded to our server — only after you see and approve the exact
text — ChatGPT reads it there, and the workflow it drafts lands back in your extension
as an **unapproved draft**: the same approval screen as on every route stands between it
and any run. ChatGPT can never run, approve or schedule anything, and it cannot read
anything in your account beyond what you explicitly shared.

## Who can connect it (ChatGPT's own rules)

Custom MCP server connections — what ChatGPT calls the connector you add — are
available on **ChatGPT Business, Enterprise and Edu**, in **ChatGPT web only** (no
mobile):

- **Business:** workspace admins and owners create and publish the connection for the
  workspace. Members then use it and sign in individually.
- **Enterprise/Edu:** admins and owners create and publish; admins can additionally
  grant selected members permission to create connections themselves (RBAC).

Consumer plans (Plus, Pro, Free) are not documented for custom MCP connections, so we
make no promise about them here.

## Before you start

- Pair the extension with your account (side panel → **Account**). The route is
  paired-only: the recording passes through our server under your account, so there is
  nothing to share it from without a pairing.
- Record the workflow you want ChatGPT to draft from (side panel → **Record**).
- On ChatGPT's side, a workspace admin/owner must have added the connector (step 2
  below) before members can connect.

## 1. Share the recording

In the side panel, open the recorded workflow's drafting view and choose **Draft in my
chat**. The route hint names both chat apps: "Claude or ChatGPT (Business, Enterprise,
Edu) drafts it in your chat — no key, no copy and paste. The masked recording is
uploaded to our server for your connected chat to read."

The panel then shows the exact text that will be uploaded — "This exact text will be
uploaded — nothing else leaves this device." Nothing is sent until you click **Share
with your chat app**.

What is uploaded is the masked recording: placeholders, never the values behind them,
plus your notes and your answers to the drafting questions. What ChatGPT reads is
byte-for-byte the text you previewed.

Shared recordings are deleted when your draft arrives (within an hour), when you delete
the share, or after 30 days.

## 2. Connect ChatGPT (workspace admin, once)

> **Moved from `bwa.pagepocket.app`?** The connector now lives at `https://webchores.com/mcp`.
> Connections added before the domain move must be re-created once (remove the old
> connector, add it again with the new URL, sign in) — connector authorizations are
> bound to the site address, so old grants stop matching after the move (decision-log 020).

1. In ChatGPT (web): go to **Plugins**, select the plus button, then **Add custom MCP
   server**.
2. Enter a name, and under **Connection** paste the connector URL. The panel shows it
   under "The connector URL to paste:" — it is the address of the site you paired
   against with `/mcp` after it, for example `https://webchores.com/mcp`.
3. When ChatGPT asks, complete the sign-in: it opens a sign-in page on that same site;
   sign in with the account your extension is paired to — email and password, plus your
   2FA code if you enabled one.
4. The consent page names ChatGPT (from the address ChatGPT connects from) and lists
   what the connector can and cannot do. Choose **Allow** (or **No thanks**). The
   admin's own authorization is the admin's; each member authorizes separately in step
   3.
5. Review the discovered tools and publish the connection for the workspace (on
   Enterprise/Edu, admins can also control which members and which tools, via RBAC and
   tool configuration).

If your workspace added this connector before December 2026, when the site
moved from bwa.pagepocket.app to webchores.com, remove it in ChatGPT and add it
again — a connection is tied to the exact site address it was created under.

What the connector can do:

- See the recordings you explicitly shared from the extension.
- Read the workflow drafting guide.
- Send a drafted workflow to your computer as a draft — for your approval.

What it cannot do:

- Approve or change anything.
- Run or schedule workflows.
- Read your run results, files, credentials, or anything else in your account.

## 3. Members connect and ask ChatGPT to draft

Each member signs in with their own account the first time their chat uses the
connector (the same sign-in and consent page as above) — the recordings each member
sees are that member's own shares, and every member's tokens are their own.

Then ask in plain language, for example: "Draft a workflow from my shared recording
that …". ChatGPT reads the recording and the drafting guide, drafts one workflow
document, and submits it. If the draft fails the schema check, the connector's answer
names the errors and ChatGPT fixes them in the same conversation — an invalid draft is
never stored. ChatGPT asks before submitting (the connector marks its one write tool
as a write), and the submitted draft is only ever a draft.

When a valid draft is submitted it is sent to your extension — and, as above, the
shared recording is deleted once your draft arrives (within an hour). The draft
appears the next time the extension checks in with the server (about every 15 minutes
while Chrome runs): it arrives as an unapproved version of the workflow, validated
again on your computer. Review it — the approval screen shows every step, every site
and exactly which permissions it asks for — run the readiness self-test, then approve.
Until you approve, nothing runs and nothing is scheduled.

## Managing access

In the web app, open **Settings → Connected chat apps**. It lists the chat apps you
have allowed — named by the address they connect from — with when you connected each
and when it was last used. **Revoke** signs an app out immediately — its next request
is refused — and you can connect it again from your chat app any time.

## Plans and availability

- On our side the route works on a free account: the draft passes through our server,
  so it needs no API key of your own and no paid plan here.
- On ChatGPT's side, custom MCP server connections are on **Business and
  Enterprise/Edu, web only**, with admins/owners creating and publishing for the
  workspace (Enterprise/Edu can extend creation to selected members via RBAC). The
  route is admin-gated: a workspace admin connects the workspace; members authorize
  individually with their own accounts.
- EU availability: ChatGPT's help article for custom MCP server connections answers
  "Are there geo restrictions?" with **No** (checked 2026-12-11, decision-log 019) —
  that is about the Business/Enterprise/Edu route this page describes. Nothing is
  documented for consumer accounts, which is one more reason we name only the
  workspace plans.
