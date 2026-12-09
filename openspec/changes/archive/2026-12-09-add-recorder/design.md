## Context

The baseline `recorder` spec defines what a recording contains; this change implements it and adds the bridge from recording to draft version. It runs in parallel with `add-core-runner`: capture needs no interpreter, replay does, so capture ships first and replay is wired when that change's schema and interpreter land. Phase 2 builds pilot workflows from these recordings; phase 3's agent consumes them.

Preconditions: spikes 1 and 3 (capture and replay on the target sites) are inputs here: which locators held, which pages misled. **Status:** the phase 0 gate has not been held (decision-log 001), so capture is built against the fixture portal first, and the spike findings are applied when they arrive. If spike 1 fails on a target site, that site leaves the list. The recorder design is not bent to fit it.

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

10. **Signing in during a recording is not recorded.** The user often has to sign in at the start of a recording, because the portal signed them out. The capture script detects a sign-in page with the same signals the runner uses (`sign-in-handling`): a password field, sign-in autocomplete hints, or a sign-in provider outside the workflow's sites. It suspends capture until the user lands back on the workflow's sites, and stores no step and no value from those pages, including the username. The draft gets a check for the post-sign-in page with `onFail: request_sign_in` in its place. Skipping only the password field would leave a username in the recording and a sign-in sequence that the runner must never replay.

11. **Recording happens in the profile that will run the job.** The extension and its sign-ins belong to one Chrome profile. A user who installed it in a dedicated profile records there; the side panel says which profile it runs in, so the user doesn't record in one profile and expect runs in another.

12. **Storage and retention.** Recordings live in `chrome.storage.local`, one per workflow lineage, deleted with the workflow. The accessibility context is trimmed to involved elements to stay inside the quota, with a clear error if a recording would exceed it.

## Risks / Trade-offs

- [Capture listeners change page behaviour] → passive listeners only; verified on the fixture portal, then on each target site as spike 1 results arrive.
- [Data-sent heuristic misses or over-triggers] → the user's answer decides the classification; tuned on the fixture portal and the soak sites.
- [Recordings grow large on table-heavy pages] → trim context, quota check with a clear error, recordings deleted with the workflow.
- [Replay waits on the interpreter landing] → capture, store, review and export ship first; replay is a separate task gated on `add-core-runner` group 3.

## Migration Plan

Greenfield within the extension. Recordings are new local data with no migration path; they are deleted with their workflow.

## Open Questions

- Placeholder type list beyond month, email, text, number: extended when pilot recordings demand it.
- Whether capture needs a visible indicator beyond the badge state: decided in UI review.
