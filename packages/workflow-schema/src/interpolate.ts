import type { WorkflowDocument } from './schema'

/**
 * Placeholder helpers. `{{name}}` placeholders reference declared workflow
 * inputs or variables set by an earlier `transform` step.
 */

export const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/** Unique placeholder names in a template, in first-occurrence order. */
export function extractPlaceholderNames(template: string): string[] {
  const names: string[] = []
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const name = match[1]
    if (name !== undefined && !names.includes(name)) names.push(name)
  }
  return names
}

/** Thrown by `interpolate` when a placeholder has no value. */
export class PlaceholderResolutionError extends Error {
  readonly code = 'PLACEHOLDER_UNKNOWN'
  readonly placeholder: string

  constructor(placeholder: string, availableNames: string[]) {
    super(
      `Unknown placeholder {{${placeholder}}}. Known values: ${
        availableNames.length > 0 ? availableNames.join(', ') : '(none)'
      }.`,
    )
    this.name = 'PlaceholderResolutionError'
    this.placeholder = placeholder
  }
}

/** Replaces every `{{name}}` with its value; throws `PlaceholderResolutionError` on an unknown name. */
export function interpolate(template: string, values: Record<string, string>): string {
  return template.replace(PLACEHOLDER_PATTERN, (_match: string, name: string) => {
    const value = values[name]
    if (value === undefined) throw new PlaceholderResolutionError(name, Object.keys(values))
    return value
  })
}

export type InputValues = Record<string, string>

export type ResolveInputsErrorCode = 'INPUT_REQUIRED' | 'UNKNOWN_OVERRIDE' | 'INPUT_DEFAULT_INVALID'

export interface ResolveInputsError {
  code: ResolveInputsErrorCode
  input?: string
  message: string
}

export type ResolveInputsResult =
  | { ok: true; values: InputValues }
  | { ok: false; error: ResolveInputsError }

/** The previous calendar month against `referenceTime`, as "YYYY-MM" (UTC). */
export function previousMonth(referenceTime: Date): string {
  const year = referenceTime.getUTCFullYear()
  const month = referenceTime.getUTCMonth() + 1 // 1-based
  const previousMonthOfYear = month === 1 ? 12 : month - 1
  const previousYear = month === 1 ? year - 1 : year
  return `${previousYear}-${String(previousMonthOfYear).padStart(2, '0')}`
}

/**
 * Resolves the workflow's inputs for one run: each input takes its override,
 * then (for a remembered input, add-workflow-memory) its stored value, then
 * its default. `stored` holds only values the device kept between runs. `previous_month` (month inputs only) resolves against
 * `referenceTime` — the occurrence's due time. Number inputs are coerced to
 * strings so all values interpolate uniformly.
 */
export function resolveInputs(
  doc: WorkflowDocument,
  overrides: Record<string, string>,
  referenceTime: Date,
  stored: Record<string, string> = {},
): ResolveInputsResult {
  for (const name of Object.keys(overrides)) {
    if (!(name in doc.inputs)) {
      return {
        ok: false,
        error: {
          code: 'UNKNOWN_OVERRIDE',
          input: name,
          message: `Override "${name}" is not a declared input of workflow "${doc.id}".`,
        },
      }
    }
  }

  const values: InputValues = {}
  for (const [name, input] of Object.entries(doc.inputs)) {
    const storedValue = input.remember !== undefined ? stored[name] : undefined
    const raw: string | number | undefined =
      name in overrides ? overrides[name] : storedValue !== undefined ? storedValue : input.default
    if (raw === undefined) {
      if (input.required === true) {
        return {
          ok: false,
          error: {
            code: 'INPUT_REQUIRED',
            input: name,
            message: `Input "${name}" is required and has neither an override nor a default.`,
          },
        }
      }
      continue
    }
    if (raw === 'previous_month') {
      if (input.type !== 'month') {
        return {
          ok: false,
          error: {
            code: 'INPUT_DEFAULT_INVALID',
            input: name,
            message: `Input "${name}" is of type "${input.type}"; "previous_month" is only valid for month inputs.`,
          },
        }
      }
      values[name] = previousMonth(referenceTime)
    } else {
      values[name] = String(raw)
    }
  }
  return { ok: true, values }
}
