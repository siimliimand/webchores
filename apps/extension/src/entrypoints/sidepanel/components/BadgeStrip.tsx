/**
 * Badge strip (task 4.12): mirrors the toolbar badge state inside the panel —
 * a colored dot per `BadgeKind` (idle gray, running blue, needs-signin yellow,
 * needs-attention red) with the same text ("!", "▶") the action badge shows.
 * Pure rendering over the `BadgeChip` view model; all state decisions live in
 * `toBadgeChip` (view-model.ts).
 */

import type { StatusSnapshot } from '../../../lib/protocol'
import { toBadgeChip } from '../view-model'

export function BadgeStrip({ snapshot }: { snapshot: StatusSnapshot }) {
  const chip = toBadgeChip(snapshot)
  return (
    <span className={`badge-chip badge-chip--${chip.kind}`} title={chip.title}>
      <span className="badge-dot" aria-hidden="true" style={chip.color !== null ? { background: chip.color } : undefined} />
      <span className="badge-label">{chip.label}</span>
      {chip.text !== null && chip.text !== '' && <span className="badge-text">{chip.text}</span>}
    </span>
  )
}
