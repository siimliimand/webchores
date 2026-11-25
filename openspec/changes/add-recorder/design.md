## Context

The baseline `recorder` spec defines what a recording contains; this change implements it and adds the bridge from recording to draft version. It runs in parallel with `add-core-runner`: capture needs no interpreter, replay does, so capture ships first and replay is wired when that change's schema and interpreter land. Phase 2 builds pilot workflows from these recordings; phase 3's agent consumes them.

Preconditions: the spike harness already proved capture and replay on the five target sites; those findings (which locators held, which pages misled) are inputs here.

## Goals / Non-Goals

**Goals:**

- A recording replays immediately, through the real runner, with an honest per-step report.
- Nothing sensitive is ever captured: placeholders on the device, password fields skipped.
- Capture quality is honest: every locator candidate kept, data-sent flagged, structure recorded.

**Non-Goals:**

- AI drafting, repair, teaching questions (phase 3 change).
- Uploading recordings to the backend (phase 3; recordings stay local here).
- Test cases, ratings, autonomy (repair change).
- The Web Store build (separate change).

## Decisions

1. **Recording document in `packages/workflow-schema`.** Steps use the schema-1 vocabulary plus per-step capture metadata: locator candidates, nearby text, accessibility context, data-sent flag, typed note, placeholder references. One validation path for recordings and workflows; the interpreter consumes steps without conversion.

2. **Capture architecture.** A capture content script per frame, started only for a recording session and only on origins the user granted; passive listeners only (no `preventDefault`, so capture never changes page behaviour). Events aggregate in the service worker and are written to the recording store. Capture ends when the user stops, closes the tab, or navigates to a non-granted origin.

3. **Every locator candidate is stored, in ranked order.** Role and name, label, attributes, nearby text, CSS path and position are all computed at capture time. Replay quality against real sites is the evidence for the whole locator design, so the recorder must not pre-select a single "best" locator.

4. **Accessibility structure is per-element, not the full tree.** Computed role, accessible name and nearby text for the elements involved. Enough for the interpreter's resolver and, later, for AI drafting; keeps recordings small.

5. **Data-sent detection is a heuristic that informs, never decides.** A main-world helper observes fetch, XHR, beacon and form submissions during recording and flags the step. The effect question to the user decides the classification, exactly as the baseline requires.

6. **Masking happens before storage, not before sending.** Typed placeholders (month, email, text, number to start) replace values when the step is written; the placeholder-to-value mapping lives in a separate device-only store. Password fields are skipped entirely: no step, no value. One masked screenshot only when the user agrees and the structure is ambiguous.

7. **Input marking.** A captured value can be marked as changing; the step's value becomes `{{name}}` and the recording declares the input with a type. Time-relative types (month) reuse the schema package's input types, so replay resolves them against a reference time.

8. **Replay is an ordinary on-demand run** of run kind `replay` through the real queue and interpreter, so results carry the normal step log. Read-only enforcement applies to recordings exactly as to workflows: a recording whose steps are not all read-only cannot replay.

9. **Draft creation and the inspect view.** Creating a workflow from a recording copies the steps into a draft version; the inspect view (developer and pilot flag) shows recording and draft side by side for hand-finishing. No AI in this change.

10. **Storage and retention.** Recordings live in `chrome.storage.local`, one per workflow lineage, deleted with the workflow. The accessibility context is trimmed to involved elements to stay inside the quota, with a clear error if a recording would exceed it.

## Risks / Trade-offs

- [Capture listeners change page behaviour] → passive listeners only; the spike harness proved replay on all five sites before this change.
- [Data-sent heuristic misses or over-triggers] → the user's answer decides the classification; tuned on the fixture portal and the soak sites.
- [Recordings grow large on table-heavy pages] → trim context, quota check with a clear error, recordings deleted with the workflow.
- [Replay waits on the interpreter landing] → capture, store, review and export ship first; replay is a separate task gated on `add-core-runner` group 3.

## Migration Plan

Greenfield within the extension. Recordings are new local data with no migration path; they are deleted with their workflow.

## Open Questions

- Placeholder type list beyond month, email, text, number: extended when pilot recordings demand it.
- Whether capture needs a visible indicator beyond the badge state: decided in UI review.
