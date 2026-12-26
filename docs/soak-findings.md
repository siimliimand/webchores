# Soak findings

Lessons from running workflows on real sites (started 2026-12-09). Code comments cite these by number, so never renumber them; add new ones at the end.

1. **Chrome 158 rejects star-scheme permission requests.** `permissions.request({origins:['*://*.d/*']})` throws `Only permissions specified in the manifest may be requested` when optional host patterns are declared per-scheme. Fixed: per-scheme patterns + contains-fallback (commit 910c061). Every future `permissions.request` origin must be `http://…`/`https://…`, never `*://`.
2. **Step-log wire contract drift.** Interpreter log shape ≠ backend `stepLogEntrySchema` (checkResults/endedAt vs checks/finishedAt, no `type`) — every ingest 400'd since nothing real had ever been delivered. Fixed in d5ee72a: interpreter records `type`, extension maps field-by-field, backend accepts `warnings` (migration 0003, applied on prod).
3. **X (x.com) hydration race.** /i/history serves a "JavaScript is not available" shell first; instant target lookups (`css=[data-testid=tweet]`, `primaryColumn`) miss. Working pattern: anchor on the shell (`role=tab[name=Bookmarks]` — semantic locators rank first and matched), then `elementPresent` with `timeoutMs: 30000` waits for hydration. `data-testid=cellInnerDiv` and `primaryColumn` do NOT exist on the History page.
4. **save_page text = full DOM textContent (~285 KB on X)** — includes `<script>` payloads (`__INITIAL_STATE__`), not just visible text. FIXED: `text` saves now hold only the page's visible text (title + rendered body with block line breaks; scripts, hidden elements and cross-origin frames excluded and counted in the step log) — fix-save-page-visible-text (commit dc5e3ac).
5. **Workflow authoring rule:** any content change to a workflow file MUST bump `version` — the device dedupes imports by (id, version), so same-version re-imports silently change nothing. Hand-authored pilot fixes MUST also carry a `changeNote` (plain text, ≤500 characters) saying what changed and why: the approval screen shows it as the author's words next to the computed diff (add-version-history-and-diff), so the approving user is not rubber-stamping an invisible edit.
6. **Guided builder: "point at it again" without end (cvkeskus.ee, 2026-12-16).** The owner pointed at "Brutopalk 2000 €/kuus", plain text that is no entry of the page outline. The AI may only use ids from the outline, so it asked to point again each time. Fixed: the picked element is always added to the outline. Scripted AI answers had hidden this, so the test double now refuses an element that the outline lacks.
7. **Fields made of plain blocks (cvkeskus.ee).** "Info" above a box of `<div>` fields was read as the caption of the whole box, so `beside=Brutopalk` found nothing and steps fell back to "the 4th row". Fixed in `findCaptionPairs` with a general rule (two or more caption-and-value rows make a box of fields), tested on eight common layouts, not only this site's.

## weworkremotely.com, AI-led building (2026-12-23, second build)

9 AI turns, ended in "stuck", no time zone filter, only skills and link saved. Task 6.3 stays open.

- The site answers automated fetches with a bot check, so its pages were not looked at outside the owner's browser.
- Items open in a preview over the list; each row is also a link to the job's page. The list had 318 entries for 317 jobs, and opening by address was not used.
- No other item could be shown again (3 of 3, then the first one). Causes and fixes: tasks group 7 of `ai-acts-and-investigates-on-its-own`.
- The AI asked for the job title with no preview open, named an element it was not sent and read "Privacy".

## weworkremotely.com, third build (2026-12-23)

26 AI turns, saved, both test runs failed on item 3.

- The list holds a paid advert; its link (`/listing_ads/…/click`) redirects to the advertiser's site.
- A job page offers no single element for its description or its country list.
- The job page's sidebar and description are bullet lists. Fixes: tasks group 8 of `ai-acts-and-investigates-on-its-own`.
