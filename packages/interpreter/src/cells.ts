/**
 * Values for the cells of a Google Sheet, handed over while the run goes on
 * (add-nested-repeats-pauses-and-live-rows, design decision 5). Pure.
 */
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import type { CollectedRows, PendingCell } from './runState'

type CollectStep = Extract<WorkflowStep, { type: 'collect' }>

/** The collect steps that write single rows (from `values`) into a Google Sheet. */
export function liveSheetSteps(doc: WorkflowDocument): CollectStep[] {
  return doc.steps.filter((step): step is CollectStep => step.type === 'collect' && step.to === 'google_sheet' && step.values !== undefined)
}

/** The innermost repeat that holds the step (the one with the fewest steps), or null outside a repeat. */
function scopeOf(doc: WorkflowDocument, stepId: string): string | null {
  let best: { id: string; size: number } | null = null
  for (const step of doc.steps) {
    if (step.type === 'loop' && step.steps.includes(stepId) && (best === null || step.steps.length < best.size)) best = { id: step.id, size: step.steps.length }
  }
  return best?.id ?? null
}

/** The cells a passed step contributes: its own read value, or the whole row of a saving step. */
export function cellsFor(doc: WorkflowDocument, step: WorkflowStep, setVars: Record<string, string> | undefined, collected: CollectedRows | undefined, itemKey: string): PendingCell[] {
  const targets = liveSheetSteps(doc)
  if (targets.length === 0) return []
  const cells: PendingCell[] = []
  if (step.type === 'collect' && collected !== undefined && step.to === 'google_sheet' && step.values !== undefined) {
    const record = collected.rows[0]
    if (record !== undefined) for (const [column, value] of Object.entries(record)) if (value !== '') cells.push({ stepId: step.id, itemKey, column, value })
    return cells
  }
  if (setVars === undefined || (step.type !== 'extract' && step.type !== 'transform')) return []
  for (const target of targets) {
    if (scopeOf(doc, target.id) !== scopeOf(doc, step.id)) continue
    for (const [column, template] of Object.entries(target.values ?? {})) {
      const name = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(template.trim())?.[1]
      if (name !== undefined && setVars[name] !== undefined) cells.push({ stepId: target.id, itemKey, column, value: setVars[name] })
    }
  }
  return cells
}
