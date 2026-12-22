# Proposal

## Why

The people this product is for are not technical and uninstall it when it asks too much. Today the user does the hard part: they choose an AI, find every element, describe every step and decide about lists, pages and files, while the AI only turns one sentence into one step. A new user without an account is also promised a free first workflow and then refused at the first AI request, with a message about a paid plan.

## What Changes

- **BREAKING (how building works):** the user writes one sentence about what they want. The AI leads: it proposes the next step, the element is marked on the page, and the panel asks whether it is right. Reverses decision 043, points 1 to 3, and replaces "point, describe, confirm" of decision 046, point 5.
- One question for each step: "Yes" or "No". After "No" the user writes what is wrong or how it should be, points at the right element, or both.
- When the AI is stuck it says so and asks for the same help: point, write, or both. Pointing stays available at any time.
- The AI recognises by itself when a job repeats over a list, when one item is done, and when there are more result pages. Each is a proposal the user confirms.
- When the user wants something saved, the AI proposes what to save and the panel asks where. The user always chooses the place.
- The AI finds out by itself how a site words something: it looks at other items of the list, in every language found there, and shows the user the texts to tick. Looking adds no steps.
- The AI says when the job is finished. The user agrees or says what is missing.
- Our AI is used without a choice. Own keys, costs and request texts move to "Advanced" in Settings or behind one "Details" line.
- The account is connected before building starts, with one button on the web page instead of a typed code.
- The first-run guide becomes one card. The two questions at the end get safe answers that can be changed later.
- Repair starts with one button, "Fix it".

Not included: AI at run time, AI-made conditions with two paths, AI opening named tabs, the thin Web Store build (it has no builder), and the extra trial runs of workflows that ask for a value.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: the AI leads a guided session and the user confirms or corrects each step; lists, result pages, saving and the end are proposed by the AI.
- `onboarding`: the first-run guide is one card; the rest moves to Help.
- `repair-and-autonomy`: a repair starts with one click and without a choice of AI.
- `device-sync`: an installation can be connected from the panel without typing a code.
- `privacy-compliance`: the user is told, before the first request, that the page's text goes to the AI.

## Impact

- **Milestones:** phase 3 (teaching loop) of the Implementation Plan. It builds on the unarchived changes `add-guided-builder`, `add-user-led-builder-steps`, `add-builder-conditions-and-paging`, `add-point-first-building`, `add-pointing-led-steps`, `add-condition-paths-tabs-and-google-files`, `add-ai-judged-steps`, `simplify-saving-data` and `add-nested-repeats-pauses-and-live-rows`, and is archived after them. It runs in parallel with their open owner tasks.
- **Code:** `packages/drafting` (answer contract and prompts), `apps/extension/src/builder`, the side panel, `apps/web` (connect page).
- **Unchanged:** the workflow schema, the interpreter, the backend's API and database, the payment checks, Chrome's permission prompts, the approval before a version runs.
- **Depends on the owner:** sign-up emails must work (Postmark, owner task 1.1), because the free workflow needs a verified email.
- **Documents:** decision log, store claims audit, reviewer notes, privacy policy.
