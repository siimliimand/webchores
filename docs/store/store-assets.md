# Store assets checklist

Task 2.3 part 4. What the Chrome Web Store dashboard needs for the item, what exists in
the repo today, and exactly what to capture. Everything is `TODO(submission)` — no asset
exists yet. General capture setup for screenshots: build the default production variant
(`pnpm --filter @bwa/extension build` → `.output/chrome-mv3` — never the `E2E_AUTO_GRANT`
or `OFFSCREEN_HOST` variants), load it unpacked via `chrome://extensions`, and set the
browser window to 1280×800 before capturing so the panels fit CWS's screenshot ratio.

| Asset | CWS requirement | Status in repo | Where it lands |
| --- | --- | --- | --- |
| Icon 128×128 | Required. 128×128 PNG, opaque, full-bleed; Chrome also wants 16/32/48 in the package for toolbar/details rendering. | **Nothing exists.** No `.png`/`.svg`/`.ico` anywhere under `apps/extension`, and `wxt.config.ts` sets no `defaultIcons`, so the current build shows Chrome's default puzzle-piece icon. | Produce the icon, place at `apps/extension/src/public/icon.png` (WXT copies `src/public` to the package root — same mechanism as `sample-workflow.json`), rebuild, upload the 128×128 to the dashboard. |
| Small promo tile 440×280 | 440×280 JPEG/PNG (required/optional as the dashboard shows at submission — check before upload). | Does not exist. | Design from the same artwork as the icon; no product screenshot needed. |
| Marquee promo 1400×560 | 1400×560 JPEG/PNG. | Does not exist. | Wide banner; the where-and-when statement is good banner text ("Runs on your computer, only while it's on."). |
| Screenshots | 1280×800 (or 640×400) JPEG/PNG; at least one, maximum as the dashboard shows at submission. | None captured. | The four below; add more only from this checklist so every screenshot shows a shipped screen. |

`TODO(submission):` produce all four asset types and fill the dashboard fields.

## Screenshots to capture (exactly these four)

### S1 — Side panel status view

The product's single control surface: header with the name and badge strip, the workflow
list with an approved sample workflow, run history line ("Last run: succeeded …").

- Capture: load the build, open the side panel from the toolbar icon, complete Walkthrough
  A once (import + approve) so the list shows an approved workflow, set the window to
  1280×800, capture the full browser window with the panel open on the right. Keep only
  real content in frame — no fake data.
- `TODO(submission):` capture after the sample run so the row shows a real "Last run"
  result.

### S2 — Approval screen on the sample workflow

The screen that carries the trust story: "Approve 'Sample: save a public document'
version 1", the What-it-will-do step list, Sites (`www.rfc-editor.org`), the Access lines,
and the Approve/Decline buttons.

- Capture: panel open at the approval screen (Walkthrough A step 5), before clicking
  Approve. The whole panel must fit in the 1280×800 window frame; scroll so the step
  list and Access section are both visible.
- `TODO(submission):` capture; take a second shot of Chrome's site-access + downloads
  prompts as a spare (not all five slots need using).

### S3 — "While your computer was off" away summary

The missed-run catch-up card — the honest where-and-when statement made visible.

- Capture: schedule a trigger-bearing workflow (e.g. import a file with a cron trigger,
  approve it), let at least one due time pass with Chrome closed, reopen Chrome, open the
  panel. The card renders under the header ("While your computer was off", the counts
  line, per-occurrence rows). 1280×800 full-window capture with the panel open.
- `TODO(submission):` capture; this one needs a real elapsed away period — plan it the day
  before.

### S4 — Import control

The authoring path: the Settings → Workflow files page with the file picked and, ideally,
the named-error inline display for a deliberately broken file (shows validation is real).

- Capture: panel open, import section in frame; take one shot with a valid file picked and
  one with a broken file showing the inline `code at path: message` error line.
- `TODO(submission):` capture; use the broken-file shot only if the error line is legible
  at 1280×800.

## Icon notes for whoever produces it

- The manifest name is fixed: "WebChores: Browser Workflow Automation" (`wxt.config.ts`); the icon
  should read at 16 px (simple glyph, not the initials).
- After adding `src/public/icon.png`, also declare the sizes WXT expects
  (16/32/48/128) or rely on the single 128 file plus Chrome's downscaling — decide at
  build time and keep `src/manifest.test.ts` green.
- `TODO(submission):` verify the built manifest picks the icon up (WXT `defaultIcons`
  handling) before upload.
