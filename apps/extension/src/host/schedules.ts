/**
 * Schedule-recovery hook (design.md risks: "alarms are rebuilt from stored
 * schedules on every service worker start, on `onStartup` and on
 * `onInstalled`").
 *
 * Stub for task 4.1; the scheduling host (task group 6) replaces the body
 * with the real rebuild and keeps this signature.
 */

import { NotImplementedError } from '../lib/errors'

/**
 * Rebuild every `chrome.alarms` entry from the stored schedules.
 * @returns the number of alarms rebuilt.
 */
export async function rebuildSchedules(): Promise<number> {
  throw new NotImplementedError('rebuildSchedules — alarm rebuild from stored schedules (task group 6)')
}
