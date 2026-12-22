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
  | { kind: 'type' | 'select'; name: string; input: string; each?: number }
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
      return `I will type your ${words(input.input)} into ${named(input.name, 'the marked field')}.`
    case 'select':
      return `I will choose your ${words(input.input)} in ${named(input.name, 'the marked list')}.`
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
