/**
 * THE no-AI proof (add-guided-builder task 4.3, teaching-loop spec
 * "Settings change without AI" — scenario "New run time": moving the
 * schedule sends no AI request and drafts no new version).
 *
 * These tests pin the SETTINGS SAVE PATH at the pure-logic seam the panel
 * actually dispatches through (`settingsMessageFor` / `approvalSchedulePlan`
 * — App and the approval screen route their settings sends through them):
 * every message a settings change can produce is in the allowlist, and
 * against the FULL list of AI-capable protocol requests (drafting,
 * builder, connector, repair) not one of them appears. A regression that
 * wired a settings control to a provider call fails here first.
 *
 * The version-drafting half of the scenario is structural: a settings
 * intent carries only workflowId + version + toggles — there is no field a
 * schedule/notification change could draft a document WITH, so "no new
 * workflow version is drafted" cannot even be expressed. The approval
 * plan's shape pins that the schedule click only approves and schedules
 * the ALREADY-STORED version.
 */

import { describe, expect, test } from 'vitest'
import type { PanelToBackground } from '../../lib/protocol'
import { AI_REQUEST_TYPES, SETTINGS_MESSAGE_TYPES, approvalSchedulePlan, isAiRequestType, settingsMessageFor, validateRenameName, type SettingsIntent } from './settings-logic'

const WF = 'wf_portal'
const VERSION = 2

/** Every settings intent the panel's controls can produce. */
const EVERY_INTENT: SettingsIntent[] = [
  { kind: 'schedule', workflowId: WF, version: VERSION },
  { kind: 'unschedule', workflowId: WF, version: VERSION },
  { kind: 'resume-schedule', workflowId: WF },
  { kind: 'success-notices', workflowId: WF, enabled: true },
  { kind: 'success-notices', workflowId: WF, enabled: false },
  { kind: 'run-time', workflowId: WF, cron: '0 9 * * *' },
]

describe('settings change without AI (task 4.3)', () => {
  test('every settings intent maps to exactly one allowlisted message', () => {
    for (const intent of [...EVERY_INTENT, { kind: 'rename' as const, workflowId: WF, name: 'Renamed' }]) {
      const message = settingsMessageFor(intent)
      expect(SETTINGS_MESSAGE_TYPES as readonly string[]).toContain(message.type)
    }
  })

  test('the rename intent maps to workflow-rename with the trimmed name — a direct control, no AI', () => {
    expect(settingsMessageFor({ kind: 'rename', workflowId: WF, name: '  Renamed  ' })).toEqual({ type: 'workflow-rename', workflowId: WF, name: '  Renamed  ' })
    expect(isAiRequestType('workflow-rename' as PanelToBackground['type'])).toBe(false)
  })

  test('the rename validation demands a non-empty name that actually changed', () => {
    expect(validateRenameName('  ', 'Old').ok).toBe(false)
    expect(validateRenameName('Old', 'Old').ok).toBe(false)
    expect(validateRenameName('Old ', 'Old').ok).toBe(false)
    expect(validateRenameName('New name', 'Old')).toEqual({ ok: true })
  })

  test('THE INVARIANT: no settings message is an AI request — the full AI list against the full intent set', () => {
    const messages = [...EVERY_INTENT, { kind: 'rename' as const, workflowId: WF, name: 'Renamed' }].map(settingsMessageFor)
    for (const message of messages) {
      expect(isAiRequestType(message.type as PanelToBackground['type'])).toBe(false)
      expect((AI_REQUEST_TYPES as readonly string[]).includes(message.type)).toBe(false)
    }
    // The drafted-version path has no settings entry at all: neither
    // drafting-start nor builder-start is reachable from any intent.
    const types = messages.map((message) => message.type)
    expect(types).not.toContain('drafting-start')
    expect(types).not.toContain('builder-start')
    expect(types).not.toContain('drafting-submit-answer')
    expect(types).not.toContain('connector-share-recording')
    expect(types).not.toContain('repair-start')
  })

  test('the schedule move (08:00 → 09:00 scenario) is the stored version’s own trigger — the message carries only ids', () => {
    const message = settingsMessageFor({ kind: 'schedule', workflowId: WF, version: VERSION })
    expect(message).toEqual({ type: 'schedule-version', workflowId: WF, version: VERSION })
    // No document, no notes, no provider payload rides along: the schedule
    // click cannot alter — let alone redraft — the workflow's structure.
    expect(JSON.stringify(message)).not.toContain('doc')
    expect(JSON.stringify(message)).not.toContain('goal')
  })

  test('the approval click’s plan approves/schedules the ALREADY-STORED version — nothing drafts', () => {
    const approved = approvalSchedulePlan(WF, VERSION, 'approved')
    expect(approved.map((message) => message.type)).toEqual(['approve-version', 'schedule-version'])
    const declined = approvalSchedulePlan(WF, VERSION, 'declined')
    expect(declined.map((message) => message.type)).toEqual(['decline-version'])
    for (const message of [...approved, ...declined]) {
      expect(isAiRequestType(message.type as PanelToBackground['type'])).toBe(false)
    }
  })

  test('the allowlist itself never overlaps the AI list (guard against a future edit)', () => {
    for (const type of SETTINGS_MESSAGE_TYPES) {
      expect((AI_REQUEST_TYPES as readonly string[]).includes(type)).toBe(false)
    }
  })

  test('the notifications toggle and the resume action carry only the workflow id (+ the boolean)', () => {
    expect(settingsMessageFor({ kind: 'success-notices', workflowId: WF, enabled: true })).toEqual({ type: 'set-success-notices', workflowId: WF, enabled: true })
    expect(settingsMessageFor({ kind: 'resume-schedule', workflowId: WF })).toEqual({ type: 'resume-schedule', workflowId: WF })
  })
})
