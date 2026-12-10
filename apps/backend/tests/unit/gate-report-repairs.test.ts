import { describe, expect, it } from 'vitest'
import { countRepairs, repairVersions, splitRepairs } from '../../src/pilot/metrics.js'
import { buildReport } from '../../src/pilot/report.js'
import { renderCsv, renderMarkdown } from '../../scripts/gate-report.js'
import type {
  ApprovalInput,
  PilotAccountInput,
  ReportInput,
  ScheduleInput,
  WorkflowInfoInput,
} from '../../src/pilot/types.js'
import type { VersionProvenanceJson } from '../../src/db/schema.js'

/**
 * Fixture tests for the repairs split in the phase 2 gate report
 * (add-launch-metrics task 2.4, spec requirement "Repairs are split by how
 * they were applied"): one self-applied + one approved repair after pilot
 * start → two repairs, one of each. The DEFINITION of what counts as a
 * repair is frozen (pinned by the task 2.2 countRepairs fixtures in
 * pilot-metrics.test.ts, which stay unchanged) — the split only classifies
 * the already-counted versions by provenance, and versions with unknown
 * provenance are listed, never guessed. The invariant repairs =
 * self-applied + approved + unknown is pinned here at every level (metric,
 * report model, Markdown, CSV). Pure: no database.
 */

const DAY_MS = 24 * 60 * 60 * 1000

/** Offset a synthetic anchor date by whole days (fixtures stay readable). */
function offset(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS)
}

const START = new Date('2026-02-01T00:00:00Z')

function account(overrides: Partial<PilotAccountInput> = {}): PilotAccountInput {
  return {
    accountId: 'acc-1',
    email: 'pilot@example.com',
    priceGroupSeen: 15,
    priceConverted: 15,
    depositDollars: 15,
    pilotStartAt: START,
    endedAt: null,
    ...overrides,
  }
}

function workflow(overrides: Partial<WorkflowInfoInput> = {}): WorkflowInfoInput {
  return { workflowId: 'wf-1', accountId: 'acc-1', name: 'Price watch', sites: ['github.com'], ...overrides }
}

function schedule(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return { workflowId: 'wf-1', live: true, ...overrides }
}

function approval(version: number, approvedAt: Date, workflowId = 'wf-1'): ApprovalInput {
  return { workflowId, version, approvedAt }
}

function selfAppliedProvenance(): VersionProvenanceJson {
  return { source: 'repair', autoApplied: true }
}

function approvedProvenance(): VersionProvenanceJson {
  return { source: 'repair', autoApplied: false }
}

function reportInput(parts: Partial<ReportInput> = {}): ReportInput {
  return {
    accounts: parts.accounts ?? [],
    payments: parts.payments ?? [],
    supportEntries: parts.supportEntries ?? [],
    workflows: parts.workflows ?? [],
    expectedRuns: parts.expectedRuns ?? [],
    schedules: parts.schedules ?? [],
    approvals: parts.approvals ?? [],
    runs: parts.runs ?? [],
    signInRequests: parts.signInRequests ?? [],
    provenanceByWorkflowVersion: parts.provenanceByWorkflowVersion,
    reportEnd: parts.reportEnd ?? new Date('2026-03-01T00:00:00Z'),
  }
}

// The spec scenario "One of each", plus the provenance classification:
// source 'repair' with autoApplied → self-applied, without → approved
// (absent counts as false — the device only sets it for self-applied
// repairs), and ANYTHING else on a counted repair version → unknown.
describe('splitRepairs — "One of each"', () => {
  /** Setup approval v1 before start; repairs v2 (+3d) and v3 (+9d) after. */
  const approvals = [approval(1, offset(START, -10)), approval(2, offset(START, 3)), approval(3, offset(START, 9))]

  it('the spec scenario: one self-applied + one approved repair after pilot start → 2 repairs, split 1/1, no unknowns', () => {
    const provenance = {
      'wf-1': { 2: selfAppliedProvenance(), 3: approvedProvenance() },
    }
    expect(countRepairs(approvals, START)).toBe(2)
    const split = splitRepairs(approvals, START, provenance)
    expect(split).toEqual({ selfApplied: 1, approved: 1, unknown: [] })
    // The invariant: the total is the sum of the parts.
    expect(split.selfApplied + split.approved + split.unknown.length).toBe(countRepairs(approvals, START))
  })

  it('autoApplied absent → approved; false → approved; true → self-applied', () => {
    const absent: Record<string, Record<number, VersionProvenanceJson>> = { 'wf-1': { 2: { source: 'repair' } } }
    expect(splitRepairs(approvals.slice(0, 2), START, absent)).toEqual({ selfApplied: 0, approved: 1, unknown: [] })
    const noSplit = splitRepairs(approvals, START, { 'wf-1': { 2: approvedProvenance(), 3: approvedProvenance() } })
    expect(noSplit).toEqual({ selfApplied: 0, approved: 2, unknown: [] })
    const selfApplied = splitRepairs(approvals, START, {
      'wf-1': { 2: selfAppliedProvenance(), 3: selfAppliedProvenance() },
    })
    expect(selfApplied).toEqual({ selfApplied: 2, approved: 0, unknown: [] })
  })

  it('null provenance → unknown, listed by workflow + version, total unchanged', () => {
    // Null never arrives through the typed ReportInput (the script stores
    // only parseVersionProvenance results and skips malformed rows), but the
    // split still defends against a null entry — it is UNKNOWN, not a guess.
    const provenance = { 'wf-1': { 2: selfAppliedProvenance(), 3: null } } as unknown as Record<
      string,
      Record<number, VersionProvenanceJson>
    >
    const split = splitRepairs(approvals, START, provenance)
    expect(split.selfApplied).toBe(1)
    expect(split.approved).toBe(0)
    expect(split.unknown).toEqual([{ workflowId: 'wf-1', version: 3 }])
    expect(countRepairs(approvals, START)).toBe(2) // the definition is untouched
    expect(split.selfApplied + split.approved + split.unknown.length).toBe(2)
  })

  it('missing provenance entry → unknown (no lookup passed at all behaves the same)', () => {
    const split = splitRepairs(approvals, START, { 'wf-1': { 2: selfAppliedProvenance() } })
    expect(split.unknown).toEqual([{ workflowId: 'wf-1', version: 3 }])
    expect(splitRepairs(approvals, START)).toEqual({
      selfApplied: 0,
      approved: 0,
      unknown: [
        { workflowId: 'wf-1', version: 2 },
        { workflowId: 'wf-1', version: 3 },
      ],
    })
  })

  it('provenance present but source ≠ repair (legacy "ai") → unknown', () => {
    const split = splitRepairs(approvals, START, {
      'wf-1': { 2: selfAppliedProvenance(), 3: { source: 'ai', route: 'hosted' } },
    })
    expect(split.selfApplied).toBe(1)
    expect(split.approved).toBe(0)
    expect(split.unknown).toEqual([{ workflowId: 'wf-1', version: 3 }])
  })

  it('the split only classifies counted versions: a repair-provenance SETUP version stays uncounted', () => {
    // v1 is the workflow's first approval — the setup — whatever its
    // provenance says; the split must not pull it in.
    const approvals = [approval(1, offset(START, -10)), approval(2, offset(START, 3))]
    const provenance = { 'wf-1': { 1: selfAppliedProvenance(), 2: approvedProvenance() } }
    expect(countRepairs(approvals, START)).toBe(1)
    expect(splitRepairs(approvals, START, provenance)).toEqual({ selfApplied: 0, approved: 1, unknown: [] })
  })

  it('the invariant across a mixed fixture: total = self-applied + approved + unknown, per workflow and overall', () => {
    const approvals = [
      approval(1, offset(START, -10)), // wf-1 setup
      approval(2, offset(START, 3)), // wf-1 self-applied
      approval(3, offset(START, 5)), // wf-1 unknown (source 'ai')
      approval(1, offset(START, -12), 'wf-2'), // wf-2 setup
      approval(2, offset(START, 8), 'wf-2'), // wf-2 approved
      approval(3, offset(START, 11), 'wf-2'), // wf-2 unknown (missing provenance)
    ]
    const provenance: Record<string, Record<number, VersionProvenanceJson>> = {
      'wf-1': { 2: selfAppliedProvenance(), 3: { source: 'ai' } },
      'wf-2': { 2: approvedProvenance() },
    }
    const split = splitRepairs(approvals, START, provenance)
    expect(split).toEqual({
      selfApplied: 1,
      approved: 1,
      unknown: [
        { workflowId: 'wf-1', version: 3 },
        { workflowId: 'wf-2', version: 3 },
      ],
    })
    expect(countRepairs(approvals, START)).toBe(4)
    expect(repairVersions(approvals, START).length).toBe(4) // the shared counted set
    expect(split.selfApplied + split.approved + split.unknown.length).toBe(4)
  })
})

// The report model carries the split per workflow, per group and keeps the
// per-pilot listing at the repair TOTAL (the template's Pilots table shows
// one Repairs column).
describe('buildReport — the repairs split in the model', () => {
  /** One pilot, one workflow: setup v1, self-applied v2, unknown v3 (source 'ai'). */
  function mixedInput(): ReportInput {
    return reportInput({
      accounts: [account()],
      workflows: [workflow()],
      schedules: [schedule()],
      approvals: [approval(1, offset(START, -10)), approval(2, offset(START, 3)), approval(3, offset(START, 9))],
      provenanceByWorkflowVersion: { 'wf-1': { 2: selfAppliedProvenance(), 3: { source: 'ai' } } },
      reportEnd: offset(START, 60), // 60 days → 2 workflow months
    })
  }

  it('group metrics: repairs 2 = self-applied 1 + approved 0 + unknown 1 (wf-1 v3)', () => {
    const report = buildReport(mixedInput())
    const group = report.groups['15']
    expect(group?.repairs).toBe(2)
    expect(group?.repairsSelfApplied).toBe(1)
    expect(group?.repairsApproved).toBe(0)
    expect(group?.repairsUnknown).toEqual([{ workflowId: 'wf-1', version: 3 }])
    expect(group?.repairsSelfApplied + group?.repairsApproved + (group?.repairsUnknown.length ?? 0)).toBe(group?.repairs)
  })

  it('the workflow row keeps the total and its split; the rate denominator is untouched', () => {
    const report = buildReport(mixedInput())
    const row = report.pilots[0]?.workflows[0]
    expect(row?.repairs).toBe(2)
    expect(row?.repairSplit).toEqual({
      selfApplied: 1,
      approved: 0,
      unknown: [{ workflowId: 'wf-1', version: 3 }],
    })
    expect(report.pilots[0]?.repairs).toBe(2) // the Pilots listing stays the TOTAL
    expect(report.groups['15']?.workflowMonths).toBe(2)
    expect(report.groups['15']?.repairsPerWorkflowPerMonth).toBe(1) // 2 / 2 months — unchanged by the split
  })

  it('unknown versions are sorted by workflow + version regardless of input row order', () => {
    const report = buildReport(
      reportInput({
        accounts: [account()],
        workflows: [workflow({ workflowId: 'wf-b' }), workflow({ workflowId: 'wf-a' })],
        schedules: [schedule({ workflowId: 'wf-b' }), schedule({ workflowId: 'wf-a' })],
        approvals: [
          approval(1, offset(START, -10), 'wf-b'),
          approval(2, offset(START, 3), 'wf-b'),
          approval(1, offset(START, -10), 'wf-a'),
          approval(2, offset(START, 3), 'wf-a'),
        ],
        reportEnd: offset(START, 60),
      }),
    )
    expect(report.groups['total']?.repairsUnknown).toEqual([
      { workflowId: 'wf-a', version: 2 },
      { workflowId: 'wf-b', version: 2 },
    ])
  })

  it('no provenance at all: every counted repair is unknown and the total never moves', () => {
    const report = buildReport(
      reportInput({
        accounts: [account()],
        workflows: [workflow()],
        schedules: [schedule()],
        approvals: [approval(1, offset(START, -10)), approval(2, offset(START, 3))],
        reportEnd: offset(START, 60),
      }),
    )
    const group = report.groups['15']
    expect(group?.repairs).toBe(1)
    expect(group?.repairsSelfApplied).toBe(0)
    expect(group?.repairsApproved).toBe(0)
    expect(group?.repairsUnknown).toEqual([{ workflowId: 'wf-1', version: 2 }])
  })
})

// Markdown mirrors docs/pilot/gate-report-template.md: the Repairs table is
// `Group | Repairs | Self-applied | Approved | Workflow months | Rate`, the
// unknown-provenance versions are listed under it, and the Pilots listing
// keeps showing the repair TOTAL.
describe('renderMarkdown — repairs table shape (add-launch-metrics task 2.4)', () => {
  function mixedReport(): ReportInput {
    return reportInput({
      accounts: [account()],
      workflows: [workflow()],
      schedules: [schedule()],
      approvals: [approval(1, offset(START, -10)), approval(2, offset(START, 3)), approval(3, offset(START, 9))],
      provenanceByWorkflowVersion: { 'wf-1': { 2: selfAppliedProvenance(), 3: { source: 'ai' } } },
      reportEnd: offset(START, 60),
    })
  }

  it('the Repairs table carries the split columns; the total stays authoritative', () => {
    const markdown = renderMarkdown(buildReport(mixedReport()))
    expect(markdown).toContain('| Group | Repairs | Self-applied | Approved | Workflow months | Rate |')
    expect(markdown).toContain('| $15 | 2 | 1 | 0 | 2 | 1.00 |')
    expect(markdown).toContain('| Total | 2 | 1 | 0 | 2 | 1.00 |')
  })

  it('unknown provenance is listed by workflow + version, not guessed', () => {
    const markdown = renderMarkdown(buildReport(mixedReport()))
    expect(markdown).toContain('Unknown repair provenance (listed, not guessed): wf-1 v3')
  })

  it('no unknowns → no unknown line', () => {
    const markdown = renderMarkdown(
      buildReport(
        reportInput({
          accounts: [account()],
          workflows: [workflow()],
          schedules: [schedule()],
          approvals: [approval(1, offset(START, -10)), approval(2, offset(START, 3))],
          provenanceByWorkflowVersion: { 'wf-1': { 2: approvedProvenance() } },
          reportEnd: offset(START, 60),
        }),
      ),
    )
    expect(markdown).not.toContain('Unknown repair provenance')
    expect(markdown).toContain('| $15 | 1 | 0 | 1 | 2 | 0.50 |')
  })

  it('the Pilots listing keeps the single repair TOTAL column', () => {
    const markdown = renderMarkdown(buildReport(mixedReport()))
    expect(markdown).toContain('| Workflows live/judged | Repairs | Sign-ins |')
    expect(markdown).toContain('| pilot@example.com | $15 | $15 | 2026-02-01 | yes | no | 0 | 0 | 0 | — | 1/1 | 2 | 0 |')
  })
})

// CSV keeps one flat table and adds the split as raw metrics beside the
// repairs row; the unknown-provenance row lists `workflowId#version` pairs.
describe('renderCsv — repairs split rows (add-launch-metrics task 2.4)', () => {
  it('the split rides beside the repairs rate row, per group and total', () => {
    const model = buildReport(
      reportInput({
        accounts: [account()],
        workflows: [workflow()],
        schedules: [schedule()],
        approvals: [approval(1, offset(START, -10)), approval(2, offset(START, 3)), approval(3, offset(START, 9))],
        provenanceByWorkflowVersion: { 'wf-1': { 2: selfAppliedProvenance(), 3: approvedProvenance() } },
        reportEnd: offset(START, 60),
      }),
    )
    const csv = renderCsv(model)
    const lines = csv.split('\n')
    expect(lines[0]).toBe('section,item,metric,value,raw,threshold,verdict')
    expect(lines).toContain('repairs,15,repairs-self-applied,1,1,,')
    expect(lines).toContain('repairs,15,repairs-approved,1,1,,')
    expect(lines).toContain('repairs,15,repairs-unknown-provenance,0,,,')
    expect(lines).toContain('repairs,15,repairs-per-workflow-per-month,1.00,2/2mo,,')
    expect(lines).toContain('repairs,total,repairs-self-applied,1,1,,')
    expect(lines).toContain('repairs,total,repairs-approved,1,1,,')
    expect(lines).toContain('repairs,total,repairs-unknown-provenance,0,,,')
  })

  it('the unknown-provenance row lists the workflow#version pairs in raw (quoted when several)', () => {
    const model = buildReport(
      reportInput({
        accounts: [account()],
        workflows: [workflow()],
        schedules: [schedule()],
        approvals: [approval(1, offset(START, -10)), approval(2, offset(START, 3)), approval(3, offset(START, 9))],
        provenanceByWorkflowVersion: { 'wf-1': { 2: selfAppliedProvenance() } },
        reportEnd: offset(START, 60),
      }),
    )
    const csv = renderCsv(model)
    expect(csv).toContain('repairs,15,repairs-unknown-provenance,1,wf-1#3,,')
    expect(csv).toContain('repairs,total,repairs-unknown-provenance,1,wf-1#3,,')
  })
})
