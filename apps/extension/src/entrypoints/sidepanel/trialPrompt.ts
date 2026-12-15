/**
 * The trial confirmation prompt's pure logic (add-readiness-check task 3.3,
 * design risk note: the prompt must SHOW what was fetched — the file name,
 * its size and the first extracted values — not just offer a button). No
 * react, no messaging, no `chrome.*` — the TrialConfirmCard renders over
 * these answers and vitest pins every line in plain Node.
 */

import type { TrialRunRecord } from '../../lib/stores'

/** The prompt's question (spec wording). */
export const TRIAL_QUESTION = 'Is this the right result?'

/** The alternative answer when the workflow has no other items. */
export const TRIAL_NO_OTHER_ITEMS_LABEL = 'There are no other items'

/** The two answers to the question, in render order. */
export const TRIAL_ANSWER_LABELS = { confirm: 'Yes — the right result', reject: 'No — wrong result' } as const

/** `823` → `"823 B"`, `1200` → `"1.2 kB"`, `3400000` → `"3.4 MB"` (deterministic, no locale). */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return 'unknown size'
  if (size < 1000) return `${Math.round(size)} B`
  const units = ['kB', 'MB', 'GB']
  let value = size
  let unit = -1
  do {
    value /= 1000
    unit += 1
  } while (value >= 1000 && unit < units.length - 1)
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${units[unit] ?? 'GB'}`
}

/** The file line the prompt shows: `"statement.pdf" (12 kB)`, or null without a file. */
export function describeTrialFile(file: TrialRunRecord['file']): string | null {
  if (file === undefined) return null
  return `Saved file: "${file.filename}" (${formatBytes(file.sizeBytes)})`
}

/**
 * The stored trial the panel must ask about: the NEWEST succeeded run with
 * no answer yet (trials are stored oldest-first; a failed trial never
 * prompts). Undefined when every succeeded trial is answered — there is
 * nothing to ask.
 */
export function pendingTrialConfirmation(trials: readonly TrialRunRecord[]): TrialRunRecord | undefined {
  for (let index = trials.length - 1; index >= 0; index--) {
    const trial = trials[index]
    if (trial === undefined) continue
    if (trial.succeeded && trial.confirmation === null) return trial
  }
  return undefined
}

/**
 * The evidence lines the prompt shows for one trial, in render order: the
 * input values used, then the saved file (when observed), then the first
 * extracted values. Never page content — inputs, file metadata and the
 * values the workflow itself extracted.
 */
export function trialPromptLines(trial: TrialRunRecord): string[] {
  const lines: Array<string | null> = [
    `Ran with: ${Object.entries(trial.inputs)
      .map(([name, value]) => `${name} = ${value}`)
      .join(', ')}`,
    describeTrialFile(trial.file),
    ...Object.entries(trial.extractedFirst ?? {}).map(([name, value]) => `Read: ${name} = ${value}`),
    ...collectedLines(trial.collected),
  ]
  return lines.filter((line): line is string => line !== null)
}

/**
 * add-workflow-memory (task 5.3): what a trial's `collect` steps WOULD have
 * added — a header with the count and the file, then one line per row. The
 * trial wrote nothing: the stored value stays and the collection stays empty.
 */
export function collectedLines(collected: TrialRunRecord['collected']): string[] {
  const lines: string[] = []
  for (const entry of collected ?? []) {
    lines.push(`A real run would add ${entry.total} row${entry.total === 1 ? '' : 's'} to "${entry.file}". This trial saved nothing.`)
    for (const row of entry.rows) lines.push(entry.columns.map((column) => `${column}: ${row[column] ?? ''}`).join(' · '))
    if (entry.total > entry.rows.length) lines.push(`…and ${entry.total - entry.rows.length} more.`)
  }
  return lines
}
