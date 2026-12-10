/**
 * The readiness checklist's shared presentational pieces (add-readiness-check
 * tasks 4.1–4.2): the per-item status chip and the seven-item list, rendered
 * identically by the readiness view AND the approval screen's gate — one
 * component, so the report cannot look different in the two places. A thin
 * renderer: every status and reason comes from the schema's `evaluateReadiness`
 * via the pure `readiness-logic` module.
 */

import type { ReactNode } from 'react'
import type { ReadinessItem, ReadinessStatus } from '@bwa/workflow-schema'

/** The plain-language chip per status (exported so tests pin the words). */
export const READINESS_STATUS_LABELS: Record<ReadinessStatus, string> = {
  pass: 'passes',
  fail: 'fails',
  missing: 'to do',
}

/** One item's status chip. */
export function ReadinessStatusChip({ status }: { status: ReadinessStatus }) {
  return <span className={`chip readiness-status--${status}`}>{READINESS_STATUS_LABELS[status]}</span>
}

export interface ReadinessItemsListProps {
  /** The report's items, in the schema's fixed order. */
  items: ReadinessItem[]
  /**
   * Per-item fix UI (the readiness view passes its choosers and action
   * buttons, keyed by the item id; absent → the plain list, as the approval
   * screen's gate renders it). Everything is a thin renderer over these.
   */
  fixByItem?: Partial<Record<ReadinessItem['id'], ReactNode>>
}

/** The checklist: one row per criterion — status chip, name, reason, fix. */
export function ReadinessItemsList({ items, fixByItem }: ReadinessItemsListProps) {
  return (
    <ul className="readiness-items">
      {items.map((item) => {
        const fix = fixByItem?.[item.id]
        return (
          <li key={item.id} className="readiness-item" data-readiness-id={item.id}>
            <div className="readiness-item-head">
              <ReadinessStatusChip status={item.status} />
              <strong>{item.label}</strong>
            </div>
            <p className="readiness-item-reason muted">{item.reason}</p>
            {fix !== undefined && <div className="readiness-fix">{fix}</div>}
          </li>
        )
      })}
    </ul>
  )
}
