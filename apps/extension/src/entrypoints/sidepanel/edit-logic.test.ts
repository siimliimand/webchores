/**
 * Pure tests for the edit-view logic (add-guided-builder task 4.2): the
 * honest availability fact, the request validation, the newest-unapproved
 * draft resolution, the change-note line and the replay line over the
 * stored self-test evidence. Plain Node.
 */

import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION, type WorkflowDocument } from '@bwa/workflow-schema'
import type { WorkflowRecord } from '../../lib/stores'
import {
  EDIT_START_FAILED_NOTICE,
  EDIT_STANDING_DEFAULTS,
  changeNoteLine,
  editReplayLine,
  editStartPayload,
  newestUnapprovedVersion,
  sessionChangeNoteLine,
  toEditDraftView,
  validateEditRequest,
} from './edit-logic'

const doc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: 'wf_portal',
  schema: SCHEMA_VERSION,
  version: 2,
  name: 'Portal statements',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} }],
  ...overrides,
})

const record = (): WorkflowRecord => ({
  id: 'wf_portal',
  name: 'Portal statements',
  versions: {
    1: { doc: doc({ version: 1 }), importedAt: '2026-02-01T09:00:00.000Z' },
    3: {
      doc: doc({ version: 3, changeNote: 'Download the PDF instead of the CSV.' }),
      importedAt: '2026-03-01T10:00:00.000Z',
      evidence: {
        selfTest: {
          ranAt: '2026-03-01T10:05:00.000Z',
          version: 3,
          passed: false,
          runStatus: 'failed-and-notified',
          firstFailure: { stepId: 's3', stepLabel: 'download', check: 'file saved', detail: 'no download' },
          steps: [],
        },
      },
    },
  },
  approvals: { 1: { approvedAt: '2026-02-02T09:00:00.000Z', requestedOrigins: [], requestedOptionalPermissions: [] } },
  changeLog: [],
})

describe('edit availability + the start payload (the contract)', () => {
  test('the edit payload carries workflowId + editRequest and NO goal (the contract’s edit-mode rule)', () => {
    const payload = editStartPayload({
      workflowId: 'wf_portal',
      name: 'Portal statements',
      request: '  download the PDF instead of the CSV  ',
      provider: 'hosted',
      standingAnswers: EDIT_STANDING_DEFAULTS,
    })
    expect(payload).toEqual({
      workflowId: 'wf_portal',
      name: 'Portal statements',
      editRequest: 'download the PDF instead of the CSV',
      provider: 'hosted',
      standingAnswers: { nothingFound: 'ask', several: 'ask' },
    })
    expect(JSON.stringify(payload)).not.toContain('"goal"')
    // The standing answers are the schema enums the session narrows.
    expect(['succeed_empty', 'stop', 'ask']).toContain(payload.standingAnswers.nothingFound)
  })

  test('the request box demands the user’s own words', () => {
    expect(validateEditRequest('   ').ok).toBe(false)
    expect(validateEditRequest('download the PDF instead of the CSV')).toEqual({ ok: true })
  })

  test('the start-failure fallback is the only honest-refusal path left', () => {
    expect(EDIT_START_FAILED_NOTICE).toContain('could not start')
    expect(EDIT_START_FAILED_NOTICE).toContain('Nothing was sent')
  })

  test('a session draft without a stored note gets the honest fallback line', () => {
    expect(sessionChangeNoteLine(undefined)).toContain('No change note')
    expect(sessionChangeNoteLine('  ')).toContain('No change note')
    expect(sessionChangeNoteLine('Download the PDF instead of the CSV.')).toBe('Download the PDF instead of the CSV.')
  })
})

describe('stored draft resolution', () => {
  test('the newest UNAPPROVED version is the draft to review; approved versions never win', () => {
    expect(newestUnapprovedVersion(record())).toBe(3)
    const allApproved = record()
    allApproved.approvals[3] = { approvedAt: '2026-03-02T09:00:00.000Z', requestedOrigins: [], requestedOptionalPermissions: [] }
    expect(newestUnapprovedVersion(allApproved)).toBeNull()
  })

  test('the draft view renders the change note and the replay result BEFORE approval', () => {
    const view = toEditDraftView(record())
    expect(view?.version).toBe(3)
    expect(view?.changeNoteLine).toBe('Download the PDF instead of the CSV.')
    expect(view?.replayLine).toContain('failed')
    expect(view?.replayLine).toContain('download')
    expect(view?.replayPassed).toBe(false)
  })

  test('no stored draft → no view (nothing to approve)', () => {
    const empty = record()
    empty.versions = {}
    expect(toEditDraftView(empty)).toBeNull()
  })

  test('a draft without evidence says the replay has not run — never a guessed verdict', () => {
    const fresh = record()
    delete fresh.versions[3]!.evidence
    const view = toEditDraftView(fresh)
    expect(view?.replayLine).toContain('has not run')
    expect(view?.replayPassed).toBeNull()
  })

  test('a draft without a stored note gets the honest fallback line', () => {
    expect(changeNoteLine(doc({ changeNote: undefined }))).toContain('No change note')
    expect(changeNoteLine(doc({ changeNote: '  ' }))).toContain('No change note')
  })

  test('a passing replay reads plainly', () => {
    expect(editReplayLine({ passed: true })).toContain('passed')
    expect(editReplayLine({ passed: false, runFailure: 'the run timed out' })).toContain('timed out')
  })
})
