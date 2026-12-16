# Proposal

## Why

Describing a step in words alone is hard, and most misunderstandings in the guided builder are about *which* element is meant. A real session on 2026-12-16 used 43 AI turns and still checked "Töö aeg" instead of "Töö tüüp". The user can point at an element, but only at one, and the product learns that "all 30 ads" are meant only after the step has run.

## What Changes

**Pointing at several similar elements** (first part, useful alone)
- **The group shows at once.** Clicking one element outlines it and every similar one, with their number. The user keeps "Only this one" or chooses "All 30 similar" *before* anything runs.
- **A wrong group is corrected by clicking.** Clicking a missed element adds it, clicking a wrong one removes it, and the extension finds a rule that fits all clicks. If none fits, it says so instead of guessing.
- **The rule is saved, not the elements,** so tomorrow's list works too.
- **Groups can be read, not only opened.** "The price in every row" works without opening the rows. More fields of the same row can be added, each a column of the CSV.

**A step starts with pointing**
- **Suggested actions.** For the element pointed at, the panel offers what fits: open it, download it, read it, or go on only if it contains a text. These need no AI request.
- **A description when needed.** The user can add their own words to the element or group. The AI then proposes the step, or asks.
- **Words and element are compared.** When the words name "Töö tüüp" and the element belongs to "Töö aeg", the panel asks which one is meant, without an AI request.

**Finding mistakes before the end**
- **Try it on other items.** After one item is done, the steps can be tried on a few more. The panel shows what was read for each and which ones match.
- **Any step can be removed,** not only the last one.
- **Loose ends are named** before the session ends, such as a value that is read but not saved.

Steps that have nothing to point at ("go back", "save a row") and plain instructions without pointing work as before.

Out of scope:
- a group inside another group, and a repeat inside a repeat
- groups across several frames or shadow trees
- suggested actions for filling in fields (the user describes these, as today)
- changing a confirmed step in place or reordering steps
- lists that load more on scroll

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `teaching-loop`: choosing a group while pointing, suggested actions, comparing words with the element, reading fields from each row, trying other items, removing any step, loose ends.
- `recorder`: pick mode selects and corrects a group; the highlight layer gets a state for it.
- `workflow-schema`: a step's target can be found inside the current item of a repeat.
- `workflow-interpreter`: how such a target is found, and a repeat that never leaves its list.
- `privacy-compliance`: what the AI gets to know about a group and about tried items.

## Impact

- `apps/extension`: pick mode, overlay, similar items, builder session, repeat module, side panel, page adapter.
- `packages/workflow-schema` and `packages/interpreter`: one optional field on targets. Both stay free of `chrome.*`.
- `packages/drafting`: the picked-element turn and the session prompt.
- `apps/backend`: no new code, but it validates with the shared schema, so **the server must be deployed before the extension**. An older extension refuses a workflow that uses the new field.
- No new manifest permission, and fewer AI requests per step.
- Docs: a decision-log entry amending 037 and 038.
- Milestone: phase 3 "AI teaching" (Implementation Plan, phases 3 to 6 outline).
- Builds on `add-builder-conditions-and-paging` (captions, named reads, conditions, rows, removing the last step), `add-user-led-builder-steps` and `add-guided-builder`, and must be archived after them. Runs in parallel with `add-billing`, `add-store-thin-build` and `move-to-webchores-domain`.
