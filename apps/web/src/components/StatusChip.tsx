/**
 * The status chip: a colored dot + label keyed by tone (ok green, bad red,
 * wait amber, neutral grey — the palette in styles.css). All decisions live
 * in lib/statusChip.ts; this is the render.
 */

import { autonomyLevelView, runStatusView, type StatusChipView } from '../lib/statusChip'

export function StatusChip({ view }: { view: StatusChipView }) {
  return (
    <span className={`chip chip--${view.tone}`}>
      <span className="chip-dot" aria-hidden="true" />
      {view.label}
    </span>
  )
}

/** Convenience for run statuses straight off the wire. */
export function RunStatusChip({ status }: { status: string }) {
  return <StatusChip view={runStatusView(status)} />
}

/** Convenience for a workflow's autonomy level straight off the wire. */
export function AutonomyChip({ level }: { level: number }) {
  return <StatusChip view={autonomyLevelView(level)} />
}
