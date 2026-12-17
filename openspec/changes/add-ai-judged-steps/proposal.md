# Proposal

## Why

On 2026-12-17 the owner could not choose "All 30 similar" because one name in the list held a money word. The check compares names with a word list, so "Payment specialist" counts as a payment, and it blocks even reading. The AI that makes the step can judge this far better, if every step on the page goes through it.

## What Changes

**The AI judges whether a step moves money**
- The AI says for each click or download whether it could pay, order or transfer, with a short reason. The user sees the reason when a step is refused.
- A small fixed list of clear payment phrases ("Pay now", "Place order") still blocks buttons, whatever the AI says. It never applies to links, to reading or to text near an element.
- "All N similar" is no longer blocked because of words in the names.
- A run checks each button against the same fixed list just before clicking it.
- The recorder locks only clear payment buttons. Other money words lead to the effect question.

**Every step on the page is made by the AI**
- **BREAKING** The quick actions are removed: open, download, read the value, read in each row, add a condition, add a comparison and repeat for all result pages. The user describes the step instead.
- The AI learns the three things only those buttons could do: reading in every row, a further comparison, and going through result pages.
- Buttons that act on no element stay: ending or trying a repeat, saving a row, paths, tabs and finishing.

**Cancel**
- A "Cancel this step" button on every card of an open step, also while the AI is working. Confirmed steps stay. It replaces "Point at something else".

**Change an earlier step**
- Each confirmed step gets a "Change" button. Today a wrong step can only be removed, and removing one that opens a page takes every later step with it.
- A value's name, a condition's comparison and a file name are changed in place.
- Anything else is shown again: the session goes to the page where the step was made, the user points and describes, and the new step takes the old one's place. Later steps that still work are kept.

Implementation plan: this continues the teaching loop of phase 3. It builds on `add-pointing-led-steps` and `add-condition-paths-tabs-and-google-files`, and must be archived after them. No other change should edit the builder session in parallel.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `teaching-loop`: how steps are made, who judges money, and how a step is cancelled or changed.
- `recorder`: which recorded actions are locked as money-moving.
- `workflow-interpreter`: a run refuses to click a clear payment button.

## Impact

- Extension: `builder/session.ts`, `builder/effectGate.ts`, `recorder/moneyWording.ts`, `recorder/session.ts`, `recorder/review.ts`, `content/inpageCore.ts`, `lib/protocol.ts` and the builder panel.
- `packages/drafting`: guided prompt, answer contract and parser.
- `packages/interpreter`: one new failure that cannot be repaired.
- More AI requests: each step on the page now needs at least one, and counts towards the 60 turns of a session.
- No change to the workflow schema or the backend.
- Decision log: amends 037 (point 6), 041 (point 3) and 043 (points 3 and 4).
- Session, panel and end-to-end tests that use the quick actions must be rewritten.
