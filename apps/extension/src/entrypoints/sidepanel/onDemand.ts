/**
 * The on-demand run form's pure logic (task 3.4, design decision 5 of
 * harden-run-correctness). No react, no messaging, no `chrome.*` — the
 * component renders over these functions and vitest pins every rule:
 *
 * - PREFILL: the form starts from the values the NEXT scheduled occurrence
 *   would use — the shared `resolveInputs` against the next due time (the
 *   occurrence math is the one @bwa/workflow-schema computation; a
 *   time-relative input such as `previous_month` therefore resolves against
 *   its due time, exactly as the scheduled run will see it). A workflow
 *   without a trigger (or an unexpandable cron) resolves against NOW. An
 *   unresolvable set (a required input without a default) prefills nothing —
 *   the user types the values.
 * - RE-RUN PROMPT: when the resolved idempotency key already succeeded on
 *   this device, the form asks "Already fetched on <when>. Fetch again?"
 *   BEFORE running. The previous success moment comes from run history
 *   (the LAST succeeded record whose inputs re-resolve to the same key);
 *   the device's keys store alone cannot say when. Confirmed re-runs send
 *   `rerun: true` with the run request — the scheduled path never asks and
 *   never bypasses.
 */

import { nextOccurrence, resolveInputs, type WorkflowDocument } from '@bwa/workflow-schema'
import { resolveIdempotencyKey } from '../../host/queue'
import type { RunRecord } from '../../lib/stores'

/**
 * The form's starting values: the next occurrence's resolved inputs (due
 * time as the reference), else the current moment's. Unresolvable → {} (the
 * user fills them in).
 */
export function prefillValues(doc: WorkflowDocument, now: Date, stored: Record<string, string> = {}): Record<string, string> {
  const next = doc.trigger !== undefined ? nextOccurrence(doc.trigger, doc.id, now) : null
  const reference = next !== null ? next.dueTime : now
  // add-workflow-memory (task 5.4): a remembered input starts from its stored
  // value, the one the next scheduled run would read. Submitting it untouched
  // is not an override (userSetRememberedInputs), so it still moves memory.
  const resolved = resolveInputs(doc, {}, reference, stored)
  return resolved.ok ? { ...resolved.values } : {}
}

/** `2026-11-25T08:00:00.000Z` → `2026-11-25 08:00 UTC` (deterministic, no locale). */
function formatWhen(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return 'earlier'
  return `${parsed.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * The recorded moment of the LAST success whose inputs resolve to `key` for
 * this workflow (history is ordered oldest-first, so the scan runs
 * backwards). Null when history holds no matching success (e.g. capped
 * history) — the prompt then stays honest about the fact without a date.
 */
export function previousSuccessAt(history: RunRecord[], workflowId: string, doc: WorkflowDocument, key: string): string | null {
  for (let index = history.length - 1; index >= 0; index--) {
    const record = history[index]
    if (record === undefined || record.workflowId !== workflowId || record.state.status !== 'succeeded') continue
    const recordKey = resolveIdempotencyKey(doc, record.state.resolvedInputs)
    if (recordKey.kind === 'resolved' && recordKey.key === key) return formatWhen(record.recordedAt)
  }
  return null
}

/**
 * The confirmation prompt for the CURRENT form values, or null when the
 * resolved key has not succeeded on this device (or the workflow declares
 * no key — nothing ever asks then).
 */
export function rerunPromptFor(
  doc: WorkflowDocument,
  values: Record<string, string>,
  succeededKeys: ReadonlySet<string>,
  history: RunRecord[],
): string | null {
  const key = resolveIdempotencyKey(doc, values)
  if (key.kind !== 'resolved') return null
  if (!succeededKeys.has(key.key)) return null
  const when = previousSuccessAt(history, doc.id, doc, key.key)
  return when !== null
    ? `Already fetched on ${when}. Fetch again?`
    : 'Already fetched on this device. Fetch again?'
}
