/**
 * Recorder messaging wire shapes (tasks 2.2, 2.5, 2.10).
 *
 * Pure types plus an `is…` guard, importable from every context and from
 * plain-Node unit tests — same pattern as `lib/protocol.ts`. They live in
 * `recorder/` (NOT in the frozen `lib/protocol.ts` command set) because the
 * recorder is an additive feature: the capture content script posts these to
 * the service worker, the service worker answers `recorder-stop-capture`.
 * The session agent's background handlers and this entrypoint agree by
 * importing the same shapes.
 */

import type { CapturedAction } from './captureTypes'

/** Frame → service worker: one observed action (task 2.2). */
export interface RecorderCaptureMessage {
  type: 'recorder-capture'
  action: CapturedAction
}

/** Frame → service worker: capture suspended on a sign-in page (design 10). */
export interface RecorderSuspendedMessage {
  type: 'recorder-suspended'
  url: string
  reason: 'sign-in'
}

/** Frame → service worker: the page left the sign-in flow (design 10). */
export interface RecorderResumedMessage {
  type: 'recorder-resumed'
  url: string
  title?: string
}

/** Everything the capture frame spontaneously sends to the service worker. */
export type RecorderFrameToBackground = RecorderCaptureMessage | RecorderSuspendedMessage | RecorderResumedMessage

/** Service worker → frame: stop capturing and flush pending actions (task 2.2). */
export interface RecorderStopCaptureCommand {
  type: 'recorder-stop-capture'
}

/** Frame → service worker, reply to `recorder-stop-capture`. */
export interface RecorderStopCaptureResult {
  type: 'recorder-stop-capture-result'
  stopped: boolean
}

export function isRecorderStopCaptureCommand(value: unknown): value is RecorderStopCaptureCommand {
  if (typeof value !== 'object' || value === null) return false
  return (value as { type?: unknown }).type === 'recorder-stop-capture'
}
