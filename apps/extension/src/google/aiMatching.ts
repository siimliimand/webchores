import type { DraftingTurn } from '@bwa/drafting'

/**
 * "Let the AI suggest the matching" (add-nested-repeats-pauses-and-live-rows, design decision 6). Pure.
 * What may leave the device, and only after the user pressed the button: the names in row 1 of the Sheet (at most 50
 * names of 80 characters), the names of the step's columns and the user's own instruction. Never the file's id or
 * title, a data row, or the key column. The answer is a suggestion: it is shown for the user to change and takes
 * effect only when they confirm.
 */
export const MAX_HEADER_NAMES = 50
export const MAX_NAME_CHARS = 80
const MAX_INSTRUCTION_CHARS = 300

const cut = (text: string): string => text.trim().slice(0, MAX_NAME_CHARS)

export interface MatchingRequestInput {
  headers: readonly string[]
  columns: readonly string[]
  instruction: string
}

/** The one message that is sent. */
export function matchingRequest(input: MatchingRequestInput): DraftingTurn[] {
  const headers = input.headers.map(cut).filter((name) => name !== '').slice(0, MAX_HEADER_NAMES)
  const columns = input.columns.map(cut).filter((name) => name !== '').slice(0, MAX_HEADER_NAMES)
  const instruction = input.instruction.trim().slice(0, MAX_INSTRUCTION_CHARS)
  const content = [
    'Match each column name to the name in the Sheet header that holds the same kind of value.',
    'Answer with JSON only: {"matching": {"<column>": "<header name>"}}. Use a header name only once and only exactly as listed. Leave a column out when none fits.',
    JSON.stringify({ headers, columns, instruction }),
  ].join('\n')
  return [{ role: 'user', content }]
}

/** The suggestion in the answer, cut down to names that exist: anything else is dropped. */
export function parseMatching(answer: string, input: Pick<MatchingRequestInput, 'headers' | 'columns'>): Record<string, string> {
  const start = answer.indexOf('{')
  const end = answer.lastIndexOf('}')
  if (start === -1 || end <= start) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(answer.slice(start, end + 1))
  } catch {
    return {}
  }
  const matching = (parsed as { matching?: unknown } | null)?.matching
  if (typeof matching !== 'object' || matching === null) return {}
  const headers = new Set(input.headers.map(cut))
  const columns = new Set(input.columns.map(cut))
  const out: Record<string, string> = {}
  const used = new Set<string>()
  for (const [column, header] of Object.entries(matching)) {
    if (!columns.has(column) || typeof header !== 'string' || !headers.has(header) || used.has(header)) continue
    out[column] = header
    used.add(header)
  }
  return out
}
