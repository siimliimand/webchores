import type { CollectStep, CompareStep, ExtractStep, WorkflowDocument, Within } from './schema'

/**
 * Watch helpers (add-watch-workflows; design decisions 1 and 4), shared by
 * the validator (`validate.ts`), the renderer and diff (`render.ts`,
 * `diff.ts`) and the extension's seen-items store.
 *
 * A compare step watches a list or table an earlier `extract` step filled.
 * The document marks a multi-row extract the same way the interpreter reads
 * one (machine.ts: the scoped extract is the one step that expects the
 * multiplicity): a `target.within` container scope. Within that, a source is
 * a TABLE when its container is a `table`/`grid` — roles whose rows carry
 * named fields (column headers) — and a LIST otherwise (plain text items,
 * identified by their whole text, never by a `key`).
 */

/** Container roles whose rows carry named fields: a table source. */
export const TABLE_CONTAINER_ROLES = ['table', 'grid'] as const

/** True when the container scope reads a table (rows of named fields), false for a list. */
export function isTableSource(within: Within): boolean {
  return (TABLE_CONTAINER_ROLES as readonly string[]).includes(within.role)
}

/** The variable name an extract fills: `set` when declared, the step id otherwise. */
export function extractFillName(step: ExtractStep): string {
  return step.set ?? step.id
}

/** An earlier extract filling a compare's `source`, with its position. */
export interface CompareSource {
  step: ExtractStep
  index: number
}

/**
 * The earlier `extract` step whose variable a compare step watches: the LAST
 * extract before the compare filling the name (a refilled name resolves to
 * the newest value the compare can see). Null when no earlier extract fills
 * it — COMPARE_INVALID's job in `validate.ts` to name the compare step then.
 */
export function resolveCompareSource(
  doc: Pick<WorkflowDocument, 'steps'>,
  compare: CompareStep,
): CompareSource | null {
  const compareIndex = doc.steps.findIndex(
    (candidate) => candidate.type === 'compare' && candidate.id === compare.id,
  )
  if (compareIndex === -1) return null
  let found: CompareSource | null = null
  for (let index = 0; index < compareIndex; index++) {
    const step = doc.steps[index]
    if (step !== undefined && step.type === 'extract' && extractFillName(step) === compare.source) {
      found = { step, index }
    }
  }
  return found
}

/**
 * The earlier `extract` step whose variable a collect step's `source` names:
 * the LAST extract before the collect filling the name (add-workflow-memory),
 * the same rule as `resolveCompareSource`. Null when none does.
 */
export function resolveCollectSource(doc: Pick<WorkflowDocument, 'steps'>, collect: CollectStep): ExtractStep | null {
  const index = doc.steps.findIndex((candidate) => candidate.type === 'collect' && candidate.id === collect.id)
  let found: ExtractStep | null = null
  for (const candidate of doc.steps.slice(0, index === -1 ? 0 : index)) {
    if (candidate.type === 'extract' && extractFillName(candidate) === collect.source) found = candidate
  }
  return found
}

/** JSON with sorted object keys, so a fingerprint never depends on key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * The seen-items store's fingerprint (design decision 4): what identifies
 * "the same compared thing" across approved versions — the compare's
 * `source`, the source extract's target (its rows: locators and container)
 * and its list/table mode, the compare's `key` and its `report` mode. An
 * approved version with a DIFFERENT fingerprint starts with a baseline
 * check; any other new version keeps the seen items. Null when the document
 * has no compare step (a fetch document has nothing to fingerprint, so it
 * never resets a Watch store either).
 */
export function compareFingerprint(doc: Pick<WorkflowDocument, 'steps'>): string | null {
  const compare = doc.steps.find((step): step is CompareStep => step.type === 'compare')
  if (compare === undefined) return null
  const source = resolveCompareSource(doc, compare)
  const target = source?.step.target
  const mode = target?.within !== undefined ? (isTableSource(target.within) ? 'table' : 'list') : ''
  return [
    compare.source,
    compare.key === undefined ? '' : stableJson(compare.key),
    compare.report ?? 'new',
    target === undefined ? '' : stableJson(target),
    mode,
  ].join('|')
}
