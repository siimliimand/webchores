## Why

Today a workflow is taught by recording the whole chore first and drafting afterwards. The AI only sees the recording after the fact, guesses intent, and is limited to three questions. Many users will not finish this flow. The owner's direction (decision-log 024) is that the final product creates and edits workflows only through AI guidance, step by step on the live page, with no manual configuration. Normal runs still use no AI.

Building on the live page lets the AI ask while the page is in front of both sides, lets the user point at what they mean, and lets every step be checked before the next one starts. The output is unchanged: one workflow document, validated against the schema and approved on the device.

## What Changes

- **Guided build session.** The user opens the start page, opens the side panel and describes the whole job. Then each step runs the same loop:
  1. The AI proposes one step in plain words and the extension highlights the target on the page.
  2. If the step only reads or navigates, it runs at once. If it would send data, the user must approve it first.
  3. The AI's check runs after each step, then the user confirms with one click.
  4. The AI declares the job done only when the checks say so, not when it feels confident.
- **Tell or show.** At any step the user can say "let me show you" and point at the element. A pick-mode click selects the element and never reaches the page. The recorder captures single actions the user chooses to do by hand.
- **Visual highlighting.** Our own overlay layer draws three states: pick-mode hover, AI proposal, and several matches (numbered). It never restyles page elements.
- **Page outline instead of screenshots.** The AI sees a masked text outline of the page: visible interactive elements, headings and landmarks, each with a short id, role, accessible name and nearby text. The AI answers with an id. The extension turns the id into locators with the existing `computeLocatorCandidates`. A masked screenshot is a fallback only, sent with the user's consent.
- **End of session.** The two standing questions are asked, a cold replay runs from the start URL in a fresh tab, and the existing readiness checklist applies. The session's step log uses the recording format, so the existing self-test comparison works unchanged.
- **AI-guided editing.** On an existing workflow the user describes a change. The AI proposes a new draft version, which gets a cold replay and is approved through the existing "approval leads with what changed" screen. Schedule, notifications and the workflow name stay direct controls with no AI call.
- **AI access: own key or hosted, with one free workflow.** Hosted AI (route A) and the user's own API key (route B) are the only routes for the builder.
  - A free account can build its **first workflow on hosted AI for free**. It is used up when a workflow from a guided session is first approved, and all attempts share a per-account cost cap.
  - Hosted repairs of that workflow stay free within a monthly count.
  - Hosted edits, and further hosted builds, need the `hostedAi` entitlement.
  - The own-key route is unlimited.
  - A global daily spend cap bounds all free trials together.
- **Token measurement.** Every guided-session call records tokens and cost per step and per session, so the owner can decide after testing whether step-by-step use costs too much.
- **BREAKING (at the final group): retire chat and copy-and-paste drafting.** Once the builder is released:
  - Route D (copy and paste) is removed.
  - The connector's drafting tools (`list_shared_recordings`, `get_recording`, `get_drafting_guide`, `submit_draft`) and recording sharing are removed.
  - The connector's server, OAuth and consent code stay in place, switched off, for later uses such as reading results in chat.
  - The standalone "record then draft" entry is replaced by the builder; the recorder stays as the "show me" tool and for repair hand-over.

Out of scope:
- write steps (version 1 stays read-only)
- AI at run time
- Watch workflows built through the builder (a follow-up; Watch still uses its current path)
- new chat-connector uses
- choosing the cost-cap values, which are set after the owner's token tests

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teaching-loop`: the guided build session, the step loop with check order, page outline and id answers, cold replay, guided editing, route rules for the builder, the hosted trial and its caps, token measurement, and the removal of copy-and-paste and connector drafting.
- `recorder`: pick mode (click selects, never reaches the page), single-action capture during a session, the overlay states, and recording no longer offered as a stand-alone teaching path.
- `privacy-compliance`: the page outline is masked like a recording and viewable before the first request of a session; screenshot fallback by consent; recording sharing removed with the connector drafting tools.
- `billing`: the free plan's one hosted workflow, free hosted repairs of it within a monthly count, and edits needing the entitlement.
- `workflow-schema`: a version records whether it came from a guided session, which identifies the trial workflow.

## Impact

- `packages/drafting`:
  - new guided-session turn format: a step proposal or questions, with `done` declared only through checks
  - outline-aware prompt
  - edit-request prompt
  - fixture tests with a scripted fake provider
- `apps/extension`:
  - `src/content/`: page-outline builder (reuses `recorder/a11y.ts`, `recorder/mask.ts`, `deepQueryAll`) and overlay layer (shadow-root host, pointer-events none)
  - pick mode in the recorder capture entrypoint
  - `src/builder/`: session state machine, step executor via the interpreter, per-step self-check, cold replay hook into the readiness self-test
  - side-panel builder and edit views
  - route picker reduced to own key and hosted (trial state shown)
  - removal of the copy-and-paste UI and the share-recording path in the final group
- `apps/backend`:
  - trial state per account
  - trial cost cap, global daily trial cap and trial-workflow repair count enforced in the hosted relay
  - `ai_usage.purpose` gains `build-step` and `edit`
  - connector drafting tools and shared-recording tables removed in the final group (migration), with a switch that keeps the connector off
- Docs:
  - decision-log 024 (amends 011)
  - privacy policy and store claims (routes C and D removed, outline described)
  - reviewer notes (the overlay and pick mode are our own UI)
  - Final Plan 2.8 and 2.13 updated in the final group
- Milestone: phase 3 "AI teaching" (Implementation Plan phases 3 to 6 outline), rescoped by decision-log 024.
- **Sequencing:** the build starts after the phase 2 pilot, so its findings on which questions matter and where users get stuck inform the step loop. The final group (retiring the old paths) waits until the builder matches or beats record-then-draft on the pilot's workflows.
- **Dependencies:** depends on `add-billing` (entitlements in the heartbeat reply) and on the archived `add-hosted-ai-drafting` relay and `add-readiness-check` self-test.
