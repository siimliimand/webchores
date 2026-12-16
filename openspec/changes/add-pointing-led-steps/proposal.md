# Proposal

## Why

On 2026-12-16 the owner built a 15-step workflow on cvkeskus.ee that could neither be finished sensibly nor have worked: the AI chose elements itself, closed a repeat before anything was done in it, opened the same ad twice and turned a test into steps. Pointing already avoids most of this, but it is optional and missing from the first step.

## What Changes

**Pointing comes first, always**
- **BREAKING** The start screen no longer asks "What should happen first?". Starting a session goes straight to pointing on the page.
- **BREAKING** Every step on the page starts with an element the user pointed at. The free text box without an element, "Let me show you" as a choice, and "Let AI suggest" are removed.
- After a confirmed step the session asks for the next element by itself. The user can pause pointing to use the page.
- Going on to the next result pages gets its own action when the user points at the pager.
- Edits, and repairs after a failed test run, use pointing in the same way.

**The AI does one step at a time**
- Words can be added to the element pointed at. They lead to at most one step, on that element only.
- The AI can no longer go back, end a repeat, save rows or add result pages by itself. Those are the user's buttons.

**A step list that can be read**
- Numbered steps with an icon and a short title. Steps done for each item stand inside one block that names the list, its number of items and its result pages.
- Each step has one remove button. The place where the next step goes is marked.

**Repeats without dead ends**
- A finished repeat can still be tried, from the notice that asks for it.
- Removing "Back to the list" opens the item again.
- A repeat in which nothing was done cannot be ended.
- A row uses only values read in its own repeat.
- A condition the shown item does not meet is a clear warning before it is kept.
- The final test run no longer fails because of result pages, or because none of the few items it does meets the condition.

Implementation plan: this continues the teaching loop of phase 3. It builds on `add-point-first-building` (implemented, soak test open), `add-builder-conditions-and-paging` and `add-user-led-builder-steps`, and no other change should edit the builder session in parallel.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `teaching-loop`: how a guided session starts and goes on, what one AI answer may do, how steps are listed, and how repeats are tried, ended and reopened.

## Impact

- Extension: `builder/session.ts`, `builder/repeat.ts`, `builder/log.ts`, `lib/protocol.ts`, the side panel's builder views and styles.
- `packages/drafting`: guided prompt and answer rules.
- No change to the workflow schema, the interpreter or the backend. No deploy of the server is needed.
- Decision log: amends 038 (free instructions, suggestions) and 041 (pointing optional).
- Builder end-to-end tests that type instructions without pointing must be rewritten.
