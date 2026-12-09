/**
 * Shared capture wire types (task 2.2).
 *
 * Pure types, NO runtime dependencies: the capture content script builds a
 * `CapturedAction` per observed user action and sends it frame → service
 * worker; the recording session (service-worker side, built against this
 * file in parallel) masks values (task 2.7), drops sensitive actions and
 * writes the recording store. Changing a field here is a protocol change.
 */

/** One observed user action, sent frame → service worker (task 2.2). */
export interface CapturedAction {
  kind: 'click' | 'type' | 'select' | 'check'
  url: string
  title?: string
  mainFrame: boolean
  /** Every locator candidate class for the target, ranked (task 2.3). */
  locators: Array<{ locator: string; matches: number; within?: string }>
  a11y?: { role?: string; name?: string; nearbyText?: string[] }
  /** RAW value (final field value / selected option / checked state) — the session masks it before storage (task 2.7). Absent for plain clicks. */
  value?: string
  /** True when the target was a password field — the session drops the whole action (task 2.7). */
  sensitive: boolean
  /** The main-world observer fired while this action was being captured (task 2.5). */
  dataSent: boolean
  /** ISO moment the user performed the action. */
  at: string
}
