/**
 * The per-step watchdog (task 4.9, design.md decision 6).
 *
 * Waiting happens in the page, but a frozen, discarded or closed tab never
 * reports back — so the HOST arms a `chrome.alarms` deadline for every step
 * (step time limit plus a margin; alarms resolve to 30 seconds at best) and
 * delivers a `deadline` event to the machine when it fires first. The alarm
 * name carries the run and step so `onAlarm` can match it against the active
 * run; a deadline for anything else is ignored.
 *
 * Real wall-clock time (`Date.now()`) is correct here: chrome.alarms lives on
 * the device clock, not on the engine's injected one.
 */

import type { AlarmsDep } from './types'

/** chrome.alarms fires at 30-second granularity at best — the safety margin. */
export const WATCHDOG_MARGIN_MS = 30_000

export function stepAlarmName(runId: string, stepId: string): string {
  return `step:${runId}:${stepId}`
}

/** Inverse of `stepAlarmName`; null for every alarm the watchdog does not own. */
export function parseStepAlarmName(name: string): { runId: string; stepId: string } | null {
  if (!name.startsWith('step:')) return null
  const rest = name.slice('step:'.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return null
  return { runId: rest.slice(0, separator), stepId: rest.slice(separator + 1) }
}

export function armStepDeadline(alarms: AlarmsDep, runId: string, stepId: string, limitMs: number): void {
  alarms.create(stepAlarmName(runId, stepId), {
    when: Date.now() + Math.max(limitMs + WATCHDOG_MARGIN_MS, WATCHDOG_MARGIN_MS),
  })
}

export function clearStepDeadline(alarms: AlarmsDep, runId: string, stepId: string): Promise<boolean> | boolean {
  return alarms.clear(stepAlarmName(runId, stepId))
}

const PAUSE_PREFIX = 'pause:'

/** The alarm that ends a repeat's planned pause (`pause:<runId>`); it survives a restart of the worker. */
export function pauseAlarmName(runId: string): string {
  return `${PAUSE_PREFIX}${runId}`
}

export function parsePauseAlarmName(name: string): string | null {
  return name.startsWith(PAUSE_PREFIX) && name.length > PAUSE_PREFIX.length ? name.slice(PAUSE_PREFIX.length) : null
}
