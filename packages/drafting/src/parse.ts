/**
 * The answer parser (design.md decision 3): takes the model's raw reply text
 * and extracts the answer object. It NEVER executes or follows anything in
 * the text — the extracted workflow is plain data the caller hands to
 * `validateWorkflow`.
 */

/** At most three model questions per turn (design decision 4 keeps the standing ones product-owned). */
export const MAX_QUESTIONS = 3

export interface ValidDraftingAnswer {
  ok: true
  /** Present when the reply carried a workflow; plain data — hand it to validateWorkflow. */
  workflow?: unknown
  /** The model's questions, capped to the FIRST three. */
  questions: string[]
  /** True when the reply sent more than three questions (the first three are kept). */
  questionsTruncated: boolean
}

export interface InvalidDraftingAnswer {
  ok: false
  /** Why the reply could not be read as the answer format. */
  reason: string
}

export type ParsedDraftingAnswer = ValidDraftingAnswer | InvalidDraftingAnswer

/** Fenced code blocks in order; the label (```json) is optional. */
const FENCED_BLOCK = /```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/g

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses a drafting answer: the FIRST fenced JSON block that parses (fences
 * are tried in order, so a prose block before the answer cannot hijack it),
 * else the whole trimmed text as JSON. Surrounding prose is ignored.
 */
export function parseDraftingAnswer(text: string): ParsedDraftingAnswer {
  const candidates: string[] = []
  for (const match of text.matchAll(FENCED_BLOCK)) {
    const block = match[1]?.trim()
    if (block !== undefined && block !== '') candidates.push(block)
  }
  const whole = text.trim()
  if (whole !== '') candidates.push(whole)

  for (const candidate of candidates) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      continue
    }
    if (!isRecord(value)) {
      return { ok: false, reason: 'the JSON in the reply is not an object' }
    }
    return describeAnswer(value)
  }
  return { ok: false, reason: 'no fenced JSON block and no parseable JSON in the reply' }
}

function describeAnswer(value: Record<string, unknown>): ValidDraftingAnswer {
  const rawQuestions = value.questions
  const questions = Array.isArray(rawQuestions)
    ? rawQuestions.filter((question): question is string => typeof question === 'string')
    : []
  const questionsTruncated = questions.length > MAX_QUESTIONS
  const workflow = 'workflow' in value ? value.workflow : undefined
  return {
    ok: true,
    workflow,
    questions: questions.slice(0, MAX_QUESTIONS),
    questionsTruncated,
  }
}
