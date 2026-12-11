import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { insertBareUser } from './helpers/sync-fixtures.js'
import { loadSoakInput, renderCsv, renderMarkdown } from '../scripts/soak-report.js'
import { auditExpectedRuns, deviceContactStats, downloadMethodTable, offlineEmailCounts, siteSessionStats } from '../src/soak/metrics.js'
import { deviceContactDays, devices, emailLog, expectedRuns, runWaits, runs, scheduleRegistrations, stepLogs, workflows, workflowVersions } from '../src/db/schema.js'

/**
 * Integration test (add-soak-evidence-report task 2.3): a TWO-WEEK
 * synthetic soak — three workflows (one declared site each for two of them,
 * two declared sites for the third), a sign-in wait that recurs a week
 * later, a switched-off weekend, and an expired wait — seeded into a real
 * database, loaded through the script's own loader, computed through the
 * pure definitions and rendered. Every number below is HAND-COMPUTED from
 * the seed, so loader, definitions and renderers cannot drift quietly.
 *
 * The window: 2026-11-27T00:00Z → 2026-12-11T00:00Z (14 days).
 * Seed story, per the task: three workflows, a sign-in wait, a
 * switched-off weekend, an expired run.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const START = new Date('2026-11-27T00:00:00Z') // day 0
const UNTIL = new Date('2026-12-11T00:00:00Z') // day 14

/** Day `d`, `hours`:00 (`+ minutes`) UTC inside the window. */
function at(d: number, hours = 0, minutes = 0): Date {
  return new Date(START.getTime() + d * DAY_MS + hours * 60 * 60 * 1000 + minutes * 60 * 1000)
}

describe.skipIf(!hasTestDatabase)('soak report (two-week synthetic soak)', () => {
  let db: TestDatabase
  let accountId: string
  let workflowA: string // Fetch statements — https://bank.example
  let workflowB: string // Download invoices — https://shop.example
  let workflowC: string // Two-site fetcher — its downloads stay unattributed
  /** One live schedule registration per workflow (unique per device+workflow). */
  const registrationByWorkflow = new Map<string, string>()

  beforeAll(async () => {
    db = await createTestDatabase('soak_report')

    accountId = await insertBareUser(db, 'soak-int@example.com')
    const laptop = await insertBareDeviceNamed(db, accountId, 'Work laptop') // the 15-minute cadence
    const studio = await insertBareDeviceNamed(db, accountId, 'Studio PC') // a sparse second device
    // Three workflows with their declared sites (the doc the report reads).
    workflowA = await seedWorkflow('wf-a', 'Fetch statements', ['https://bank.example'])
    workflowB = await seedWorkflow('wf-b', 'Download invoices', ['https://shop.example'])
    workflowC = await seedWorkflow('wf-c', 'Two-site fetcher', ['https://a.example', 'https://b.example'])

    // The expected runs of workflow A: one per day (due 08:00, late window
    // +2 days). Hand story:
    // - days 0-13 received (12 of them — day 3, 6 and 9 differ below)…
    const receivedDays = [0, 1, 2, 4, 5, 7, 8, 10, 11, 12, 13]
    for (const d of receivedDays) await seedExpectedRun(workflowA, d, 'received', null)
    // - day 3: NOTHING delivered and its late window closed on day 5 → the
    //   window's ONE silent failure;
    await seedExpectedRun(workflowA, 3, 'expected', null)
    // - day 6: awaiting-device (the device never came back) → NOT a failure;
    await seedExpectedRun(workflowA, 6, 'awaiting-device', null)
    // - day 9: the schedule was withdrawn → listed separately, not counted.
    await seedExpectedRun(workflowA, 9, 'expected', null, { withdrawnAt: at(10) })

    // Run rows with their step logs. Workflow A: 6 runs — days 1/8 carry the
    // sign-in waits; days 1/2/4/5 log a fetch download, day 7 a watch
    // download (4 fetch + 1 watch for bank.example).
    const runA1 = await seedRun(workflowA, 'a-run-1', 'succeeded', at(1, 9), at(1, 10), [
      { stepId: 'dl', captureMethod: 'fetch', startedAt: at(1, 9, 30) },
    ])
    await seedRun(workflowA, 'a-run-2', 'succeeded', at(2, 8), at(2, 9), [
      { stepId: 'dl', captureMethod: 'fetch', startedAt: at(2, 8, 30) },
    ])
    await seedRun(workflowA, 'a-run-4', 'succeeded', at(4, 8), at(4, 9), [
      { stepId: 'dl', captureMethod: 'fetch', startedAt: at(4, 8, 30) },
    ])
    await seedRun(workflowA, 'a-run-5', 'succeeded', at(5, 8), at(5, 9), [
      { stepId: 'dl', captureMethod: 'fetch', startedAt: at(5, 8, 30) },
    ])
    await seedRun(workflowA, 'a-run-7', 'succeeded', at(7, 8), at(7, 9), [
      { stepId: 'dl', captureMethod: 'watch', startedAt: at(7, 8, 30) },
    ])
    const runA8 = await seedRun(workflowA, 'a-run-8', 'succeeded', at(8, 12), at(8, 14))

    // Workflow B: the EXPIRED wait's run on day 2 (sign-in requested at
    // 10:00, expired-missed) and one later run — 2 blob-catch downloads.
    const runB2 = await seedRun(workflowB, 'b-run-2', 'expired-missed', at(2, 10), at(2, 12), [
      { stepId: 'dl', captureMethod: 'blob-catch', startedAt: at(2, 10, 30) },
    ])
    await seedRun(workflowB, 'b-run-4', 'succeeded', at(4, 10), at(4, 11), [
      { stepId: 'dl', captureMethod: 'blob-catch', startedAt: at(4, 10, 30) },
    ])

    // Workflow C (two declared sites): 3 fetch downloads that stay
    // unattributed — the report lists the workflow, it never guesses.
    await seedRun(workflowC, 'c-run-1', 'succeeded', at(1, 8), at(1, 9), [{ stepId: 'dl', captureMethod: 'fetch', startedAt: at(1, 8, 30) }])
    await seedRun(workflowC, 'c-run-8', 'succeeded', at(8, 8), at(8, 9), [{ stepId: 'dl', captureMethod: 'fetch', startedAt: at(8, 8, 30) }])
    await seedRun(workflowC, 'c-run-10', 'succeeded', at(10, 8), at(10, 9), [{ stepId: 'dl', captureMethod: 'fetch', startedAt: at(10, 8, 30) }])

    // The wait history: sign-in on bank.example day 1 (09:00 → 11:00) and
    // again day 8 (11:00 → 13:00, never followed by another request) — a
    // CLOSED span of exactly 7 days plus an OPEN one — and the expired wait
    // on shop.example day 2 (starts no span).
    await db.db.insert(runWaits).values([
      { runId: runA1, kind: 'sign-in-requested', siteOrigin: 'https://bank.example', startedAt: at(1, 9), endedAt: at(1, 11) },
      { runId: runA8, kind: 'sign-in-requested', siteOrigin: 'https://bank.example', startedAt: at(8, 11), endedAt: at(8, 13) },
      { runId: runB2, kind: 'sign-in-requested', siteOrigin: 'https://shop.example', startedAt: at(2, 10), endedAt: at(2, 12) },
    ])

    // Contact days: Work laptop beat every day EXCEPT the switched-off
    // weekend (days 5-6 have no rows at all) at the full 15-minute cadence;
    // Studio PC contacted only on days 1-3, twice a day (the decision-007
    // signal: a 12-hour cadence, not 15 minutes).
    const contactRows: Array<{ deviceId: string; day: string; count: number }> = []
    for (let d = 0; d < 14; d++) {
      if (d === 5 || d === 6) continue // the switched-off weekend
      contactRows.push({ deviceId: laptop, day: at(d).toISOString().slice(0, 10), count: 96 })
    }
    for (const d of [1, 2, 3]) contactRows.push({ deviceId: studio, day: at(d).toISOString().slice(0, 10), count: 2 })
    await db.db.insert(deviceContactDays).values(contactRows)

    // One offline-period email in the window (decision 007's other
    // measurement).
    await db.db.insert(emailLog).values({
      accountId,
      recipient: 'soak-int@example.com',
      kind: 'offline-device',
      subject: 'Your computer has been offline',
      status: 'sent',
      createdAt: at(7, 12),
    })

    async function seedWorkflow(clientId: string, name: string, sites: string[]): Promise<string> {
      const [row] = await db.db
        .insert(workflows)
        .values({ accountId, clientId, name })
        .returning({ id: workflows.id })
      await db.db.insert(workflowVersions).values({ workflowId: row!.id, version: 1, doc: { id: clientId, permissions: { domains: sites } } })
      // One live registration per workflow (the table is unique per device +
      // workflow); every expected run of the workflow points at it.
      const [registration] = await db.db
        .insert(scheduleRegistrations)
        .values({
          deviceId: laptop,
          workflowId: row!.id,
          trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC' },
          workflowVersion: 1,
        })
        .returning({ id: scheduleRegistrations.id })
      registrationByWorkflow.set(row!.id, registration!.id)
      return row!.id
    }

    async function seedExpectedRun(
      workflowId: string,
      day: number,
      state: 'expected' | 'awaiting-device' | 'received',
      runId: string | null,
      extra: { withdrawnAt?: Date } = {},
    ): Promise<void> {
      await db.db.insert(expectedRuns).values({
        scheduleRegistrationId: registrationByWorkflow.get(workflowId)!,
        workflowId,
        deviceId: laptop,
        dueTime: at(day, 8),
        identity: `${workflowId}-day-${day}-${randomUUID().slice(0, 8)}`,
        lateWindowEnd: at(day + 2, 8),
        state,
        runId,
        ...extra,
      })
    }

    async function seedRun(
      workflowId: string,
      clientRunId: string,
      status: 'succeeded' | 'expired-missed',
      startedAt: Date,
      finishedAt: Date,
      downloads: Array<{ stepId: string; captureMethod: 'fetch' | 'blob-catch' | 'watch'; startedAt: Date }> = [],
    ): Promise<string> {
      const [row] = await db.db
        .insert(runs)
        .values({
          deviceId: laptop,
          workflowId,
          clientRunId,
          status,
          startedAt,
          finishedAt,
          triggerKind: 'schedule',
          noticeWanted: false,
        })
        .returning({ id: runs.id })
      if (downloads.length > 0) {
        await db.db.insert(stepLogs).values(
          downloads.map((dl, seq) => ({
            runId: row!.id,
            seq,
            stepId: dl.stepId,
            type: 'download',
            status: 'passed',
            startedAt: dl.startedAt,
            finishedAt: new Date(dl.startedAt.getTime() + 5000),
            locatorMatched: null,
            checks: [{ name: 'download-arrived', passed: true }],
            captureMethod: dl.captureMethod,
          })),
        )
      }
      return row!.id
    }
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('reproduces the hand-computed audit, tables and renderers', async () => {
    const input = await loadSoakInput(db.db, START, UNTIL, null)

    // -- The audit ------------------------------------------------------
    // 14 expected runs, minus the withdrawn one = 13 judged; day 3's run
    // (no result, late window closed day 5) is the ONE silent failure.
    const audit = auditExpectedRuns(input)
    expect(audit.judged).toBe(13)
    expect(audit.passed).toBe(false)
    expect(audit.failures).toHaveLength(1)
    expect(audit.failures[0]).toMatchObject({ workflowId: workflowA, workflowName: 'Fetch statements', state: 'expected', reason: 'no-result' })
    expect(audit.failures[0]!.dueTime.toISOString()).toBe(at(3, 8).toISOString())
    expect(audit.withdrawn).toHaveLength(1)

    // -- Session lifetime per site --------------------------------------
    // bank.example: 2 requests, ONE closed span of exactly 7 days
    // (day 1 11:00 → day 8 11:00), one open span (day 8 13:00 → until =
    // 5 days 11 hours), median "too few" (1 span). shop.example: the
    // expired wait — 1 request, no spans.
    const sessions = siteSessionStats(input)
    expect(sessions.map((row) => row.site)).toEqual(['https://bank.example', 'https://shop.example'])
    const bank = sessions[0]!
    expect(bank.requests).toBe(2)
    expect(bank.closed).toHaveLength(1)
    expect(bank.closed[0]!.lengthMs).toBe(7 * DAY_MS)
    expect(bank.medianMs).toBeNull()
    expect(bank.longestMs).toBe(7 * DAY_MS)
    expect(bank.open).toHaveLength(1)
    expect(bank.open[0]!.lengthMs).toBe(UNTIL.getTime() - at(8, 13).getTime())
    const shop = sessions[1]!
    expect(shop.requests).toBe(1)
    expect(shop.closed).toHaveLength(0)
    expect(shop.open).toHaveLength(0)

    // -- Download methods per site --------------------------------------
    const methods = downloadMethodTable(input)
    expect(methods.sites).toEqual([
      { site: 'https://bank.example', counts: { fetch: 4, 'blob-catch': 0, watch: 1 }, unknown: 0 },
      { site: 'https://shop.example', counts: { fetch: 0, 'blob-catch': 2, watch: 0 }, unknown: 0 },
    ])
    expect(methods.unattributed).toHaveLength(1)
    expect(methods.unattributed[0]).toMatchObject({
      workflowId: workflowC,
      reason: 'several-declared-sites',
      counts: { fetch: 3, 'blob-catch': 0, watch: 0 },
    })

    // -- Contacts per device per day ------------------------------------
    // Work laptop: 12 active days × 96 (the weekend has no rows) = 1152.
    // Studio PC: 3 days × 2 — the 12-hour cadence decision 007 asks about.
    const contacts = deviceContactStats(input)
    expect(contacts).toHaveLength(2)
    const studio = contacts[0]! // sorted by device name
    const laptop = contacts[1]!
    expect(studio.deviceName).toBe('Studio PC')
    expect(studio.daysWithContact).toBe(3)
    expect(studio.totalContacts).toBe(6)
    expect(studio.medianPerActiveDay).toBe(2)
    expect(studio.expectedPerDay).toBe(96)
    expect(laptop.deviceName).toBe('Work laptop')
    expect(laptop.daysWithContact).toBe(12)
    expect(laptop.totalContacts).toBe(1152)
    expect(laptop.medianPerActiveDay).toBe(96)
    expect(laptop.lowestDay).toEqual({ day: at(0).toISOString().slice(0, 10), count: 96 })

    // -- Offline-period emails ------------------------------------------
    expect(offlineEmailCounts(input)).toEqual([{ accountId, count: 1 }])

    // -- The Markdown render (hand-computed sentences and cells) --------
    const markdown = renderMarkdown({
      since: START,
      until: UNTIL,
      audit,
      sessions,
      methods,
      contacts,
      offline: offlineEmailCounts(input),
      unattributedWaits: 0,
    })
    expect(markdown).toContain('Window: 2026-11-27 → 2026-12-11 (14 days).')
    expect(markdown).toContain('Expected runs judged: 13. Silent failures: 1 — zero silent failures: FAIL.')
    expect(markdown).toContain('| Fetch statements |')
    expect(markdown).toContain('| 2026-11-30T08:00:00.000Z | expected | no result delivered |')
    expect(markdown).toContain('Withdrawn occurrences (listed separately, not counted): 1')
    // bank.example's row: 2 requests, too-few median, 7.0 d longest, 1 open span (5.5 d so far).
    expect(markdown).toContain('| https://bank.example | 2 | too few (1 span) | 7.0 d | 1 (longest 5.5 d so far) |')
    expect(markdown).toContain('| https://shop.example | 1 | too few (0 spans) | — | 0 |')
    expect(markdown).toContain('| https://bank.example | 4 | 0 | 1 | 0 |')
    expect(markdown).toContain('| https://shop.example | 0 | 2 | 0 | 0 |')
    expect(markdown).toContain(`| ${workflowC} (unattributed — several declared sites: https://a.example, https://b.example) | 3 | 0 | 0 | 0 |`)
    expect(markdown).toContain('| Work laptop | 14 | 12 | 1152 | 96 | 2026-11-27 (96) | 96 |')
    expect(markdown).toContain('| Studio PC | 14 | 3 | 6 | 2 | 2026-11-28 (2) | 96 |')
    expect(markdown).toContain('Offline-period emails sent in the window: 1')

    // -- The CSV render (the ledger rows for the same numbers) ----------
    const csv = renderCsv({ audit, sessions, methods, contacts, offline: offlineEmailCounts(input) })
    const rows = csv.trim().split('\n')
    expect(rows[0]).toBe('section,item,metric,value')
    expect(rows).toContain('audit,expected-runs,judged,13')
    expect(rows).toContain('audit,silent-failures,count,1')
    expect(rows).toContain('audit,silent-failures,passed,false')
    expect(rows).toContain('session-lifetime,https://bank.example,sign-in-requests,2')
    expect(rows).toContain('session-lifetime,https://bank.example,median-signed-in-span-ms,too-few')
    expect(rows).toContain(`session-lifetime,https://bank.example,longest-signed-in-span-ms,${7 * DAY_MS}`)
    expect(rows).toContain('session-lifetime,https://bank.example,open-spans,1')
    expect(rows).toContain('session-lifetime,https://shop.example,sign-in-requests,1')
    expect(rows).toContain('download-methods,https://bank.example,fetch,4')
    expect(rows).toContain('download-methods,https://bank.example,watch,1')
    expect(rows).toContain('download-methods,https://shop.example,blob-catch,2')
    expect(rows).toContain(`download-methods,unattributed:${workflowC},fetch,3`)
    expect(rows).toContain('contacts,Work laptop,total-contacts,1152')
    expect(rows).toContain('contacts,Studio PC,median-per-active-day,2')
    expect(rows).toContain('offline-emails,window,sent,1')
  })
})

/** insertBareDevice names every device 'Browser extension'; the report's device rows read the name. */
async function insertBareDeviceNamed(db: TestDatabase, accountId: string, name: string): Promise<string> {
  const id = randomUUID()
  await db.db.insert(devices).values({ id, accountId, name, tokenHash: randomUUID() })
  return id
}
