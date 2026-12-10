import { describe, expect, it } from 'vitest'
import type { WorkflowAuditEntry } from './api'
import { auditLine, historyFraming, historyIsDeviceReported } from './auditHistory'

/**
 * The History tab's plain-language lines (harden-for-public-launch task
 * 1.2): what the user reads is pinned here, in plain Node.
 */

function entry(overrides: Partial<WorkflowAuditEntry> = {}): WorkflowAuditEntry {
  return {
    id: 'audit-1',
    event: 'version-backed-up',
    version: 3,
    actorKind: 'device',
    actorId: 'device-uuid',
    actorName: 'Work laptop',
    detail: null,
    at: '2026-12-10T09:00:00.000Z',
    ...overrides,
  }
}

describe('auditLine', () => {
  it('describes every known event in one plain sentence', () => {
    expect(auditLine(entry())).toBe('Version backed up. Version 3.')
    expect(auditLine(entry({ event: 'version-restored', version: 2 }))).toBe('Restored (fetched for import). Version 2.')
    expect(auditLine(entry({ event: 'version-approved-on-device' }))).toBe('Approved on the device. Version 3.')
    expect(auditLine(entry({ event: 'workflow-deleted', version: null }))).toBe('Deleted from the server backup.')
  })

  it('describes a chat-connector draft and keeps the framing honest for a connector-only history', () => {
    const connector = entry({ event: 'connector-draft-submitted', actorKind: 'connector', actorName: 'Chat app', version: 2 })
    expect(auditLine(connector)).toBe(
      'A draft from your chat app was sent to your extension, awaiting your approval there. Version 2.',
    )
    expect(historyFraming([connector])).toBe('Changes recorded on the server.')
  })

  it('names both devices on a schedule move', () => {
    const line = auditLine(
      entry({
        event: 'schedule-moved',
        detail: { fromDeviceId: 'old-device', toDeviceId: 'new-device' },
      }),
    )
    expect(line).toBe('The schedule moved to new-device (was on old-device). Version 3.')
  })

  it('stays honest on a schedule move without detail, and on unknown events', () => {
    expect(auditLine(entry({ event: 'schedule-moved', detail: null }))).toBe('The schedule moved. Version 3.')
    expect(auditLine(entry({ event: 'something-new', version: null }))).toBeNull()
  })

  it('omits the version suffix when the entry names none', () => {
    expect(auditLine(entry({ version: null }))).toBe('Version backed up.')
  })
})

describe('history framing', () => {
  it('carries the device-reported caveat when a device actor is present', () => {
    expect(historyIsDeviceReported([entry()])).toBe(true)
    expect(historyFraming([entry()])).toContain('as reported by your devices')
  })

  it('stays plain for non-device actors', () => {
    const webOnly = [entry({ actorKind: 'session', actorId: 'user-1', actorName: 'web' })]
    expect(historyIsDeviceReported(webOnly)).toBe(false)
    expect(historyFraming(webOnly)).toBe('Changes recorded on the server.')
  })
})
