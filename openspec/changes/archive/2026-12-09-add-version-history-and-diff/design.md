## Context

The device store keeps every version with an approval record and an append-only change log (`lib/stores.ts`), and `restoreVersion` already refuses versions without an approval record. The approval screen is built from the document by the shared plain-language renderer (`packages/workflow-schema/src/render.ts`). The approval rule forbids server-sent text on the approval screen; the diff must therefore be computed on the device from two documents.

## Goals / Non-Goals

**Goals:** a user approving a new version sees, in plain sentences, exactly what differs from the last version they approved, with the risky changes first; any two versions can be compared; an earlier approved version can be restored from the panel.

**Non-Goals:** a textual JSON diff; three-way merges; editing workflows in the panel.

## Decisions

1. **Diff by step id, not by position.** Steps carry unique ids (validator rule). Matching by id gives added / removed / changed / moved; a step whose id changed reads as removed plus added, which is the honest reading. Field-level changes inside a step are reported per field (locator list, expect, value, effect, onFail, `within`).

2. **Diff lives in `workflow-schema`, rendered by the existing renderer.** Each change is a typed record (`{ kind: 'site-added', host }`, `{ kind: 'step-changed', id, fields }`, ...) plus a sentence from the renderer, so the approval screen and the history view say the same thing and the "every step type renders" test extends to diffs. Pure function, unit-testable, usable later by repair (phase 4).

3. **Risk ordering.** Changes are sorted: site added → effect changed → new acting step → trigger or catch-up change → everything else. Site additions and effect changes also get a warning style. This mirrors the repair rule that a site or write step can never be added without approval.

4. **`changeNote` is document content, so it is shown as the author's words.** It is plain text, length-capped, rendered as text (never HTML), and labelled "Note from the author of this version". It does not replace the computed diff; if note and diff disagree, the diff is the truth. A note does not need a version bump on its own but, like any content change, requires one (`agents.md` authoring rule).

5. **Baseline for the approval diff is the last version approved on this device**, not the previous version number. A restored backup on a new device with no approvals shows no diff, only the full view.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `workflow-schema` | "Versions are saved, restorable and diffable": diff view and surfaced restore | — |
| others | — | unchanged |

## Risks / Trade-offs

- [Noise from locator re-ordering] → locator list changes are summarised as one sentence ("the way step 3 finds its target changed"), detail on expand.
- [Schema change touches parity] → additive optional field; parity corpus gains one valid document with a note and one invalid one with an over-long note.

## Migration Plan

Additive schema field; existing documents stay valid. No storage migration: history reads the existing version list and change log.
