/**
 * Narrow reads of the persisted run state for the chrome PageAdapter's
 * wiring (task 4.7): the pump's settle marker and the content-command
 * correlation (runId + in-flight stepId). Both hosts (background and the
 * experimental offscreen bootstrap) import these; unit tests inject fakes
 * into the adapter instead.
 *
 * The stepId correlation is EXACT while a step executes: the delivery that
 * started it was made when the persisted state pointed at that step, so
 * `steps[stepIndex]` IS the in-flight step. Only the very first navigate of
 * a freshly started run has no correlation yet (the entry is dequeued before
 * `startRun` persists anything) — the adapter handles that gap explicitly.
 */

import type { ActiveRunSnapshot } from './chromeAdapter'
import { plannedWaitEnd } from '../host/plannedWait'
import { loadActiveRun, loadWorkflowRecord } from '../lib/stores'

export async function readActiveRunSnapshot(): Promise<ActiveRunSnapshot | null> {
  const state = await loadActiveRun()
  if (state === null) return null
  const waitsUntil = plannedWaitEnd(state, new Date())
  return { runId: state.runId, status: state.status, logLength: state.log.length, stepIndex: state.stepIndex, ...(waitsUntil !== null ? { waitsUntil } : {}) }
}

export async function readRunCorrelation(): Promise<{ runId: string; stepId: string } | null> {
  const state = await loadActiveRun()
  if (state === null) return null
  const record = await loadWorkflowRecord(state.workflowId)
  const version = record?.activeVersion ?? Math.max(...Object.keys(record?.versions ?? {}).map(Number), Number.NEGATIVE_INFINITY)
  if (record === undefined || !Number.isFinite(version)) return { runId: state.runId, stepId: '' }
  const stepId = record.versions[version]?.doc.steps[state.stepIndex]?.id
  return { runId: state.runId, ...(stepId !== undefined ? { stepId } : { stepId: '' }) }
}
