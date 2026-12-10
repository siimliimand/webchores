import { describe, expect, it } from 'vitest'
import { ingestEntrySchema, runResultEntrySchema, stepLogEntrySchema } from '../../src/routes/schemas.js'

/**
 * The DB-free half of the add-repair-flow ingest additions (tasks 1.1–1.3):
 * the step-log entry's new fields VALIDATE at the pinned contract boundary.
 * The DB-backed ingest behaviour lives in tests/ingest.test.ts (it skips
 * without a database; this file pins the schema shapes themselves).
 */

const BASE_LOG = {
  stepId: 's2',
  type: 'click',
  status: 'failed',
  startedAt: '2026-12-10T08:00:01.000Z',
  finishedAt: '2026-12-10T08:00:02.000Z',
  locatorMatched: null,
  checks: [{ name: 'target-resolved', passed: false }],
}

const REPAIR_WAIT = {
  id: 'outbox-repair-1',
  kind: 'run-result' as const,
  runId: 'run-repair',
  workflowClientId: 'wf-repair',
  workflowName: 'Repair workflow',
  status: 'ask-human' as const,
  startedAt: '2026-12-10T08:00:00.000Z',
  finishedAt: null,
  scheduledDueTime: null,
  triggerKind: 'on-demand' as const,
  noticeWanted: false,
}

describe('step-log entry schema: the repair-flow fields (add-repair-flow tasks 1.1–1.3)', () => {
  it('accepts matchedRole/matchedName (nullable, min 1) and the page-changed outcome', () => {
    const parsed = stepLogEntrySchema.parse({
      ...BASE_LOG,
      matchedRole: 'button',
      matchedName: 'Export',
      outcome: 'page-changed',
    })
    expect(parsed.matchedRole).toBe('button')
    expect(parsed.matchedName).toBe('Export')
    expect(parsed.outcome).toBe('page-changed')
  })

  it('accepts null identity fields and omits the outcome (payloads predating the change stay valid)', () => {
    const parsed = stepLogEntrySchema.parse(BASE_LOG)
    expect(parsed.matchedRole).toBeUndefined()
    expect(parsed.matchedName).toBeUndefined()
    expect(parsed.outcome).toBeUndefined()
    expect(stepLogEntrySchema.parse({ ...BASE_LOG, matchedRole: null, matchedName: null }).matchedRole).toBeNull()
  })

  it('rejects empty-string identity fields and unknown extras (strictObject pins the field set)', () => {
    expect(stepLogEntrySchema.safeParse({ ...BASE_LOG, matchedRole: '' }).success).toBe(false)
    expect(stepLogEntrySchema.safeParse({ ...BASE_LOG, matchedName: '' }).success).toBe(false)
    // Page content can never ride an unknown field past validation.
    expect(stepLogEntrySchema.safeParse({ ...BASE_LOG, snapshotText: 'SECRET page text' }).success).toBe(false)
    expect(stepLogEntrySchema.safeParse({ ...BASE_LOG, outcome: '' }).success).toBe(false)
  })

  it('accepts a full ask-human repair-wait run result (finishedAt null, the failing step logged)', () => {
    const parsed = runResultEntrySchema.parse({
      ...REPAIR_WAIT,
      log: [{ ...BASE_LOG, matchedRole: 'button', matchedName: 'Export', outcome: 'page-changed' }],
    })
    expect(parsed.status).toBe('ask-human')
    expect(parsed.finishedAt).toBeNull()
    expect(parsed.log[0]?.outcome).toBe('page-changed')
    // The discriminated ingest union takes the run-result shape.
    expect(ingestEntrySchema.parse({ ...REPAIR_WAIT, log: [{ ...BASE_LOG, outcome: 'page-changed' }] }).kind).toBe(
      'run-result',
    )
  })
})
