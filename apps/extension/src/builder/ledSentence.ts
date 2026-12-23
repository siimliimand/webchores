/**
 * The question the card asks for each step (add-ai-led-building 4.4, design
 * decision 2). The extension makes it from the step and the element's own
 * name, never from the AI's words, so it always says what will really happen.
 * No ids, locators or step type names reach the sentence.
 */

import type { CaptureComparison } from './condition'
import { comparisonSentence } from './condition'

export type LedQuestionInput =
  | { kind: 'click' | 'navigate'; name: string; role?: string; each?: number }
  | { kind: 'download' | 'save_page'; name: string; each?: number }
  | { kind: 'extract'; value: string; read: string; each?: number }
  /** `text`: the words themselves, when the AI types the user's words. */
  | { kind: 'type' | 'select'; name: string; input: string; text?: string; each?: number }
  | { kind: 'check'; name: string; each?: number }
  | { kind: 'wait_for'; name: string }
  | { kind: 'condition'; value: string; comparisons: readonly CaptureComparison[]; join?: 'all' | 'any'; holds: boolean }
  /** `all`: nothing decides which items are done. */
  | { kind: 'itemDone'; left?: number; all?: boolean }
  | { kind: 'onlyWhen'; value: string }
  | { kind: 'drop'; line: string; later: number }
  /** `leavesOut`: the step that opened this page is taken out again. */
  | { kind: 'back'; leavesOut: boolean }
  | { kind: 'nextPages'; items?: number; most?: number }
  | { kind: 'finished' }

const QUESTION = ' Is this right?'
/** A read value longer than this is cut: the card is a question, not the page. */
const VALUE_MAX = 80

function quoted(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return `“${flat.length > VALUE_MAX ? `${flat.slice(0, VALUE_MAX - 1)}…` : flat}”`
}

/** A name the page gave, or words for an element that has none. */
function named(name: string, otherwise: string): string {
  return name.trim() === '' ? otherwise : quoted(name)
}

/** A value's name as words: `job_salary` reads "job salary". */
function words(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim()
}

function sentenceOf(input: LedQuestionInput): string {
  switch (input.kind) {
    case 'click':
    case 'navigate': {
      if (input.each !== undefined) return `I will open each of these ${input.each} items, one after the other.`
      const verb = input.kind === 'click' && input.role === 'button' ? 'press' : 'open'
      return `I will ${verb} ${named(input.name, 'the marked place')}.`
    }
    case 'download':
      return input.each !== undefined ? `I will save all ${input.each} of these files.` : `I will save the file behind ${named(input.name, 'the marked link')}.`
    case 'save_page':
      return 'I will save this page as a file.'
    case 'extract': {
      const read = input.read.trim() === '' ? 'nothing there' : quoted(input.read)
      return input.each !== undefined
        ? `I will read ${words(input.value)} from each of these ${input.each} items. Here it says ${read}.`
        : `I read ${read} as the ${words(input.value)}.`
    }
    case 'type':
      return `I will type ${input.text === undefined ? `your ${words(input.input)}` : quoted(input.text)} into ${named(input.name, 'the marked field')}.`
    case 'select':
      return `I will choose ${input.text === undefined ? `your ${words(input.input)}` : quoted(input.text)} in ${named(input.name, 'the marked list')}.`
    case 'check':
      return `I will tick ${named(input.name, 'the marked box')}.`
    case 'wait_for':
      return `I will wait until ${named(input.name, 'the marked place')} is there.`
    case 'condition': {
      const test = input.comparisons.map((comparison) => `the ${words(input.value)} ${comparisonSentence(comparison)}`).join(input.join === 'any' ? ' or ' : ' and ')
      return `I will go on only if ${test}. Here it ${input.holds ? 'does' : 'does not'}.`
    }
    case 'itemDone':
      return input.left === undefined || input.left <= 0
        ? 'I am done with this one and will go to the next.'
        : `I am done with this one and will do the same for the other ${input.left}${input.all === true ? ', without leaving any out' : ''}.`
    case 'onlyWhen':
      return `I looked at other items too. Which ${words(input.value)} do you want?`
    case 'drop':
      return `I will take this step out again: ${input.line}${input.later === 0 ? '' : input.later === 1 ? ' The step after it goes too' : ` The ${input.later} steps after it go too`}.`
    case 'back':
      return input.leavesOut ? 'I will go back to the page before, and take out the step that opened this one.' : 'I will go back to the page before.'
    case 'nextPages':
      return input.items === undefined
        ? 'I will do the same on all the next pages of results.'
        : `There are more pages: the next one shows ${input.items} items. I will do the same on all of them${input.most === undefined ? '' : `, at most ${input.most} pages`}.`
    case 'finished':
      return 'I think that is everything.'
  }
}

export function ledQuestion(input: LedQuestionInput): string {
  if (input.kind === 'onlyWhen') return sentenceOf(input)
  return `${sentenceOf(input)}${input.kind === 'finished' ? ' Is something missing?' : QUESTION}`
}

/** The same step once it is done, for the list of what the AI did. */
export function ledDid(input: LedQuestionInput): string {
  if (input.kind === 'onlyWhen') return `I chose which ${words(input.value)} count.`
  if (input.kind === 'finished') return 'I think that is everything.'
  if (input.kind === 'extract' && input.each === undefined) return sentenceOf(input)
  return sentenceOf(input)
    .replace(/^I will read (.*) from each of these (\d+) items\. Here it says (.*)\.$/, 'I set it to read $1 from each of these $2 items. Here it says $3.')
    .replace('I will do the same on all of them', 'I set it to do the same on all of them')
    .replace(/^I will go on only if /, 'Only items go on where ')
    .replace(/^I will open each of these/, 'I opened the first of these')
    .replace(', one after the other.', '; each of them will be done.')
    .replace(/^I will open /, 'I opened ')
    .replace(/^I will press /, 'I pressed ')
    .replace(/^I will save all (\d+) of these files\./, 'I saved the first of these $1 files; each of them will be saved.')
    .replace(/^I will save /, 'I saved ')
    .replace(/^I will type /, 'I typed ')
    .replace(/^I will choose /, 'I chose ')
    .replace(/^I will tick /, 'I ticked ')
    .replace(/^I will wait until (.*) is there\./, 'I waited for $1.')
    .replace(/^I will go back/, 'I went back')
    .replace(/^I will do the same/, 'I set it to do the same')
}

/** The step while it is being done, for the card after "Stop" ("I was …"). */
export function ledDoingText(input: LedQuestionInput): string {
  switch (input.kind) {
    case 'click':
    case 'navigate':
      return `opening ${named(input.name, 'the marked place')}`
    case 'download':
    case 'save_page':
      return 'saving a file'
    case 'extract':
      return `reading the ${words(input.value)}`
    case 'type':
    case 'select':
      return `filling in ${named(input.name, 'the marked field')}`
    case 'check':
      return `ticking ${named(input.name, 'the marked box')}`
    case 'back':
      return 'going back'
    case 'itemDone':
      return 'going on to the next one'
    case 'nextPages':
      return 'opening the next page of results'
    default:
      return 'working on the page'
  }
}
