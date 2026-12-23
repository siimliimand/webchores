# Proposal

## Why

The owner's build on weworkremotely.com (2026-12-23) used 31 AI turns, kept 6 steps and ended in "stuck"; 18 turns made no step. The AI could not see why something failed, could not try anything without a question, and several of the extension's own tools were broken. The owner asked that the AI find things out and act by itself, with a button that stops it.

## What Changes

- **BREAKING (how building works):** during AI-led building the AI carries out its steps without "Yes": it clicks, types, chooses, sends forms, opens lists and result pages, and ends repeats. Always on, for every user. Reverses decision 051 ("asked before") and amends 046.
- **BREAKING (payments):** a building step that may move money can run during building, after one "Yes" from the user. Until now it was refused. Saved workflows still never press a payment button.
- A **Stop** button can be pressed at any moment. Nothing further starts. What was already done stays done.
- The AI investigates before it asks: it is told what each action changed and why something failed, it can try an action without keeping it, and it must try another way before "stuck" or a question.
- The extension's faults from that session are fixed: looking at other items, reads inside a repeat that belong to the first item, "for each item" slips, and a page outline filled by the list instead of the opened panel.
- What the job needed and could not be expressed: "contains any of these words", a value that may be missing ("salary if shown"), opening an item by its own address, and skipping items that an earlier run already did ("only new").
- A stronger model can be set for the turns after a failure.

Not included: AI at run time, write steps in saved workflows, sites the user has not allowed, sending read values to the AI beyond decision 060, choosing a file for the user.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: the AI acts without asking; Stop; investigating; payment question; the fixes to repeats, looking and filtering.
- `privacy-compliance`: the user is told, before a build, that the AI acts on the site by itself and what cannot be undone.
- `workflow-schema`: a loop can skip items done in earlier runs; a click on an item can open its address.
- `workflow-interpreter`: how those two run.

## Impact

- **Milestones:** phase 3 (teaching loop) of the Implementation Plan. It builds on the unarchived `add-ai-led-building` and `add-ai-judged-steps` and is archived after them. It runs in parallel with their open owner tasks, `simplify-saving-data` and `add-nested-repeats-pauses-and-live-rows`.
- **Code:** `apps/extension/src/builder`, `content`, the side panel, `packages/drafting`, `packages/workflow-schema`, `packages/interpreter`, `apps/backend/src/ai` (optional second model).
- **Users:** an installed older extension refuses a workflow with the new fields.
- **Cost:** acting and investigating use AI turns faster; the caps of decisions 016, 017 and 025 stay.
- **Documents:** decision log, the Final Plan's "no payments" wording, privacy policy, store claims audit, reviewer notes, Help.
