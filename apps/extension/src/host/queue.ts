/**
 * Pure queue helpers (task 4.6): entry construction, the occurrence-derived
 * run state, idempotency-key resolution and the permission-gate messages.
 * No storage, no browser — everything here is testable without fixtures.
 */

import { interpolate, PlaceholderResolutionError, type WorkflowDocument } from '@bwa/workflow-schema'
import { createRunState, type RunState } from '@bwa/interpreter'
import type { QueueEntry } from '../lib/stores'
import { dueRef } from './ids'

/**
 * Extension-side ADDITIVE field on the persisted run state (task 3.4 of
 * harden-run-correctness, design decision 5): set on a CONFIRMED re-run —
 * an on-demand run whose idempotency key already succeeded and that the
 * user chose to fetch again. The machine spreads state through
 * transitions, so the marker rides the whole run and lands in the run
 * history record (the panel labels it). Never a wire field
 * (`lib/backend.ts` maps the outbox explicitly; the backend already
 * distinguishes on-demand runs).
 */
declare module '@bwa/interpreter' {
  interface RunState {
    rerun?: boolean
  }
}

/** Build one queue entry; arrival order is the store's array order (FIFO). */
export function makeQueueEntry(params: {
  runId: string
  workflowId: string
  version: number
  occurrence: { id: string; dueTimeIso: string } | null
  trigger: 'scheduled' | 'on-demand'
  resolvedInputs: Record<string, string>
  now: Date
  /** Task 3.4: true on a CONFIRMED on-demand re-run (the key already succeeded). */
  rerun?: boolean
  /** Remembered inputs the user set by hand (add-workflow-memory): they never move the stored value. */
  userInputs?: string[]
}): QueueEntry {
  return {
    runId: params.runId,
    workflowId: params.workflowId,
    version: params.version,
    occurrence: params.occurrence,
    trigger: params.trigger,
    resolvedInputs: params.resolvedInputs,
    enqueuedAt: params.now.toISOString(),
    ...(params.rerun === true ? { rerun: true } : {}),
    ...(params.userInputs !== undefined && params.userInputs.length > 0 ? { userInputs: params.userInputs } : {}),
  }
}

/** The fresh `queued` RunState a QueueEntry starts from (decision 7 identity). */
export function queuedRunState(entry: QueueEntry): RunState {
  return createRunState({
    runId: entry.runId,
    workflowId: entry.workflowId,
    trigger: entry.trigger,
    startedAtDueRef: dueRef(entry.workflowId, entry.occurrence, new Date(entry.enqueuedAt)),
    occurrence: entry.occurrence,
    resolvedInputs: entry.resolvedInputs,
    ...(entry.userInputs !== undefined ? { userSetInputs: entry.userInputs } : {}),
  })
}

/**
 * The due instant a run's late-run window measures from (task 6.4): the
 * scheduled occurrence's due time, or — for on-demand runs — the enqueue
 * moment embedded in `startedAtDueRef` (`<workflowId>@on-demand:<iso>`, see
 * `dueRef`). Null when neither is parseable; the caller skips the arming.
 */
export function runDueInstant(state: RunState): Date | null {
  if (state.occurrence !== null) {
    const fromOccurrence = new Date(Date.parse(state.occurrence.dueTimeIso))
    return Number.isNaN(fromOccurrence.getTime()) ? null : fromOccurrence
  }
  const marker = '@on-demand:'
  const index = state.startedAtDueRef.indexOf(marker)
  if (index === -1) return null
  const fromRef = new Date(Date.parse(state.startedAtDueRef.slice(index + marker.length)))
  return Number.isNaN(fromRef.getTime()) ? null : fromRef
}

export type ResolvedIdempotencyKey =
  | { kind: 'none' }
  | { kind: 'resolved'; key: string }
  | { kind: 'error'; message: string }

/**
 * The workflow's idempotency key for THIS run: interpolated against the
 * resolved inputs when the doc declares one. An unresolvable key is a
 * document bug — reported, never silently ignored (a wrong key would defeat
 * the duplicate protection).
 */
export function resolveIdempotencyKey(doc: WorkflowDocument, resolvedInputs: Record<string, string>): ResolvedIdempotencyKey {
  if (doc.idempotencyKey === undefined) return { kind: 'none' }
  try {
    return { kind: 'resolved', key: interpolate(doc.idempotencyKey, resolvedInputs) }
  } catch (error) {
    if (error instanceof PlaceholderResolutionError) {
      return { kind: 'error', message: `The workflow's idempotency key could not be resolved for this run: ${error.message}` }
    }
    throw error
  }
}

/** `*://*.portal.supplier.example/*` → `portal.supplier.example` (for gate messages). */
export function originToDomain(origin: string): string {
  const withoutScheme = origin.includes('://') ? origin.slice(origin.indexOf('://') + 3) : origin
  return withoutScheme.replace(/^\*\./, '').replace(/\/.*$/, '')
}

export type MissingPermission =
  | { kind: 'origin'; domain: string }
  | { kind: 'permission'; name: string }

/** Human-readable, NAMING the missing origin or permission (delta requirement). */
export function describeMissingPermission(missing: MissingPermission): string {
  if (missing.kind === 'origin') {
    return (
      `Site access for "${missing.domain}" is missing; the run cannot start. ` +
      'Re-approve the workflow version to request it again — permissions are never prompted for during a run.'
    )
  }
  return (
    `Optional permission "${missing.name}" is not granted; the run cannot start. ` +
    'Re-approve the workflow version to request it again — permissions are never prompted for during a run.'
  )
}
