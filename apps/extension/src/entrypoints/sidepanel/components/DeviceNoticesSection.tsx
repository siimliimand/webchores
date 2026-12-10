/**
 * The device notices card (tasks 3.3 / 5.2 of harden-run-correctness):
 * what the DEVICE wrote itself — schedules paused after a
 * `pause_and_notify` failure, and schedules withdrawn because another
 * device took ownership. Rendered near the top (below the must-act sign-in
 * section) and dismissed as a whole; paused workflows stay visible through
 * their rows' Resume action even after dismissal.
 */

import type { DeviceNoticeRow } from '../view-model'
import { noticeStyle } from '../view-model'

export interface DeviceNoticesSectionProps {
  rows: DeviceNoticeRow[]
  onDismiss: () => void
}

export function DeviceNoticesSection({ rows, onDismiss }: DeviceNoticesSectionProps) {
  if (rows.length === 0) return null
  return (
    <section className="section" aria-label="Device notices">
      <h2 className="section-title">Notices</h2>
      <ul className="device-notices" id="device-notices">
        {rows.map((row) => {
          // add-repair-flow (task 3.2/3.4): the notice vocabulary grew
          // (repair-applied / repair-exhausted) — the label + style ride the
          // shared helper so every kind renders honestly.
          const style = noticeStyle(row.kind)
          return (
            <li key={row.id} className={`notice notice--${style.warn ? 'warn' : 'info'} device-notice card`}>
              <p>{row.text}</p>
              <p className="muted">
                {style.label} · {row.whenLabel}
              </p>
            </li>
          )
        })}
      </ul>
      <button type="button" className="btn btn--small" onClick={onDismiss}>
        Dismiss notices
      </button>
    </section>
  )
}
