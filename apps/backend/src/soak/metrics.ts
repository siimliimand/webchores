import type { RunStatus } from '../db/schema.js'
import type { SoakContactDayInput, SoakInput, SoakWaitInput } from './types.js'

/**
 * Pure soak-gate definitions (add-soak-evidence-report task 2.1). Each
 * function pins ONE number the phase 1 gate or decision 007's revisit
 * trigger reads, and cites where the definition is fixed (design.md
 * decisions 3–5, the delta specs). The fixture tests pin the numbers, so a
 * later code change cannot silently move a gate number. No DB, no env, no
 * clock — everything is derived from the rows passed in.
 */

/**
 * Median needs at least this many closed spans (design decision 3: "with
 * fewer than three spans the median is printed as 'too few'").
 */
export const MEDIAN_MIN_SPANS = 3

/**
 * The heartbeat cadence the contact counts are read against (proposal:
 * "contacts per device per day against the 15-minute cadence"; decision-log
 * 007's revisit trigger asks 15 vs 30 minutes). 24 h / 15 min = 96.
 */
export const EXPECTED_CADENCE_MINUTES = 15
export const CONTACTS_PER_DAY_AT_CADENCE = (24 * 60) / EXPECTED_CADENCE_MINUTES // 96

const DAY_MS = 24 * 60 * 60 * 1000

/* ------------------------------------------------------------------ */
/* The no-silent-failure audit (design decision 4)                     */
/* ------------------------------------------------------------------ */

/**
 * Silent failure (design decision 4, spec "One unsettled run" /
 * "Device switched off"): an expected run in the window that is neither
 * terminal, nor waiting with its late window still open, nor
 * awaiting-device, at report time. The window selects by due time; the
 * late-window comparison reads the report's `until` (deterministic — a
 * re-run of the same window prints the same verdict). 'deleted-by-user'
 * rows are not the system's failure to report (the user erased them) and
 * never enter the audit; withdrawn occurrences are returned separately and
 * do not count.
 */
export interface SilentFailure {
  workflowId: string
  workflowName: string
  accountId: string
  dueTime: Date
  state: 'expected' | 'missed-notice-sent'
  /** Why it failed: nothing delivered, or a late window that closed without a result. */
  reason: 'no-result' | 'window-closed-waiting'
}

export interface WithdrawnOccurrence {
  workflowId: string
  workflowName: string
  accountId: string
  dueTime: Date
}

export interface PendingOccurrence {
  workflowId: string
  workflowName: string
  accountId: string
  dueTime: Date
  lateWindowEnd: Date
}

export interface SoakAudit {
  /** Expected runs judged (withdrawn, pending and user-deleted rows excluded). */
  judged: number
  /** Unsettled occurrences whose late window is still open at report time: listed, not judged. */
  pending: PendingOccurrence[]
  failures: SilentFailure[]
  withdrawn: WithdrawnOccurrence[]
  /** "zero silent failures" — the pass line holds only when this is true. */
  passed: boolean
}

const TERMINAL_EXPECTED_STATES: ReadonlySet<string> = new Set(['received', 'received-after-notice'])
const WAITING_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['sign-in-requested', 'ask-human'])

export function auditExpectedRuns(input: SoakInput): SoakAudit {
  const failures: SilentFailure[] = []
  const withdrawn: WithdrawnOccurrence[] = []
  const pending: PendingOccurrence[] = []
  let judged = 0
  for (const run of input.expectedRuns) {
    if (run.dueTime < input.since || run.dueTime > input.until) continue
    if (run.state === 'deleted-by-user') continue // the user erased it — not the system's silence
    if (run.withdrawnAt !== null) {
      withdrawn.push({ workflowId: run.workflowId, workflowName: run.workflowName, accountId: run.accountId, dueTime: run.dueTime })
      continue
    }
    const windowOpen = run.lateWindowEnd.getTime() > input.until.getTime()
    const settled = TERMINAL_EXPECTED_STATES.has(run.state) || run.state === 'awaiting-device'
    const waiting = run.runStatus !== null && WAITING_RUN_STATUSES.has(run.runStatus)
    if (!settled && !waiting && windowOpen) {
      // No result yet, but the late window is still open at report time: the
      // run may still start, or the device may still be off and settle as
      // awaiting-device when the window ends. Not yet decided either way —
      // listed as pending, never judged, never a silent failure.
      pending.push({
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        accountId: run.accountId,
        dueTime: run.dueTime,
        lateWindowEnd: run.lateWindowEnd,
      })
      continue
    }
    judged += 1
    if (settled) continue // backend-confirmed terminal state, or the device never came back (decision-log 007)
    // 'expected' or 'missed-notice-sent': settled only by a waiting state
    // whose late window is still open at report time.
    if (waiting && windowOpen) continue
    failures.push({
      workflowId: run.workflowId,
      workflowName: run.workflowName,
      accountId: run.accountId,
      dueTime: run.dueTime,
      state: run.state === 'missed-notice-sent' ? 'missed-notice-sent' : 'expected',
      reason: run.runStatus !== null ? 'window-closed-waiting' : 'no-result',
    })
  }
  return { judged, pending, failures, withdrawn, passed: failures.length === 0 }
}

/* ------------------------------------------------------------------ */
/* Signed-in spans per site (design decision 3)                        */
/* ------------------------------------------------------------------ */

export interface SignedInSpan {
  /** End of the wait that opened the span. */
  from: Date
  /** Start of the next sign-in request; null while the span is open. */
  to: Date | null
  /** Length in ms — the length so far for an open span. */
  lengthMs: number
}

export interface SiteSessionStats {
  site: string
  accountId: string
  /** Sign-in requests recorded on this site (every closed wait, expired ones included). */
  requests: number
  /** Spans still open at report time, each with its length so far. */
  open: SignedInSpan[]
  /** Closed spans (the median and longest read these). */
  closed: SignedInSpan[]
  /**
   * Median closed-span length in ms, or null when fewer than
   * MEDIAN_MIN_SPANS closed spans exist ("too few").
   */
  medianMs: number | null
  /** Longest closed span in ms; null with no closed span. */
  longestMs: number | null
}

/**
 * Sign-in waits only (kind 'sign-in-requested') with a known site origin,
 * grouped per account and site — spans are per ACCOUNT (two devices of one
 * account share a site's session, design decision 3's trade-off note).
 *
 * A span runs from the END of one sign-in wait to the START of the next
 * sign-in wait on the same site. A wait that ended by expiry (its run
 * became 'expired-missed') does NOT start a span — the session it might
 * have opened ended unsigned-in. A wait whose end was never reported (still
 * open) starts nothing either; it counts as a request only. A span with no
 * later request is OPEN, measured up to `until`.
 */
export function siteSessionStats(input: SoakInput): SiteSessionStats[] {
  const bySite = new Map<string, SoakWaitInput[]>()
  for (const wait of input.waits) {
    if (wait.kind !== 'sign-in-requested' || wait.siteOrigin === null) continue
    const key = `${wait.accountId}\u0000${wait.siteOrigin}`
    const list = bySite.get(key)
    if (list) list.push(wait)
    else bySite.set(key, [wait])
  }

  const stats: SiteSessionStats[] = []
  for (const [key, waits] of bySite) {
    const [accountId, site] = key.split('\u0000')
    const ordered = [...waits].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
    const open: SignedInSpan[] = []
    const closed: SignedInSpan[] = []
    let requests = 0
    for (let i = 0; i < ordered.length; i++) {
      const wait = ordered[i]!
      requests += 1
      if (wait.endedAt === null) continue // still waiting — no end, no span
      if (wait.runStatus === 'expired-missed') continue // ended by expiry — no span (decision 3)
      // The next sign-in request on this site after this wait's end.
      const next = ordered.slice(i + 1).find((later) => later.startedAt.getTime() > wait.endedAt!.getTime())
      if (next !== undefined) {
        const to = next.startedAt
        closed.push({ from: wait.endedAt, to, lengthMs: to.getTime() - wait.endedAt.getTime() })
      } else {
        const lengthMs = Math.max(0, input.until.getTime() - wait.endedAt.getTime())
        open.push({ from: wait.endedAt, to: null, lengthMs })
      }
    }
    const sortedClosed = [...closed].sort((a, b) => a.lengthMs - b.lengthMs)
    const medianMs = sortedClosed.length >= MEDIAN_MIN_SPANS ? median(sortedClosed.map((span) => span.lengthMs)) : null
    const longestMs = sortedClosed.length > 0 ? sortedClosed[sortedClosed.length - 1]!.lengthMs : null
    stats.push({ site: site ?? '(unknown)', accountId: accountId ?? '(unknown)', requests, open, closed, medianMs, longestMs })
  }
  return stats.sort((a, b) => a.site.localeCompare(b.site) || a.accountId.localeCompare(b.accountId))
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const upper = sorted[mid]
  if (upper === undefined) return 0
  if (sorted.length % 2 === 1) return upper
  const lower = sorted[mid - 1]
  return lower === undefined ? upper : (lower + upper) / 2
}

/* ------------------------------------------------------------------ */
/* Download methods per site (design decision: per-site method table)  */
/* ------------------------------------------------------------------ */

export type CaptureMethod = 'fetch' | 'blob-catch' | 'watch'

export interface SiteMethodCounts {
  site: string
  counts: Record<CaptureMethod, number>
  /** Downloads with no recorded method (pre-field payloads), counted honestly. */
  unknown: number
}

export interface UnattributedMethodRow {
  workflowId: string
  counts: Record<CaptureMethod, number>
  unknown: number
  /** Why the workflow's downloads carry no site: no declared site, or several. */
  reason: 'no-declared-site' | 'several-declared-sites'
  declared: string[]
}

export interface MethodTable {
  sites: SiteMethodCounts[]
  unattributed: UnattributedMethodRow[]
}

const EMPTY_COUNTS = (): Record<CaptureMethod, number> => ({ fetch: 0, 'blob-catch': 0, watch: 0 })

function bump(counts: Record<CaptureMethod, number>, method: CaptureMethod | null): void {
  if (method === null) return
  counts[method] += 1
}

/**
 * Per-site capture-method counts. Attribution follows the workflow's
 * DECLARED sites (latest version's `permissions.domains`): exactly one
 * declared site → the download counts for it; zero or several → the
 * workflow is listed unattributed (declared sites shown) instead of
 * guessing — the same discipline as the gate report's sign-in attribution.
 */
export function downloadMethodTable(input: SoakInput): MethodTable {
  const sitesByWorkflow = new Map(input.workflowSites.map((row) => [row.workflowId, row.sites]))
  const bySite = new Map<string, Record<CaptureMethod, number>>()
  const unknownBySite = new Map<string, number>()
  const unattributed = new Map<string, UnattributedMethodRow>()

  for (const download of input.downloads) {
    const declared = sitesByWorkflow.get(download.workflowId)
    const site = declared !== undefined && declared.length === 1 ? declared[0]! : null
    if (site === null) {
      const key = download.workflowId
      const row = unattributed.get(key) ?? {
        workflowId: download.workflowId,
        counts: EMPTY_COUNTS(),
        unknown: 0,
        reason: declared === undefined || declared.length === 0 ? ('no-declared-site' as const) : ('several-declared-sites' as const),
        declared: declared ?? [],
      }
      if (download.captureMethod === null) row.unknown += 1
      else bump(row.counts, download.captureMethod)
      unattributed.set(key, row)
      continue
    }
    const counts = bySite.get(site) ?? EMPTY_COUNTS()
    if (download.captureMethod === null) unknownBySite.set(site, (unknownBySite.get(site) ?? 0) + 1)
    else bump(counts, download.captureMethod)
    bySite.set(site, counts)
    unknownBySite.set(site, unknownBySite.get(site) ?? 0)
  }

  return {
    sites: [...bySite.entries()]
      .map(([site, counts]) => ({ site, counts, unknown: unknownBySite.get(site) ?? 0 }))
      .sort((a, b) => a.site.localeCompare(b.site)),
    unattributed: [...unattributed.values()].sort((a, b) => a.workflowId.localeCompare(b.workflowId)),
  }
}

/* ------------------------------------------------------------------ */
/* Contact rates per device (design decision 5)                        */
/* ------------------------------------------------------------------ */

export interface DeviceContactStats {
  deviceId: string
  deviceName: string
  /** Days in the window with at least one contact. */
  daysWithContact: number
  /** Days in the report window (whole days, inclusive). */
  windowDays: number
  totalContacts: number
  /** Median contacts on the days the device DID contact. */
  medianPerActiveDay: number
  /** The day key with the fewest contacts and its count, when any. */
  lowestDay: { day: string; count: number } | null
  /** The full-day count at the expected cadence (96 at 15 min) — the comparison line. */
  expectedPerDay: number
}

/**
 * Per-device contact-day aggregates. The rows ARE day counts — no
 * per-contact time exists to report (device-sync spec "Idle Chrome for a
 * day": 96 heartbeats → count 96, nothing else stored).
 */
export function deviceContactStats(input: SoakInput): DeviceContactStats[] {
  const windowDays = Math.max(1, Math.floor((input.until.getTime() - input.since.getTime()) / DAY_MS))
  const byDevice = new Map<string, SoakContactDayInput[]>()
  for (const row of input.contactDays) {
    const list = byDevice.get(row.deviceId)
    if (list) list.push(row)
    else byDevice.set(row.deviceId, [row])
  }
  const stats: DeviceContactStats[] = []
  for (const [deviceId, rows] of byDevice) {
    const inWindow = rows
      .filter((row) => row.day >= input.since.toISOString().slice(0, 10) && row.day <= input.until.toISOString().slice(0, 10))
      .sort((a, b) => a.day.localeCompare(b.day))
    const counts = inWindow.map((row) => row.count)
    const lowest = inWindow.reduce<{ day: string; count: number } | null>(
      (acc, row) => (acc === null || row.count < acc.count ? { day: row.day, count: row.count } : acc),
      null,
    )
    stats.push({
      deviceId,
      deviceName: rows[0]?.deviceName ?? deviceId,
      daysWithContact: counts.length,
      windowDays,
      totalContacts: counts.reduce((sum, count) => sum + count, 0),
      medianPerActiveDay: counts.length > 0 ? median(counts) : 0,
      lowestDay: lowest,
      expectedPerDay: CONTACTS_PER_DAY_AT_CADENCE,
    })
  }
  return stats.sort((a, b) => a.deviceName.localeCompare(b.deviceName))
}

/** Offline-period emails sent in the window, per account. */
export function offlineEmailCounts(input: SoakInput): { accountId: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const email of input.offlineEmails) {
    if (email.sentAt < input.since || email.sentAt > input.until) continue
    counts.set(email.accountId, (counts.get(email.accountId) ?? 0) + 1)
  }
  return [...counts.entries()].map(([accountId, count]) => ({ accountId, count })).sort((a, b) => a.accountId.localeCompare(b.accountId))
}

/** Waits whose origin the device could not read — counted, never guessed to a site. */
export function unattributedWaitCount(input: SoakInput): number {
  return input.waits.filter((wait) => wait.kind === 'sign-in-requested' && wait.siteOrigin === null).length
}
