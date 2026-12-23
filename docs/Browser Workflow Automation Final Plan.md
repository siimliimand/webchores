# Browser Workflow Automation: Critical Review and Final Plan

Nov 25, 2026 · @Siim Liimand

This document replaces the Nov 6 "Product and Technical Plan" (PDF) and the unfinished "Critical Review and Improved Plan" draft. Part 1 reviews both. Part 2 is the complete plan.

Revised Dec 9, 2026 after a review of the plan against what was built: the order of work (decision-log 008), the team assumption (009), hosting (010), and run-correctness rules in 2.7 to 2.9, 2.14 and 2.15 (the `harden-run-correctness` change), and the four AI routes and free-plan model in 2.13 and 2.15 (011).

## Summary

Build it, but smaller and in a different order than either earlier version proposed.

Version 1 is a Chrome extension that learns a read-only browser job from one recording (download a report, save a statement, watch a page) and repeats it on a schedule in the user's own Chrome, with no AI call on a normal run. It is sold to one customer group, chosen by a four-week demand test that runs before the heavy build. Writing data into other systems and email triggers come later, each behind a gate. Runs happen only while the user's computer and Chrome are on: a switched-off computer pauses the work, and there is no cloud browser (decision-log 006).

The main changes from the unfinished draft:

1. **The cloud browser is dropped.** The draft had it "early and recommended". It would hold customers' login cookies on our servers, it is the most expensive part to build and secure, and it does not remove the need to sign in. Read-only jobs rarely need an exact run time, so a late run when the computer wakes up covers the gap at no cost. A switched-off computer pauses the work; it is not a failure (decision-log 006).
2. **Signing in becomes a designed step, not an error case.** A portal visited once a month has usually signed the user out. Neither earlier version planned for this.
3. **Chrome Web Store policy is treated as a top risk.** The store's own rejection guide lists "building an interpreter to run complex commands fetched from a remote source, even if those commands are fetched as data". Both earlier versions assumed the JSON interpreter design was automatically allowed.
4. **The extension runs in the user's normal Chrome profile, in its own window.** The user keeps working in their own tabs while runs happen. A dedicated profile is supported but not the default: it means installing the extension again and signing in to every site again, and an extension cannot create a profile for the user.
5. **The `download` step is redesigned.** An extension cannot read a file from the Downloads folder, so "wait for the download and store it" does not work as written.
6. **Tab-watching triggers are replaced by scheduled checks.** A tab left open in the background is slowed down and can be unloaded by Chrome.
7. **The demand test gets gates that can actually be met and that involve money.** The draft's gate asked for 30 agreeing interviewees out of 15 to 20 interviews.
8. **The missing sections are written:** architecture, logins, AI cost, security, pricing, roadmap with stop rules, risks.

No plan can promise success. What this one does is make each stage cheap to stop: five things must be true (people want it, one group wants it most, target sites can be automated, the Web Store accepts it, pilot users keep paying), and each is tested before the money that depends on it is spent.

---

# Part 1: Critical review

## 1.1 The original plan (Nov 6)

The safety design is the strongest part and stays: AI at setup and a fixed interpreter at run time, an expected result for every step, stopping instead of guessing, idempotency keys, versions with diffs, saved test cases, no stored passwords, and feasibility spikes first.

The problems, including four that the unfinished draft did not catch:

| # | Problem | Why it matters | Found in |
| --- | --- | --- | --- |
| 1 | "Workflows are data, so Manifest V3 allows them" is not safe to assume | The Web Store rejection guide names remote-command interpreters as a violation, and its policy says external resources "must not contain any logic". Comparable products are in the store, so approval is likely possible, but it is a reviewer's decision and the whole product depends on it. | This review |
| 2 | Dedicated Chrome profile | Extensions are installed per profile and an extension cannot create one. The user must create the profile, install again, sign in to every site again and keep that profile open. Most people will not finish. | This review |
| 3 | Tab-watching triggers | A background tab's timers drop to once a second, then once a minute after five minutes, and Memory Saver can unload the tab. A trigger that depends on a tab staying alive will miss items silently. | This review |
| 4 | Autonomy thresholds ignore how often a job runs | "20 approved runs in a row" is 20 months for a monthly job. "30 days with no flags" is one run. | This review |
| 5 | Wrong first use case | Accounting programs usually have an API or import, which contradicts the plan's own assumption. E-invoicing is also growing: in Estonia buyers can demand e-invoices since July 2025 and a general B2B mandate is planned for 2027. | Draft |
| 6 | "The computer must be on" with no fallback | Runs are missed with no recovery path. | Draft |
| 7 | Three recordings per step | Too much work for someone who does the task five times a month. | Draft |
| 8 | Gmail API trigger | Restricted Gmail scopes used through a server need a yearly third-party security assessment. | Draft |
| 9 | Missing step types | No download, no data transforms, no outputs. | Draft |
| 10 | Run state in a service worker | Chrome stops an idle service worker after 30 seconds. | Draft |
| 11 | `debugger` fallback in the main extension | See 1.2. | Draft |
| 12 | No customer, price, channel or support cost | Keeping workflows alive as sites change is a permanent cost that nobody had priced. | Draft |

## 1.2 The unfinished improvements

The draft's diagnosis is mostly right. Its cure adds too much: fourteen improvements, a cloud browser, site packs, daily canary runs, a companion extension and several integrations are more than version 1 can carry. It also stops after part 9 and skips part 3, so architecture, AI cost, security, pricing, roadmap and risks were never written.

| Draft proposal | Verdict | What this plan does |
| --- | --- | --- |
| Lead with read-only jobs | Keep | Read-only jobs are all of version 1. |
| Add a cloud browser early, recommend it by default | Change | Postponed to an optional add-on (see below). |
| One recording instead of three | Keep | Typed notes replace spoken narration, which would need a microphone permission and speech-to-text. |
| AI tests its own draft | Keep, narrowed | Safe only for read-only steps. The draft's "user's profile in read-only mode" does not exist: a replay on a real site does real things. |
| Take over and continue | Keep | Merged with the sign-in step. |
| New step types | Keep some | `download`, `transform`, `output`, `save_page` stay. `download` is redesigned. `call_workflow` and `agent_step` are out of version 1. |
| Forward-to-trigger email address | Keep, later | Phase 5. Gmail sends a verification link to a new forwarding address, so the service must receive it and show it to the user. Senders must be checked, because anyone who learns the address could start a run. |
| Keep `debugger` out of the main extension | Keep | The draft said `debugger` "probably" cannot be optional. Chrome's documentation confirms it cannot. The decision is made once, at the spike gate (section 2.6). |
| Run loop in a runner tab | Change | A runner tab in the automation window is a background tab whenever the workflow's own tab is active, so its timers are throttled. The loop becomes a resumable state machine driven by events. |
| Site packs, shared repairs, daily canary runs | Postpone | Workflows written by us and pushed to every user look most like the "remote logic" the store forbids. Canary runs need accounts on customers' portals that we do not have. A lighter sign-in check replaces them. |
| Replace values with placeholders before text reaches a model | Keep | |
| Classify dangerous actions | Keep, stricter | A step is treated as a write unless shown to be read-only. Version 1 runs no write steps at all. |
| Price what costs money | Keep | Price points and a support-cost limit added (section 2.15). |
| Webhooks, Zapier, Make, n8n | Postpone | Phase 5 or later. |
| Separate extension from Web Page Downloader, landing page first, no install incentives | Keep | Checked against the store's policies. |
| Four-week demand test | Keep, fixed | See below. |

**Why the cloud browser is postponed.** The draft made it the recommended default. Five reasons against:

- **It breaks the trust promise.** A hosted profile stores the customer's session cookies, and a cookie for a supplier portal or a bank is as good as a password. "We never hold your logins" is one of the few things that separates this product from its competitors.
- **It does not remove sign-in.** Google's own remote browser pauses and asks the user to take over at a sign-in page. A data-centre address also triggers more bot checks and "new device" challenges than the user's own computer.
- **It is the most expensive part.** Per-customer isolation, encrypted profiles and a live view are a security-critical system of their own.
- **The new use case needs it less.** Once the job is "fetch last month's statement", running at 09:30 when the laptop opens instead of 08:00 is fine. A late run costs nothing to build compared with a hosted browser.
- **Chrome made it harder.** Since Chrome 137, branded Chrome ignores `--load-extension`, so a hosted setup must use Chromium or Chrome for Testing.

It is not on the roadmap (decision-log 006). Interviews and cancellation surveys ask whether people would pay for runs while their computer is off. Only a strong yes reopens it, as a separate product decision.

**Other gaps in the draft.**

- **Signing in is the normal path for infrequent jobs.** A monthly job will almost always find the user signed out. Chrome also hides an autofilled password from page scripts until the user interacts with the page, so an extension cannot quietly press "Sign in" with a saved password. Axiom solves this by storing customers' logins and 2FA secrets. This plan chooses not to, and designs the sign-in step openly instead (section 2.7).
- **The `download` step cannot work as described.** `chrome.downloads` reports a file's path, size and type, not its contents. Emailing the file needs a different way to get the bytes (section 2.6).
- **`downloads` is not a warning-free permission.** It shows "Manage your downloads" at install. It should be optional and requested when the first download step is created.
- **The demand-test gate cannot be met.** It asks for 30 interviewees who agree to a paid pilot, from 15 to 20 interviews. It asks for 300 signups, while the draft's own forecast gives 640 to 3,200 clicks in four weeks, so it needs 9% to 47% of clicks to sign up.
- **The distribution forecast is optimistic in two ways.** It applies the same click rate to the same 80,000 weekly users for 52 weeks, although people who would click a footer link mostly do so in the first weeks. And the "$12,000 to $60,000 a year" is the run rate at the end of the year. If customers arrive evenly, money collected in year one is about half of that, before churn.
- **The competitor table leans on comparison blogs.** The vendors' own pages show stronger competitors than the table says (section 1.3).

## 1.3 Competitors, re-checked on vendors' own pages

"Record once, then schedule it" is now free or bundled, and replay without AI exists too. What remains open is narrow.

| Product | What it does today | Price signal | What is left for us |
| --- | --- | --- | --- |
| [Claude in Chrome](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome) | Records a workflow and saves it as a shortcut that can be scheduled daily to yearly. Per Anthropic's [tutorial](https://claude.com/resources/tutorials/simplify-your-browsing-experience-with-claude-for-chrome), the shortcut is a generated prompt plus a start URL, so every run is an AI session. | Paid Claude plans | No fixed replay and no per-step checks. Third-party guides say it needs Chrome open and the computer awake, and that it uses the `debugger` permission; neither was checked on Anthropic's pages. |
| [Gemini tasks](https://support.google.com/gemini/answer/17094507?hl=en) | Scheduled tasks in local Chrome or a remote browser, with take-over. The remote browser saves cookies and pauses for sign-in. | Free in six countries, Google AI Pro or Ultra elsewhere | Not offered in the EEA, Switzerland, the UK or Nigeria, and not for work or school accounts. Both gaps can close at any time. |
| [rtrvr.ai](https://rtrvr.ai/docs/recordings) | Closest to this idea. One recording becomes a "subroutine" of page actions and the page's own network calls that replays with no model call. Extension plus cloud. | Free plan includes one schedule, daily or slower; free runs show sponsored cards | Aimed at builders (API, MCP, custom JavaScript). No approval or verification design for non-technical users. |
| [Axiom.ai](https://axiom.ai/pricing) | No-code bots, now also "describe it and the agent builds and tests the bot". Desktop and cloud. Stores site logins and 2FA secrets so bots sign in alone. | $15, $50, $150, $250 a month, each with a monthly runtime cap (5 hours on the lowest) | Runtime is metered and credentials are stored with the vendor. The draft's claim that it "does not repair itself" was not verified. |
| Ui.Vision, Skyvern, Browser Use, Browserbase | Free recorder; developer-facing agents and hosted browsers | Not re-checked | Unchanged from the draft: they set the price floor or sell to engineers. |

What this leaves: sign-ins that never leave the customer's computer, no AI per run and therefore no metering of local runs, checked results, availability in Europe, and plain language for one specific group of users. None of these is a technical moat. Picking a customer group that the general assistants serve badly matters more than any feature, which is why the demand test has a gate for it.

---

# Part 2: The plan

## 2.1 Product and positioning

A person shows the product a browser job once. It then does that job the same way every time, on their own computer, and stops to ask when something looks different.

Three kinds of workflow, in this order:

1. **Fetch** (version 1). Download recurring reports, statements and invoices from websites that have no API, and file or email them.
2. **Watch** (version 1). Check a page, list or table on a schedule, and save a copy or send an alert when it changes.
3. **Move** (phase 5). Copy records into another web app, with approval before anything is saved. The original invoice-to-accounting job belongs here.

**Customer.** Not decided yet, on purpose. The demand test picks one group. Two starting guesses:

- People who collect documents from many portals every month: bookkeepers, office managers, small-business owners. Services such as GetMyInvoices already sell portal fetching for a fixed list of sites, which suggests people pay for this; check them during the test (not verified for this review).
- Web Page Downloader users who save the same pages again and again.

**Promises the product makes, and must be able to keep:**

- Your passwords and sign-in cookies stay in your own browser.
- A normal run uses no AI, so it behaves the same every time and local runs are not metered.
- Every step is checked. If a check fails the run stops and tells you.
- Version 1 cannot save, send, pay or delete anything on a website.

## 2.2 Scope of version 1

| Area | In version 1 | Later, behind a gate | Not planned |
| --- | --- | --- | --- |
| Jobs | Fetch and Watch (read-only) | Move, with approval (phase 5) | Payments and bank transfers |
| Where it runs | Chrome extension in the user's normal profile (a dedicated profile also works), in its own window, while the computer and Chrome are on | Edge | Cloud browser; mobile, Firefox, Safari |
| Teaching | One recording, typed notes, up to three questions, AI self-test | Learning from corrections in supervised runs (with Move) | Hand-built flowcharts |
| Triggers | Schedule with late runs, on demand, scheduled page check | Forwarded email, incoming webhook (phase 5) | Gmail API; watching an open tab |
| AI at run time | None | Small model for narrow decisions; document reading (phase 5) | Free-form AI browsing |
| Logins | The user signs in by hand when asked | Password-manager hand-off, if a safe one exists | Storing passwords, cookies or 2FA secrets on our servers |
| Outputs | File in a named Downloads subfolder, saved page copy, email notice | Email with the file attached, sheet row, webhook | Custom JavaScript step |
| Web app | Account, billing, workflow list, run history | Analytics, members, templates | Marketplace of shared workflows |

**Assumptions to confirm.** Each one has a test in the roadmap.

- Enough people have a recurring read-only chore on a site with no API, and one group has it more than others.
- The sites they name can be driven by ordinary page events from an extension.
- They will accept signing in when asked, as long as everything after that is automatic.
- They will pay a monthly price for it.

## 2.3 Demand test and distribution

The Web Page Downloader footer link is a good way to find the first hundred interested people. It is not a business on its own.

**A sanity check on the footer link.** With the draft's own rates (20% of clicks install, 10% of installs build a working workflow, 20% of those pay), one paying customer takes 250 clicks. One hundred paying customers take 25,000 clicks, which is 31% of today's 80,000 weekly users. So either the rates must be much better than assumed, or other channels must carry most of the growth. Measure unique people who click, not weekly clicks, and watch how fast the rate falls after the first week.

**Four-week test, before any heavy build.**

- A link in Web Page Downloader to a landing page that says clearly what the new extension will do, with a waitlist and one question: "What do you repeat in your browser every week or month?"
- Fifteen to twenty short interviews with people who name a task. Ask them to share their screen and do it. Ask whether a run that waits until they are back at the computer is fine, or whether they would pay more for runs while they are away.
- A paid pre-order or refundable deposit for a pilot place, at two price points shown to different visitors.

**Gates.** These numbers are proposals. Fix them before the test starts and do not move them afterwards.

| Gate | Passes when | If it fails |
| --- | --- | --- |
| A. Interest | At least 100 people describe a concrete recurring task | Stop, or repeat once with a different audience |
| B. Concentration | One kind of job or one kind of customer makes up at least 30% of the answers | Stop. A general tool competes head-on with free assistants. |
| C. Money | At least 10 people pay the deposit | Stop before the build |
| D. Fit | At least 8 interviewees do the task monthly or more often, on a site with no API, and would let us watch | Narrow the job list and repeat the interviews |

**Rules for using the Web Page Downloader audience.** Checked against the Chrome Web Store policies.

1. Keep the new product a separate extension. Chrome disables an extension until the user accepts any new permission that shows a warning, so adding automation permissions to Web Page Downloader could switch it off for existing users.
2. Send the link to a landing page that states an extension will be installed. The store's policy on deceptive installation forbids unclear calls to action and bundling other extensions into an install flow.
3. Offer no reward for installing. The store's spam FAQ forbids incentives.
4. Keep the link a side feature. The same FAQ allows directing users to your app only as an auxiliary feature.
5. Update the privacy policy before any data moves between the two products, and keep usage counters on the device.
6. Prefer a prompt in context ("You saved this site five times this month. Automate it?") over a static footer link.

**Channels beyond the link**, chosen after gate B names the customer group:

- Search pages for specific chores, such as "download monthly statements automatically".
- Partnerships with bookkeeping firms, if that group wins the test.
- Short screen recordings of real workflows.
- Listings in Zapier, Make and n8n once webhooks exist (phase 5 or later).

## 2.4 User journey

From install to a scheduled job in seven steps, all inside the extension's side panel.

1. **Install and allow one site.** The user opens the portal, opens the side panel and clicks "Allow on this site". Access is granted per site.
2. **Describe the job.** Example: "Every month, download last month's statement from this portal." The agent asks what it needs: which month, where the file should go, how late the job may run.
3. **Record once.** The user presses Record and does the job on a real item, adding a typed note where a choice is not obvious ("I always pick last month").
4. **Review the draft.** The AI builds the workflow, replays it by itself, and shows a card in plain words: the steps, the checks that passed, and at most three open questions. It always asks what should happen when there is nothing to download and when there are several results.
5. **Approve.** The extension shows the workflow's steps and sites, built from the workflow itself, and the user approves it on the device.
6. **Trial runs.** The workflow runs on two other real items, for example the two months before, while the user watches and rates each run.
7. **Scheduled use.** The job runs on its schedule, or late if the computer was off. A switched-off computer pauses the work, and on return the side panel shows what ran late and what was missed. When a site needs a sign-in the user gets one clear request. Results, failures and questions appear in the side panel and by email.

## 2.5 Architecture

The extension does all the work on websites and owns the workflows. The backend writes drafts, keeps backups and notices when a run did not happen.

```
Customer computer (user's own Chrome)                 Backend (EU-hosted)
+----------------------------------------+           +-------------------------------+
| Extension                              |           | Accounts, devices, billing    |
|   Side panel: chat, record, approvals  |   HTTPS   | Agent service: drafts,        |
|   Recorder (content scripts)           | <-------> |   questions, repairs          |
|   Interpreter (resumable, no AI)       |           | Workflow backup and versions  |
|   Scheduler (alarms, late runs)        |           | Run results, missed-run check |
|   Workflow store (source of truth)     |           | Email notifications           |
+-------------------+--------------------+           +---------------+---------------+
                    | clicks, reads, downloads                       |
            Business websites                          LLM vendor (setup and repair only)
```

| Direction | What moves | When |
| --- | --- | --- |
| Extension to backend | Masked recording: page structure and actions, with values replaced by placeholders | Teaching and repair |
| Extension to backend | Run result: status, step timings, which locator matched. No page content by default. | After every run |
| Extension to backend | A downloaded file | Only when the user chose email delivery for that workflow |
| Backend to extension | Draft workflow versions and questions | Teaching and repair. Nothing runs until approved on the device. |

Three consequences of this design:

- **Schedules run locally.** The extension sets its own alarms, so version 1 needs no push channel. The backend knows each schedule and emails the user when an expected result does not arrive.
- **The device is the source of truth.** The server copy is a backup. This matters for the Web Store (section 2.6) and for a stolen account (section 2.14).
- **A server outage does not stop runs.** Only teaching, repair and email depend on the backend.

## 2.6 Chrome extension

**Design rules**

- **Workflows are the user's documents.** Each one starts from the user's own recording and is stored in the extension. A new version, whoever drafted it, runs only after the user approves it on the device. We never push a workflow of our own to users. Templates, when they come, are copied in by the user and approved like any other version.
- **A small, fixed set of step types.** No script step, no expression language beyond comparing named values, and `transform` only calls functions bundled in the extension.
- **Normal profile, own window.** Runs open in a separate window that is not brought to the front. The interpreter acts only in tabs it opened and never touches the user's tabs, and it uses page events, not the real mouse and keyboard, so the user can keep working at the same time. The extension does not depend on which profile it runs in. Onboarding offers a dedicated profile to people who share a computer or work by hand in the same portal while jobs run, and names its costs: install again, sign in to every site again, keep a window of that profile open, and on single-session sites (many banks) the automation's sign-in can end the user's own session.
- **One run at a time per device.** Other runs queue.
- **Resumable state machine.** The run is a saved state plus "next step". Each step is started by an event (a message from the page, an alarm), the state is saved after each step, and a run interrupted by Chrome is checked and then resumed or stopped. Waiting happens in the page with observers, not in timer loops. The first host is the service worker; an offscreen document is the fallback if the spike shows steps being cut off.
- **Keep the computer awake only during a run.** `chrome.power.requestKeepAwake` prevents sleep while a run is active. It cannot wake a sleeping computer.
- **Frames and shadow DOM.** Content scripts run in all frames and walk open shadow roots. Closed roots need `chrome.dom.openOrClosedShadowRoot`; confirm it in the spike.

**Permissions**

| Permission | Install warning | Use |
| --- | --- | --- |
| `storage`, `alarms`, `sidePanel`, `scripting`, `power`, `offscreen` | None | Required at install |
| Site access | "Read and change your data on (site)" | Optional, requested per site when the user adds it |
| `downloads` | "Manage your downloads" | Optional, requested when the first download step is created |
| `background` | None listed | Candidate, optional and opt-in only: lets Chrome start at login and stay alive after the last window closes. Never required, because by default closing Chrome pauses the work. Test on Windows and macOS. |
| `debugger` | "Access the page debugger backend" and "Read and change all your data on all websites" | Not in the main extension |
| `notifications`, `tabGroups`, `tabs`, `webNavigation` | Each shows a warning | Avoided. The toolbar badge and email replace notifications; a separate window replaces tab groups. |

Run the final list through Chrome's Extension Update Testing Tool before the first submission.

**The `debugger` decision.** A few sites accept only "trusted" input, which an extension can send only through `chrome.debugger`. The costs are fixed: two install warnings, a "started debugging this browser" bar during runs, the session ends if the user closes that bar, and the permission cannot be optional. Adding it later would disable the extension for every existing user until they accept. So the choice is made once, from spike data:

- If fewer than one in five target sites need trusted input, ship without it and list those sites as unsupported.
- If more do, either ship `debugger` in the main extension from the first public release, or build a separate companion extension that only affected users install. Decide by how much the warnings reduce installs in a small test.

**The Web Store policy risk.** The store's guide lists as a common reason for rejection "building an interpreter to run complex commands fetched from a remote source, even if those commands are fetched as data", and its policy says external resources "must not contain any logic". Products that sync user-made automations, such as Axiom, are in the store, so there is precedent. The design rules above (user-made, stored on the device, approved on the device, fixed step set, nothing pushed by us) are there to stay on the right side of it. Because a reviewer decides, not us:

- Submit a thin build as early as the runner allows (re-planned on Dec 9: now, decision-log 008) with reviewer notes that explain the design. Submit it as an unlisted item, so it gets a full review without strangers installing an unfinished product.
- Include the path that carries the risk, not only the safe one. Importing a local file is the least risky way a workflow can arrive. The rule is about documents fetched from a remote source, which in this product means backup restore now and AI drafts in phase 3. The thin build therefore ships paired backup restore, and the reviewer notes show a restored document arriving as an unapproved draft.
- Ask Chrome Web Store support for guidance at the same time.
- Treat rejection after appeal as a stop signal for the extension route. The only alternative is a desktop app that drives Chrome from outside, which is a different product with much higher install friction.

**Downloads.** An extension cannot read a file from disk, so the `download` step has three ways to work and records which one applied:

| Method | Works when | File bytes available to us |
| --- | --- | --- |
| Fetch the link from the page with the user's session | The download is a plain link | Yes |
| Catch the file as the page creates it | The page builds the file in script (blob) | Yes |
| Let Chrome download it and watch `chrome.downloads` | Form posts and anything else | No. We learn name, size and type only. |

The default result is a file saved under a clear name in a subfolder of Downloads, which works with all three methods and keeps the file on the user's computer. Only `chrome.downloads` can place a file in a named subfolder, so every download step needs the optional `downloads` permission, whichever method fetches the bytes. Chrome grants optional permissions only in response to a click, so site access and `downloads` are requested when the user approves a workflow, never in the middle of a scheduled run. Email with the file attached is offered only when one of the first two methods works on that site.

**Window state.** Chrome slows timers and pauses animation frames in windows it considers hidden, including fully covered ones. Pages that draw content only when visible may then show nothing to read. The spike measures this on the target sites; the fallback is to bring the automation window forward for the affected step.

## 2.7 Logins

The user's sessions live in their own Chrome. The product never sees, stores or types passwords, cookies or 2FA codes. That makes signing in a normal part of some runs, so it is designed as one.

**Sign-in request.** Every workflow starts by opening the site and checking that it is on the expected page. If it lands on a sign-in page instead:

1. The run pauses and its state is saved.
2. The toolbar badge, the side panel and an email say "(Site) needs you to sign in". The side panel has a button that brings the automation window forward. An email cannot focus a Chrome window by itself, so its link opens a page of our web app that asks the extension to do it; that works only when the link is opened in the same Chrome.
3. The user signs in as usual, with their password manager and 2FA.
4. The extension sees the expected page and continues from the paused step.
5. The run waits until the end of its late-run window, then is marked missed. While it waits, other runs are not blocked.
6. A request is raised only when the page looks like a sign-in page. If the site is down or has changed, the run fails with a report instead. One site has at most one open request, however many runs wait on it.

**Early check.** At the start of the day a job is due, the extension opens the site once and checks the session. If the user is signed out, the request arrives while they are at the computer and before the run starts. Several sites are grouped into one list. "Start of the day" means the first time Chrome is running on the due day, in the workflow's timezone, and not before 06:00; if the due time comes first, the run itself is the check. Each site is checked at most once a day, and the check does not count toward the per-site run cap. On single-session sites (many banks) the check can end the user's own session in another tab, so onboarding says so and the check can be switched off per workflow.

**What to tell users.** How often they must sign in depends on the site, and onboarding says so.

| Job | Typical experience |
| --- | --- |
| Daily or weekly, on a site that keeps people signed in | Hands-free most of the time |
| Monthly, on an ordinary portal | Sign in once, then everything else is automatic |
| Any frequency, on a bank or other short-session site | Sign in every time |

The spike measures real session lifetimes on the target sites, and that table goes on the landing page.

**Not in version 1.** Storing credentials and 2FA secrets so runs sign in alone is what Axiom does. It would remove the manual step and the trust promise together. Revisit only if pilot users ask for it and a password manager offers a hand-off where we never hold the secret.

## 2.8 Scheduling, triggers and outputs

| Event | Version 1 | Phase 5 or later |
| --- | --- | --- |
| Time | Local alarm with a due time and a "still fine until" time (default: until the next occurrence, at most 7 days). If the computer was off, the run starts when Chrome next starts, inside that window. | Same |
| On demand | Button in the side panel | Button in the web app |
| Something changed on a page | A Watch workflow: on a schedule, open the page, read the list or section, compare with the last saved copy | Same |
| New email matching a rule | Not in version 1 | Forward-to-trigger address: a mail rule forwards matching mail to a private address of ours. Works with any provider and needs no Google scope. |
| Another system | Not in version 1 | Incoming webhook |

**Late runs.** Each scheduled occurrence is tracked by its due time. A late run uses the inputs of its due time: a job due on 30 April that runs on 2 May still fetches March when its input is "previous month". If several occurrences were missed, the workflow's catch-up policy decides. With `each`, every one still inside its window runs once, oldest first. With `latest`, only the newest runs and the older ones are recorded as superseded. The default is `each` when an input depends on the due time (every missed month is fetched), otherwise `latest` (a "current report" is fetched once, not three times under past dates). Only time-relative inputs count: an input with a fixed value, such as an account number, does not make a job `each`, even when the idempotency key uses it. The approval screen states the policy in plain words.

**Which occurrences exist.** Occurrences count only from the moment a schedule is enabled on the device: approving a new or restored workflow never catches up due times from before the approval. A pending late occurrence runs with the version that is current when it starts. A workflow's schedule is active on one device at a time: approving it on a second paired device moves the schedule there and withdraws it from the first, and the user is told. Otherwise two computers fetch the same file and the backend expects two runs.

**On-demand runs.** The user can start a workflow with their own input values, such as a missed month. If that occurrence already succeeded, the run asks before fetching again (the file may have been deleted) instead of silently ending as a duplicate.

**Notices.** A run notice after every success is noise for a daily job. Until autonomy levels exist (phase 4), success notices go out for the first two runs of a workflow and then stop, unless the user turns them on. Failure, sign-in and missed-run notices are always sent.

**Notice channels.** Email is the default, because every user has it and it needs no setup; the toolbar badge covers users who are at the computer. Each notice that needs the user asks for one thing and has one button. Other channels are later options with their own conditions (section 2.18). Two rules hold for every channel:

- A notice carries no page content by default.
- A notice tells the user what is needed; it does not approve anything. Approving a workflow version, a site or a permission happens only in the extension on the device.

**Missed runs.** A switched-off computer pauses the work; it is not a failure. The backend knows when each scheduled result is due and when the device last made contact (a heartbeat every 15 minutes while Chrome runs). If no result arrives by the end of the late-run window and the device made contact after the due time, it emails the user. If the device was off the whole time, there is no email: the run waits for the device, which reports what ran late and what expired when it returns, and the side panel shows a "while you were away" summary. If a device stays off longer than the account's threshold (default 3 days) while runs wait, one email per offline period says so. A run is never skipped silently.

The heartbeat proves that Chrome is running, not that the scheduler is healthy. So it carries the device's next scheduled due time per workflow, and the backend flags any device whose heartbeats keep arriving while a registered schedule is missing from them: a lost alarm shows up at the next contact, not after the late window. One gap remains: an extension disabled while Chrome stays open sends nothing, looks exactly like a switched-off computer, and is caught only by the offline email, days later. That is accepted. The offline email fires only once a waiting run has passed its window, so for a weekly or monthly job it can come later than the threshold suggests. The web app's device list says when each device was last seen.

**Watch workflows.** The first check is a baseline and triggers nothing. Seen items are stored on the device, so a restart cannot report the same item twice. If the list can no longer be found, the workflow reports a broken page, not "no changes".

**Outputs in version 1**

- A file in a named Downloads subfolder, such as `Statements/supplier-2026-10.pdf`.
- A saved copy of a page (HTML or text), reusing Web Page Downloader's page-saving code.
- An email notice that says what ran and whether it worked. By default it carries no page content and no file. Attaching the file, or including the changed lines of a Watch workflow, is a per-workflow choice, because that content then passes through our server.

**Phase 5 details that must not be forgotten**

- Gmail sends a verification link to a new forwarding address. The service must receive that message and show the link to the user.
- The forwarding address must be unguessable, and each workflow needs a list of allowed senders that is checked against the mail's authentication results.
- Text and attachments from email are data, never instructions.

## 2.9 Workflow format

A workflow is a versioned JSON document with a trigger, typed inputs, ordered steps and an expected result for every step that touches a page. The extension validates it against a JSON Schema before running it. Users never see the JSON; they see the plain-language list the extension builds from it.

| Step type | What it does | Version |
| --- | --- | --- |
| `navigate` | Opens a URL in the automation window | 1 |
| `click`, `type`, `select`, `check` | Acts on an element found by a ranked list of locators | 1 (read-only effect) |
| `wait_for` | Waits for text, an element or a page change, with a time limit | 1 |
| `extract` | Reads a value, list or table into a variable | 1 |
| `transform` | Bundled pure functions: format a date, parse a number in its locale, regex, look up a value in a user-kept table | 1 |
| `assert` | Checks something on the page or against an input | 1 |
| `branch`, `loop` | Conditions and repetition over variables, such as table rows | 1 |
| `download` | Gets a file by one of the three methods in section 2.6 | 1 |
| `save_page` | Saves the current page as HTML or text | 1 |
| `compare` | Compares extracted data with the last saved copy (Watch) | 1 |
| `output` | Delivers a result: local file, email notice | 1 |
| `ask_human` | Pauses and asks the user in the side panel | 1 |
| `upload` | Attaches a file to a file field | Phase 5 |
| `call_server` | Calls a backend function, such as reading an invoice | Phase 5 |
| `decide` | Asks a small model a question with a fixed set of answers | Phase 5 |

**Rules for the format**

- **Every acting step declares its effect:** `read` or `write`. A step is `write` unless the recording and the user both indicate otherwise. The version 1 interpreter refuses any workflow that contains a `write` step.
- **How "read" is established.** During recording the extension notes whether an action caused the page to send data. Anything other than a plain page load is shown to the user as a question: "Does 'Search' change anything on the site, or only show results?"
- **Locators are an ordered list:** role and accessible name first, then label text, stable attributes, nearby text, CSS path and position last. The interpreter logs which one matched, so a drifting page shows up as a warning before it becomes a failure.
- **A locator must match exactly one element.** On a statements table, "Download PDF" appears in every row. Taking the first match would file the newest statement under last month's name, and the type and size checks would still pass. A locator that matches several elements is an ambiguity failure, never a match.
- **Targets can be scoped.** A target may name a container, such as "the table row that contains `{{monthLabel}}`", and its locators are resolved only inside that container. This is how a step picks the right row.
- **Idempotency keys must change with the due time.** A key such as `report:{{account}}` would succeed once and block every later run as a duplicate. Validation rejects a key that does not use at least one time-relative input.
- **Workflow failure policy.** `onFailure.then` is `stop` (the run ends as failed and the schedule continues) or `pause_and_notify` (the run ends as failed and the schedule is paused until the user resumes it).
- **No secrets** in a workflow.
- **Every version is saved and can be restored.** The extension shows what changed between versions.
- **Each workflow declares its schema version,** so older workflows keep working after extension updates.
- **Each workflow lists the sites it may visit.** A version that adds a site needs a separate approval.

**Example (shortened): monthly statement download**

```json
{
  "id": "wf_portal_statement",
  "schema": "1.0",
  "version": 3,
  "name": "Download monthly statement from supplier portal",
  "kind": "fetch",
  "trigger": { "type": "schedule", "cron": "0 8 1 * *", "timezone": "Europe/Berlin", "lateRunDays": 5 },
  "permissions": { "domains": ["portal.supplier.example"], "writes": false },
  "inputs": { "month": { "type": "month", "default": "previous_month" } },
  "idempotencyKey": "statement:{{month}}",
  "steps": [
    { "id": "s1", "type": "navigate", "url": "https://portal.supplier.example/statements",
      "expect": { "textVisible": "Statements" }, "onFail": "request_sign_in" },
    { "id": "s2", "type": "transform", "set": "monthLabel", "fn": "format_date",
      "args": { "value": "{{month}}", "pattern": "MM.YYYY" } },
    { "id": "s3", "type": "select", "effect": "read",
      "target": { "locators": ["role=combobox[name=Month]", "label=Month"] },
      "value": "{{monthLabel}}", "expect": { "fieldEquals": "{{monthLabel}}" } },
    { "id": "s4", "type": "click", "effect": "read",
      "target": { "locators": ["role=button[name=Search]"] },
      "expect": { "textVisible": "{{monthLabel}}", "timeoutMs": 15000 }, "onFail": "ask_human" },
    { "id": "s5", "type": "download", "effect": "read",
      "target": { "within": { "role": "row", "containsText": "{{monthLabel}}" },
                  "locators": ["role=link[name=Download PDF]"] },
      "saveAs": "Statements/supplier-{{month}}.pdf",
      "expect": { "mime": "application/pdf", "minBytes": 10000 } },
    { "id": "s6", "type": "output", "kind": "email_notice", "to": "owner",
      "subject": "Statement {{monthLabel}} saved" }
  ],
  "onFailure": { "retry": 1, "then": "pause_and_notify" }
}
```

What the example shows:

- `lateRunDays` lets the job run up to five days late if the computer was off.
- Step `s1` turns a sign-in page into a sign-in request instead of a failure.
- `writes: false` and `effect: read` mean the interpreter will not run this workflow if a later version adds a saving step.
- `idempotencyKey` stops the same month from being fetched twice.
- `within` on step `s5` scopes the download link to the row of the requested month, because every row has a "Download PDF" link.
- The `download` step checks the file's type and size, so an error page saved as a PDF is caught.

## 2.10 Teaching loop

The AI builds the workflow from one recording and a short conversation. It is "ready" when a fixed list of checks passes, not when the AI is confident.

**Superseded in direction by decision-log 024 (Dec 11, 2026):** workflows will be built and edited in a guided AI session on the live page, step by step, instead of from a whole recording. The readiness checklist below stays. See the `add-guided-builder` change.

**Amended by decision-log 038 (Dec 15, 2026):** the user leads the session one instruction at a time and ends it with "That's everything"; the AI no longer plans the whole job or claims it is done. See the `add-user-led-builder-steps` change.

**Amended by decision-log 040 (Dec 16, 2026):** conditions on a value, rows, result pages, a file the user chooses for rows, and long jobs that continue after interruptions and set failing items aside. See the `add-builder-conditions-and-paging` change.

**Amended by decision-log 041 (Dec 16, 2026):** a step starts with pointing: the user finds and corrects the group on the page, common steps need no AI request, and steps can be tried on other items. See the `add-point-first-building` change; decision-log 042 records how trying, rows and loose ends were built.

**What a recording contains.** The user's actions, element locators, nearby text, the page's accessibility structure, the URL, whether each action made the page send data, and the user's typed notes. Field values are replaced by typed placeholders on the device, and the mapping stays there. Screenshots are off by default; the AI may ask for one masked screenshot of a step when the structure is ambiguous.

**The loop**

1. **Record once on a real item.** The user marks values that change from run to run ("this is the month").
2. **The AI drafts.** It separates constants from inputs, adds an expected result to every step, and classifies each step's effect.
3. **The AI tests its own draft.** It replays the workflow in the user's browser and compares the result with the recording. This is safe because every step is read-only. It repairs and retries up to a fixed number of times.
4. **The AI asks at most three questions at a time.** Two are always asked: what to do when nothing is found, and what to do when several items match.
5. **Trial runs.** The workflow runs on two other real items while the user watches.
6. **Ready check.** The AI reports which criteria pass and offers scheduling only when all do.

**Readiness criteria**

| Criterion | Meaning |
| --- | --- |
| Inputs named | Every changing value has a name, a type and a source |
| Results defined | Every step that touches a page has an expected result the interpreter can check |
| Effects settled | Every acting step is marked read-only with the user's confirmation; no write steps remain |
| Empty and multiple cases answered | The user chose what happens when nothing or several things are found |
| Replay passes | The draft reproduces the recorded result |
| Two more items pass | The draft works on two other real items, or the user confirms no others exist |

With Move workflows in phase 5 the loop gains two things: learning from the user's corrections during supervised runs, and asking for another example on purpose when a task has real branches.

**What the first pilot teaches us.** In phase 2 we write workflows by hand from pilot users' recordings, before the AI loop exists. That shows which questions matter and where recordings mislead, and it is far cheaper than discovering this after building the AI part.

## 2.11 Autonomy, testing and repair

A workflow that stops and asks is acceptable. One that fetches the wrong thing quietly, or later saves wrong data, is not. Every choice here favours stopping.

**Autonomy levels.** Thresholds are starting guesses to tune with real data.

| Level | Read-only workflows (version 1) | Write workflows (phase 5) |
| --- | --- | --- |
| 0. Draft | Trial runs while the user watches | Runs stop before the first write step |
| 1. Supervised | Not used: nothing is saved on the site, so the user reviews the result instead | Every write step waits for approval |
| 2. Automatic with review | Default after two clean trial runs. Each run sends a notice; the user can flag it. | Per write step, after 10 approvals in a row without edits and at least two weeks |
| 3. Quiet | After five clean runs with no flags. Only failures and sign-in requests notify. | The user's choice, per step. Deleting stays supervised. |

A workflow drops one level when a run fails or is flagged, when a new version is approved, or when a site is added.

**Rating.** After a trial or flagged run the user sees the steps with their results and rates the run good, needs a fix, or wrong, with an optional note. Each failed or corrected run is saved as a test case. A new version must pass the saved cases before it replaces the old one.

**How problems are handled**

| Problem | Handling |
| --- | --- |
| Signed out | Sign-in request (section 2.7). Never a silent failure. |
| Computer off or Chrome closed | The work pauses. A late run inside the allowed window, a "while you were away" summary on return, and one email only if the computer stays off beyond the account's threshold. |
| A step's result is not what was expected | The run stops at that step and reports it. Retries are allowed only on read-only steps. |
| An element is not found | Try the remaining locators, then nearby text and position. If that fails, pause and repair (below). |
| Nothing to fetch, or several matches | Do what the user chose during teaching; otherwise ask. |
| Same item twice | The idempotency key is checked on the device before a run starts. Watch workflows keep a seen-items list. |
| Chrome restarted mid-run | The saved state is checked against the page. Read-only runs restart from the first step, at most twice. |
| A tab freezes or is closed mid-run | Every step has a time limit that is enforced outside the page. The run restarts or fails; it never stays active forever. |
| A run is waiting for a sign-in or an answer | It gives up its place so other runs continue, and it expires at the end of its late-run window. |
| Captcha | The run pauses and asks the user. We do not try to solve it. |
| Site changed and the workflow keeps breaking | After two failed repairs the workflow is paused and the user is asked to record the job again. |

**Repair**

1. The run pauses and the user is told the page changed.
2. The extension sends a masked snapshot of the page to the agent, which proposes a new locator or step.
3. The repair applies itself only when the new target has the same role and the same visible name as the old one and the step's expected result then passes. It is logged and shown in the next notice.
4. Anything else becomes a new draft version that the user approves on the device.
5. The user can instead do the step by hand. The recorder captures what they did and the agent turns it into the proposed fix.

Nothing is rewritten without a record, and a repair can never add a site or a write step by itself.

## 2.12 Backend and web app

The backend does what should not run in the browser: AI drafting, backup, missed-run detection, email and billing. It is deliberately small in version 1.

| Service | Job in version 1 | Added later |
| --- | --- | --- |
| Accounts and devices | Sign-in, pairing an extension to an account, billing | Workspaces with several members |
| Agent service | Chat, analysis of recordings, drafting, repair, schema validation | Learning from corrections |
| Workflow backup | Versions, saved test cases, restore to a new device | Templates |
| Run results | Status and step log of each run, expected-run schedule, missed-run detection | Analytics |
| Notifications | Email for failures, sign-in requests and missed runs | In-app queue in the web app |
| Trigger service | Not in version 1 | Forward addresses and webhooks |
| Document service | Not in version 1 | OCR and field extraction |

**Main data objects:** account, device, workflow, workflow version, recording, run, step log, test case, rating.

**Technology.** One language keeps a small team fast: TypeScript for the extension (with a framework such as WXT), the backend and the web app, with the workflow JSON Schema defined once and shared. PostgreSQL for data and for the job queue. Hosting in the EU.

**Web app in version 1:** account and billing, the list of workflows with last run and status, run history, and device status. Chat, recording and approvals stay in the extension's side panel.

## 2.13 AI usage and cost

A large model is used when a workflow is created or repaired. A normal run uses no AI.

| Task | Model | When | Version |
| --- | --- | --- | --- |
| Analyse a recording, ask questions, draft and repair a workflow | Large model | Setup and repair only | 1 |
| Clicking, reading, downloading, checking | None | Every run | 1 |
| Read fields from an invoice or other document | OCR plus an extraction model | Once per document | Phase 5 |
| Narrow decisions with a fixed set of answers | Small model | Only in `decide` steps | Phase 5 |

Rules:

- Record AI cost per workflow and per repair from the first day. It is one of the numbers the pricing depends on.
- Limit self-test and repair attempts per workflow, and set a monthly cap per account.
- Use a plain rule first, a small model second and a person third.
- Choose one AI vendor with EU data processing and a data processing agreement for the AI we host. The small-model candidates named in the original plan (a hosted decision model and local open models) were not evaluated for this review; test them on saved examples in phase 5.

**Amended by decision-log 024 (Dec 11, 2026):** the guided builder uses only route A (hosted, with one free hosted workflow per account, caps in 025) and route B (own key). Routes C and D retire once the builder passes its release check.

**Where the AI comes from: four routes (decision-log 011).** Drafting and repair can use AI the user already has, not only ours. All four routes produce the same thing, a workflow document that is validated and then approved on the device; none of them changes the rule that a normal run uses no AI.

| Route | How it works | What the user needs | Who pays for the AI | Data path |
| --- | --- | --- | --- | --- |
| A. Hosted AI | Our backend calls our AI vendor | A paid plan | Us, inside the plan price | Masked recording → our server → our vendor |
| B. Own API key | The extension calls the user's AI provider directly with the user's key (Anthropic, OpenAI, Google) | An API key from a provider | The user, to their provider | Masked recording → user's provider, never through our server |
| C. Chat connector | The user adds our connector (a remote MCP server) in Claude, ChatGPT or Gemini and asks it to draft the workflow there. The chat model reads the masked recording and the schema through the connector's tools and submits a draft, which arrives on the device like a restored version | A chat account that allows custom connectors, and a paired account with us | The user's chat subscription | Masked recording → our server → the user's chat app |
| D. Copy and paste | The extension shows a prompt plus the masked recording; the user pastes it into any chat and pastes the JSON answer back | Any chat, any plan | The user's chat | Masked recording → clipboard → wherever the user pastes it |

Rules that apply to all four:

- **No subscription logins inside our product.** "Connect to Claude, ChatGPT or Gemini" never means signing in with the user's chat subscription inside the extension or our backend. Anthropic's terms forbid using Free, Pro or Max credentials in third-party products, and the other vendors' terms must be assumed to be similar until checked. The connector route (C) is the sanctioned way: the user adds us inside their chat app.
- **Same output, same gate.** Every draft validates against the schema, arrives as a draft version, and runs nothing until approved on the device. The readiness checklist (2.10) and the self-test replay run on the device whatever produced the draft.
- **Masking first.** Only masked recordings and snapshots leave the device, on every route. Route D shows the user exactly what will be pasted.
- **Keys stay on the device.** A route B key is stored in extension storage only, never synced, backed up or sent to us, and is removable in one click. Access to the provider's API domain is an optional permission, requested when the user adds a key.
- **Supported models only.** Routes B and C are offered for a short list of tested models. A weak model produces bad drafts and bad drafts produce support time; an untested model shows a warning.
- **Our cost caps apply to route A only.** Routes B to D cost us no AI money, but they still cost support time, which is why free users get documentation and community help, not personal support.

**Availability of the chat connector route, checked Dec 9, 2026** (secondary sources except where noted; recheck before building):

| Chat app | Custom connectors | Notes |
| --- | --- | --- |
| Claude | Free (one connector), Pro, Max, Team, Enterprise (Claude help centre) | Works in the EU. The first connector to build |
| ChatGPT | Reported as Developer Mode on Plus and above, with uneven scope; a listed app in OpenAI's directory reaches all users but needs OpenAI's review | Second. Decide between Developer Mode and a directory listing when building |
| Gemini | Custom apps by MCP server URL (Google help centre), currently 18+, US, personal accounts only | Last. Not usable by EU users today |

The connector needs OAuth on our backend (the chat app signs the user in to us), tools limited to reading the user's own masked recordings and the schema and submitting drafts, and no tool that can approve, schedule or run anything.

## 2.14 Security, privacy and compliance

The product acts inside signed-in accounts, so the goal is that a mistake or an attacker cannot do more than the user approved on their own device.

| Area | Measure |
| --- | --- |
| Passwords, cookies, 2FA | Never read, stored or sent. The recorder skips password fields. Sessions stay in the user's Chrome. |
| Data leaving the computer | Field values are replaced by placeholders on the device before a recording or page snapshot is sent. Screenshots are off by default and masked when used. Files and page content leave the device only when the user chose that for a workflow. |
| Stolen account or compromised server | A new workflow version does nothing until approved on the device. The approval screen is built by the extension from the workflow itself, not from text the server sends. Each workflow may visit only the sites approved on that device. Version 1 refuses write steps entirely. Two-factor sign-in for accounts. |
| Prompt injection | Text from pages and documents is data, never instructions. AI output must validate against the workflow schema. A repair cannot add a site or a write step without approval. |
| Rate and scope limits | A cap on runs per site per hour, and a stop button that halts all runs on a device. |
| Extension permissions | Site access per site, optional permissions where possible, single clear purpose, privacy policy. |
| Storage and transport | TLS everywhere, encryption at rest, data separated per account, an audit log of workflow changes. |
| Retention | Run logs kept 30 days by default. Recordings kept until the workflow is deleted. Deletion on request. |
| Privacy law | GDPR from the start: EU hosting, data processing agreements, a published list of subprocessors including the AI vendor, the hosting provider and any proxy or CDN that terminates TLS (Cloudflare sees every API request it proxies). Hosting deviations from this table are recorded in the decision log and closed before the first pilot user's data lands (decision-log 010). With the user's own key, chat connector or copy and paste (2.13 routes B to D), the AI provider is the user's choice under the user's own agreement with it, not our subprocessor; the privacy policy says so, and the extension says so before the first draft on those routes. |
| Chat connector | The connector exposes only the user's own masked recordings, the schema and a "submit draft" tool. It cannot approve, schedule, run or read run results. A draft from a chat is untrusted input exactly like a server draft: validated, shown on the approval screen, approved on the device. |
| Site terms | Some sites forbid automation. The terms of service make the customer responsible, and the product warns on sites known to restrict it. |
| Payments | No payment or transfer steps in any saved workflow, in any version currently planned. While the AI builds, it may press a payment button only after the user says yes to that one payment, and the step is never kept (decision 064). Since no payment step type exists, the real risk is an ordinary `click` on "Pay", "Transfer" or "Place order" marked read-only. The recorder never lets the user confirm such an action as read-only: it stays a write step, which version 1 refuses. |

## 2.15 Pricing and unit economics

A local run costs us almost nothing, so local runs are not metered. That is a real difference from competitors that sell runtime hours. Price what does cost money: support, AI at setup and repair, email and file delivery, and later document reading.

**Model: free for everything that runs on the user's computer, paid for what runs on our servers or saves time (decision-log 011).** With the user's own AI (2.13 routes B to D) a free user costs us almost nothing to serve, so the free plan can be generous. The paid plan sells convenience and the safety net, not the right to run.

| Plan | Price | Includes |
| --- | --- | --- |
| Free | 0, no account needed | Unlimited local workflows and runs, the recorder, drafting and repair with the user's own AI (own API key, chat connector, or copy and paste), the "while you were away" summary on the device. Documentation and community help only. The chat connector route needs a free account, because the draft passes through our server |
| Solo | 12 to 15 USD a month, to test | Everything in Free, plus AI included with no key or chat needed (route A), email notices and missed-run and offline emails, backup and restore to a new computer, Watch alerts by email, files attached to emails, personal support |
| Team or firm (later) | To test, after gate B names the group | Several members, shared workflows, many clients on the same portal, templates the members copy in |
| Pro (phase 5) | 39 to 59 USD a month | Write workflows with approval, email and webhook triggers, a document-reading allowance |

What the business does **not** do, ever: ads or sponsored content in the extension, selling or sharing usage data, affiliate links in workflows. They break the trust promise and invite Web Store trouble.

**Timing.** The free plan ships at public launch (phase 4), not before. The demand test's deposits and the paid pilot in phase 2 stay exactly as planned: they are the only evidence that people pay, and "earn money once there are many free users" is not evidence. The demand-test landing page does not mention a free plan, so gate C still measures willingness to pay.

**Free-plan check after launch.** Three months after public launch, measure the share of active free users who upgrade, the share of free users on each AI route, and support minutes spent on free users. If the upgrade share is below the threshold fixed before launch (2 to 3% proposed), the free plan gets a workflow limit; free users who already have more keep them. The threshold is written into the decision log before launch and not moved afterwards.

**An unpaired device gets the free plan.** The extension works without an account (the store build's local-only mode), so the free plan's terms are enforced on the device whether or not it is paired. Under the model above that means nothing is limited today; if the free-plan check adds a workflow limit, it applies to unpaired devices too.

Reference points: Axiom charges $15 to $250 a month with runtime caps, and the general assistants bundle scheduling into subscriptions of about $20. A group-specific offer, for example for bookkeeping firms, may support a higher price. Gate B decides whether that is available.

**The number that decides the business is support time.** At 12 USD a month, fifteen minutes of our time per customer per month costs as much as the customer pays once that time is valued at 48 USD an hour. So:

- Measure support minutes per paying customer and repairs per workflow per month from the first pilot.
- Self-service repair must work before the public launch.
- If support stays above what the price covers, raise the price for a narrower group or stop.

## 2.16 Roadmap, gates and stop rules

Each phase ends at a gate. The sizes are rough estimates for one full-time developer and should be redone after the spikes. With three or more people, phases 0A and 0B run in parallel; the implementation plan details the split.

| Phase | Scope | Rough size | Exit gate |
| --- | --- | --- | --- |
| 0A. Demand test | Landing page, poll, interviews, pre-orders | 4 weeks, part-time | Gates A to D in section 2.3 |
| 0B. Feasibility spikes | Throwaway prototypes on five sites named in the poll (table below) | Same 4 weeks | Spike gates below |
| 1. Core runner | JSON Schema, interpreter, recorder, local scheduling with late runs, sign-in request, download step, run log, minimal backend. Workflows written by hand. Thin build submitted to the Web Store. | 6 to 8 weeks | Three real Fetch workflows run on schedule for two weeks on our own computers with no silent failure. The Web Store accepts the build. |
| 2. Hand-built pilot | Five to ten paying pilot users. We write their workflows from their recordings. | 4 to 6 weeks | At least half pay for a second month. At least 70% of their workflows still run after four weeks. Support time is measured. |
| 3. AI teaching | Recording analysis, drafting, self-test, questions, readiness check, device approval | 6 to 8 weeks | Seven of ten new users get a working Fetch workflow without our help |
| 4. Repair, Watch, launch | Repair flow, Watch workflows, billing, web app, security review, privacy documents, public listing | 4 to 6 weeks | Support minutes per paying customer are within what the price covers |
| 5. Write workflows | Move with approvals, upload step, forwarded-email and webhook triggers, document reading | 8 to 10 weeks | A pilot with no wrong or duplicate saves |
| 6. Options | Cloud runs, companion extension, templates, Edge, integrations | By evidence | Each has its own condition (section 2.18) |

Public launch is roughly five to seven months of one developer's work after a successful demand test (phases 1 to 4 add up to 20 to 28 weeks).

**Phase 0B spikes**

| Spike | Question | Pass |
| --- | --- | --- |
| Record and replay | Do ordinary page events drive the target sites, including frames and shadow DOM? | Four of five sites, with no `debugger` |
| Trusted input | Which sites need it? | Gives the number for the `debugger` decision in section 2.6 |
| Download | Which of the three methods works on each site? | A correctly named file on four of five sites |
| Session lifetime | How long does each site keep a user signed in, idle and with a weekly visit? | A table for section 2.7 and the landing page |
| Background behaviour | What happens when the window is unfocused, covered or minimised, the screen is locked, the service worker stops mid-run, Chrome restarts, and the laptop sleeps and wakes? Does `background` keep Chrome alive on Windows and macOS? | Each case either works or has a written fallback |
| Web Store | Will a reviewer accept the workflow design? | Covered by the phase 1 submission; ask support now |

**Stop rules**

- The demand gates fail, and one repeat with a different audience fails too.
- Fewer than three of five target sites can be automated and downloaded from.
- The Web Store rejects the design and the appeal fails.
- Fewer than half of the pilot users pay for a second month.
- Three months after launch, support time per customer still exceeds what the price covers.

## 2.17 Risks

| Risk | Mitigation |
| --- | --- |
| The Web Store rejects the interpreter design | User-made, device-approved workflows; fixed step set; nothing pushed by us; early submission and a support request; stop rule |
| A general assistant ships the same thing free, also in Europe | Choose a customer group it serves badly; keep sign-ins local and runs unmetered; keep the build small so the loss is small |
| Users will not accept signing in when asked | Measure session lifetimes first; say it plainly in onboarding; early check; prefer weekly and daily jobs |
| Sites resist extension automation | Spikes first; a public list of supported sites; the `debugger` decision at the spike gate |
| Sites change and workflows break | Ranked locators; warnings when a fallback locator is used; repair with approval; record again after two failed repairs |
| Support cost exceeds revenue | Measured from the first pilot; self-service repair before launch; stop rule |
| Computer off or Chrome closed | Positioned as pause, not failure; late runs with a default window that survives a weekend; away summary; one offline email per period; missed-run email only when the computer was on; the opt-in `background` permission if the spike supports it |
| The wrong file is fetched without anyone noticing | Per-step checks; file type and size checks; notice after each run until the workflow is promoted |
| A stolen account sends a harmful workflow | Device approval built from the workflow itself; per-device site list; no write steps in version 1; two-factor sign-in |
| The seed audience is the wrong audience | Gate B; a second channel chosen right after the demand test |
| A site objects to automation | Customer responsibility in the terms; warnings; per-site rate caps; no captcha solving |
| Users expect the AI to automate anything | Onboarding that shows what works; honest "not supported on this site" messages |

## 2.18 Later options and their conditions

| Option | Build it when | Notes |
| --- | --- | --- |
| Cloud runs | Not planned (decision-log 006). Only a separate product decision, if many interviewees or cancelling customers say they would pay for runs while their computer is off | It would mean storing session cookies with us and running Chromium or Chrome for Testing (branded Chrome ignores `--load-extension` from version 137). |
| Companion extension for trusted input | Spike or support data show a meaningful share of wanted sites need it | Separate store listing; installed only by people who need it |
| Templates for popular sites | Many customers use the same site | The user copies a template in and approves it; we do not push it |
| Password-manager hand-off | A password manager offers a flow where we never hold the secret | Would remove most sign-in requests |
| Chrome desktop notifications | Pilot users miss the badge and the email while at the computer | Not in version 1 (section 2.6). Needs the `notifications` permission, requested as optional when the user turns it on, and changes to the privacy spec, the privacy policy and the store listing first. |
| One chat channel for notices: WhatsApp, Slack or Microsoft Teams | Pilot answers show that email is seen too late and most of those users name the same app | Build only the one they name. Expected, not tested: WhatsApp for small businesses (business account, approved templates, message fees), Slack or Teams for office teams (Teams often needs the customer's IT). Telegram stays for our own production alerts (decision-log 021). SMS only for urgent notices, if at all: it costs per message and links in it look like phishing. |
| Answering from the phone | A notice channel is in use and waiting for the user to return to the computer is a measured cause of late runs | Low-risk questions only, such as "continue or skip?". Never a new version, site or permission. Needs its own safety design. |
| Edge and other Chromium browsers | Customers ask | Test, do not assume |
| Zapier, Make, n8n | Webhooks exist and customers ask | Also a distribution channel |
| Limited AI step for read-only navigation | Not before write workflows are stable | Conflicts with "no AI at run time"; needs its own safety design |

## 2.19 Decisions needed

1. **Reopened: team size.** First decided as three or more people. Work so far has been done by one developer with AI assistance, and the plans now assume that (decision-log 009). Engineering is no longer the bottleneck; the calendar-bound work is (demand test, store review, soak, pilot), and it starts now (decision-log 008).
2. **Decided: English first.** The demand test, interviews and landing page run in English, aimed at the global English-speaking Web Page Downloader audience, and prices are shown in US dollars. Spike sites are the English-language sites that poll answers name most often. EU hosting and GDPR stay as written, because EU customers may still appear.
3. **Decided: a $20 refundable deposit.** The pre-order page shows one of two prices to each visitor, $15 a month (solo plan) or $39 a month (later pro tier), to measure willingness to pay at both levels.
4. **Decided: the gates stand as proposed** (100 concrete tasks named; one group at 30% or more; 10 paid deposits; 8 fitting interviews). They are fixed before the test starts.
5. **Which AI vendor** for the hosted route (2.13 route A), with EU data processing. **Decided:** users can also bring their own AI: an API key, a chat connector in Claude, ChatGPT or Gemini, or copy and paste (decision-log 011).
8. **The free-plan upgrade threshold** (2.15), fixed before public launch.
6. **Decided: runs pause when the computer is off, no cloud browser, normal profile by default** (decision-log 006 and 007).
7a. **Decided: one narrow exception to read-only (decision-log 045, `add-condition-paths-tabs-and-google-files`).** Steps on websites stay read-only. Collected rows may be added, at the end of a run and never changing existing content, to a Google Sheet or Doc the user picked. No token or row passes our server.
7. **Bookkeepers with many clients on the same portal.** One browser profile holds one session per site, so this group would need a way to switch accounts. Ask about it in the interviews before promising anything to them.

---

## Appendix: what was checked for this review

Checked on 25 November 2026 against primary sources:

| Fact | Source |
| --- | --- |
| `debugger` cannot be an optional permission | [chrome.permissions](https://developer.chrome.com/docs/extensions/reference/api/permissions) |
| Install warnings for `debugger`, `downloads`, `notifications`, `tabGroups`; no warning for `power`, `offscreen`, `scripting`, `sidePanel`; what `background` does | [Permissions list](https://developer.chrome.com/docs/extensions/reference/permissions-list) |
| "Interpreter for remote commands" as a rejection reason; external resources "must not contain any logic" | [Web Store troubleshooting](https://developer.chrome.com/docs/webstore/troubleshooting) |
| Closing the debugging bar ends the session | [Remote hosted code](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code) |
| Service worker stops after 30 seconds idle; WebSocket keep-alive from Chrome 116; 30-second alarms from Chrome 120 | [Service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) |
| Timer throttling in hidden pages | [Chrome 88 timer throttling](https://developer.chrome.com/blog/timer-throttling-in-chrome-88) |
| `chrome.downloads` exposes file metadata, not contents | [chrome.downloads](https://developer.chrome.com/docs/extensions/reference/api/downloads) |
| Offscreen documents: only the `runtime` API, no lifetime limit except for audio; the `BLOBS` reason covers `URL.createObjectURL` | [chrome.offscreen](https://developer.chrome.com/docs/extensions/reference/api/offscreen) |
| Optional permissions must be requested from inside a user gesture | [chrome.permissions](https://developer.chrome.com/docs/extensions/reference/api/permissions) |
| Web pages can message an extension only if its manifest lists them under `externally_connectable`; it is a manifest key, not a permission, and adds no install warning | [externally_connectable](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable), [permission warnings](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings) |
| Autofilled passwords are hidden from scripts until the user interacts | [Chromium issue 40164298](https://issues.chromium.org/issues/40164298) |
| `--load-extension` removed from branded Chrome 137 | [Chromium extensions group](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY) |
| Gmail restricted scopes need a yearly security assessment when data passes through a server | [Google restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) |
| Gmail sends a verification link to a new forwarding address | [Gmail help](https://support.google.com/mail/answer/10957?hl=en) |
| No install incentives; directing users to an app only as an auxiliary feature | [Web Store spam FAQ](https://developer.chrome.com/docs/webstore/program-policies/spam-faq) |
| Gemini tasks: regions, account types, local and remote browser behaviour | [Gemini help](https://support.google.com/gemini/answer/17094507?hl=en) |
| Claude in Chrome: workflow recording, shortcuts, schedules | [Claude help](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome) |
| rtrvr.ai: recordings, subroutines, free plan | [rtrvr docs](https://rtrvr.ai/docs/recordings) |
| Axiom.ai: plans, runtime caps, stored logins, agent-built bots | [Axiom pricing](https://axiom.ai/pricing) |
| Estonia: buyer's right to e-invoices since July 2025, general mandate planned for 2027 | [Sovos](https://sovos.com/vat/tax-rules/estonia-e-invoicing/) |

Not checked, carried over from the earlier documents or from memory:

- The 80,000 weekly users of Web Page Downloader and every conversion rate in the forecast.
- Ui.Vision, Skyvern, Browser Use and Browserbase details and prices.
- GetMyInvoices as a comparable paid service.
- That Claude in Chrome needs Chrome open and uses the `debugger` permission (third-party guides only).
- Memory Saver unloading background tabs, and `chrome.dom.openOrClosedShadowRoot` for closed shadow roots.
- The open-source candidates and licence notes in the original plan (OpenAdapt, workflow-use, openclaw-rpa, Notte, rrweb, Ajv, Tesseract) and its small-model candidates.
- All effort estimates and all thresholds, which are judgment calls to tune with data.
