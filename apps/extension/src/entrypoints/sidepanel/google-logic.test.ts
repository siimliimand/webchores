import { describe, expect, test } from 'vitest'
import { APPROVAL_GOOGLE_LINE, WHEN_ROWS_ARE_ADDED, choiceLine, disconnectLine, kindName, unchosenSteps } from './google-logic'

const step = { stepId: 's3', kind: 'google_sheet' as const, saveAs: 'Ads' }

describe('the words of the Google parts (tasks 6.6, 7.6)', () => {
  test('no file chosen: rows wait; a chosen file shows its name, the sheet and the rows waiting', () => {
    expect(choiceLine(step, undefined, 0)).toContain('No Google Sheet is chosen yet')
    expect(choiceLine(step, { kind: 'google_sheet', fileId: 'f', name: 'Job ads', sheetTitle: '2026' }, 0)).toBe('Rows go to “Job ads”, sheet “2026”.')
    expect(choiceLine(step, { kind: 'google_sheet', fileId: 'f', name: 'Job ads' }, 1)).toContain('1 row waits to be added')
    expect(choiceLine({ ...step, kind: 'google_doc' }, { kind: 'google_doc', fileId: 'f', name: 'Notes' }, 3)).toContain('3 rows wait to be added')
  })
  test('the note says when rows are added, the approval says what it changes', () => {
    expect(WHEN_ROWS_ARE_ADDED).toContain('filled while the run goes on')
    expect(WHEN_ROWS_ARE_ADDED).toContain('A Google Doc gets its lines after a run has succeeded')
    expect(WHEN_ROWS_ARE_ADDED).not.toContain('only after a run')
    expect(WHEN_ROWS_ARE_ADDED).toContain('wait on this computer')
    // The file was chosen on the card while building: approval names it and does not ask for it (simplify-saving-data 5.1).
    expect(APPROVAL_GOOGLE_LINE).toContain('Google file named below')
    expect(APPROVAL_GOOGLE_LINE).not.toContain('you choose')
    expect(kindName('google_doc')).toBe('Google Doc')
  })
  test('disconnecting names the workflows and says that rows wait while files stay', () => {
    expect(disconnectLine([{ workflowId: 'a', name: 'Ads', steps: [] }, { workflowId: 'b', name: 'Jobs', steps: [] }])).toMatch(/These workflows add rows to a Google file: “Ads”, “Jobs”\..*wait on this computer.*files and the waiting rows stay/)
    expect(unchosenSteps([{}, { choice: { kind: 'google_doc', fileId: 'f', name: 'n' } }])).toBe(1)
  })
})
