/**
 * Suggesting which column of a Sheet a value goes to (simplify-saving-data, design decision 3). It compares names
 * only on the device: no AI is asked, because the Sheet's names must not reach one.
 */

/** A name without case, accents, spaces, `_` and `-`, for comparing. */
export function plainName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s_\-.]+/g, '')
}

export interface ColumnSuggestion {
  /** The value's column name in the step. */
  value: string
  /** The Sheet's column it goes to, or null when none fits and the user has to choose or leave it out. */
  column: string | null
}

/** Names in the first row that stand there more than once (by the user's eyes: the same apart from case and accents). */
export function duplicateColumns(header: readonly string[]): string[] {
  const seen = new Map<string, string[]>()
  for (const name of header) {
    if (name.trim() === '') continue
    const key = plainName(name)
    seen.set(key, [...(seen.get(key) ?? []), name])
  }
  return [...seen.values()].filter((names) => names.length > 1).map((names) => names[0]!)
}

/**
 * One suggestion for each value. A column whose name is the same apart from case, accents and separators is
 * suggested; a name that stands twice in the header, and a column another value already takes, is not.
 */
export function suggestColumns(values: readonly string[], header: readonly string[]): ColumnSuggestion[] {
  const taken = new Set<string>()
  const twice = new Set(duplicateColumns(header).map(plainName))
  return values.map((value) => {
    const key = plainName(value)
    const hit = header.find((name) => name.trim() !== '' && plainName(name) === key && !twice.has(key) && !taken.has(name))
    if (hit === undefined) return { value, column: null }
    taken.add(hit)
    return { value, column: hit }
  })
}

/** The map the choice keeps: only values that have a column. */
export function matchingOf(suggestions: readonly ColumnSuggestion[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const { value, column } of suggestions) if (column !== null) map[value] = column
  return map
}
