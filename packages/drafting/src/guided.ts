import { identifierPattern, type StepType } from '@bwa/workflow-schema'
import { MAX_QUESTIONS } from './parse'
import type { DraftingTurn } from './turn'

/**
 * The guided turn format (add-guided-builder design.md decision 1): the model
 * proposes, the extension acts. Each model turn is ONE JSON object — `say`
 * plus exactly one of `action` (one step, target an OUTLINE id), `questions`
 * (at most three) or `done` — and design decision 4 adds the outline and
 * screenshot requests. The parser (`parseGuidedAnswer`) checks the FORMAT
 * only; whether an outline id exists is the extension's job (it owns the live
 * outline), and every refusal carries a `feedbackTurn` the caller appends,
 * exactly like `processAnswer` in `turn.ts`.
 *
 * `@bwa/workflow-schema` is already a direct dependency (guide.ts and
 * prompt.ts import from it); a proposal's kind is validated against
 * `GUIDED_STEP_KINDS`, the runnable part of its `STEP_TYPES`.
 */

/**
 * The outline id format (design decision 4: ids look like "e12", are stable
 * for one outline only, and the extension never sends selectors to the
 * model). The parser enforces only this SHAPE — an id that matches but is not
 * in the live outline is refused by the extension (`buildUnknownIdTurn`).
 */
export const OUTLINE_ID_PATTERN = /^e\d+$/

/**
 * The structured expectation the extension evaluates with the interpreter's
 * `assert` logic (design decision 3, check 1). Kept small: plain words are
 * what the user sees and confirms; the two optional fields are the checks the
 * interpreter can run directly. Unknown fields ride along as inert data and
 * are dropped here — full validation happens when the step becomes a document.
 */
export interface GuidedExpect {
  /** The expected result in plain words (what the user confirms). */
  text: string
  /** Page text that must be visible afterwards. */
  textVisible?: string
  /** A substring the URL must include afterwards. */
  urlIncludes?: string
}

/** One proposed step. `value` is an input name or a {{placeholder}} — never a literal value. */
export interface GuidedAction {
  kind: StepType
  /** An outline id from the page outline (like "e12") — never a selector. */
  target: string
  value?: string
  expect?: GuidedExpect
  /** Repeat from here: this step and those after it, up to going back, are done for every item of the list the target is in. */
  each?: true
  /** This step finishes the user's current instruction: confirming it sends no AI request. */
  last?: true
}

/** A request for more outline (design decision 4): around an id, or a landmark's region. */
export type GuidedOutlineRequest =
  | { mode: 'more'; near: string }
  | { mode: 'region'; landmark: string }

/**
 * One parsed guided turn. `refused` carries the next user turn (like
 * `processAnswer`'s `draft_invalid`) so the caller can append and resend
 * without composing feedback itself.
 */
export type GuidedAnswer =
  | { type: 'proposal'; say: string; action: GuidedAction }
  | { type: 'questions'; say: string; questions: string[] }
  /** The current instruction is finished (the user, not the AI, ends the session). */
  | { type: 'done'; say: string }
  /** Go back to the page (and tab) the last page was opened from; ends the repeated steps. */
  | { type: 'back'; say: string }
  | { type: 'outline-request'; say: string; request: GuidedOutlineRequest }
  | { type: 'screenshot-request'; say: string; reason: string }
  | { type: 'refused'; say?: string; reason: string; feedbackTurn: DraftingTurn }

/**
 * Readability alias: `parseGuidedAnswer` returns the FULL union (refusals
 * included), mirroring `ParsedDraftingAnswer` in parse.ts.
 */
export type ParsedGuidedAnswer = GuidedAnswer

/**
 * The step kinds a guided session can RUN on the page, one at a time. The
 * rest of the vocabulary (transform, assert, branch, loop, compare, output,
 * ask_human) are document constructs: proposed as a step they could never be
 * ran or confirmed, so the parser refuses them and the model asks a
 * question instead.
 */
export const GUIDED_STEP_KINDS = ['navigate', 'click', 'type', 'select', 'check', 'extract', 'wait_for', 'download', 'save_page'] as const satisfies readonly StepType[]

/**
 * The guided answer contract, quoted verbatim by the session prompt
 * (`guidedPrompt.ts`) and by every feedback turn here, so all of them state
 * the same shapes. The example fence carries an unquoted `<step type>` token
 * so an echoed contract can never parse as a real answer.
 */
export const GUIDED_ANSWER_CONTRACT = [
  'GUIDED ANSWER FORMAT — follow exactly:',
  'Reply with ONE fenced code block labelled json and no text outside it, holding exactly ONE JSON object with exactly ONE of these:',
  '```json',
  '{ "say": "<plain words for the user>", "action": { "kind": <step type>, "target": "<outline id>", "value": "<optional input name or placeholder>", "expect": { "text": "<expected result in plain words>", "textVisible": "<optional>", "urlIncludes": "<optional>" } } }',
  '```',
  `- "kind" is one of: ${GUIDED_STEP_KINDS.join(', ')}. To ask the user something, use "questions" — never a step.`,
  '- "target" is an outline id from the page outline, like "e12" — NEVER a CSS selector or locator string.',
  '- "last": true in "action" marks the step that FINISHES the user\'s current instruction (the extension then waits for the user without asking you again). Leave it out when more steps are still needed for the same instruction.',
  '- ONE step per turn — never two actions and never an "actions" array.',
  '- "value" ONLY on type, select and check steps (an input name or a {{placeholder}} naming it — never a literal value); never on click, navigate or any other step.',
  '- To follow a link, propose a click on it — do not ask the user first. The extension follows the page the click opens (a new tab too), sends you that page\'s outline, and asks the user before it opens another site. Never ask the user to paste an address or to switch tabs: the outline you get is always the page the session is on.',
  '- FOR EACH ITEM of a list: when the same work must be done for every item, propose the click that opens ONE item (or the download in one row) with "each": true in "action". The extension finds the other items. Then do the work for that one item only, step by step; the finished workflow repeats those steps for every item. Never propose the second item yourself.',
  '- TO GO BACK to the page you came from (the list): { "say": "...", "back": true }. The extension closes the tab the item opened in, returns to the list and opens it again. Use it when the work on an item page is done; never look for a "back" link. With "each" it also ends the repeated steps: steps after it are done once.',
  '- "expect" always carries "text": the expected result in plain words.',
  '- To ask instead: { "say": "...", "questions": [ "..." ] } — at most THREE questions, never more.',
  '- To say the current instruction is finished: { "say": "...", "done": true } — for example when it was already true on the page or after a step that was not marked "last". It never ends the session; the user does that. Do nothing beyond the current instruction.',
  '- To see more of the page outline: { "outline": "more", "near": "e12" } or { "outline": "region", "landmark": "main" }.',
  '- To ask for a screenshot (the user consents first): { "screenshot": { "reason": "why you need it" } }.',
].join('\n')

/**
 * The edit answer contract (design decision 8): a whole-document change or a
 * continuation that resumes the step-by-step build after step N. Full
 * document validation happens in the extension (`validateWorkflow`); this
 * contract only fixes the shapes.
 */
export const EDIT_ANSWER_CONTRACT = [
  'EDIT ANSWER FORMAT — follow exactly:',
  'Reply with ONE fenced code block labelled json and no text outside it, holding exactly ONE of:',
  '```json',
  '{ "say": "<plain words for the user>", "document": { ...the FULL revised workflow document... } }',
  '```',
  'for a whole-document change (simple edits), or:',
  '```json',
  '{ "say": "<plain words for the user>", "continueAfter": <step number> }',
  '```',
  'to resume the step-by-step build after that step (1-based; 0 = before the first step) — you then propose the new steps ONE at a time as usual.',
  '- Send exactly ONE of "document", "continueAfter" or "questions" — never several.',
  '- "document" must be the FULL revised document, not a patch; the extension validates it against the workflow schema.',
  '- Never replace a {{placeholder}} with a literal value.',
  '- To ask instead: { "say": "...", "questions": [ "..." ] } — at most THREE questions.',
].join('\n')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Fenced code blocks in order; the label (```json) is optional. Same pattern as parse.ts. */
const FENCED_BLOCK = /```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/g

const PLACEHOLDER_ONLY = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/

/**
 * A `value` must be an input name or a {{placeholder}} naming it (the masking
 * invariant: the document never carries a device value). Anything else — a
 * literal like "2025-12" — is refused so the model cannot smuggle raw data in.
 */
function isPlaceholderOrInputName(value: string): boolean {
  return PLACEHOLDER_ONLY.test(value) || identifierPattern.test(value)
}

/** One refusal, with the feedback turn the caller appends before resending. */
function refused(reason: string, say?: string): GuidedAnswer {
  const content = [
    'Your reply could not be read as the guided answer format.',
    `What was wrong: ${reason}.`,
    '',
    GUIDED_ANSWER_CONTRACT,
  ].join('\n')
  return {
    type: 'refused',
    ...(say !== undefined ? { say } : {}),
    reason,
    feedbackTurn: { role: 'user', content },
  }
}

/** `say` is optional in the wire format (outline requests omit it); a non-string say is a format error. */
function readSay(value: Record<string, unknown>): { say: string } | { error: string } {
  const raw = value.say
  if (raw === undefined) return { say: '' }
  if (typeof raw !== 'string') return { error: '"say" must be a string of plain words for the user' }
  return { say: raw }
}

function describeAction(raw: unknown): { action: GuidedAction } | { error: string } {
  if (Array.isArray(raw)) {
    return { error: 'ONE step per turn — "action" must be one step object, not an array of steps' }
  }
  if (!isRecord(raw)) return { error: '"action" must be one step object with "kind" and "target"' }

  const kind = raw.kind
  if (typeof kind !== 'string' || !(GUIDED_STEP_KINDS as readonly string[]).includes(kind)) {
    return {
      error: `"kind" must be one of: ${GUIDED_STEP_KINDS.join(', ')} — a step acts on the page; to ask the user something, answer with "questions" instead`,
    }
  }
  const target = raw.target
  if (typeof target !== 'string' || !OUTLINE_ID_PATTERN.test(target)) {
    return {
      error: `"target" must be an outline id from the page outline (like "e12") — never a CSS selector or locator string (received: ${JSON.stringify(target)})`,
    }
  }
  const rawValue = raw.value
  if (rawValue !== undefined && (typeof rawValue !== 'string' || !isPlaceholderOrInputName(rawValue))) {
    return {
      error:
        '"value" must be an input name or a {{placeholder}} naming it — never a literal value (the workflow stays masked)',
    }
  }
  const rawExpect = raw.expect
  let expect: GuidedExpect | undefined
  if (rawExpect !== undefined) {
    if (!isRecord(rawExpect)) {
      return { error: '"expect" must be an object with "text": the expected result in plain words' }
    }
    const text = rawExpect.text
    if (typeof text !== 'string' || text.trim() === '') {
      return { error: '"expect" must carry "text" — the expected result in plain words for the user' }
    }
    const textVisible = rawExpect.textVisible
    if (textVisible !== undefined && typeof textVisible !== 'string') {
      return { error: '"expect.textVisible" must be a string (page text that must be visible afterwards)' }
    }
    const urlIncludes = rawExpect.urlIncludes
    if (urlIncludes !== undefined && typeof urlIncludes !== 'string') {
      return { error: '"expect.urlIncludes" must be a string (a substring of the URL afterwards)' }
    }
    expect = {
      text,
      ...(textVisible !== undefined ? { textVisible } : {}),
      ...(urlIncludes !== undefined ? { urlIncludes } : {}),
    }
  }
  if (raw.each !== undefined && typeof raw.each !== 'boolean') return { error: '"each" must be true, or left out' }
  if (raw.each === true && kind !== 'click' && kind !== 'download') {
    return { error: '"each": true belongs to the click that opens one item of a list, or to the download in one of its rows — not to other steps' }
  }
  if (raw.last !== undefined && typeof raw.last !== 'boolean') return { error: '"last" must be true, or left out' }
  return {
    action: {
      kind: kind as StepType,
      target,
      ...(rawValue !== undefined ? { value: rawValue } : {}),
      ...(expect !== undefined ? { expect } : {}),
      ...(raw.each === true ? { each: true as const } : {}),
      ...(raw.last === true ? { last: true as const } : {}),
    },
  }
}

function describeQuestions(raw: unknown): { questions: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: '"questions" must be an array of question strings' }
  const questions = raw.filter((question): question is string => typeof question === 'string')
  if (questions.length === 0) {
    return {
      error:
        '"questions" must list at least one question — propose the next "action" when you have nothing to ask, or say "done" when the instruction is finished',
    }
  }
  // Unlike the one-shot draft parser (which caps silently), a guided turn's
  // questions ARE the turn — dropping any silently would lose one, so the
  // over-cap turn is refused and taught instead.
  if (questions.length > MAX_QUESTIONS) {
    return {
      error: `at most ${MAX_QUESTIONS} questions per turn — you sent ${questions.length}; ask the ${MAX_QUESTIONS} most important now and the rest next turn`,
    }
  }
  return { questions }
}

function describeOutlineRequest(
  raw: unknown,
  near: unknown,
  landmark: unknown,
): { request: GuidedOutlineRequest } | { error: string } {
  if (raw === 'more') {
    if (typeof near === 'string' && OUTLINE_ID_PATTERN.test(near)) return { request: { mode: 'more', near } }
    return { error: 'an outline "more" request needs "near": the outline id to expand around (like "e12")' }
  }
  if (raw === 'region') {
    if (typeof landmark === 'string' && landmark.trim() !== '') return { request: { mode: 'region', landmark } }
    return { error: 'an outline "region" request needs "landmark": the landmark name (like "main")' }
  }
  return { error: '"outline" must be "more" (with "near": an outline id) or "region" (with "landmark": a name)' }
}

/** The answer's top-level claims; more than one means the turn does several things at once. */
const CLAIM_KEYS = ['action', 'questions', 'done', 'back', 'outline', 'screenshot'] as const

function describeGuidedAnswer(value: Record<string, unknown>): GuidedAnswer {
  const say = readSay(value)
  if ('error' in say) return refused(say.error)

  // `actions` / `steps` are the keys models reach for when smuggling two
  // steps into one turn; unlike unknown keys (inert data) they are detected
  // and refused explicitly.
  if ('actions' in value || 'steps' in value) {
    return refused('ONE step per turn — "actions"/"steps" arrays are not part of the format; propose a single "action"', say.say)
  }
  const present = CLAIM_KEYS.filter((key) => key in value)
  if (present.length === 0) {
    return refused('the reply carried none of "action", "questions", "done" — propose ONE step, ask up to three questions, or say the instruction is done', say.say)
  }
  if (present.length > 1) {
    return refused(
      `exactly ONE claim per turn ("action", "questions", "done", "outline" or "screenshot") — the reply carried several: ${present.join(', ')}`,
      say.say,
    )
  }

  switch (present[0]) {
    case 'action': {
      const described = describeAction(value.action)
      return 'error' in described ? refused(described.error, say.say) : { type: 'proposal', say: say.say, action: described.action }
    }
    case 'questions': {
      const described = describeQuestions(value.questions)
      return 'error' in described ? refused(described.error, say.say) : { type: 'questions', say: say.say, questions: described.questions }
    }
    case 'done':
      if (value.done !== true) {
        return refused('"done" must be exactly true — say it only when the current instruction is finished', say.say)
      }
      return { type: 'done', say: say.say }
    case 'back':
      return value.back === true ? { type: 'back', say: say.say } : refused('"back" must be exactly true', say.say)
    case 'outline': {
      const described = describeOutlineRequest(value.outline, value.near, value.landmark)
      return 'error' in described
        ? refused(described.error, say.say)
        : { type: 'outline-request', say: say.say, request: described.request }
    }
    case 'screenshot': {
      const raw = value.screenshot
      const reason = isRecord(raw) ? raw.reason : undefined
      if (typeof reason !== 'string' || reason.trim() === '') {
        return refused('a screenshot request must state why: { "screenshot": { "reason": "..." } } — the user decides from your reason', say.say)
      }
      return { type: 'screenshot-request', say: say.say, reason }
    }
    default:
      return refused('the reply carried none of "action", "questions", "done"', say.say)
  }
}

/**
 * Parses one guided answer: the FIRST fenced JSON block that parses (fences
 * are tried in order, mirroring `parseDraftingAnswer`), else the whole
 * trimmed text as JSON. Never throws and never follows anything in the text —
 * the result is plain data; a format violation comes back as `refused` with
 * the feedback turn to resend.
 */
export function parseGuidedAnswer(text: string): GuidedAnswer {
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
      return refused('the JSON in the reply is not an object')
    }
    return describeGuidedAnswer(value)
  }
  return refused('no fenced JSON block and no parseable JSON in the reply')
}

/**
 * Builds the extension's refusal feedback for a proposal whose target id is
 * not in the live outline (the parser only checks the id FORMAT; existence is
 * checked here, against the extension's id → element map). `id` must already
 * be format-valid (it comes from a parsed proposal) — anything else is a
 * caller bug and throws.
 */
export function buildUnknownIdTurn(id: string): DraftingTurn {
  if (!OUTLINE_ID_PATTERN.test(id)) {
    throw new Error(`buildUnknownIdTurn: "${id}" is not an outline id — call this with a format-valid id from a parsed proposal`)
  }
  const content = [
    `Your proposed target "${id}" is not in the current page outline.`,
    'Targets are outline ids from the page outline (like "e12") — never CSS selectors or locator strings. The outline may have refreshed: use only ids from the LATEST outline you were given.',
    'Either propose a step whose target is an id from the latest outline, ask a question, or ask for more outline: { "outline": "more", "near": "e12" }.',
    '',
    GUIDED_ANSWER_CONTRACT,
  ].join('\n')
  return { role: 'user', content }
}

// ---------------------------------------------------------------------------
// The edit answer (design decision 8): same one-JSON-object discipline, with
// a `document` variant for whole-document changes and `continueAfter` for
// resuming the step-by-step build. Parsed LIGHTLY here — the document itself
// is validated by the extension with `validateWorkflow`.
// ---------------------------------------------------------------------------

export type EditAnswer =
  | { type: 'document'; say: string; document: unknown }
  | { type: 'continuation'; say: string; continueAfter: number }
  | { type: 'questions'; say: string; questions: string[] }

export type ParsedEditAnswer = EditAnswer | { type: 'refused'; say?: string; reason: string; feedbackTurn: DraftingTurn }

function editRefused(reason: string, say?: string): ParsedEditAnswer {
  const content = [
    'Your reply could not be read as the edit answer format.',
    `What was wrong: ${reason}.`,
    '',
    EDIT_ANSWER_CONTRACT,
  ].join('\n')
  return {
    type: 'refused',
    ...(say !== undefined ? { say } : {}),
    reason,
    feedbackTurn: { role: 'user', content },
  }
}

/** The three edit claims; more than one (or none) is a format error. */
const EDIT_CLAIM_KEYS = ['document', 'continueAfter', 'questions'] as const

function describeEditAnswer(value: Record<string, unknown>): ParsedEditAnswer {
  const say = readSay(value)
  if ('error' in say) return editRefused(say.error)

  const present = EDIT_CLAIM_KEYS.filter((key) => key in value)
  if (present.length === 0) {
    return editRefused('the reply carried none of "document", "continueAfter", "questions"', say.say)
  }
  if (present.length > 1) {
    return editRefused(`exactly ONE of "document", "continueAfter", "questions" per turn — the reply carried several: ${present.join(', ')}`, say.say)
  }

  switch (present[0]) {
    case 'document': {
      const document = value.document
      // Light only: an object shape check. The extension validates the
      // document with validateWorkflow and turns any error into feedback.
      if (!isRecord(document)) {
        return editRefused('"document" must be the FULL revised workflow document as one object', say.say)
      }
      return { type: 'document', say: say.say, document }
    }
    case 'continueAfter': {
      const raw = value.continueAfter
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
        return editRefused('"continueAfter" must be the 1-based step number the build resumes after (0 = before the first step)', say.say)
      }
      return { type: 'continuation', say: say.say, continueAfter: raw }
    }
    case 'questions': {
      const described = describeQuestions(value.questions)
      return 'error' in described ? editRefused(described.error, say.say) : { type: 'questions', say: say.say, questions: described.questions }
    }
    default:
      return editRefused('the reply carried none of "document", "continueAfter", "questions"', say.say)
  }
}

/**
 * Parses one edit answer with the same fence-first extraction as
 * `parseGuidedAnswer`. Light validation only — the extension runs
 * `validateWorkflow` on a returned `document`.
 */
export function parseEditAnswer(text: string): ParsedEditAnswer {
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
      return editRefused('the JSON in the reply is not an object')
    }
    return describeEditAnswer(value)
  }
  return editRefused('no fenced JSON block and no parseable JSON in the reply')
}
