/**
 * Version-history component tests (task 2.4 of add-version-history-and-diff):
 * the spec scenarios that can be pinned WITHOUT a browser. Plain Node per
 * vitest.config.ts, so components render through react-dom/server's
 * renderToStaticMarkup over React.createElement — static markup wires no
 * event handlers, which is why the restore routing is pinned by its PURE
 * contract: `planRestore`'s decision, the per-plan button labels
 * (`restoreButtonLabel`), and the diff section rendered only when it has
 * content (the App-level routing — restore vs. approval screen — is a thin
 * I/O wrapper over those).
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION, type WorkflowDocument } from '@bwa/workflow-schema'
import type { WorkflowRecord } from '../../../lib/stores'
import { planRestore } from '../view-model'
import type { AutonomyHistoryData } from '../view-model'
import { ApprovalDiff, hasApprovalDiffContent } from './ApprovalDiff'
import { restoreButtonLabel, VersionHistory } from './VersionHistory'

const NOW = new Date('2026-03-01T12:00:00.000Z')

function doc(version: number, overrides: Partial<WorkflowDocument> = {}): WorkflowDocument {
  return {
    id: 'wf-portal',
    schema: SCHEMA_VERSION,
    version,
    name: 'Portal statements',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'click', effect: 'read', target: { locators: ['role=button[name=Search]'] }, expect: {} },
    ],
    ...overrides,
  }
}

/** v2 approved on this device, v3 (current) imported but never approved. */
function record(overrides: Partial<WorkflowRecord> = {}): WorkflowRecord {
  return {
    id: 'wf-portal',
    name: 'Portal statements',
    versions: {
      2: { doc: doc(2), importedAt: '2026-03-01T11:58:00.000Z' },
      3: { doc: doc(3), importedAt: '2026-03-01T11:59:00.000Z' },
    },
    approvals: {
      2: { approvedAt: '2026-03-01T11:58:30.000Z', requestedOrigins: [], requestedOptionalPermissions: [] },
    },
    changeLog: [],
    activeVersion: 3,
    ...overrides,
  }
}

/* ------------------------------------------------------------------ */
/* The approval diff section (spec: approval leads with what changed)  */
/* ------------------------------------------------------------------ */

describe('ApprovalDiff', () => {
  test('renders nothing without changes and without a note (first approval on a device)', () => {
    expect(hasApprovalDiffContent([], null)).toBe(false)
    const html = renderToStaticMarkup(createElement(ApprovalDiff, { baselineVersion: 2, changes: [], note: null }))
    expect(html).toBe('')
    expect(html).not.toContain('approval-diff')
  })

  test('a baseline change renders the section, warnings first with the warning style', () => {
    // Pre-sorted exactly as buildApprovalDiff returns it (diffWorkflows
    // order): the site addition (warning) leads, the rest follows.
    const changes = [
      { sentence: 'It may now also open "reports.supplier.example".', warning: true },
      { sentence: 'It removes the step "s9".', warning: false },
    ]
    expect(hasApprovalDiffContent(changes, null)).toBe(true)
    const html = renderToStaticMarkup(createElement(ApprovalDiff, { baselineVersion: 2, changes, note: null }))
    expect(html).toContain('What changed since the version you approved')
    expect(html).toContain('Compared with version 2 — the last version you approved on this device.')
    // The warning row is the FIRST row and carries the warning class + marker.
    const warningItem = html.indexOf('approval-diff-item approval-diff-item--warning')
    expect(warningItem).toBeGreaterThan(-1)
    expect(html.indexOf('It may now also open')).toBeGreaterThan(warningItem)
    expect(html).toContain('>Warning</span>')
    // The non-warning row follows, with the plain class only.
    expect(html.indexOf('It removes the step')).toBeGreaterThan(html.indexOf('It may now also open'))
    expect(html).toContain('<p class="approval-diff-item">It removes the step')
  })

  test('the note renders as TEXT: markup shows literally, never as elements', () => {
    expect(hasApprovalDiffContent([], 'just a note')).toBe(true) // note-only update still renders
    const html = renderToStaticMarkup(
      createElement(ApprovalDiff, {
        baselineVersion: 2,
        changes: [],
        note: '<b>bold</b> and <script>alert(1)</script>',
      }),
    )
    expect(html).toContain('Note from the author of this version')
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt; and &lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<script>')
  })
})

/* ------------------------------------------------------------------ */
/* Restore routing, pinned by the pure contract (spec: restoring a     */
/* version never approved here opens its approval screen and schedules */
/* nothing)                                                            */
/* ------------------------------------------------------------------ */

describe('restore routing', () => {
  test('planRestore mirrors the store guard: approved → restore, unapproved → needs-approval', () => {
    const rec = record()
    expect(planRestore(rec, 2)).toBe('restore')
    expect(planRestore(rec, 3)).toBe('needs-approval')
    expect(planRestore(record({ approvals: {} }), 2)).toBe('needs-approval')
  })

  test('restoreButtonLabel: the two plans label their actions', () => {
    expect(restoreButtonLabel('restore', 2)).toBe('Restore v2')
    expect(restoreButtonLabel('needs-approval', 3)).toBe('Review & approve v3')
  })
})

describe('VersionHistory', () => {
  test('renders the rows newest-first with the per-plan button labels', () => {
    const html = renderToStaticMarkup(
      createElement(VersionHistory, { record: record(), now: NOW, onRestore: () => undefined, onDone: () => undefined }),
    )
    expect(html).toContain('version history')
    // Newest version first.
    expect(html.indexOf('v3')).toBeLessThan(html.indexOf('v2'))
    // The approved row restores directly…
    expect(html).toContain('Restore v2</button>')
    expect(html).toContain('chip chip--approved')
    expect(html).toContain('· approved 2 min ago')
    // …the unapproved one routes to its approval screen (label + why).
    expect(html).toContain('Review &amp; approve v3</button>')
    expect(html).toContain('never approved on this device')
    expect(html).toContain('approval screen')
    // The compare section defaults to the two newest versions.
    expect(html).toContain('<option value="2"')
    expect(html).toContain('<option value="3"')
  })

  test('the note renders as plain text in the history rows too', () => {
    const rec = record({
      versions: {
        2: { doc: doc(2), importedAt: '2026-03-01T11:58:00.000Z' },
        3: { doc: doc(3, { changeNote: 'See <b>the plan</b> for why.' }), importedAt: '2026-03-01T11:59:00.000Z' },
      },
    })
    const html = renderToStaticMarkup(
      createElement(VersionHistory, { record: rec, now: NOW, onRestore: () => undefined, onDone: () => undefined }),
    )
    expect(html).toContain('See &lt;b&gt;the plan&lt;/b&gt; for why.')
    expect(html).not.toContain('<b>')
  })

  test('an empty record renders the frame without rows', () => {
    const html = renderToStaticMarkup(
      createElement(VersionHistory, {
        record: record({ versions: {}, approvals: {}, activeVersion: undefined, changeLog: [] }),
        now: NOW,
        onRestore: () => undefined,
        onDone: () => undefined,
      }),
    )
    expect(html).toContain('version history')
    expect(html).not.toContain('Restore v')
  })
})

/* ------------------------------------------------------------------ */
/* The "Autonomy & ratings" section (add-ratings-and-autonomy 6.1):    */
/* data arrives as a PROP (App loads it via get-autonomy-history), so  */
/* these stay Node-pure; null = the background did not answer.         */
/* ------------------------------------------------------------------ */

const autonomyHistory: AutonomyHistoryData = {
  events: [
    { at: '2026-02-28T10:00:00.000Z', kind: 'promote' as const, from: 0, to: 2, reason: 'two clean trial runs' },
  ],
  ratings: [
    { runId: 'run-9', workflowId: 'wf-portal', version: 2, verdict: 'good' as const, at: '2026-02-28T11:00:00.000Z' },
  ],
  cases: [
    {
      id: 'run-5:failed-run',
      workflowId: 'wf-portal',
      runId: 'run-5',
      version: 2,
      createdAt: '2026-02-27T09:00:00.000Z',
      dueTimeIso: null,
      origin: 'failed-run' as const,
      problem: 'the October row was missing',
      inputs: {},
      outcome: { status: 'failed-and-notified' },
      expect: { mustSucceed: true },
      active: false,
      retiredAt: '2026-03-01T10:00:00.000Z',
      retiredReason: 'site no longer lists 2024',
    },
  ],
  caseResults: [
    { caseId: 'run-5:failed-run', version: 3, status: 'fail' as const, detail: 'the replay did not succeed: step "s1" failed', at: '2026-03-01T11:30:00.000Z' },
    { caseId: 'run-9:needs-fix', version: 2, status: 'pass' as const, at: '2026-02-28T12:00:00.000Z' },
  ],
}

describe('VersionHistory autonomy section', () => {
  test('renders the interleaved rows newest-first when the history arrives as a prop', () => {
    const html = renderToStaticMarkup(
      createElement(VersionHistory, { record: record(), now: NOW, onRestore: () => undefined, onDone: () => undefined, autonomyHistory }),
    )
    expect(html).toContain('Autonomy &amp; ratings')
    // Newest first: the replay fail (11:30) leads, the promotion (Feb 28 10:00) is last.
    expect(html.indexOf('Replay failed')).toBeGreaterThan(-1)
    expect(html.indexOf('Replay failed')).toBeLessThan(html.indexOf('You rated run run-9'))
    expect(html.indexOf('You rated run run-9')).toBeLessThan(html.indexOf('two clean trial runs'))
    expect(html).toContain('Level 0 → 2 — two clean trial runs')
    // The retirement carries its recorded reason; the fail's detail renders verbatim.
    expect(html).toContain('site no longer lists 2024')
    expect(html).toContain('the replay did not succeed: step &quot;s1&quot; failed')
  })

  test('an EMPTY history renders one honest line, not an empty list', () => {
    const html = renderToStaticMarkup(
      createElement(VersionHistory, {
        record: record(),
        now: NOW,
        onRestore: () => undefined,
        onDone: () => undefined,
        autonomyHistory: { events: [], ratings: [], cases: [], caseResults: [] },
      }),
    )
    expect(html).toContain('Autonomy &amp; ratings')
    expect(html).toContain('No ratings, flags, case results or level changes have been recorded')
    expect(html).not.toContain('autonomy-history-row')
  })

  test('a null history (background did not answer) says so; the prop being absent renders nothing', () => {
    const answered = renderToStaticMarkup(
      createElement(VersionHistory, { record: record(), now: NOW, onRestore: () => undefined, onDone: () => undefined, autonomyHistory: null }),
    )
    expect(answered).toContain('The autonomy history could not be loaded')
    const absent = renderToStaticMarkup(
      createElement(VersionHistory, { record: record(), now: NOW, onRestore: () => undefined, onDone: () => undefined }),
    )
    expect(absent).not.toContain('Autonomy &amp; ratings')
  })
})
