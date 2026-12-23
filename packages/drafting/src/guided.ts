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

const TEXT_MAX_LENGTH = 200

/** One proposed step. `value` is an input name or a {{placeholder}} — never a literal value. */
/**
 * The AI's judgement of a step that clicks (add-ai-judged-steps design
 * decision 1): whether it could pay, order, transfer or subscribe, and why.
 */
export interface GuidedMoney {
  moves: boolean
  why: string
}

export interface GuidedAction {
  kind: StepType
  /** An outline id from the page outline (like "e12") — never a selector. */
  target: string
  value?: string
  expect?: GuidedExpect
  /**
   * Repeat from here: this step and those after it, up to going back, are done for every item of the list
   * the target is in. On an extract step: the value is read in every row of the page shown.
   */
  each?: true
  /** Always there on a click and a download that came from the AI. */
  money?: GuidedMoney
  /** This step finishes the user's current instruction: confirming it sends no AI request. */
  last?: true
  /** AI-led: run it to see what it does; it never becomes part of the workflow. */
  try?: true
  /** AI-led, extract: not every item has the value, so a missing one is left empty. */
  optional?: true
  /** AI-led: the step sends, saves, deletes or changes something on the site, so it cannot be kept. */
  changes?: true
  /** AI-led, with `each` on a click: only items that no earlier successful run did. */
  newOnly?: true
  /** AI-led, type: words the user wrote, in place of an input name. */
  text?: string
}

/**
 * A condition on the shown item (add-builder-conditions-and-paging): the
 * extension reads the value, compares it and shows the result; the AI never
 * judges the value. `text` must come from the user's own words.
 */
export const GUIDED_CONDITION_IS = ['contains', 'not_contains', 'equals', 'not_equals', 'less', 'less_or_equal', 'greater', 'greater_or_equal', 'empty', 'not_empty'] as const
export type GuidedConditionIs = (typeof GUIDED_CONDITION_IS)[number]

export interface GuidedCondition {
  /** An outline id (a caption entry, or the element that holds the value). */
  target: string
  is: GuidedConditionIs
  /** The value to compare with; absent only for `empty` and `not_empty`. */
  text?: string
  /** AI-led: with `contains`, any one of these words is enough (`text` is then the first of them). */
  texts?: string[]
  /** Compare as numbers; with the page's decimal sign when the user said it. */
  as?: 'number'
  decimal?: '.' | ','
  /** Adds the comparison to the condition that is open, instead of making a new one. */
  further?: true
}

/** One column of a row: the name in the file and where the value comes from. */
export interface GuidedRowColumn {
  name: string
  /** `page_url`, or the name of a value an earlier confirmed step read. */
  from: string
}

/** One row of values added to a CSV file for each item. Nothing is written during the session. */
export interface GuidedRow {
  columns: GuidedRowColumn[]
  /** The file name from the instruction; the user chooses where it lives. */
  file: string
}

/** Go on to the next result pages: `target` is the next link or any number of the pager. */
export interface GuidedNextPages {
  target: string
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
  | { type: 'questions'; say: string; questions: string[]; options?: Array<string[] | null> }
  | { type: 'condition'; say: string; condition: GuidedCondition }
  | { type: 'row'; say: string; row: GuidedRow }
  | { type: 'next-pages'; say: string; nextPages: GuidedNextPages }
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
  '- "target" is ALWAYS the outline id of the element the user pointed at, like "e12" — NEVER another element, a CSS selector or a locator string. If another element is needed, ask the user to point at it.',
  '- ONE step for each instruction. After it the user points at the next element, so when their words describe several steps, do the first one on this element and say in "say" what to point at next. Never two actions and never an "actions" array.',
  '- "value" on type, select and check steps is an input name or a {{placeholder}} naming it — never a literal value. On an extract step "value" is REQUIRED and is the NAME of the value that is read (letters, digits, underscore; not used before in this session). On any other step it is not allowed.',
  '- To follow a link, propose a click on it — do not ask the user first. The extension follows the page the click opens (a new tab too), sends you that page\'s outline, and asks the user before it opens another site. Never ask the user to paste an address or to switch tabs: the outline you get is always the page the session is on.',
  '- "money" is REQUIRED in "action" on every click and download: { "moves": true or false, "why": "<short reason in plain words for the user, in their language>" }. "moves" is true when this click itself could pay, order, transfer money, donate or subscribe, whatever language the page is in. Opening or showing a page that is ABOUT payments (a payment history, an invoice, a job ad "Payment specialist") does not move money. When a name is unclear, the user\'s words may explain the button. Judge honestly: a step that moves money is never run.',
  '- "each": true in "action" only when the turn says that the user chose ALL similar elements. On a click or download the finished workflow then repeats the steps for every item; on an extract step it reads the value in every row of this page, without opening anything.',
  '- The USER goes back to the list, ends a repeat and saves rows with their own buttons. Never propose these; when the words ask for one of them, answer "done" and say which button does it ("Done with this item" or "Save a row for each item").',
  '- ONLY WHEN the turn says that result pages are possible and the words ask for all pages: { "say": "...", "nextPages": { "target": "<the picked element\'s id>" } }.',
  '- "expect" always carries "text": the expected result in plain words.',
  '- ONLY WHEN a value on the page decides: { "say": "...", "condition": { "target": "e12", "is": "contains", "text": "osaline" } } ("is" is one of contains, not_contains, equals, not_equals, less, less_or_equal, greater, greater_or_equal, empty, not_empty; empty and not_empty have no "text"; add "as": "number" to compare numbers). It is ONE comparison on the element the user pointed at. "target" is that element. "text" must be a value the USER wrote; never invent it, and never choose a limit yourself (when the user wrote "cheap" or "only the cheap ones", ask what the limit is). The extension reads the value and compares it; you never judge a value yourself. You will be told only whether the comparison was met. With "further": true in "condition" the comparison joins the condition that is open: ONLY WHEN the turn says that a condition is open, and the user wants both. Two paths, tabs and where rows go are the user\'s own buttons: never answer with them.',
  '- To ask instead: { "say": "...", "questions": [ "..." ] } — at most THREE questions, never more. A question with a few known answers (every yes/no question included) MUST carry them, in the language of the question: { "question": "...", "options": [ "Yes", "No" ] } with 2 to 6 options of at most 120 characters. Other questions stay plain strings.',
  '- When no step is needed: { "say": "...", "done": true }. It never ends the session; the user does that.',
  '- To see more of the page outline: { "outline": "more", "near": "e12" } or { "outline": "region", "landmark": "main" }.',
  '- Pictures cannot be sent to you. If the outline is not enough, ask the user to point at another element.',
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
  'to resume the step-by-step build after that step (1-based; 0 = before the first step) — the steps up to it run again, and the user then points at each new step.',
  '- Send exactly ONE of "document", "continueAfter" or "questions" — never several.',
  '- "document" must be the FULL revised document, not a patch; the extension validates it against the workflow schema.',
  '- Never replace a {{placeholder}} with a literal value.',
  '- To ask instead: { "say": "...", "questions": [ "..." ] } — at most THREE questions.',
].join('\n')

export function isRecord(value: unknown): value is Record<string, unknown> {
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
export function refused(reason: string, say?: string): GuidedAnswer {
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
export function readSay(value: Record<string, unknown>): { say: string } | { error: string } {
  const raw = value.say
  if (raw === undefined) return { say: '' }
  if (typeof raw !== 'string') return { error: '"say" must be a string of plain words for the user' }
  return { say: raw }
}

const MONEY_WHY_MAX_LENGTH = 300

/** The judgement every clicking step needs; its absence is a format error, never read as "harmless". */
function describeMoney(raw: unknown): { money: GuidedMoney } | { error: string } {
  if (!isRecord(raw) || typeof raw.moves !== 'boolean' || typeof raw.why !== 'string' || raw.why.trim() === '') {
    return { error: 'a click or download needs "money": { "moves": true or false, "why": "<short reason>" } — say whether this click itself could pay, order, transfer or subscribe' }
  }
  return { money: { moves: raw.moves, why: raw.why.replace(/\s+/g, ' ').trim().slice(0, MONEY_WHY_MAX_LENGTH) } }
}

export function describeAction(raw: unknown): { action: GuidedAction } | { error: string } {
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
  if (kind === 'extract') {
    if (typeof rawValue !== 'string' || !identifierPattern.test(rawValue)) {
      return { error: 'an extract step needs "value": the NAME of the value it reads (letters, digits, underscore, like "job_type") — a value that is read without a name is lost' }
    }
  } else if (rawValue !== undefined && (typeof rawValue !== 'string' || !isPlaceholderOrInputName(rawValue))) {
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
  if (raw.each === true && kind !== 'click' && kind !== 'download' && kind !== 'extract') {
    return { error: '"each": true belongs to the click that opens one item of a list, to the download in one of its rows, or to a value read in every row — not to other steps' }
  }
  // A navigate is judged too while the AI leads (led.ts requires it); elsewhere it may leave it out.
  const money = kind === 'click' || kind === 'download' || (kind === 'navigate' && raw.money !== undefined) ? describeMoney(raw.money) : undefined
  if (money !== undefined && 'error' in money) return money
  if (raw.last !== undefined && typeof raw.last !== 'boolean') return { error: '"last" must be true, or left out' }
  for (const flag of ['try', 'optional', 'changes', 'newOnly'] as const) {
    if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') return { error: `"${flag}" must be true, or left out` }
  }
  if (raw.optional === true && kind !== 'extract') return { error: '"optional" belongs to a read ("extract") only' }
  if (raw.newOnly === true && !(raw.each === true && kind === 'click')) return { error: '"newOnly" belongs to the click that opens one item with "each": true' }
  if (raw.text !== undefined) {
    if (kind !== 'type' && kind !== 'select') return { error: '"text" belongs to "type" and "select" only' }
    if (rawValue !== undefined) return { error: 'give "value" (an input name) or "text" (words the user wrote), not both' }
    if (typeof raw.text !== 'string' || raw.text.trim() === '' || raw.text.length > TEXT_MAX_LENGTH) return { error: `"text" must be words the user wrote (1 to ${TEXT_MAX_LENGTH} characters)` }
  }
  return {
    action: {
      kind: kind as StepType,
      target,
      ...(rawValue !== undefined ? { value: rawValue } : {}),
      ...(expect !== undefined ? { expect } : {}),
      ...(raw.each === true ? { each: true as const } : {}),
      ...(money !== undefined ? { money: money.money } : {}),
      ...(raw.last === true ? { last: true as const } : {}),
      ...(raw.try === true ? { try: true as const } : {}),
      ...(raw.optional === true ? { optional: true as const } : {}),
      ...(raw.changes === true ? { changes: true as const } : {}),
      ...(raw.newOnly === true ? { newOnly: true as const } : {}),
      ...(typeof raw.text === 'string' ? { text: raw.text.trim() } : {}),
    },
  }
}

/** Most characters of one answer in a list, and how many answers a list may have. */
const OPTION_MAX_LENGTH = 120
const OPTIONS_MIN = 2
const OPTIONS_MAX = 6

export function describeQuestions(raw: unknown): { questions: string[]; options?: Array<string[] | null> } | { error: string } {
  if (!Array.isArray(raw)) return { error: '"questions" must be an array of question strings' }
  const questions: string[] = []
  const options: Array<string[] | null> = []
  let anyOptions = false
  for (const item of raw) {
    if (typeof item === 'string') {
      questions.push(item)
      options.push(null)
    } else if (isRecord(item)) {
      if (typeof item.question !== 'string' || item.question.trim() === '') {
        return { error: 'a question with answers must be { "question": "...", "options": [ "...", "..." ] }' }
      }
      const list = item.options
      if (!Array.isArray(list) || list.length < OPTIONS_MIN || list.length > OPTIONS_MAX) {
        return { error: `"options" must list ${OPTIONS_MIN} to ${OPTIONS_MAX} possible answers` }
      }
      const cleaned = list.map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      if (cleaned.some((entry) => entry === '' || entry.length > OPTION_MAX_LENGTH) || new Set(cleaned.map((entry) => entry.toLowerCase())).size !== cleaned.length) {
        return { error: `every option must be a different, non-empty text of at most ${OPTION_MAX_LENGTH} characters` }
      }
      questions.push(item.question)
      options.push(cleaned)
      anyOptions = true
    }
  }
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
  return anyOptions ? { questions, options } : { questions }
}

const FILE_NAME_MAX_LENGTH = 120
const COLUMN_NAME_MAX_LENGTH = 60
const MAX_ROW_COLUMNS = 20

const CONDITION_KEYS = new Set(['target', 'is', 'text', 'texts', 'as', 'decimal', 'further'])
/** As many as the builder's condition holds. */
const MAX_CONDITION_TEXTS = 10

export function describeCondition(raw: unknown): { condition: GuidedCondition } | { error: string } {
  if (!isRecord(raw)) return { error: '"condition" must be { "target": "e12", "is": "contains", "text": "..." }' }
  const extra = Object.keys(raw).find((key) => !CONDITION_KEYS.has(key))
  if (extra !== undefined) {
    return { error: `"condition.${extra}" is not allowed: a condition is ONE comparison on the element the user pointed at. Paths, tabs and destinations are the user's own buttons` }
  }
  if (typeof raw.target !== 'string' || !OUTLINE_ID_PATTERN.test(raw.target)) {
    return { error: '"condition.target" must be an outline id (like "e12") of the caption or the element that holds the value' }
  }
  const is = (GUIDED_CONDITION_IS as readonly unknown[]).includes(raw.is) ? (raw.is as GuidedConditionIs) : undefined
  if (is === undefined) return { error: `"condition.is" must be one of ${GUIDED_CONDITION_IS.join(', ')}` }
  if (raw.as !== undefined && raw.as !== 'number') return { error: '"condition.as" can only be "number"' }
  if (raw.decimal !== undefined && raw.decimal !== '.' && raw.decimal !== ',') return { error: '"condition.decimal" must be "." or ","' }
  if (raw.further !== undefined && typeof raw.further !== 'boolean') return { error: '"condition.further" must be true, or left out' }
  const further = raw.further === true ? { further: true as const } : {}
  const noValue = is === 'empty' || is === 'not_empty'
  if (raw.texts !== undefined) {
    if (is !== 'contains' || raw.text !== undefined || raw.as !== undefined) return { error: '"condition.texts" goes with "is": "contains" alone, without "text" or "as"' }
    const list = Array.isArray(raw.texts) ? raw.texts.map((entry) => (typeof entry === 'string' ? entry.trim() : '')) : []
    if (list.length === 0 || list.length > MAX_CONDITION_TEXTS || list.some((entry) => entry === '' || entry.length > TEXT_MAX_LENGTH)) {
      return { error: `"condition.texts" must list 1 to ${MAX_CONDITION_TEXTS} words the user wrote` }
    }
    const texts = [...new Set(list)]
    return { condition: { target: raw.target, is, text: texts[0] as string, texts, ...further } }
  }
  if (noValue) {
    if (raw.text !== undefined) return { error: `"condition.text" is not used with "${is}"` }
    return { condition: { target: raw.target, is, ...further } }
  }
  if (typeof raw.text !== 'string' || raw.text.trim() === '' || raw.text.length > TEXT_MAX_LENGTH) {
    return { error: `"condition.text" must be the value to compare with, taken from the user's own words (1 to ${TEXT_MAX_LENGTH} characters)` }
  }
  return {
    condition: {
      target: raw.target,
      is,
      text: raw.text.trim(),
      ...(raw.as === 'number' ? { as: 'number' as const } : {}),
      ...(raw.decimal !== undefined ? { decimal: raw.decimal as '.' | ',' } : {}),
      ...further,
    },
  }
}

function describeRow(raw: unknown): { row: GuidedRow } | { error: string } {
  if (!isRecord(raw)) return { error: '"row" must be { "columns": [ { "name": "...", "from": "page_url" } ], "file": "ads.csv" }' }
  const columns = raw.columns
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > MAX_ROW_COLUMNS) {
    return { error: `"row.columns" must list 1 to ${MAX_ROW_COLUMNS} columns` }
  }
  const out: GuidedRowColumn[] = []
  for (const column of columns) {
    if (!isRecord(column) || typeof column.name !== 'string' || column.name.trim() === '' || column.name.length > COLUMN_NAME_MAX_LENGTH) {
      return { error: `every column needs a "name" of 1 to ${COLUMN_NAME_MAX_LENGTH} characters` }
    }
    if (typeof column.from !== 'string' || !identifierPattern.test(column.from)) {
      return { error: 'every column needs "from": "page_url" or the name of a value read by a confirmed step' }
    }
    out.push({ name: column.name.trim(), from: column.from })
  }
  if (new Set(out.map((column) => column.name.toLowerCase())).size !== out.length) return { error: 'column names must differ from each other' }
  const file = raw.file
  if (typeof file !== 'string' || file.trim() === '' || file.length > FILE_NAME_MAX_LENGTH || /[\\/]/.test(file)) {
    return { error: '"row.file" must be a plain file name like "ads.csv", without a folder' }
  }
  return { row: { columns: out, file: file.trim() } }
}

export function describeNextPages(raw: unknown): { nextPages: GuidedNextPages } | { error: string } {
  if (!isRecord(raw) || typeof raw.target !== 'string' || !OUTLINE_ID_PATTERN.test(raw.target)) {
    return { error: '"nextPages" must be { "target": "e77" }: the outline id of the next link or of a number in the pager' }
  }
  return { nextPages: { target: raw.target } }
}

export function describeOutlineRequest(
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
const CLAIM_KEYS = ['action', 'questions', 'condition', 'row', 'nextPages', 'done', 'back', 'outline', 'screenshot'] as const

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
      return 'error' in described
        ? refused(described.error, say.say)
        : { type: 'questions', say: say.say, questions: described.questions, ...(described.options !== undefined ? { options: described.options } : {}) }
    }
    case 'condition': {
      const described = describeCondition(value.condition)
      return 'error' in described ? refused(described.error, say.say) : { type: 'condition', say: say.say, condition: described.condition }
    }
    case 'row': {
      const described = describeRow(value.row)
      return 'error' in described ? refused(described.error, say.say) : { type: 'row', say: say.say, row: described.row }
    }
    case 'nextPages': {
      const described = describeNextPages(value.nextPages)
      return 'error' in described ? refused(described.error, say.say) : { type: 'next-pages', say: say.say, nextPages: described.nextPages }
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
    case 'screenshot':
      // Pictures never reach the model, so asking for one only costs the user a click and a turn.
      return refused('screenshots cannot be sent to you — ask the user to point at the element instead, or ask for more outline', say.say)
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
