import { OUTLINE_DATA_DEFENSE, type OutlineEntry } from './guidedPrompt'
import { LED_ANSWER_CONTRACT } from './led'
import type { DraftingTurn } from './turn'

/**
 * The turns of an AI-led build session (add-ai-led-building design decision 4).
 * Every turn carries the user's sentence as the job to do, every correction so
 * far, the numbered confirmed steps, whether a repeat is open and at which
 * level, the names of values read and not yet saved, and a fresh outline. A read
 * is reported as "read", never with its value. The caller masks all page text.
 *
 * The device adds two hints it can know without the AI: entries that belong to
 * one group get the same group number and its size, and entries that look like a
 * pager are marked. They add no text beyond a few short fields per entry.
 */

export interface LedOutlineEntry extends OutlineEntry {
  /** Same number for entries that belong to one group of similar items; `of` is the group's size. */
  group?: { n: number; of: number }
  /** The entry looks like part of a pager of result pages. */
  pager?: true
}

export interface LedOutline {
  entries: LedOutlineEntry[]
  truncated?: boolean
  note?: string
}

/** One confirmed step, in the user's plain words, in the order they were confirmed. */
export interface LedConfirmedStep {
  /** The step's sentence as the user saw it ("Click the link 'Jobs'"). */
  sentence: string
  /** A step that reads a value names it; the value itself never travels. */
  read?: string
  /** The step belongs to a repeat that is still open (`open`) or that already ran for every item (`done`). */
  repeated?: 'open' | 'done'
}

/** A step the user said "No" to; the AI must not propose it again. */
export interface LedRefusedStep {
  sentence: string
}

/** What the user said after "No", "Let me show you" or when the AI was stuck. */
export interface LedCorrection {
  /** The step the correction is about, in plain words. */
  about: string
  /** The user's words, if they wrote any. */
  words?: string
  /** The id in THIS turn's outline of the element the user pointed at. Ids of earlier outlines name other elements now. */
  pointed?: string
  /** The words of an element the user pointed at, for the turns after. */
  pointedName?: string
}

export interface LedTurnInput {
  /** The user's sentence: the job to do. Sent every turn. */
  sentence: string
  /** The site the session works on (an origin or host). */
  site: string
  confirmed: readonly LedConfirmedStep[]
  refused: readonly LedRefusedStep[]
  /** All corrections so far, oldest first; the newest is the one to act on. */
  corrections: readonly LedCorrection[]
  /** 0 when no repeat is open; the deepest open level otherwise. */
  repeatLevel: number
  /** A repeat over opened items is open and nothing decides which of them are done. */
  everyItem?: boolean
  /** Names of values read and not yet saved. */
  unsaved: readonly string[]
  /** Result pages are possible: a repeat just ended and the outline marks a pager. */
  pagesPossible?: boolean
  /** The result of the last step, in the extension's own words (never a read value). */
  lastResult?: string
  /** The user's answers to the questions of the last answer. */
  answered?: ReadonlyArray<{ question: string; answer: string }>
  /** True for the first turn of a session. */
  first?: boolean
  /** The extension has no Google files in this build: rows go to a CSV file only. */
  noGoogle?: boolean
  outline: LedOutline
}

/** Told on every turn of a build without Google, so the AI never promises a Google file. */
export const LED_NO_GOOGLE =
  'This version of the extension cannot save to Google Drive, Google Sheets or Google Docs: rows go to a CSV file in Downloads, which Google Sheets and Excel can open. Tell the user so when they asked for Google or Excel'

function serializeLedOutline(outline: LedOutline): string {
  return JSON.stringify(
    {
      entries: outline.entries.map((entry) => ({
        id: entry.id,
        role: entry.role,
        name: entry.name,
        nearby: entry.nearby,
        ...(entry.state !== undefined ? { state: entry.state } : {}),
        ...(entry.frame !== undefined ? { frame: entry.frame } : {}),
        ...(entry.group !== undefined ? { group: `${entry.group.n}/${entry.group.of}` } : {}),
        ...(entry.pager === true ? { pager: true } : {}),
      })),
      ...(outline.truncated !== undefined ? { truncated: outline.truncated } : {}),
      ...(outline.note !== undefined ? { note: outline.note } : {}),
    },
    null,
    2,
  )
}

const HOW_LINES = [
  'You help a person with no technical knowledge build a workflow that runs in their own browser. The user wrote ONE sentence about what they want. YOU lead and YOU ACT: each turn you choose the NEXT step (or another answer of the format below) and it is done at once, without asking. The user watches and can press Stop.',
  'Do the job the sentence asks for, in order. Do not do more than it asks: never send, buy, delete or change anything the sentence did not ask for.',
  'When something fails or you are not sure, find out yourself before you ask: read "Result of the last step", ask for more of the outline, try an action with "try": true, try another element or the link\'s own address. Answer "stuck" or "questions" only when that did not work, or when only the user knows the answer.',
  'Group numbers in the outline ("group": "2/12" means item 2 of 12 similar entries) show lists; "pager": true marks result pages. When the job must be done for every item of a list, propose the step on one item with "each": true. When the job is done on this item, answer "itemDone". After a repeat, when the outline marks a pager and the sentence asks for all results, answer "nextPages".',
  'The first answer carries "name": a short name for the workflow.',
  'Before you answer, compare the confirmed steps with the job. A confirmed step is done: never propose it again. When every part of the job is covered (values saved if the user wanted them saved), answer "finished".',
  'A step marked "done for every item" has already covered the whole list: do not start that list again. What remains is what the job asks AFTER the list, such as saving the values that were read, or "finished".',
  'A read with "each": true reads in the rows of the list and opens nothing. When what the job needs is only on the items\' own pages, start with the click that opens one item, with "each": true, and read there.',
  'While a repeat is OPEN you work on ONE item. When nothing more is to be done on this item (also when it does not meet a condition the user asked for), answer "itemDone" — the other items follow by themselves.',
  'Values read inside a repeat must be saved ("save") BEFORE you answer "itemDone": afterwards they cannot be saved any more.',
  'The address of the open page (its URL) is never read from the page: the browser\'s address bar is not in the outline, and it need not be. To save it, put "page_url" in the "values" of "save".',
  'When the job wants only SOME items of a list because of a text on their pages: open one item with "each": true. If the user named the words to look for, state a "condition" with "texts" on that field. If you do not know how the site words it (a kind, a status, a type), read the field, answer "lookAround", then "onlyWhen". Only after that read and save the rest.',
  'When the job says new, unseen or not seen before, put "newOnly": true on the click that opens one item.',
  'A confirmed condition is in force: do not state it again, propose what it guards.',
  'A "condition" on a text that has no entry of its own: target the heading of its section, and the whole section is read. A "condition" on one link of a list of links reads the whole list.',
  'A rule of the job needs its value even when the user does not want that value saved: leave it out of "values" of "save" and never "drop" the read the rule rests on. When a rule of the job will not be checked after all, say so in "say".',
  'A value the job wants "if shown" is read with "optional": true.',
  'Never type sign-in details or passwords and never guess what a vague wish means (which limit is "cheap"): answer "stuck" and say what the user has to do or tell you.',
]

/** The whole turn: first and later turns have the same shape, so a stored session can resume on any of them. */
export function buildLedTurn(input: LedTurnInput): DraftingTurn {
  const lines: string[] = []
  if (input.first === true) {
    lines.push(...HOW_LINES, '')
  }
  lines.push('=== THE JOB (the user\'s own words) ===', input.sentence, `Site: ${input.site}`, '')
  if (input.lastResult !== undefined && input.lastResult.trim() !== '') lines.push(`Result of the last step: ${input.lastResult.trim()}`, '')
  if (input.answered !== undefined && input.answered.length > 0) {
    lines.push('=== THE USER ANSWERED YOUR QUESTIONS ===')
    for (const entry of input.answered) lines.push(`- "${entry.question}" — answer: "${entry.answer}"`)
    lines.push('')
  }
  lines.push('=== STEPS CONFIRMED SO FAR ===')
  if (input.confirmed.length === 0) lines.push('(none yet)')
  input.confirmed.forEach((step, index) => {
    const read = step.read !== undefined ? ` [read as "${step.read}"]` : ''
    const repeat = step.repeated === 'done' ? ' [done for every item; that repeat is finished]' : step.repeated === 'open' ? ' [in the open repeat]' : ''
    lines.push(`${index + 1}. ${step.sentence}${read}${repeat}`)
  })
  lines.push('')
  lines.push(
    input.repeatLevel > 0
      ? `A repeat is OPEN (level ${input.repeatLevel}): the steps since "each" are done for every item.`
      : 'No repeat is open.',
  )
  if (input.everyItem === true) lines.push('Nothing filters the items: EVERY item of the list is done. If the job wants only some of them, answer "lookAround" and "onlyWhen" before you save.')
  if (input.noGoogle === true) lines.push(`${LED_NO_GOOGLE}.`)
  lines.push(input.unsaved.length > 0 ? `Values read and not saved: ${input.unsaved.join(', ')}.` : 'No read value is waiting to be saved.')
  if (input.pagesPossible === true) lines.push('Result pages are possible: the outline marks a pager.')
  if (input.refused.length > 0) {
    lines.push('', '=== STEPS THE USER REFUSED (never propose them again) ===')
    for (const step of input.refused) lines.push(`- ${step.sentence}`)
  }
  if (input.corrections.length > 0) {
    lines.push('', "=== THE USER'S CORRECTIONS (their own words; the last one is the one to act on) ===")
    for (const correction of input.corrections) {
      const parts = [
        `About "${correction.about}":`,
        ...(correction.words !== undefined && correction.words.trim() !== '' ? [`"${correction.words.trim()}"`] : []),
        ...(correction.pointed !== undefined ? [`— the user pointed at element ${correction.pointed}; your target MUST be that element`] : correction.pointedName !== undefined && correction.pointedName !== '' ? [`— the user pointed at “${correction.pointedName}”`] : []),
      ]
      lines.push(`- ${parts.join(' ')}`)
    }
  }
  lines.push('', '=== PAGE OUTLINE (masked) ===', OUTLINE_DATA_DEFENSE, '--- OUTLINE DATA BEGIN ---', serializeLedOutline(input.outline), '--- OUTLINE DATA END ---')
  if (input.outline.truncated) lines.push('(the outline was cut at the size limit)')
  if (input.outline.note !== undefined && input.outline.note !== '') lines.push(`(outline note: ${input.outline.note})`)
  lines.push('', LED_ANSWER_CONTRACT)
  return { role: 'user', content: lines.join('\n') }
}
