/**
 * The workflow History tab's pure helpers (harden-for-public-launch task
 * 1.2): every audit entry becomes one plain-language line — what happened,
 * to which version, by whom — plus the tab's honest framing sentence. Pure
 * module: parsing lives in lib/api.ts, tab state in the thin page renderer,
 * so vitest in plain Node pins exactly what users read (the runsPage.ts
 * convention).
 */

import type { WorkflowAuditEntry } from './api'

/** True when the tab should show the device-report caveat (any device actor). */
export function historyIsDeviceReported(entries: WorkflowAuditEntry[]): boolean {
  return entries.some((entry) => entry.actorKind === 'device')
}

/**
 * The framing sentence. The device-reported caveat is REQUIRED by the spec's
 * wording ("as reported by your devices") — approvals and restores are
 * device-reported facts, and the server cannot see them happen.
 */
export function historyFraming(entries: WorkflowAuditEntry[]): string {
  return historyIsDeviceReported(entries)
    ? 'Changes reported by your devices and recorded on the server. Approvals are as reported by your devices.'
    : 'Changes recorded on the server.'
}

/** The version suffix: " version 3", or nothing when the entry names none. */
function versionSuffix(version: number | null): string {
  return version === null ? '' : ` Version ${version}.`
}

/**
 * One plain-language line per entry, or null when the event is unknown —
 * the page renders nothing for entries it cannot describe (an honest skip,
 * never a guessed sentence; a newer server can add event kinds).
 */
export function auditLine(entry: WorkflowAuditEntry): string | null {
  switch (entry.event) {
    case 'version-backed-up':
      return `Version backed up.${versionSuffix(entry.version)}`
    case 'version-restored':
      return `Restored (fetched for import).${versionSuffix(entry.version)}`
    case 'version-approved-on-device':
      return `Approved on the device.${versionSuffix(entry.version)}`
    case 'schedule-moved': {
      const to = entry.detail?.toDeviceId !== undefined ? ` to ${entry.detail.toDeviceId}` : ''
      const from = entry.detail?.fromDeviceId !== undefined ? ` (was on ${entry.detail.fromDeviceId})` : ''
      // Ids when names are absent — the schedule-moved detail carries device
      // ids. Keep it honest: never invent a display name the server did not
      // send.
      return `The schedule moved${to}${from}.${versionSuffix(entry.version)}`
    }
    case 'connector-draft-submitted':
      return `A draft from your chat app was sent to your extension, awaiting your approval there.${versionSuffix(entry.version)}`
    case 'workflow-deleted':
      return 'Deleted from the server backup.'
    default:
      return null
  }
}
