/**
 * The unpaired-attachment hint (add-email-file-attachments task 3.3, unit):
 * view-model builds the pinned wording from the snapshot's additive
 * `unpairedAttachment` field — naming the saved file when a run log carried
 * the skip note, else "the file" — and `attachmentSavedName` (host/status)
 * is the note parser both live on.
 */

import { describe, expect, test } from 'vitest'
import type { StatusSnapshot, WorkflowStatusEntry } from '../../lib/protocol'
import { toWorkflowRows } from './view-model'
import { attachmentSavedName } from '../../host/status'
import type { StepLogEntry } from '@bwa/interpreter'

/* ------------------------------------------------------------------ */
/* The note parser (the pinned interpreter note contract)                */
/* ------------------------------------------------------------------ */

function logEntry(warnings: string[]): StepLogEntry {
  return { stepId: 's2', type: 'download', status: 'passed', warnings, startedAt: '2026-12-09T08:00:00.000Z', endedAt: '2026-12-09T08:00:01.000Z' }
}

describe('attachmentSavedName (add-email-file-attachments task 3.3)', () => {
  test('extracts the saved name from a watch-method note', () => {
    expect(attachmentSavedName([logEntry(['download method: watch', 'attachment skipped: watch method — saved as statement.pdf'])])).toBe('statement.pdf')
  })

  test('extracts the saved name from a too-large note', () => {
    expect(attachmentSavedName([logEntry(['attachment skipped: too large (12.0 MB) — saved as big.pdf'])])).toBe('big.pdf')
  })

  test('undefined when no note names a file (or the log is empty)', () => {
    expect(attachmentSavedName([])).toBeUndefined()
    expect(attachmentSavedName([logEntry(['download method: fetch'])])).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* The row hint                                                         */
/* ------------------------------------------------------------------ */

function entryWith(overrides: Partial<WorkflowStatusEntry>): WorkflowStatusEntry {
  return {
    id: 'wf_attach',
    name: 'Fetch statements',
    activeVersion: 1,
    versions: [{ version: 1, importedAt: '2026-12-09T08:00:00.000Z', approved: true, requestedOrigins: [], requestedOptionalPermissions: [], scheduled: true, active: true }],
    ...overrides,
  }
}

function snapshotWith(entries: WorkflowStatusEntry[]): StatusSnapshot {
  return {
    workflows: entries,
    activeRun: null,
    waitingRuns: [],
    queuedRuns: [],
    signInRequests: [],
    held: false,
    lastRunPerWorkflow: {},
    awaySummary: null,
    badge: { text: null, color: null, title: null },
  }
}

describe('the unpaired attachment hint (add-email-file-attachments task 3.3)', () => {
  const NOW = new Date('2026-12-09T09:00:00.000Z')

  test('the pinned wording with the saved filename when the snapshot names one', () => {
    const rows = toWorkflowRows(snapshotWith([entryWith({ unpairedAttachment: { filename: 'statement.pdf' } })]), NOW)
    expect(rows[0]?.attachmentHint).toBe(
      'Attachments need a paired account — pair this device to get "statement.pdf" by email; it is saved in your Downloads folder.',
    )
  })

  test('the pinned wording falls back to "the file" when no run ever named one', () => {
    const rows = toWorkflowRows(snapshotWith([entryWith({ unpairedAttachment: {} })]), NOW)
    expect(rows[0]?.attachmentHint).toBe(
      'Attachments need a paired account — pair this device to get "the file" by email; it is saved in your Downloads folder.',
    )
  })

  test('no hint when the field is absent (paired device, or nothing attaches a file)', () => {
    const rows = toWorkflowRows(snapshotWith([entryWith({})]), NOW)
    expect(rows[0]?.attachmentHint).toBeUndefined()
  })
})
