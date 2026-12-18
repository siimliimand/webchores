/**
 * Settings-as-direct-controls logic (add-guided-builder task 4.3, teaching
 * loop spec "Settings change without AI" + design decision 8: "Schedule,
 * notifications, the late-run window and the name stay direct controls,
 * because they are settings, not workflow structure, and need no model
 * call").
 *
 * WHERE each setting lives today (no separate settings screen exists):
 * - Schedule: the approval screen's Approve click IS the schedule request
 *   (`approve-version` then `schedule-version`); unscheduling rides the
 *   version row. WHEN it runs is the row's Schedule form (`set-schedule`,
 *   decision 034): it sets the stored versions' trigger, no new version.
 * - Notifications: the per-workflow success-notice toggle on each
 *   WorkflowList row (`set-success-notices`).
 * - Paused schedule: the row's Resume action (`resume-schedule`).
 * - Late-run window: DECLARED IN THE DOCUMENT (`lateRunDays` /
 *   `lateRunHours`, shown read-only in plain words by approval-logic's
 *   `lateWindowPhrase`); changing it is a new version through the normal
 *   draft→approve path, never a settings click.
 * - Name: the row's Rename action (`workflow-rename`, the session/protocol
 *   task's new message) — a direct control, no model call.
 *
 * This module is the ONE mapping from a settings intent to the exact
 * protocol messages the panel dispatches — and the test beside it pins the
 * invariant: every message a settings change can dispatch is in the
 * allowlist below, and NONE of them is an AI request (no drafting / builder
 * / connector message, no provider call, no new version drafted).
 */

import type { PanelToBackground } from '../../lib/protocol'

/** One direct settings change the panel's controls can make. */
export type SettingsIntent =
  /** The approval click's schedule request for an approved version. */
  | { kind: 'schedule'; workflowId: string; version: number }
  /** Turn a version's schedule off. */
  | { kind: 'unschedule'; workflowId: string; version: number }
  /** Resume a paused schedule (clears the pause, sets `enabledAt`). */
  | { kind: 'resume-schedule'; workflowId: string }
  /** Toggle the per-workflow success-notice emails. */
  | { kind: 'success-notices'; workflowId: string; enabled: boolean }
  /** When the workflow runs by itself; null = only on demand. */
  | { kind: 'run-time'; workflowId: string; cron: string | null }
  /**
   * add-guided-builder (the session/protocol task's `workflow-rename`): the
   * NAME direct control (design decision 8 lists the name as a setting —
   * until this message existed, no rename control was possible).
   */
  | { kind: 'rename'; workflowId: string; name: string }

/** The only message types a settings change may ever dispatch. */
export const SETTINGS_MESSAGE_TYPES = ['schedule-version', 'unschedule-version', 'resume-schedule', 'set-success-notices', 'set-schedule', 'approve-version', 'decline-version', 'workflow-rename'] as const

export type SettingsMessageType = (typeof SETTINGS_MESSAGE_TYPES)[number]

/**
 * THE mapping: intent → the exact wire message. Total over the intents;
 * nothing else may be produced (the test beside this file pins both). The
 * approval click's two sends (approve/decline) are NOT produced here —
 * they follow `approvalSchedulePlan`, in dispatch order.
 */
export function settingsMessageFor(
  intent: SettingsIntent,
): Extract<PanelToBackground, { type: 'schedule-version' | 'unschedule-version' | 'resume-schedule' | 'set-success-notices' | 'set-schedule' }> | { type: 'workflow-rename'; workflowId: string; name: string } {
  switch (intent.kind) {
    case 'schedule':
      return { type: 'schedule-version', workflowId: intent.workflowId, version: intent.version }
    case 'unschedule':
      return { type: 'unschedule-version', workflowId: intent.workflowId, version: intent.version }
    case 'resume-schedule':
      return { type: 'resume-schedule', workflowId: intent.workflowId }
    case 'success-notices':
      return { type: 'set-success-notices', workflowId: intent.workflowId, enabled: intent.enabled }
    case 'run-time':
      return { type: 'set-schedule', workflowId: intent.workflowId, cron: intent.cron }
    case 'rename':
      return { type: 'workflow-rename', workflowId: intent.workflowId, name: intent.name }
  }
}

/** The rename click's validation: a non-empty name that actually changed. */
export function validateRenameName(name: string, current: string): { ok: true } | { ok: false; error: string } {
  if (name.trim() === '') return { ok: false, error: 'Give the workflow a name first.' }
  if (name.trim() === current.trim()) return { ok: false, error: 'That is already the workflow’s name.' }
  return { ok: true }
}

/**
 * The approval click's plan, in dispatch order: an approval records the
 * approval decision and THEN schedules the approved version (the approval
 * screen's sequence); a decline records the decision and leaves the
 * version unscheduled. Both go straight to the workflow stores through the
 * background — no drafting/builder session exists on this path.
 */
export function approvalSchedulePlan(
  workflowId: string,
  version: number,
  outcome: 'approved' | 'declined',
): ReadonlyArray<{ type: 'approve-version' | 'decline-version' | 'schedule-version'; workflowId: string; version: number }> {
  return outcome === 'approved'
    ? [
        { type: 'approve-version', workflowId, version },
        { type: 'schedule-version', workflowId, version },
      ]
    : [{ type: 'decline-version', workflowId, version }]
}

/**
 * Every protocol request whose handler reaches an AI provider (the
 * drafting routes, the guided builder's whole decision surface, the repair
 * session's model turns and the connector's upload). The settings test
 * walks this list against the settings messages: not one of them may
 * appear. Conservative by construction — it also covers builder/repair
 * messages that only move session state, so the invariant can never be
 * cheated by an argument about "what really calls the model".
 */
export const AI_REQUEST_TYPES: readonly PanelToBackground['type'][] = [
  'drafting-start',
  'drafting-submit-answer',
  'connector-prepare-share',
  'connector-share-recording',
  'builder-start',
  'builder-cancel',
  'builder-approve-step',
  'builder-reject-step',
  'builder-confirm-step',
  'builder-cancel-step',
  'builder-change-step',
  'builder-change-answer',
  'builder-edit-step',
  'builder-finish',
  'builder-end-repeat',
  'builder-answer-effect',
  'builder-answer-questions',
  'builder-pick-start',
  'builder-pick-stop',
  'builder-pick-resize',
  'builder-pick-group',
  'builder-pick-caption',
  'builder-pick-choice',
  'builder-set-value',
  'builder-edit-condition',
  'builder-condition-choice',
  'builder-end-path',
  'builder-open-tab',
  'builder-go-to-tab',
  'builder-find-path-item',
  'builder-remove-step',
  'builder-try-repeat',
  'builder-suggest-matching',
  'builder-repeat-pause',
  'builder-add-row',
  'builder-saving',
  'builder-grant-screenshot',
  'builder-standing-answers',
  'builder-retry-turn',
  'builder-retry-replay',
  'builder-fix-replay',
  'repair-start',
  'repair-submit-answer',
]

/** True when the request type reaches an AI provider (see the list above). */
export function isAiRequestType(type: PanelToBackground['type']): boolean {
  return (AI_REQUEST_TYPES as readonly string[]).includes(type)
}
