# Store listing — WebChores: Browser Workflow Automation

Task 2.3 part 1. Ready-to-paste listing copy for the Chrome Web Store developer dashboard.
Every factual claim here is audited in `docs/store/claims-audit.md`; reviewer-facing detail
lives in `docs/store/reviewer-notes.md`.

## Identity

| Field | Value |
| --- | --- |
| Name | `WebChores: Browser Workflow Automation` (fixed by the manifest, `apps/extension/wxt.config.ts`) |
| Category | Productivity |
| Language | English (en-US) |
| Visibility | **Unlisted** — a full review, but not publicly discoverable; strangers cannot find and install an import-only product. Public only at launch (phase 4), per decision-log 008 / design decision 10. |

## Summary (132 characters max)

> Automate simple read-only browser tasks on a schedule — on your own computer, in your own Chrome. No account required.

(118 characters. Alternate, same claims: "Schedule read-only browser jobs on your own computer. Your workflows, your files, your machine. No account required.")

## Detailed description

WebChores runs small browser jobs that only read websites, on a schedule — on your
computer, in your Chrome, only while your computer is on. That is the whole product: you
write or import a workflow as a JSON file, you approve exactly what it may do, and it runs
in its own window while you keep working. Nothing runs on our servers.

**How it works**

- A workflow is a data file, not a program. It lists plain steps — open a page, check
  something is there, save the page as a file — and names the sites it may visit. The
  extension refuses any step type outside its fixed, built-in vocabulary, refuses write
  steps entirely, and refuses workflows containing passwords or secrets.
- Import is an explicit file pick from your own computer. The file is validated first
  (problems are reported with named errors), then shown to you in plain language: every
  step, every site, and exactly which permissions it needs — before anything can run.
- Approving is the only way a workflow runs or gets scheduled. The approve click is when
  Chrome asks you for that workflow's site access and, if it saves files, for the
  downloads permission. One site at a time, one workflow at a time — never all-sites
  access at install.
- Scheduled runs happen only while your computer and Chrome are on, in a separate window
  the extension opens. A run that comes due while your computer is off is not an error:
  it catches up when you return, and the panel's "While your computer was off" summary
  tells you what happened. Close Chrome and the work pauses — by design.
- Files your workflows save land in your Downloads folder, under names you chose. We never
  see them.
- Everything works without an account. Pairing with our server is optional and skippable;
  it exists so you can back up your own workflows to restore them on another computer, and
  so we can email you about runs if you want that. A restored workflow always arrives as an
  unapproved draft that must be approved on the device before it can do anything.
- A sample workflow ships with the build (a public, read-only document fetch) so you can
  see the whole path — import, approve, run, file in Downloads — in a minute.

**What this build does not do**

- No recorder yet — today you author or import workflow files; recording your clicks is a
  planned later feature.
- No AI — no drafting, no "smart" anything.
- No account required — pairing is optional.
- No ads, no selling data, no tracking of your browsing.

**Permissions we ask for, and why**

- Required at install, none of which trigger a warning: `storage` (your workflows and
  settings on your device), `alarms` (the schedule), `sidePanel` (the control panel),
  `scripting` (running steps on the pages a workflow was approved for), `power` (keeping
  the computer awake only during a run), `offscreen` (background page work some steps
  need — for example saving a file the page builds in memory, and masking page text),
  `activeTab` (seeing which page you are on when you click our icon, so a workflow can start there).
- Optional, asked only when a workflow needs it, inside the approve click: access to the
  specific site(s) that workflow names, and `downloads` when it saves a file.
- Not requested at all: `background` (we do not keep Chrome alive after you close it),
  `debugger`, `notifications`, `tabs`, `tabGroups`, `webNavigation`.

Privacy policy URL: https://webchores.com/legal/privacy (store assets: see
`docs/store/store-assets.md`).

## Google files (only for a build that includes them)

Not part of the thin store build. When a release includes Google files, add this paragraph to the detailed
description and keep every other sentence saying that **websites are only read**:

> A workflow can add what it collects to a Google Sheet or Doc that you choose. A Sheet is filled while the run goes
> on, without changing a cell that already holds something unless you allow it; a Doc gets its lines after a run has
> succeeded. Only files you pick or the extension creates, directly from your computer to Google (never through
> our server). You connect Google yourself in Settings and can disconnect at any time.

## Notes-field short version (paste into the listing's notes field)

WebChores runs user-authored, read-only workflow documents on a schedule,
on the user's own computer, only while it is on. Workflows are local JSON data files: import
is an explicit file pick, validated and shown in plain language before anything runs, and
the fixed step interpreter ships inside the package — no logic, code or workflow document is
fetched from any remote source. The one server-delivered path is the user's own paired
backup, which always arrives as an unapproved draft requiring on-device approval before it
can run. Site access and downloads are optional permissions requested per workflow inside
the approval click; nothing is requested at install. Full design notes, a policy mapping and
two step-by-step walkthroughs (import/edit/run the bundled sample; pair/restore/approve a
backup with the provided test account) are in the reviewer notes:
`TODO(submission):` reviewer-notes URL.

## Release notes (the dashboard's What's-new field, per submission)

- First submission: initial listing.
- `save_page` kind `text` now saves the page's **visible text** — the title and the rendered
  text of the page, with line breaks between blocks. Script and style payloads (for example
  an embedded `__INITIAL_STATE__`), hidden elements and cross-origin frame content are left
  out, and the step log names what was excluded. **No workflow schema change**: `kind` keeps
  its two values and its `html` default, so approved workflows need no new version and keep
  running — their next text copy is simply smaller.
