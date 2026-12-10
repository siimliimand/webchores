/**
 * Run-status → chip view (the dashboard's and run pages' status colouring,
 * per the run-observability spec's terminal states + waiting states). Pure
 * module: plain data in, `{label, tone}` out — the component only renders.
 *
 *   succeeded              → green (ok)
 *   failed-and-notified    → red   (the user was emailed)
 *   expired-missed         → red   (the run never happened)
 *   sign-in-requested      → amber (waiting)
 *   ask-human              → amber (waiting)
 *   skipped-duplicate      → grey  (neutral)
 *   skipped-superseded     → grey  (neutral, consistent with skipped-duplicate)
 *   stopped-by-user        → grey  (neutral)
 *   awaiting-device        → amber (waiting: held for an offline computer)
 *
 * Unknown statuses stay visible verbatim (neutral) — never silently mapped.
 */

export type ChipTone = 'ok' | 'bad' | 'wait' | 'neutral'

export interface StatusChipView {
  label: string
  tone: ChipTone
}

const VIEWS: Record<string, StatusChipView> = {
  succeeded: { label: 'Succeeded', tone: 'ok' },
  'failed-and-notified': { label: 'Failed (notified)', tone: 'bad' },
  'expired-missed': { label: 'Missed', tone: 'bad' },
  'sign-in-requested': { label: 'Waiting: sign-in', tone: 'wait' },
  'ask-human': { label: 'Waiting: question', tone: 'wait' },
  'skipped-duplicate': { label: 'Skipped (duplicate)', tone: 'neutral' },
  'skipped-superseded': { label: 'Superseded', tone: 'neutral' },
  'stopped-by-user': { label: 'Stopped by user', tone: 'neutral' },
  'awaiting-device': { label: 'Awaiting device', tone: 'wait' },
}

/** Maps a run status string (as stored by ingest) to its chip view. */
export function runStatusView(status: string): StatusChipView {
  const known = VIEWS[status]
  if (known !== undefined) return known
  return { label: status, tone: 'neutral' }
}

/** Device status ('active' | 'removed' from the devices table). */
export function deviceStatusView(status: string): StatusChipView {
  switch (status) {
    case 'active':
      return { label: 'Active', tone: 'ok' }
    case 'removed':
      return { label: 'Removed', tone: 'neutral' }
    default:
      return { label: status, tone: 'neutral' }
  }
}

/**
 * Autonomy level → chip view (the workflow list's level column, per the
 * repair-and-autonomy ladder): 0 Draft, 2 Automatic, 3 Quiet. Levels 2 and 3
 * are both earned trust (green); Draft is unproven (grey). An unseen level
 * (1 is reserved for write workflows, phase 5) stays visible as its number —
 * never silently mapped.
 */
export function autonomyLevelView(level: number): StatusChipView {
  switch (level) {
    case 0:
      return { label: 'Draft', tone: 'neutral' }
    case 2:
      return { label: 'Automatic', tone: 'ok' }
    case 3:
      return { label: 'Quiet', tone: 'ok' }
    default:
      return { label: String(level), tone: 'neutral' }
  }
}
