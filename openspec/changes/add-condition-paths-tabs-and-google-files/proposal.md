# Proposal

## Why

The owner's jobs need decisions and more than one place: compare a value, do one thing or another, collect data, put it into a Google file and go on in another tab. Today a condition only knows "contains" and can only skip an item, a run has one tab, and rows can only go to a CSV file.

## What Changes

**Conditions with two paths**
- More comparisons: contains, does not contain, equals, does not equal, larger, larger or equal, less, less or equal, is empty, is not empty.
- Numbers are compared as numbers, also when written "1 299,00 €".
- Several comparisons in one condition, joined by "all of these" or "any of these".
- **If yes** and **Otherwise** steps. Afterwards both paths go on with the same next step. Skipping the item, as today, stays the simple choice.
- Conditions also work outside a repeat.

**Several tabs**
- A workflow can open further tabs, name them, and go back to any of them. Each tab stays as it was left, and values that were read can be used in every tab.

**Rows into a Google file**
- A step that saves rows can add them to a Google Sheet, or as lines to a Google Doc, that the user picked or had created.
- Rows are only added at the end. Nothing in the file is changed or removed, and a repeated attempt adds nothing twice.
- The rows are sent when the run has succeeded, in one go. A failed run leaves the file untouched.
- The extension writes through Google's own interface, not by pasting into the open tab. The file does not have to be open.
- **BREAKING (product rule)** This is the first exception to "read-only". It covers only adding to files the user picked. Every step on a website stays read-only.

Out of scope:
- a two-path condition inside a path of another one, and mixing "all" and "any" in one condition
- comparing dates
- a repeat inside a repeat, also across tabs
- typing or pasting into an open document, changing or deleting existing cells or text
- Excel files (`.xlsx`) stored in Drive; the panel asks the user to save them as a Google Sheet first
- reading data from a Google file, other than its column names
- Microsoft 365
- adding rows in the middle of a run

## Capabilities

### New Capabilities

- `google-files`: connecting a Google account, choosing a Sheet or Doc, adding rows to it exactly once, and what happens when that fails.

### Modified Capabilities

- `teaching-loop`: building conditions with several comparisons and two paths, tabs, and choosing a Google file in a guided session.
- `workflow-schema`: new comparisons, paths, the `tab` step and the Google destination of `collect`.
- `workflow-interpreter`: how a run compares, follows a path and uses several tabs.
- `privacy-compliance`: what goes to Google, with which access, and how it is disclosed.

## Impact

- `packages/workflow-schema` and `packages/interpreter` (both stay free of `chrome.*`), `packages/drafting` (wider condition answer).
- `apps/extension`: builder session, repeat and step list, side panel, window manager and run recovery, a Google client, the end of a run.
- `apps/web`: one page that shows Google's file picker. `apps/backend`: a content security policy for that page only, and the shared schema. No Google token or row reaches our server.
- One new optional Chrome permission, `identity`, asked for when the user first connects Google.
- **The owner** must set up a Google Cloud project and pass Google's app verification, and approve new privacy, terms and store texts that now say "read-only". The store thin build (`add-store-thin-build`) ships without the Google part.
- Deploy the backend and web app before the extension; older extensions refuse the new fields.
- Decision log: amends 028 (one tab), 036 (Downloads only), 040 (conditions inside a repeat only) and the read-only rule of version 1.
- Milestones: phase 3 "AI teaching" for conditions and tabs. The Google part brings a narrow piece of phase 5 "Write workflows" forward.
- Needs `add-pointing-led-steps` committed first, and tasks 7.3 and 7.4 (waiting rows) of `add-builder-conditions-and-paging` before the Google part. No other change may edit the builder session in parallel. `add-billing` and `move-to-webchores-domain` can run in parallel.
