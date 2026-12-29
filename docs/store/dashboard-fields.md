# Chrome Web Store dashboard: what to enter

Paste-ready values for the store (thin) build, version 1.0.0, checked against that build on 2026-12-29.
Follows the dashboard's tabs.

Package: `apps/extension/dist-store/browser-workflow-automation-store.zip`
Images: `apps/extension/dist-store/assets/` (git-ignored, on this computer only)

## Fix before you press Submit

1. The first screen says "Show a chore on a website once, and WebChores repeats it". This build cannot record or
   build a workflow.
2. Settings, Account says "Building one with our AI needs a free account". This build has no AI.
3. The privacy policy says run results carry no page content and no files. A paired user's email notice can carry
   the new or removed items of a watch workflow, or an attached file. The policy must say so.

## Store listing

**Title** (from the package): `WebChores: Browser Workflow Automation`

**Summary** (from the package):

```
Automate simple read-only browser tasks on a schedule, on your own computer, in your own Chrome. No account required.
```

**Description:**

```
WebChores runs small browser jobs that only read websites, on a schedule. They run on your computer, in your Chrome, only while your computer is on.

Examples: save a monthly statement from a billing portal, save a report page every Monday, or watch a list for new items.

HOW IT WORKS
• A workflow is a data file, not a program. It lists plain steps (open a page, check that something is there, save a file) and names the sites it may visit.
• You add a workflow from a file on your computer. It is checked, then shown to you in plain words: every step, every site and every permission.
• Nothing runs until you approve it. Chrome asks for access to that workflow's sites at that moment. The extension never asks for access to all sites.
• Runs happen in their own window while you keep working. If your computer is off when a run is due, it runs when you are back.
• Files are saved to your Downloads folder.
• A sample workflow is included, so you can try the whole path in a minute.

WHAT IT DOES NOT DO
• It never changes anything on a website. Workflows that would write are refused.
• It never stores or types your passwords. When a site asks you to sign in, the run pauses and you sign in yourself.
• This version does not record your clicks and has no AI. It runs workflow files.
• No ads, no selling of data, no tracking of your browsing.

ACCOUNT (OPTIONAL)
Everything above works without an account. If you pair the extension with your account at webchores.com, you can back up your workflows, restore them on another computer and get email notices about your runs. A restored workflow must be approved again before it can run.
```

**Category:** Productivity → Workflow & Planning

**Language:** English (United States)

**Images:**

| Field | File in `apps/extension/dist-store/assets/` |
| --- | --- |
| Store icon (128×128) | `icon-128.png` |
| Screenshots (1280×800) | `screenshot-1-approve.png`, `screenshot-2-add-a-workflow.png`, `screenshot-3-what-it-can-do.png` |
| Small promo tile (440×280) | `promo-small-440x280.png` |
| Marquee promo tile, video | leave empty |

**Official URL:** none, unless webchores.com is verified in Google Search Console
**Homepage URL:** `https://webchores.com`
**Support URL:** `https://webchores.com` (contact address: `support@webchores.com`)
**Mature content:** No

## Privacy

**Single purpose:**

```
Run user-approved, read-only browser workflows on a schedule, on the user's own computer.
```

**Permission justifications:**

`storage`

```
Keeps the user's workflows, approvals, schedules, run history and settings on their device.
```

`alarms`

```
Starts workflows at the times the user scheduled and resumes waiting work.
```

`sidePanel`

```
The side panel is the extension's whole user interface: adding, reviewing, approving and running workflows.
```

`scripting`

```
Runs the fixed, built-in workflow steps (read text, click a link, select an option) on pages of the sites the user approved for that workflow.
```

`power`

```
Keeps the computer from going to sleep while a workflow is running. Released when the run ends.
```

`offscreen`

```
Uses an offscreen document to turn content a page builds in memory into a file that can be saved to the user's Downloads folder.
```

`activeTab`

```
After the user clicks the toolbar icon, reads which page is in front, so the user can allow that site from the first-run guide.
```

`downloads` (optional)

```
Saves the files a workflow collects into the user's Downloads folder. Requested only when the user approves a workflow that saves a file.
```

**Host permission justification:**

```
Workflows are defined by the user and can target any website, so the manifest declares http and https access as optional only. Nothing is granted at install. Access is requested per site, when the user approves a workflow that names that site, or allows a site in the first-run guide. The extension reads those pages to carry out the approved steps.
```

**Are you using remote code?** No, I am not using remote code.

**Data usage** (tick these two, leave the rest unticked):

- [x] Personally identifiable information (the account email address, only if the user pairs)
- [x] Website content (backed-up workflows, and items or files in email notices, only if the user pairs)

**Certifications:** tick all three.

**Privacy policy URL:** `https://webchores.com/legal/privacy`

## Distribution

- **Payments:** Free of charge. Change this once paid plans are switched on.
- **Visibility:** Unlisted
- **Regions:** All regions

## Test instructions

**Username / password:** the reviewer test account. Create it with
`apps/backend/scripts/README-reviewer-account.md`. Do not write the password into this file.

**Additional instructions** (the field takes 500 characters):

```
No account is needed for the main test.
1. Click the toolbar icon, then "Get started".
2. "Add from a file", then "Save the sample workflow file".
3. Choose the saved sample-workflow.json.
4. Click "Approve and grant access" and allow both prompts.
5. Click "Run now". A new window opens and Samples/rfc2324.txt appears in Downloads.
Optional account test: sign in at webchores.com with this login, create a pairing code, then Settings > Account > Pair, then "Restore from backup".
```

## Account tab (once per developer account)

- Verify the contact email address. The dashboard blocks publishing without it.
- Declare trader or non-trader status (EU Digital Services Act).
