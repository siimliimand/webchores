# Reviewer notes for later builds

**Do not paste any of this into the current submission.** These sections describe features that the
thin store build does not have. Move one back into `reviewer-notes.md` when the build that has the
feature is submitted.

## AI drafting (own AI and copy-and-paste)

This section describes AI-assisted drafting, which ships with the
`add-own-ai-drafting` build. It is not part of the currently submitted thin build —
that build's "No AI" claim stays correct until this feature lands, and the claims
audit tracks the delta.

**The model's answer is treated strictly as data.** Drafting works like import: the
user's recording (masked to placeholders on the device), the user's notes and answers
go to a chat of their choice (copy and paste) or to the provider whose API key the
user stored (own key; the per-provider browser-call check is decision-log 013 —
Google permitted, OpenAI not added). What comes back must be a JSON workflow
document: the extension validates it against the same fixed schema shipped in the
package and stores it as an **unapproved draft**. It is executed only after the same
on-device approval screen the walkthroughs above show — the one built from the
document, listing every step, site and permission. Nothing in the answer is fetched,
loaded or executed: no URL is fetched because the answer named it, no code is
evaluated, and an answer that fails validation is discarded.

**No AI runs in the background or during runs.** Drafting happens only when the user
opens it in the panel and clicks. The only network call that screen makes is the
user-configured request to the user-chosen provider, carrying masked data
(placeholders — never the real values behind them), and the panel shows the exact
text before anything is sent ("show what is sent"). On the copy-and-paste route the
extension makes no network call at all.

## AI repair (own AI and copy-and-paste)

This section describes AI-assisted repair, which ships with the
`add-repair-flow` build. It is not part of the currently submitted thin build —
that build's "No AI" claim stays correct until this feature lands, and the claims
audit tracks the delta.

**When a page changes, the run pauses instead of failing.** Three failures mean
"the page changed": the step's target is not found by any of its locators, the
target matches several elements (ambiguous), or a Watch list cannot be found.
The run then waits like any `ask-human` run (reason: `page-changed`) and its
automation window stays open, so the panel can offer a repair or a hand-over.
Any other failure — a failed file check, a server error, a refused write step, a
missed expectation, a missed sign-in probe — is never repairable: it fails the
run exactly as before.

**No AI runs during a workflow.** The interpreter cannot call a provider. The
repair happens only after the run has paused, from the panel, on the user's
click — and an accepted repair starts the run again from step one with the new
version; nothing resumes mid-run.

**What goes to the model is masked data.** The repair prompt is built on the
device from the current workflow document, the failed step, the failure reason,
the step's locator log, the user's notes and a snapshot of the failing page
taken at failure time. Default values of the workflow's inputs are withheld
from the document and put back on the device. The snapshot carries the recorder's masking —
placeholders, never the raw values behind them — and is capped at 60 KB. Page
text is quoted as data, with an injection defense, not as instructions. On the
copy-and-paste route the panel shows the exact prompt before anything is sent,
and no network call happens at all; on the own-key route the only call is the
user-configured request to the provider whose API key the user stored — the
same disclosures as AI drafting above.

**What may come back is only a document.** The answer must be a full revised
JSON workflow document — same workflow, `version` exactly one higher. The
extension validates it on-device against the same fixed schema shipped in the
package: an answer that fails validation is discarded and never becomes a
version; a valid one is stored as an **unapproved draft** and is executed only
after the same on-device approval screen — the one built from the document,
listing every step, site and permission. Nothing in the answer is fetched,
loaded or executed.

**A repair almost never applies itself.** Self-application is decided by
mechanical checks, never the model's opinion: the diff must be exactly one
change — the failed step's locators — with permissions, effects, inputs, trigger
and test cases untouched; the new target must resolve to exactly one element
with the same role and accessible name as before; the step's expectation must
pass a read-only check on the live page; and the workflow's saved test cases
must pass. Anything else stays an unapproved draft for the normal approval
screen, and no repair can ever add a site or a write step by applying itself.
When a repair does apply itself, it is recorded in the workflow's change
history, reported in the next notice, and the workflow's autonomy level drops
one level — a healed workflow is watched again.

**You can do the failed step yourself.** "Do this step myself" brings the
automation window forward and captures exactly one action on that step, masked
like everything the recorder captures. The captured action becomes a draft
version for the approval screen — never a self-applied one.

**A chronically breaking workflow pauses.** After two failed repairs of the same
workflow, its schedule pauses and the panel asks you to record the job again. A
clean run resets the count.

## AI drafting (hosted AI — paid plans)

<!-- Ships with the add-hosted-ai-drafting build; like the own-AI section above, this
     describes a feature NOT in the currently submitted thin build, and it goes live
     only when the hosted route is switched on server-side. -->

Hosted AI is the third drafting route: on a paid plan the user can draft without any
key of their own. The request — the same masked recording (placeholders, never the
values), notes and answers — goes to **our server**, which forwards it to our AI
vendor (OpenRouter, our named subprocessor — requests are processed in Europe with
zero-data-retention routing; see the published subprocessor list) and returns the raw
answer. Before the user's first hosted draft,
the extension shows a disclosure naming the vendor and linking the subprocessor list;
nothing is sent before it is accepted.

**The hosted answer is treated strictly as data, exactly like the own-AI answer.** It
must be a JSON workflow document; the extension validates it against the same fixed
schema shipped in the package, stores it as an **unapproved draft**, and runs it only
after the same on-device approval screen. Nothing in the answer is fetched, loaded or
executed, and a failing answer is discarded on the device.

**Nothing of the conversation rests on our server.** The relay stores and logs usage
metadata only (which workflow, how many tokens, what it cost); request and response
bodies are never written to logs or tables — this is pinned by an automated test that
sends a unique marker string through the relay and asserts it appears in no log line
and no database row. The server enforces per-account and per-workflow usage caps, and
the panel states plainly when a cap was reached, when it resets, and that the user's
own-key and copy-and-paste routes remain available.

## Drafting in your chat app (Claude connector)

<!-- Ships with the add-chat-connector build; like the AI sections above, this
     describes a feature NOT in the currently submitted thin build. -->

A connector draft is a remote document, and it is handled exactly like a restored
version: it arrives through the same import path as an **unapproved draft version**,
is validated again on the device, and the approval screen — with the readiness
self-test — stands between it and any run. Nothing a chat sends can approve, schedule
or run anything: the connector exposes exactly four tools — list the account's shared
recordings, read one of them, read the drafting guide, and submit a draft — and no
tool can approve, schedule, run, or read run results
(`apps/backend/src/connector/mcp.ts`; the registered tool list is the evidence). A
submitted document is validated against the same fixed schema before it is even stored
on the server, and an invalid one is rejected with named errors that go back to the
chat. The recording a chat drafts from is shared explicitly, from the panel, after the
user has seen exactly what will be sent — and it is deleted when the draft arrives,
when the user deletes the share, or after 30 days.

## AI-led building (add-ai-led-building)

This ships switched off: a development setting turns it on, and no store build claims it
until it becomes the way of building.

**The AI acts on the page, the user can stop it.** The user writes one sentence on a start
screen that says the AI then clicks and types on the page by itself, signed in as the user,
and can send, change or delete things there. The model answers with one step from the same
fixed vocabulary (open, click, read, type, choose, repeat, save), never with code. The
extension checks the step against the page and the schema and runs it. It asks first before
a step it recognises as a payment (one “Yes” per press, never kept in the workflow) and before going to
another site. It types only words the user wrote and never into a password field. “Stop”
ends the current action and every later one. A finished workflow still runs nothing on its
own until the user approves it, and runs still never press a payment button.

**What is sent** is listed in the privacy policy, "When the AI leads the building". Nothing
is sent before the user presses start, and no AI runs during a workflow.

