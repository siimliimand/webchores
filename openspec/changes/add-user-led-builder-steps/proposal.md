# Proposal

## Why

The guided builder asks for the whole job up front, and the AI then plans every step towards it. People often cannot describe a whole flow in advance but always know the next thing to do, and the AI has to guess both the plan and the element. Letting the user describe one step at a time removes the planning guess, shows mistakes at the step where they happen, and fits the small model production runs on.

## What Changes

- **The user leads.** The start screen asks what should happen first. The AI carries that out on the page, the user confirms as today, and the panel then waits and asks "What next?". No AI request is sent while it waits.
- **One instruction may need several steps.** "Open Billing and download the latest invoice" runs as separate, separately confirmed steps. The panel asks "What next?" only when the instruction is finished.
- **Let AI suggest.** At "What next?" the user can ask the AI for the next step instead. This is today's behaviour, one step at a time, and needs the overall goal.
- **The overall goal becomes optional.** It is a hint for the AI, not the thing the session works through by itself.
- **The user ends the session.** "That's everything" replaces the AI's done claim. The goal checks stay, run without an AI call, and explain a refusal to the user instead of the AI.
- **Only this one, or every item.** When a confirmed click or download is one of several similar items, the confirm card offers both choices. While a repeat is open the panel says so and offers "Done with this item".
- **Give up on an instruction.** The user can drop the current instruction and describe something else. Confirmed steps stay.
- **Page moved by hand.** If the user left the page where the last confirmed step ended, the panel says so before the next instruction runs, because the workflow would not repeat that move.
- **Standing questions once.** They are asked only at the end, before the test run, and no longer also on the start screen.
- Guided edit sessions that continue step by step use the same "What next?" loop. Whole-document edits are unchanged.

Out of scope:
- undoing an already confirmed step
- a separate "AI plans everything" mode (the suggest button covers it)
- paging through lists, or a repeat inside a repeat (decision-log 037's limits stay)
- changes to runs, the schema, the backend, or the cost caps

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: a guided session is led by the user's instructions, one at a time; the user, not the AI, ends it; repeating for every item is the user's choice; the standing questions are asked once, at the end.

## Impact

- `packages/drafting`: the guided answer contract and parser (`guided.ts`), the session prompts (`guidedPrompt.ts`).
- `apps/extension`: the session service and store (`src/builder/`), the panel protocol, the background message handlers, the builder and edit views.
- `e2e/tests/extension-builder-new-tab.spec.ts` and `extension-builder-each-item.spec.ts` drive the old loop and must follow the new one.
- No backend change: purposes, turn caps and ledger stay. No change to `packages/interpreter` or the workflow schema.
- Docs: a new decision-log entry amending 024 and 037, and the pointer in Final Plan 2.10.
- Milestone: phase 3 "AI teaching" (Implementation Plan, phases 3 to 6 outline).
- Depends on `add-guided-builder`, whose `teaching-loop` requirements it modifies, so it must be archived after that change. Runs in parallel with `add-workflow-memory`, `add-core-runner`, `add-billing`, `add-store-thin-build` and `move-to-webchores-domain`.
- Should land before `add-guided-builder` tasks 6.2 (token test), 7.1 (release criterion) and 7.6 (end-to-end), which would otherwise measure and test the old loop.
