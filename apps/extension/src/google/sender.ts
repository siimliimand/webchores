import type { AlarmsDep } from '../host/types'
import type { GoogleDeps } from './client'
import { sendWaitingRows, type SendSummary } from './waiting'

/**
 * Sends the rows a run committed, and retries by alarm (design decision 14).
 * Only the run's end and these alarms call it, never a trial, a replay or a
 * self-test: those runs commit nothing, so nothing waits (task 7.5).
 */
export const GOOGLE_SEND_ALARM_PREFIX = 'google-send:'

export function googleSendAlarmName(workflowId: string, stepId: string): string {
  return `${GOOGLE_SEND_ALARM_PREFIX}${JSON.stringify([workflowId, stepId])}`
}

export function parseGoogleSendAlarm(name: string): { workflowId: string; stepId: string } | null {
  if (!name.startsWith(GOOGLE_SEND_ALARM_PREFIX)) return null
  try {
    const parsed = JSON.parse(name.slice(GOOGLE_SEND_ALARM_PREFIX.length)) as unknown
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') return { workflowId: parsed[0], stepId: parsed[1] }
  } catch {
    // not ours
  }
  return null
}

export interface GoogleSender {
  /** Sends the step's waiting rows now; arms the retry alarm when only time is needed. */
  sendStep(workflowId: string, stepId: string): Promise<SendSummary>
  /** A `google-send:` alarm fired. */
  handleAlarm(name: string): Promise<void>
}

export function createGoogleSender(deps: { google: GoogleDeps; alarms: AlarmsDep; now(): Date; stopped?: () => Promise<boolean>; disconnected?: () => Promise<boolean> }): GoogleSender {
  // One send at a time for each step: a retry alarm and a finishing run must not both add the same batch.
  const chains = new Map<string, Promise<unknown>>()
  function sendStep(workflowId: string, stepId: string): Promise<SendSummary> {
    const key = `${workflowId}\u0000${stepId}`
    const next = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => sendNow(workflowId, stepId))
    chains.set(key, next)
    return next
  }
  async function sendNow(workflowId: string, stepId: string): Promise<SendSummary> {
    // "Stop everything" also stops sending: the rows stay waiting.
    if ((await deps.stopped?.()) === true) return { sent: 0, remaining: -1 }
    // After "Disconnect Google" nothing is sent, whatever Chrome would still hand out, until the user connects again.
    if ((await deps.disconnected?.()) === true) return { sent: 0, remaining: -1 }
    const summary = await sendWaitingRows(deps.google, workflowId, stepId, deps.now())
    const alarm = googleSendAlarmName(workflowId, stepId)
    if (summary.failure === 'retry-later') {
      const { loadWaitingRows } = await import('./waiting')
      const waiting = await loadWaitingRows(workflowId, stepId)
      if (waiting?.retryAt !== undefined) deps.alarms.create(alarm, { when: new Date(waiting.retryAt).getTime() })
    } else {
      await deps.alarms.clear(alarm)
    }
    return summary
  }
  return {
    sendStep,
    async handleAlarm(name: string): Promise<void> {
      const parsed = parseGoogleSendAlarm(name)
      if (parsed === null) return
      await sendStep(parsed.workflowId, parsed.stepId)
    },
  }
}
