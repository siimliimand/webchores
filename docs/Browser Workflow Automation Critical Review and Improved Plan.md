# Browser Workflow Automation: Critical Review and Improved Plan

Nov 25, 2026 · @Siim Liimand

## Verdict: worth building, but not as written

The core idea is sound: AI builds the workflow once, plain JSON runs it with no AI cost, and a human approves risky steps. But "record once, replay for free" is no longer rare. [Axiom.ai](https://resources.rework.com/tools/ai-agents/best-ai-browser-agents-2026), [Ui.Vision](https://chromewebstore.google.com/detail/uivision/gcbalfbdmfieckjlnblleoemohcganoc), [rtrvr.ai](https://rtrvr.ai/blog/ai-subroutines-zero-token-deterministic-automation) and [Claude in Chrome](https://usefulai.com/tools/ai-browsers) already offer it, and [Gemini](https://support.google.com/gemini/answer/17094507) can schedule tasks that run in Chrome or a cloud browser. So the product has to win on trust, reliability and fit for non-technical teams, not on the recorder.

Five changes turn a risky plan into a good one:

1. **Start with a safer use case.** Replace "supplier invoice into accounting software" with read-only jobs on sites that have no API: download a daily report, export a monthly statement, watch a page for changes. Wrong data cannot be saved, and it is the kind of work your Web Page Downloader users already do. Write-back workflows come second.
2. **Add a cloud runner early.** "The computer must be on with a special Chrome profile open" will cause most missed runs and cancellations. Run the same extension and the same JSON on a hosted browser, and keep local mode as the cheaper option.
3. **Cut the teaching effort.** Replace "three recordings per step" with one recording, a plain-words explanation, and learning from corrections during supervised runs.
4. **Keep the debugger permission out of the main extension.** It adds an install warning and a "started debugging this browser" banner. Put it in an optional companion extension for the few sites that need it.
5. **Test demand before building the heavy parts.** A landing page behind the Web Page Downloader footer link shows within weeks whether anyone wants this, and which jobs they name.

## Do you need Chrome DevTools access? No, except for one optional fallback

The user never opens DevTools, and the extension needs no DevTools panel. Clicking, typing, reading and uploading all run through content scripts and standard extension APIs. The only DevTools-related item in the original plan is the `chrome.debugger` fallback for "trusted" input, and its costs argue for keeping it out of the main extension.

**What it does.** `chrome.debugger` sends Chrome DevTools Protocol commands to a tab, for example mouse and key events that look like real user input. Chrome's [reference](https://developer.chrome.com/docs/extensions/mv2/reference/debugger.md.txt) lists the `debugger` permission among those that trigger a permission warning.

**What it costs.**

- **A banner during runs.** Chrome shows a "started debugging this browser" bar while the debugger is attached. [UiPath documents](https://docs.uipath.com/studio-web/automation-cloud/latest/user-guide/debugging-banner-notification-after-extension-upgrade-to-manifest-v3) the banner and two ways around it: install the extension by group policy, or start Chrome with a command-line switch. Another developer warns that dismissing the bar detaches the debugger and stops the automation ([Flow Auto Prompter](https://github.com/novri-ra/Flow-Auto-Prompter)).
- **An install warning, probably for every user.** Other extension authors report that Chrome does not allow `debugger` as an optional permission ([Foxl release notes](https://github.com/foxl-ai/browser-extension/releases)). Chrome's reference shows it declared under required `permissions`. Treat "cannot be optional" as likely and confirm it in the first spike.
- **A disable-on-update trap.** [Chrome disables an extension](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings.md.txt) until the user accepts any new permission that triggers a warning, so adding `debugger` later would switch the extension off for existing users.
- **One debugger per tab.** Chrome ends the debugging session when DevTools is opened on that tab, so a curious user can stop a run ([reference](https://developer.chrome.com/docs/extensions/mv2/reference/debugger.md.txt)).

**What to do instead.**

1. Ship the main extension without `debugger`. Use content scripts in all frames, full event sequences (pointer, mouse, keyboard, input), framework-aware value setting, and page-world scripts where needed. Most business sites accept this.
2. Put trusted input in a separate **companion extension** that only people who need it install. The main extension asks it to click or type through cross-extension messaging. Phase 0 shows which sites need it.
3. In the cloud browser we control how Chrome is launched, so the banner and the install warning do not apply there.
4. Request site access per site as optional host permissions. Chrome [recommends optional permissions](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings.md.txt), and a Chromium extensions-group answer says adding optional ones [does not disable](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/6MIkM9ZTH_Y) the extension.

## What is strong and what is weak in the original plan

The safety design is the plan's best part; the use case, the runtime and the teaching effort are its weakest.

**Keep these**

- **AI at setup, JSON at run time.** It is cheap, fast and auditable, and others reached the same design: [rtrvr.ai](https://rtrvr.ai/blog/ai-subroutines-zero-token-deterministic-automation) replays recorded tasks at zero token cost, and [Browserbase Stagehand](https://usefulai.com/tools/ai-browsers) turns successful AI actions into replayable steps.
- **Stopping beats guessing.** Expected results per step, read-back after saving, idempotency keys, autonomy levels and ratings that become test cases are what finance-adjacent users need.
- **Security basics.** No stored passwords, signed workflows, per-device domain approvals, and page text treated as data.
- **Feasibility spikes first.** The riskiest assumptions get tested before anything is built on them.

**Change these**

1. **The hero use case is the wrong one.** Accounting programs usually offer an API or invoice import, which contradicts the plan's own assumption that target sites have no good API. E-invoicing is also arriving: in Estonia, for example, registered buyers can [demand e-invoices](https://sovos.com/vat/tax-rules/estonia-e-invoicing/) since 1 July 2025, and a blanket B2B mandate is planned for 2027. PDF-invoice work will shrink.
2. **"The computer must be on" is the main failure mode.** Google's own design runs tasks in your local Chrome only while the device and Chrome are awake, and otherwise uses a [remote browser](https://support.google.com/gemini/answer/17094507?hl=en). Customers will compare you with that.
3. **Three recordings per step is too much work.** A business that handles five invoices a month will never record the same task three times.
4. **The recorder is not a differentiator.** The table below shows it is a common feature.
5. **Gmail server triggers carry a hidden compliance cost.** Google requires an annual third-party [security assessment](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) for apps that reach restricted data through a server, and verification can take several weeks.
6. **Key building blocks are missing.** The step list has `upload` but no `download`, no data transforms (decimal commas, date formats), no outputs (sheet, email, webhook), no webhook trigger, and no "take over and continue" mode.
7. **The service worker cannot be the run loop.** Chrome stops it after 30 seconds without activity, and [WebSocket traffic](https://developer.chrome.com/docs/extensions/mv3/tut_websockets) extends that only from Chrome 116. Saving state after every step is right; the loop itself should live somewhere sturdier.
8. **The debugger fallback is in the wrong place.** See the DevTools section above.
9. **There is no business model and no demand test.** The plan names no customer, price or support cost, and keeping workflows alive as sites change is a permanent running cost.

**Who already offers record-and-replay (checked November 2026)**

| Product | How it works | Price signal | What it means for us |
| --- | --- | --- | --- |
| [Axiom.ai](https://resources.rework.com/tools/ai-agents/best-ai-browser-agents-2026) | No-code recorder with 2FA support; replays a fixed sequence | Starter $15/mo, Pro $50/mo; 1 bot on both | Same buyer. It does not repair itself, so repair and approvals are our edge. |
| [Ui.Vision](https://chromewebstore.google.com/detail/uivision/gcbalfbdmfieckjlnblleoemohcganoc) | Free open-source local macro recorder, now with MCP | Free | Sets the floor: a bare recorder will not sell. |
| [rtrvr.ai](https://rtrvr.ai/blog/ai-subroutines-zero-token-deterministic-automation) | Extension plus cloud; records once, replays the page's own network calls inside the tab | Not checked | Closest to our idea. It says recordings need redoing when a site changes its API. |
| [Claude in Chrome](https://usefulai.com/tools/ai-browsers) | Assistant in your signed-in Chrome; one source says a recorded task can be re-run or scheduled | Included in paid Claude plans, from $17/mo billed annually | Another [comparison](https://resources.rework.com/tools/ai-agents/best-ai-browser-agents-2026) says it is not built for unattended runs. Verify before relying on either. |
| [Gemini tasks and Auto Browse](https://support.google.com/gemini/answer/17094507?hl=en) | Scheduled tasks in local Chrome or a cloud browser, with live take-over | Google AI Pro or Ultra; tasks are not offered in the EEA, and Auto Browse is US and India only | Confirms local plus cloud plus take-over. The regional gaps are an opening. |
| [Skyvern](https://resources.rework.com/tools/ai-agents/best-ai-browser-agents-2026), [Browser Use](https://resources.rework.com/tools/ai-agents/best-ai-browser-agents-2026), [Browserbase](https://resources.rework.com/tools/ai-agents/best-ai-browser-agents-2026) | Developer-facing agents and hosted browsers | Skyvern from $29/mo; Browserbase from $20/mo; Browser Use cloud browsers $0.02 per hour | Hosted browsers are cheap, but these sell to engineers, not to owners of small businesses. |

The gap that remains is trusted, supported automation for non-technical teams, where AI teaches and repairs the workflow but is not the runtime.

## Distribution: the Web Page Downloader link is a good seed, not a business

Under plausible assumptions the footer link alone brings roughly 30 to 170 paying customers in a year, so use it as a demand test and a seed channel, and plan other channels from the start.

| Scenario | Link click rate | Clicks per week | Installs per week | Activated users in a year | Paying users after a year |
| --- | --- | --- | --- | --- | --- |
| Low | 0.2% | 160 | 32 | 166 | 33 |
| Middle | 0.5% | 400 | 80 | 416 | 83 |
| High | 1.0% | 800 | 160 | 832 | 166 |

These are assumptions, not data: all 80,000 weekly users see the link, 20% of clicks become installs, 10% of installs build a working workflow, and 20% of those pay. At about $30 a month that is roughly $12,000 to $60,000 a year before churn. Replace each rate with a number measured in the test below.

Audience fit is the bigger unknown. People who save web pages are often developers, researchers and designers, while the buyers in the plan are small-business owners with portal chores. The poll below shows which group you actually have.

**Do it safely**

1. **Keep the new product a separate extension.** [Chrome disables an extension](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings.md.txt) until the user accepts any new permission that triggers a warning, so adding automation permissions to Web Page Downloader could switch it off for all 80,000 weekly users.
2. **Send the link to a landing page first.** Chrome's [policy on deceptive installation](https://developer.chrome.com/docs/webstore/program-policies/deceptive-installation-tactics) says a call-to-action before install must state that an extension will be installed, and that other extensions must not be bundled into an install flow.
3. **Offer no incentives.** The [spam policy FAQ](https://developer.chrome.com/docs/webstore/program-policies/spam-faq) forbids rewards for installing an extension, so do not unlock Web Page Downloader features for installing the new one.
4. **Keep the link auxiliary.** The same FAQ allows directing users to your app only as a side feature, never as the extension's single purpose.
5. **Update the privacy policy before any data moves** between the two products, and keep usage counters on the device.
6. **Make the link contextual.** A message such as "You saved this site five times this month. Automate it?" converts better than a static footer, and the counter can stay local.

**Four-week demand test before the heavy build**

- Footer link to a landing page with a waitlist and a one-question poll: "What do you repeat in your browser every week?"
- Fifteen to twenty short interviews with people who name a task.
- A gate set before the test starts. Proposal: at least 300 waitlist signups, and at least 30 interviewees who name a concrete task and agree to a paid pilot.

**Channels beyond the footer**

- Search-friendly pages for popular portal tasks, such as "download monthly statements automatically".
- A listing in Zapier, Make and n8n as the browser step for sites with no API, using the webhook trigger.
- Partnerships with bookkeeping and accounting firms that manage many client portals.
- Short screen-recorded demos of real workflows.

## Improvements that make the product better

Fourteen changes, ordered by impact, turn the original into something people can pay for.

1. **Lead with read-only jobs on portals that have no API.** Download reports, statements and invoices; watch a page and save a copy or alert on changes. Wrong data cannot be saved, duplicates are not a risk, and it matches the work your current users already do. Write-back workflows follow as templates.
2. **Add a cloud browser early.** The same extension and the same JSON run in a Chrome that we host. The user logs in once through a live view and can take over mid-run. Local mode stays as the cheaper option.
3. **Teach with one recording, then learn from supervised runs.** One recording plus a spoken or typed explanation. The AI builds the workflow, tests it, asks only blocking questions, and learns the rest from corrections during supervised runs.
4. **Let the AI test its own draft before the user sees it.** Build, replay against the recording in a sandbox, repair, repeat. The user reviews a draft that already passes.
5. **Add "take over and continue".** When a run pauses, the user finishes the step by hand and the workflow resumes. The recorder captures what they did as a proposed fix.
6. **Fill the step gaps.** Add `download`, `transform` (dates, decimal commas, regex, lookup tables), table loops, `output` (file, email, sheet, webhook), `call_workflow`, `save_page` (reusing the page-saving skills of Web Page Downloader), and an optional narrow `agent_step` for read-only navigation.
7. **Replace Gmail API triggers with a forward-to-trigger address.** The user sets a mail rule that forwards matching mail to a unique address of ours. No OAuth, no Google security assessment, and it works with any mail provider. Add webhook and schedule triggers.
8. **Move the debugger permission to a companion extension.** The main extension keeps a clean permission list.
9. **Run the loop in an extension page, not the service worker.** A runner tab in the automation window hosts the run loop; the service worker only wakes it and relays messages. Request keep-awake while runs are active.
10. **Ship site packs and templates.** Curated, versioned workflows and locator knowledge for popular portals. Fix a site once and offer the fix to everyone who uses it. Daily read-only canary runs warn before a real run fails.
11. **Teach with tokens instead of raw values.** On the device, replace names, amounts and account numbers with placeholders before text reaches a model, and keep the mapping local. Offer a structure-only teaching mode.
12. **Classify dangerous actions.** Paying, sending, deleting and submitting always need approval until the user promotes that one step. Add per-workflow rate caps and a kill switch.
13. **Price what costs money.** Local runs cost almost nothing, so a free tier is cheap. Charge for cloud runs, document reading and more workflows.
14. **Open an integration door.** A webhook in and out lets Zapier, Make and n8n call a browser workflow, which is also a distribution channel.

## The rewritten plan, part 1: positioning and scope

From here on the document is the full rewritten plan. We build a web service where a non-technical person shows an AI a browser task once, and the AI turns it into a JSON workflow that runs on a schedule or a trigger, in the user's own Chrome or in our cloud browser, with no AI calls on a normal run.

**The first three kinds of workflow**

1. **Fetch.** Download recurring reports, statements and invoices from portals with no API, then email or store them.
2. **Watch.** Monitor a page, list or table, and save a copy or alert on changes.
3. **Move.** Copy records between two web apps with approval. The original invoice-to-accounting job lives here as a template for systems that have no API.

**Scope of version 1**

| Area | In version 1 | Not in version 1 |
| --- | --- | --- |
| Where it runs | Chrome extension in its own profile on the customer's computer; cloud browser from phase 5 | Mobile, Firefox, Safari; other Chromium browsers until tested |
| Setup | Chat with an AI agent; record once with narration | Hand-built flowcharts as the main path |
| Teaching | One recording, AI self-test, learning from supervised runs | One-shot recording with no review |
| Triggers | Schedule, on demand, forward-to-trigger email, webhook, simple tab watching; Gmail, Drive and Sheets APIs as advanced options | Triggers that need the customer's IT department |
| AI at run time | None on a normal run; a small model for narrow decisions; a large model only to repair a broken step | Free-form AI browsing on every run |
| Logins | The user logs in by hand in the dedicated profile, or once through the live view of the cloud browser | Our servers storing site passwords in readable form |
| Files | Download and upload steps; attachments passed to workflows | Large batch file processing |
| Outputs | Saved files, email, CSV or sheet rows, webhook | A custom JavaScript step |
| Web app | Workflows, run history and replays, analytics, chat to fix or create | A marketplace of user-shared workflows (curated templates only) |

**Assumptions to confirm in planning**

- Customers are small businesses and solo operators, not IT teams, and will not read or edit JSON.
- The target sites work in Chrome and have no practical API, or the customer does not want to set one up.
- Some customers will pay for the cloud browser; the rest will keep a computer on during working hours with sleep disabled.
- A meaningful share of Web Page Downloader users have recurring web chores. The poll in the demand test checks this.

## The rewritten plan, part 2: user journey

A user goes from a sentence in chat to a daily automated task in eight steps, and the AI does the structuring at every step.

1. **Install and choose where it runs.** The user installs the extension and picks the cloud browser (recommended) or their own computer. For the cloud, they log in to each site once through a live view and handle 2FA there. For local mode, a short wizard creates the dedicated Chrome profile and offers keep-awake.
2. **Describe the job in chat.** Example: "Every month, download the statement from the supplier portal and email it to me." The agent asks which sites, how to choose the month, and where to send the file.
3. **Set the trigger.** A schedule, a forward-to-trigger address, a webhook, or "watch this tab". The agent proposes a rule in plain words and the user confirms it.
4. **Teach once.** The user presses Record and does the task on a real item while saying what they are doing, then marks the values that come from the source.
5. **Review the AI's draft.** The AI builds the workflow, replays it against the recording by itself, and shows a short "what I understood" card: checks that pass, and at most three open questions.
6. **Test in draft mode.** The workflow runs read-only on recent real items, or stops before the final save. The user rates each run.
7. **Go live with approval.** Each run pauses before the final action. Corrections become saved test cases. After enough clean runs the user promotes the workflow.
8. **Daily use.** The trigger fires, the workflow runs, and the web app shows results, failures and time saved. A "needs you" queue collects approvals and questions, and the user chats with the agent to improve a workflow or add a new one.

## The rewritten plan, part 4: Chrome extension

The extension is the only part that touches customers' websites, and it runs workflows by interpreting JSON with code we ship inside it. The same build also runs in the cloud browser.

**Design rules**

- **Workflows are data.** Chrome's Manifest V3 rules do not allow remotely hosted code, so the server sends JSON and the bundled interpreter runs it. There is no custom JavaScript step in version 1.
- **One dedicated profile and window in local mode.** Automation tabs open in one window of the dedicated profile, and the user's own profile is never touched. Recommend turning off Chrome sync for it.
- **No debugger in the main extension.** Trusted input comes from an optional companion extension (see the DevTools section).
- **Minimal permissions.** Required: `storage`, `alarms`, `sidePanel`, `scripting`, `downloads`, `power`. Site access is requested per site as an optional host permission. Check the install warnings of the final list with Chrome's [Extension Update Testing Tool](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings.md.txt) before the first submission.
- **The run loop lives in a runner page.** An extension page open in the automation window hosts the loop. The service worker only handles alarms, wake-ups and messages. Run state is saved after every step, so an interrupted run can be resumed.
- **Push first, poll second.** Run requests arrive over a WebSocket. Since Chrome 116 WebSocket messages keep the service worker alive, with a keepalive about every 20 seconds, so set `minimum_chrome_version` to 116 ([Chrome guide](https://developer.chrome.com/docs/extensions/mv3/tut_websockets)). Fall back to alarm polling; alarms can fire every 30 seconds since Chrome 120 ([lifecycle notes](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)).
- **Keep the computer awake during runs.** Call `chrome.power.requestKeepAwake("system")` while a run is active or due soon. The [power API](https://developer.chrome.com/docs/extensions/reference/api/power.md.txt) keeps the system awake while the screen may turn off, but it cannot wake a sleeping computer.
- **Window state.** Chrome slows hidden and minimized tabs, so keep the automation window open and test it on a second monitor and when covered.
- **Frames and shadow DOM.** Content scripts run in all frames and walk open shadow roots. Closed shadow roots need an extension-only API; confirm it in the spike.
- **Files.** `upload` downloads the file from our backend and attaches it to the page's file field. This works on most sites but not all, so prototype it first. `download` waits for the browser download and stores it as a run file.
- **Computer asleep or Chrome closed.** The extension reports its status. The backend marks missed runs, notifies the user and, if enabled, reruns them in the cloud browser.

**Components**

| Component | Job |
| --- | --- |
| Service worker | Starts runs, talks to the backend, wakes the runner, sets alarms. Chrome can stop it at any time. |
| Runner page | Hosts the run loop and interpreter state; saves state after every step. |
| Content scripts | Run inside the page: record actions, find elements, click, type, read values, watch for changes. |
| Interpreter | Reads the workflow JSON, runs steps in order, checks each step's expected result, writes a step log. |
| Recorder | Captures each action with locators, nearby text, URL, accessibility structure, a screenshot and timing. Masks password and payment fields. |
| Trigger watcher | Runs simple tab triggers (see the triggers section). |
| Side panel | Chat with the agent, record controls, run status, approvals and take-over. |
| Companion extension (optional) | Sends trusted input through the debugger for sites that need it. Separate Web Store listing. |

## The rewritten plan, part 5: triggers and outputs

Triggers start a workflow with its input, and outputs hand the result to the user. Version 1 prefers triggers that need no accounts and no Google scopes.

| Event the user cares about | Simple trigger (no accounts) | Advanced trigger (through our server) |
| --- | --- | --- |
| New email matching a rule | Watch the Gmail inbox or label tab and spot new matching rows | **Forward-to-trigger:** a mail rule forwards matching mail to a unique address of ours. It works with any provider and needs no Google scope. The Gmail API is a last resort because of its [security assessment](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification). |
| New file in a folder | Watch the Drive or Dropbox folder page | Drive change notifications or Dropbox webhooks (check each scope's class first), or drag the file into the web app |
| New row in a spreadsheet | Weak: web grids are largely drawn on a canvas | Google Sheets or Microsoft Graph API |
| New item or changed value on a page | Watch the table, list or page section and compare with what was seen | Webhook, if the service offers one |
| Time of day | Extension alarm | Server schedule, run in the cloud browser or queued for the extension |
| On demand | Button in the side panel or a chat command | Same, plus a button in the web app |

An incoming webhook URL also lets Zapier, Make, n8n or any script start a workflow.

**How a simple trigger works**

1. The user opens the tab and says "watch this". The extension records the kind of page and which part is the list.
2. The agent turns the user's plain words into a rule (sender, subject words, has attachment) and the user confirms it.
3. On a short interval the extension re-reads the list, gives each item an ID or fingerprint, and compares it with items already seen.
4. The first scan is a baseline. Existing items are not processed unless the user asks, and the agent asks that question.
5. A new matching item becomes a run request with the item's data as input. Seen-item IDs are saved so a restart cannot trigger the same item twice.
6. A health check alerts the user when the list can no longer be found because the page changed, and the agent proposes a repair.

**How an advanced trigger works.** The user copies the forward address or connects the service in the web app, with the agent walking them through it. The server receives or polls events, filters them with the same rule format, optionally reads attachments into fields, and sends "run workflow X with this data" to the extension or the cloud browser. If the extension is offline, the server keeps the run queued, tells the user, and can reroute it to the cloud browser.

**Outputs.** An `output` step sends the result to one of four places: a saved file in the run record that the user can download from the web app, an email with an attachment, a row in a CSV or sheet, or a webhook call. Failures and approval requests notify the user by email and in the app.

## The rewritten plan, part 6: workflow JSON

A workflow is a versioned JSON document with a trigger, typed inputs, ordered steps and an expected result for every step. The extension validates it against a JSON Schema before running it, and the backend validates it before saving it. New step types are marked **new**.

| Step type | What it does |
| --- | --- |
| `navigate` | Opens a URL in the automation window |
| `click`, `type`, `select`, `check` | Interact with a field or button found by a ranked list of locators |
| `upload` | Attaches a file from the run's inputs to a file field |
| `download` (**new**) | Waits for a browser download and saves it as a run file |
| `wait_for` | Waits for text, an element or a page change, with a timeout |
| `extract` | Reads a value from the page into a variable |
| `transform` (**new**) | Pure functions on variables: format a date, parse a number with its locale, regex, look up a value in a user-kept table |
| `assert` | Checks something on screen or against an input |
| `branch`, `loop` | Conditions and repetition over variables, such as invoice lines or table rows |
| `decide` | Asks a small model a question with a fixed set of allowed answers |
| `ask_human` | Pauses the run and asks the user in the side panel |
| `take_over` (**new**) | Pauses so the user can finish by hand, then resumes at a named step |
| `call_server` | Calls a backend function, such as reading an invoice |
| `call_workflow` (**new**) | Runs another workflow as a sub-routine |
| `save_page` (**new**) | Saves the current page as HTML, PDF or screenshot |
| `output` (**new**) | Sends a result to a file, email, sheet row or webhook |
| `agent_step` (**new**, later, off by default) | A bounded AI action for read-only navigation: limited to approved domains, output restricted to a schema, always logged |

Every element locator is an ordered list: role and accessible name first, then label text, stable attributes, nearby text, CSS path and position last. The interpreter tries them in order and logs which one matched, so a drifting page shows up as a warning before it becomes a failure.

**Example (shortened): monthly statement download**

```json
{
  "id": "wf_portal_statement",
  "version": 3,
  "schema": "1.0",
  "name": "Download monthly statement from supplier portal",
  "trigger": { "type": "schedule", "cron": "0 8 1 * *", "timezone": "Europe/Berlin" },
  "runOn": { "where": "cloud", "fallback": "local" },
  "permissions": { "domains": ["portal.supplier.example"], "dangerous": [] },
  "inputs": { "month": "date:previous_month" },
  "idempotencyKey": "statement:{{month}}",
  "steps": [
    { "id": "s1", "type": "navigate", "url": "https://portal.supplier.example/statements" },
    { "id": "s2", "type": "assert", "check": { "textVisible": "Statements" }, "onFail": "pause_for_login" },
    { "id": "s3", "type": "transform", "set": "monthLabel", "fn": "format_date", "args": { "value": "{{month}}", "pattern": "MM.YYYY" } },
    { "id": "s4", "type": "select", "target": { "locators": ["label=Month"] }, "value": "{{monthLabel}}" },
    { "id": "s5", "type": "click", "target": { "locators": ["role=button[name=Search]"] } },
    { "id": "s6", "type": "wait_for", "text": "Results", "timeoutMs": 15000 },
    { "id": "s7", "type": "download", "target": { "locators": ["role=link[name=Download PDF]"] }, "saveAs": "statement-{{month}}.pdf", "expect": { "type": "pdf" } },
    { "id": "s8", "type": "output", "kind": "email", "to": "owner", "attach": "s7" }
  ],
  "onFailure": { "retry": 1, "then": "stop_and_notify" }
}
```

**What the example shows**

- `permissions` lists the domains this workflow may visit and the dangerous action classes it may perform. A change that adds a domain needs approval in the extension.
- `runOn` picks the cloud browser with a local fallback.
- A missing login pauses the run instead of typing a password.
- `transform` handles the portal's date format, and `idempotencyKey` stops the same month from being fetched twice.

**Rules for the format**

- No secrets, passwords or tokens inside a workflow. Logins live only in the browser profile.
- Every version is saved, diffed and given a plain-language summary written by the AI, so a user can see what changed and roll back.
- New step types are added by us in extension releases. Older workflows keep working because each declares its schema version.
- AI output is limited to this schema, so a document or web page cannot add steps.

## The rewritten plan, part 7: teaching loop

The AI builds the workflow from one demonstration plus supervised runs, and it is "ready" only when a fixed set of checks passes, not when the AI feels confident.

Each recording stores the user's actions, element locators, nearby text, the page's accessibility structure, the URL, a masked screenshot per step and the user's narration. The AI reads the structure first and looks at screenshots only when the structure is ambiguous.

1. **Record once on a real item.** The user says what they are doing ("I choose last month") and highlights values that come from the source, for example "this is the supplier name".
2. **The AI drafts and tests.** It separates constants from changing values (these become inputs), builds the JSON, then replays the draft against the recording in a sandbox: the cloud browser, or the user's profile in read-only mode. It repairs and retries until the recorded result is reproduced.
3. **The AI asks only blocking questions**, at most three at a time. Examples: "Last time you chose a VAT rate of 22%, this time 0%. What decides it?" and "The supplier was missing here, so you created it first. Should the workflow always do that, or stop and ask you?"
4. **Variety arrives through use.** For tasks with real branches, the AI asks for another example on purpose, such as an invoice with two lines or another currency. Otherwise it learns from supervised runs, where each correction becomes a new recording and a saved test case.
5. **Take-over teaches too.** When a run pauses and the user finishes by hand, the recorder captures what they did and the AI proposes a patch as a new draft version.
6. **The ready check.** The AI reports which criteria pass and which do not, and offers go-live only when all pass.

**Readiness criteria**

| Criterion | Meaning |
| --- | --- |
| Inputs named | Every changing value has a name, a type and a source on the page or document |
| Steps confirmed | Every step comes from the recording, and the user confirmed it or it replayed correctly on at least two other real items in draft mode |
| Results defined | Every step has an expected result the interpreter can check |
| Branches answered | Every difference between runs has a rule from the user, or a "stop and ask" fallback |
| Replay passes | The draft replays each recorded case in draft mode and reaches the same result |
| Dangerous steps marked | Every pay, send, delete or submit step is tagged and needs approval (new) |

The original default of three recordings per step is replaced by one recording plus two successful replays. Tune that number with real usage data. During teaching, text goes to the model with sensitive values replaced by placeholders (see the security section).

## The rewritten plan, part 8: testing, autonomy and reliable execution

A workflow earns autonomy in stages, and both the user's ratings and automatic checks decide when it moves up or back down. A workflow that stops and asks is acceptable; one that saves wrong or duplicate data is not, so every design choice favors stopping.

| Level | What happens | Moves up when (starting thresholds) |
| --- | --- | --- |
| 0. Draft | Runs on test items or recent real items read-only, or stops before the final save | Replay passes and the user rates the test runs good |
| 1. Supervised | Runs on real items and pauses for the user's approval before the final action | 20 runs in a row approved without edits |
| 2. Automatic with review | Runs fully; the user gets a daily summary and can flag or undo a run | 30 days with no flagged runs |
| 3. Automatic | Only exceptions and failures notify the user | Not applicable |

A workflow drops back one level automatically when its failure rate or flag rate crosses a limit, after a new version is saved, or when a new domain or dangerous step is added. Dangerous steps stay supervised until the user promotes each one. The thresholds are starting guesses and need tuning with real data.

**How rating works**

- After each test run the user sees a step-by-step replay with screenshots and rates it good, needs a fix or wrong, with an optional one-line note.
- Automatic signals sit beside the rating: assertions passed, duration, how many fallback locators were used, and what the user edited during approval.
- Every failed or corrected item is saved as a test case. A new version must pass all saved cases before it replaces the old one.
- Ratings and notes go back to the agent as examples, so a "wrong" rating produces a proposed fix, not just a score.

**How problems are handled**

| Problem | Handling |
| --- | --- |
| Same item processed twice | Each run has an idempotency key checked by the backend before it starts. Workflows can add a "find existing record" step before creating one. Triggers keep a seen-items list. |
| A step did not do what was expected | Every step has an expected result. On a mismatch the run stops and reports the step. |
| Retry after a final save | Retries are allowed only on steps marked safe. After a save or submit, the extension reads back the result before doing anything again. |
| Service worker stopped or Chrome restarted | Run state is saved after every step. An interrupted run is marked, its state is checked, and only then does it resume or stop. |
| Page changed and an element is not found | Try the next locators, then match by nearby text and position. If both fail, stop the run, send a masked page snapshot, and let a large model propose a fix. Read-only steps may heal live and are logged. A fix to a write step becomes a new draft version with a diff that must pass the saved test cases and be approved by the user. Nothing is rewritten silently. |
| Low confidence or unknown value | The run pauses with `ask_human`. The question shows in the side panel and in the "needs you" queue in the web app. |
| Login expired | The workflow detects the login page, pauses and notifies the user, who logs in again in their profile or through the live view. It never types passwords. |
| Captcha | The run pauses and asks the user. We do not try to solve it. |
| Computer asleep or Chrome closed | The backend marks the missed run, notifies the user, and can reroute it to the cloud browser. |
| Site changes quietly | A daily read-only canary run walks the workflow up to its first write step and checks the assertions, so an alert arrives before a real run fails. |

**Site packs.** For popular sites we keep a versioned pack of known-good locators, page checks and template workflows. When a repair works for one customer, the fix contains no customer data, is tested on the canary, and is offered to everyone running that pack. Packs make onboarding faster and spread the maintenance cost.

## The rewritten plan, part 9: backend and web app

The backend does everything that should not run in the browser: AI authoring, storage, scheduling, server triggers, the cloud browser and analytics. The web app is where users manage and understand their workflows, while recording and running stay in the extension or the cloud browser.

**Main data objects:** workspace, user, extension device, workflow, workflow version, recording, trigger, run, step log, test case, rating, connection, site pack and usage record.

| Service | Job |
| --- | --- |
| Accounts and devices | Sign-in, workspaces, and pairing of each extension installation to a workspace |
| Agent service | Chat, analysis of recordings, questions to the user, workflow generation and repair with a large model, the self-test loop, and JSON validation |
| Workflow store | Versions and diffs, saved test cases, ratings, run history and site packs |
| Run coordinator | Run queue, delivery of run requests, status tracking, idempotency keys, missed-run detection and rerouting |
| Trigger service | Inbound forward addresses, webhooks, schedules, and connectors for file and spreadsheet APIs with encrypted OAuth tokens; event filtering with the same rule format |
| Cloud browser service | Hosted Chrome with the same extension, an encrypted profile per customer, a live view for logins and take-over, and idle and time limits |
| Document service | File storage, OCR and field extraction from invoices, small-model decisions |
| Analytics and billing | Success rate, time saved, failure reasons, AI cost and cloud minutes per workflow, plan limits and caps |
| Notifications | Email and in-app alerts for failures, approvals and missed runs |

The extension talks to the backend through a small set of calls: pair the device, fetch assigned workflows, receive run requests (WebSocket, falling back to polling), upload recordings, and upload run results with step logs. TypeScript is the suggested language for the extension, the web app and the shared schema types, so the workflow JSON Schema is defined once. The backend language, the database (a relational database such as PostgreSQL fits the data above) and the queue are for the team to decide.

| Screen | What the user does there |
| --- | --- |
| Needs you | Approves paused runs, answers the agent's questions and handles exceptions |
| Workflows | Sees every workflow with its status, autonomy level, success rate, last run and time saved |
| Workflow detail | Reads a plain-language summary, compares versions, edits the trigger, sees saved test cases, changes the autonomy level |
| Run detail | Watches a step-by-step replay with masked screenshots, sees inputs and outputs, rates the run or flags it |
| Chat | Creates a new workflow or fixes an existing one; opened from a failed run, the agent already has that context |
| Templates | Starts from a site pack or template workflow for a popular portal |
| Connections | Copies the forward address, sets up webhooks, connects file and spreadsheet services |
| Analytics | Sees runs, success rate, time saved, failure reasons, AI cost and cloud minutes, per workflow and overall |
| Settings | Manages members, devices (whether each extension is online), cloud browser logins, notifications and data retention |

The web app does not control the browser directly. It sends commands such as "start recording" through the backend, and the extension or cloud browser picks them up.
