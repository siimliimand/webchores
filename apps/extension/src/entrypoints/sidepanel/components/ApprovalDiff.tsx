/**
 * The approval screen's "What changed since the version you approved"
 * section (task 2.2 of add-version-history-and-diff, spec: approval leads
 * with what changed). The changes arrive already risk-ordered with the
 * warnings first (diffWorkflows via buildApprovalDiff), so this is a pure
 * renderer: baseline line, one sentence per change, then the author's note.
 *
 * The note is the author's words (design decision 4): it renders as a plain
 * TEXT node — React escapes it, so markup such as `<b>` shows literally —
 * and is shown even when the diff is empty (a note-only update still
 * renders the section). It never replaces the computed diff; if the two
 * disagree, the diff is the truth.
 *
 * This module stays free of `#imports` / api.ts on purpose: the pure pieces
 * (`hasApprovalDiffContent`) and the component must stay Node-testable via
 * renderToStaticMarkup (the ExportControl.tsx precedent). App.tsx owns all
 * I/O; ApprovalScreen.tsx builds the rows via the view-model.
 */

export interface ApprovalDiffItem {
  sentence: string
  warning: boolean
}

export interface ApprovalDiffProps {
  /** The baseline's version number, named in the muted comparison line. */
  baselineVersion: number
  changes: ApprovalDiffItem[]
  /** The newer document's `changeNote`, null when it carries none. */
  note: string | null
}

/** True when the section should render at all: a change to show OR a note. */
export function hasApprovalDiffContent(changes: ApprovalDiffItem[], note: string | null): boolean {
  return changes.length > 0 || note !== null
}

export function ApprovalDiff({ baselineVersion, changes, note }: ApprovalDiffProps) {
  if (!hasApprovalDiffContent(changes, note)) return null
  return (
    <section className="approval-diff" aria-label="What changed">
      <h2 className="section-title">What changed since the version you approved</h2>
      <p className="muted">Compared with version {baselineVersion} — the last version you approved on this device.</p>
      {changes.map((item, index) => (
        <p
          key={index}
          className={item.warning ? 'approval-diff-item approval-diff-item--warning' : 'approval-diff-item'}
        >
          {item.warning && <span className="approval-diff-warning-mark">Warning</span>}
          {item.sentence}
        </p>
      ))}
      {note !== null && (
        <div className="approval-diff-note">
          <p className="approval-diff-note-label">Note from the author of this version</p>
          {/* The note as a TEXT node: React escapes every character, so a
              note containing `<b>` or `<script>` renders those characters
              literally (spec: the note is shown as text, never as markup). */}
          <p className="approval-diff-note-text">{note}</p>
        </div>
      )}
    </section>
  )
}
