import { describe, expect, it } from 'vitest'
import {
  MEDIAN_MIN_SPANS,
  CONTACTS_PER_DAY_AT_CADENCE,
  auditExpectedRuns,
  deviceContactStats,
  downloadMethodTable,
  offlineEmailCounts,
  siteSessionStats,
  unattributedWaitCount,
} from '../../src/soak/metrics.js'
import { refuseWindowOlderThanRetention, retentionDaysEnv } from '../../scripts/soak-report.js'
import type { SoakContactDayInput, SoakDownloadInput, SoakExpectedRunInput, SoakInput, SoakOfflineEmailInput, SoakWaitInput } from '../../src/soak/types.js'

/**
 * Fixture tests for the soak definitions (add-soak-evidence-report task
 * 2.1): one test per scenario in the delta specs (specs/pilot-metrics and
 * specs/device-sync) plus the design decisions behind them — the
 * no-silent-failure audit (design decision 4), signed-in spans (decision 3),
 * the per-site method table, and the per-device-day contact aggregates
 * (decision 5). The retention refusal (design decision 6) is pinned from
 * the script module. Pure: no database.
 */

const DAY_MS = 24 * 60 * 60 * 1000

/** Offset a synthetic anchor date by whole days (fixtures stay readable). */
function offset(base: Date, days: number, ms = 0): Date {
  return new Date(base.getTime() + days * DAY_MS + ms)
}

const START = new Date('2026-11-27T00:00:00Z') // window start
const UNTIL = new Date('2026-12-11T00:00:00Z') // two weeks later — window end

function input(overrides: Partial<SoakInput> = {}): SoakInput {
  return {
    since: START,
    until: UNTIL,
    expectedRuns: [],
    waits: [],
    downloads: [],
    workflowSites: [],
    contactDays: [],
    offlineEmails: [],
    ...overrides,
  }
}

function expectedRun(overrides: Partial<SoakExpectedRunInput> = {}): SoakExpectedRunInput {
  return {
    workflowId: 'wf-1',
    accountId: 'acc-1',
    workflowName: 'Monthly statements',
    dueTime: offset(START, 1, 8 * 60 * 60 * 1000), // day 1, 08:00 UTC
    lateWindowEnd: offset(START, 3, 8 * 60 * 60 * 1000), // late window ends day 3
    state: 'received',
    withdrawnAt: null,
    runStatus: 'succeeded',
    ...overrides,
  }
}

function wait(overrides: Partial<SoakWaitInput> = {}): SoakWaitInput {
  return {
    accountId: 'acc-1',
    kind: 'sign-in-requested',
    siteOrigin: 'https://bank.example',
    startedAt: START,
    endedAt: offset(START, 0, 2 * 60 * 60 * 1000),
    runStatus: 'succeeded',
    ...overrides,
  }
}

function download(overrides: Partial<SoakDownloadInput> = {}): SoakDownloadInput {
  return { workflowId: 'wf-1', accountId: 'acc-1', captureMethod: 'fetch', ...overrides }
}

function contactDay(overrides: Partial<SoakContactDayInput> = {}): SoakContactDayInput {
  return { deviceId: 'dev-1', deviceName: 'Work laptop', day: '2026-11-28', count: 96, ...overrides }
}

function offlineEmail(overrides: Partial<SoakOfflineEmailInput> = {}): SoakOfflineEmailInput {
  return { accountId: 'acc-1', sentAt: offset(START, 5), ...overrides }
}

/* ------------------------------------------------------------------ */
/* The no-silent-failure audit (spec "One unsettled run", "Device      */
/* switched off"; design decision 4)                                   */
/* ------------------------------------------------------------------ */

describe('auditExpectedRuns (the no-silent-failure audit)', () => {
  it('one unsettled run whose late window ended two days ago is listed by workflow and due time; the pass line says failed', () => {
    const result = auditExpectedRuns(
      input({
        expectedRuns: [
          expectedRun({ state: 'expected', runStatus: null, lateWindowEnd: offset(UNTIL, -2) }),
        ],
      }),
    )
    expect(result.judged).toBe(1)
    expect(result.passed).toBe(false)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toMatchObject({ workflowId: 'wf-1', workflowName: 'Monthly statements', state: 'expected', reason: 'no-result' })
    expect(result.failures[0]!.dueTime.toISOString()).toBe(offset(START, 1, 8 * 60 * 60 * 1000).toISOString())
  })

  it('a run awaiting its device (the device made no contact after the due time) is NOT a silent failure', () => {
    const result = auditExpectedRuns(input({ expectedRuns: [expectedRun({ state: 'awaiting-device', runStatus: null })] }))
    expect(result.judged).toBe(1)
    expect(result.failures).toHaveLength(0)
    expect(result.passed).toBe(true)
  })

  it('a run waiting with its late window still open at report time is NOT a silent failure; closed-window waiting is', () => {
    const result = auditExpectedRuns(
      input({
        expectedRuns: [
          // Still inside its late window at `until`: not a failure.
          expectedRun({ state: 'expected', runStatus: 'sign-in-requested', lateWindowEnd: offset(UNTIL, 1) }),
          // Waiting, but the late window closed before the report: a failure.
          expectedRun({ state: 'expected', runStatus: 'ask-human', lateWindowEnd: offset(UNTIL, -1), workflowId: 'wf-2' }),
        ],
      }),
    )
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]!.workflowId).toBe('wf-2')
    expect(result.failures[0]!.reason).toBe('window-closed-waiting')
  })

  it('no result yet with the late window still open is pending, not judged and not a failure (spec "Window still open")', () => {
    const result = auditExpectedRuns(
      input({
        expectedRuns: [
          expectedRun({ state: 'expected', runStatus: null, dueTime: offset(UNTIL, -1), lateWindowEnd: offset(UNTIL, 5) }),
        ],
      }),
    )
    expect(result.pending).toHaveLength(1)
    expect(result.judged).toBe(0)
    expect(result.failures).toHaveLength(0)
    expect(result.passed).toBe(true)
  })

  it('terminal states (received, received-after-notice) pass; a missed notice with no result is a failure', () => {
    const result = auditExpectedRuns(
      input({
        expectedRuns: [
          expectedRun({ state: 'received' }),
          expectedRun({ state: 'received-after-notice', workflowId: 'wf-2', runStatus: 'succeeded' }),
          expectedRun({ state: 'missed-notice-sent', runStatus: null, workflowId: 'wf-3' }),
        ],
      }),
    )
    expect(result.judged).toBe(3)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toMatchObject({ workflowId: 'wf-3', state: 'missed-notice-sent' })
  })

  it('withdrawn occurrences are listed separately and do not count; runs outside the window are not judged', () => {
    const result = auditExpectedRuns(
      input({
        expectedRuns: [
          expectedRun({ state: 'expected', runStatus: null, withdrawnAt: offset(START, 2), workflowId: 'wf-wd' }),
          // Outside the window entirely (due before `since`): not judged.
          expectedRun({ state: 'expected', runStatus: null, dueTime: offset(START, -1), workflowId: 'wf-out' }),
        ],
      }),
    )
    expect(result.judged).toBe(0)
    expect(result.passed).toBe(true)
    expect(result.withdrawn).toHaveLength(1)
    expect(result.withdrawn[0]!.workflowId).toBe('wf-wd')
  })

  it('user-deleted occurrences never enter the audit (the user erased them)', () => {
    const result = auditExpectedRuns(input({ expectedRuns: [expectedRun({ state: 'deleted-by-user', runStatus: null })] }))
    expect(result.judged).toBe(0)
    expect(result.passed).toBe(true)
  })

  it('"zero silent failures" over a full clean window', () => {
    const result = auditExpectedRuns(
      input({
        expectedRuns: Array.from({ length: 12 }, (_, i) => expectedRun({ workflowId: `wf-${i}`, dueTime: offset(START, i + 1, 8 * 3600_000) })),
      }),
    )
    expect(result.judged).toBe(12)
    expect(result.passed).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Signed-in spans per site (spec "Two requests a week apart",         */
/* "Too few spans"; design decision 3)                                 */
/* ------------------------------------------------------------------ */

describe('siteSessionStats (the session-lifetime table)', () => {
  it('two sign-in requests a week apart show one closed span of 7 days', () => {
    const stats = siteSessionStats(
      input({
        waits: [
          wait({ startedAt: offset(START, 1), endedAt: offset(START, 1, 2 * 60 * 60 * 1000) }), // ends day 1 +2 h
          wait({ startedAt: offset(START, 8, 2 * 60 * 60 * 1000), endedAt: offset(START, 8, 3 * 60 * 60 * 1000) }), // next request day 8 +2 h
        ],
      }),
    )
    expect(stats).toHaveLength(1)
    const site = stats[0]!
    expect(site.site).toBe('https://bank.example')
    expect(site.requests).toBe(2)
    expect(site.closed).toHaveLength(1)
    expect(site.closed[0]!.lengthMs).toBe(7 * DAY_MS) // day 1 +2 h → day 8 +2 h
    // The SECOND wait has no later request — it opens its own span (shown
    // as open with its length so far), which is the table's open-spans cell.
    expect(site.open).toHaveLength(1)
    // One closed span is below MEDIAN_MIN_SPANS: "too few", longest still shown.
    expect(site.medianMs).toBeNull()
    expect(site.longestMs).toBe(7 * DAY_MS)
  })

  it('a wait that ended by expiry (the run became expired-missed) does not start a span', () => {
    const stats = siteSessionStats(
      input({
        waits: [
          wait({ startedAt: offset(START, 1), endedAt: offset(START, 1, 2 * 60 * 60 * 1000), runStatus: 'expired-missed' }),
          wait({ startedAt: offset(START, 8), endedAt: offset(START, 8, 2 * 60 * 60 * 1000), runStatus: 'succeeded' }),
        ],
      }),
    )
    const site = stats[0]!
    expect(site.requests).toBe(2) // both requests count
    expect(site.closed).toHaveLength(0) // the expired wait opened no span
  })

  it('a span with no later request is open, measured up to the report end', () => {
    const stats = siteSessionStats(
      input({
        waits: [wait({ startedAt: offset(START, 1), endedAt: offset(START, 1, 2 * 60 * 60 * 1000) })],
      }),
    )
    const site = stats[0]!
    expect(site.closed).toHaveLength(0)
    expect(site.open).toHaveLength(1)
    expect(site.open[0]!.to).toBeNull()
    expect(site.open[0]!.lengthMs).toBe(UNTIL.getTime() - offset(START, 1, 2 * 60 * 60 * 1000).getTime())
  })

  it('two closed spans is too few for a median; the longest is still shown', () => {
    // Each span runs from one wait's END to the NEXT wait's START:
    // day1+2h → day5 = 4 days minus 2 h, and day5+2h → day9 the same.
    const spans = [
      wait({ startedAt: offset(START, 1), endedAt: offset(START, 1, 2 * 3600_000) }),
      wait({ startedAt: offset(START, 5), endedAt: offset(START, 5, 2 * 3600_000) }),
      wait({ startedAt: offset(START, 9), endedAt: offset(START, 9, 2 * 3600_000) }), // no later request → open
    ]
    const stats = siteSessionStats(input({ waits: spans }))
    const site = stats[0]!
    expect(site.closed).toHaveLength(2)
    expect(site.medianMs).toBeNull() // fewer than MEDIAN_MIN_SPANS → "too few"
    expect(site.longestMs).toBe(4 * DAY_MS - 2 * 3600_000)
    expect(site.open).toHaveLength(1)
    expect(MEDIAN_MIN_SPANS).toBe(3)
  })

  it('the median of three spans is the middle value, not the mean', () => {
    const stats = siteSessionStats(
      input({
        waits: [
          wait({ startedAt: offset(START, 1), endedAt: offset(START, 2) }), // span 1: day 2 → day 4
          wait({ startedAt: offset(START, 4), endedAt: offset(START, 8) }), // span 2: day 8 → day 10
          wait({ startedAt: offset(START, 10), endedAt: offset(START, 13) }), // span 3: day 13 → day 16
          wait({ startedAt: offset(START, 16), endedAt: offset(START, 17) }), // no later request → open
        ],
      }),
    )
    const site = stats[0]!
    expect(site.closed).toHaveLength(3)
    expect(site.medianMs).toBe(2 * DAY_MS)
    expect(site.longestMs).toBe(3 * DAY_MS)
    expect(site.open).toHaveLength(1)
  })

  it('spans are per account AND site; another site keeps its own spans', () => {
    const stats = siteSessionStats(
      input({
        waits: [
          wait({ accountId: 'acc-1', siteOrigin: 'https://bank.example', startedAt: offset(START, 1), endedAt: offset(START, 2) }),
          wait({ accountId: 'acc-1', siteOrigin: 'https://shop.example', startedAt: offset(START, 3), endedAt: offset(START, 4) }),
          wait({ accountId: 'acc-2', siteOrigin: 'https://bank.example', startedAt: offset(START, 5), endedAt: offset(START, 6) }),
        ],
      }),
    )
    // Sorted by site, then account: the two bank.example spans never mix.
    expect(stats.map((row) => `${row.accountId} ${row.site}`)).toEqual([
      'acc-1 https://bank.example',
      'acc-2 https://bank.example',
      'acc-1 https://shop.example',
    ])
  })

  it('ask-human waits never enter the session table; origin-less waits are counted separately', () => {
    const result = input({
      waits: [
        wait({ kind: 'ask-human', siteOrigin: 'https://bank.example' }),
        wait({ siteOrigin: null }),
      ],
    })
    expect(siteSessionStats(result)).toHaveLength(0)
    expect(unattributedWaitCount(result)).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* Download methods per site (spec "Mixed methods")                    */
/* ------------------------------------------------------------------ */

describe('downloadMethodTable (the per-site method table)', () => {
  it('a site whose downloads used fetch four times and watch once shows fetch 4 and watch 1', () => {
    const downloads = [
      download({ captureMethod: 'fetch' }),
      download({ captureMethod: 'fetch' }),
      download({ captureMethod: 'fetch' }),
      download({ captureMethod: 'fetch' }),
      download({ captureMethod: 'watch' }),
    ]
    const table = downloadMethodTable(input({ downloads, workflowSites: [{ workflowId: 'wf-1', sites: ['https://bank.example'] }] }))
    expect(table.sites).toHaveLength(1)
    expect(table.sites[0]).toMatchObject({ site: 'https://bank.example', counts: { fetch: 4, 'blob-catch': 0, watch: 1 }, unknown: 0 })
  })

  it('a workflow with several declared sites is listed unattributed, never guessed to one site', () => {
    const table = downloadMethodTable(
      input({
        downloads: [download({ workflowId: 'wf-multi', captureMethod: 'blob-catch' })],
        workflowSites: [{ workflowId: 'wf-multi', sites: ['https://a.example', 'https://b.example'] }],
      }),
    )
    expect(table.sites).toHaveLength(0)
    expect(table.unattributed).toHaveLength(1)
    expect(table.unattributed[0]).toMatchObject({ workflowId: 'wf-multi', reason: 'several-declared-sites', counts: { 'blob-catch': 1 } })
    expect(table.unattributed[0]!.declared).toEqual(['https://a.example', 'https://b.example'])
  })

  it('downloads with no recorded method (pre-field payloads) count as unknown', () => {
    const table = downloadMethodTable(
      input({
        downloads: [download({ captureMethod: null }), download({ captureMethod: null }), download({ captureMethod: 'fetch' })],
        workflowSites: [{ workflowId: 'wf-1', sites: ['https://bank.example'] }],
      }),
    )
    expect(table.sites[0]).toMatchObject({ counts: { fetch: 1 }, unknown: 2 })
  })
})

/* ------------------------------------------------------------------ */
/* Contact rates per device (spec "Idle Chrome for a day"; decision 5) */
/* ------------------------------------------------------------------ */

describe('deviceContactStats and offlineEmailCounts (decision 007 measurements)', () => {
  it('heartbeats every 15 minutes for a full day read as 96 for that day — the only number stored', () => {
    expect(CONTACTS_PER_DAY_AT_CADENCE).toBe(96)
    const stats = deviceContactStats(input({ contactDays: [contactDay({ count: 96 })] }))
    expect(stats).toHaveLength(1)
    const row = stats[0]!
    expect(row.totalContacts).toBe(96)
    expect(row.daysWithContact).toBe(1)
    expect(row.medianPerActiveDay).toBe(96)
    expect(row.expectedPerDay).toBe(96) // the comparison line against the 15-minute cadence
  })

  it('the median reads the active days only; the lowest day is named', () => {
    const stats = deviceContactStats(
      input({
        contactDays: [
          contactDay({ day: '2026-11-28', count: 96 }),
          contactDay({ day: '2026-11-29', count: 48 }), // the switched-off weekend's half cadence
          contactDay({ day: '2026-11-30', count: 96 }),
          contactDay({ day: '2026-12-15', count: 96 }), // outside the window → ignored
        ],
      }),
    )
    const row = stats[0]!
    expect(row.daysWithContact).toBe(3)
    expect(row.totalContacts).toBe(240)
    expect(row.medianPerActiveDay).toBe(96)
    expect(row.lowestDay).toEqual({ day: '2026-11-29', count: 48 })
  })

  it('offline-period emails are counted in the window only', () => {
    const counts = offlineEmailCounts(
      input({
        offlineEmails: [offlineEmail({ sentAt: offset(START, 5) }), offlineEmail({ sentAt: offset(START, 6) }), offlineEmail({ sentAt: offset(UNTIL, 1) })],
      }),
    )
    expect(counts).toEqual([{ accountId: 'acc-1', count: 2 }])
  })
})

/* ------------------------------------------------------------------ */
/* The retention refusal (spec "Window too old"; design decision 6)    */
/* ------------------------------------------------------------------ */

describe('the report refuses windows retention cannot cover', () => {
  const NOW = new Date('2026-12-11T00:00:00Z')

  it('a window starting 40 days ago with 30-day retention exits with the limit named', () => {
    expect(() => refuseWindowOlderThanRetention(new Date(NOW.getTime() - 40 * DAY_MS), NOW, 30)).toThrowError(
      /30 days.*2026-11-11/,
    )
  })

  it('a window within the retention window passes', () => {
    expect(() => refuseWindowOlderThanRetention(new Date(NOW.getTime() - 29 * DAY_MS), NOW, 30)).not.toThrow()
    expect(() => refuseWindowOlderThanRetention(new Date(NOW.getTime() - 30 * DAY_MS), NOW, 30)).not.toThrow()
  })

  it('the retention days read the env override and fail loudly on a malformed one', () => {
    expect(retentionDaysEnv({})).toBe(30)
    expect(retentionDaysEnv({ JOBS_RETENTION_LOG_DAYS: '45' })).toBe(45)
    expect(() => retentionDaysEnv({ JOBS_RETENTION_LOG_DAYS: 'weeks' })).toThrowError(/positive whole number/)
  })
})
