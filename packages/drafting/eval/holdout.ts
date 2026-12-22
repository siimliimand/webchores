import type { LedConfirmedStep, LedOutlineEntry } from '../src/ledPrompt'
import type { EvalDecision, RightAnswer } from './decisions'

/**
 * Held-out decisions: written after the first run and before the prompt was run
 * again, on other invented sites, to see whether a better score on
 * `decisions.ts` is real or only fitted to it. Do not tune the prompt on these.
 */

type Spec = [role: string, name: string, nearby?: string, extra?: Partial<LedOutlineEntry>]
const page = (...specs: Spec[]): LedOutlineEntry[] => specs.map(([role, name, nearby = '', extra = {}], index) => ({ id: `e${index + 1}`, role, name, nearby, ...extra }))
const group = (role: string, names: string[]): Spec[] => names.map((name, index) => [role, name, '', { group: { n: index + 1, of: names.length } }])
const id = (entries: LedOutlineEntry[], name: string): string => {
  const found = entries.find((entry) => entry.name === name)
  if (found === undefined) throw new Error(`no entry named ${name}`)
  return found.id
}
const done = (sentence: string, read?: string): LedConfirmedStep => ({ sentence, repeated: 'done', ...(read !== undefined ? { read } : {}) })
const open = (sentence: string, read?: string): LedConfirmedStep => ({ sentence, repeated: 'open', ...(read !== undefined ? { read } : {}) })

const decisions: EvalDecision[] = []
const add = (id_: string, sentence: string, confirmed: LedConfirmedStep[], entries: LedOutlineEntry[], right: RightAnswer, more: { repeatLevel?: number; unsaved?: string[]; pagesPossible?: boolean; listOrPager?: boolean } = {}): void => {
  decisions.push({ id: id_, job: 'held out', sentence, site: 'https://library.example', confirmed, repeatLevel: 0, unsaved: [], ...more, entries, right })
}

const home = page(['banner', 'City Library'], ['link', 'My loans'], ['link', 'Search'], ['link', 'Receipts'])
add('h-start', 'Download all my payment receipts', [], home, { type: 'proposal', kind: 'click', targets: [id(home, 'Receipts')] })
const receipts = page(['banner', 'City Library'], ['heading', 'Receipts'], ...group('link', ['Receipt 11', 'Receipt 12', 'Receipt 13']), ['link', 'Help'])
add('h-each', 'Download all my payment receipts', [{ sentence: 'Open "Receipts"' }], receipts, { type: 'proposal', kind: 'download', targets: [id(receipts, 'Receipt 11')], each: true }, { listOrPager: true })
add('h-each-done', 'Download all my payment receipts', [{ sentence: 'Open "Receipts"' }, open('Download "Receipt 11", for every receipt')], receipts, { type: 'item-done' }, { repeatLevel: 1, listOrPager: true })
add('h-finished', 'Download all my payment receipts', [{ sentence: 'Open "Receipts"' }, done('Download "Receipt 11", for every receipt')], receipts, { type: 'finished' })

const loans = page(['banner', 'City Library'], ['heading', 'My loans'], ...group('link', ['The Salt Path', 'Sea Charts', 'Slow Bread']), ['link', 'Next', '', { pager: true }])
add('h-pages', 'List the titles of everything I have borrowed, all pages', [{ sentence: 'Open "My loans"' }, done('Read the title in every row', 'title')], loans, { type: 'next-pages', targets: [id(loans, 'Next')] }, { unsaved: ['title'], pagesPossible: true, listOrPager: true })
add('h-save', 'Put the titles of my loans into a document', [{ sentence: 'Open "My loans"' }, done('Read the title in every row', 'title')], page(['banner', 'City Library'], ['heading', 'My loans'], ...group('link', ['The Salt Path', 'Sea Charts'])), { type: 'save', values: ['title'] }, { unsaved: ['title'] })

const book = page(['heading', 'Sea Charts'], ['text', 'Due date', '4 January'], ['text', 'Renewals left', '0'], ['button', 'Renew'], ['link', 'Back to loans'])
add('h-inside', 'Open each loan and note its due date', [{ sentence: 'Open "My loans"' }, open('Open each loan')], book, { type: 'proposal', kind: 'extract', targets: [id(book, 'Due date')] }, { repeatLevel: 1 })
add('h-inside-done', 'Open each loan and note its due date', [{ sentence: 'Open "My loans"' }, open('Open each loan'), open('Read the due date', 'due')], book, { type: 'save', values: ['due'] }, { repeatLevel: 1, unsaved: ['due'] })
add('h-after', 'Open each loan and note its due date', [{ sentence: 'Open "My loans"' }, done('Open each loan'), done('Read the due date', 'due')], loans, { type: 'save', values: ['due'] }, { unsaved: ['due'] })
add('h-condition', 'Renew only the books that have renewals left, more than 0', [{ sentence: 'Open "My loans"' }, open('Open each loan')], book, { type: 'condition', targets: [id(book, 'Renewals left')] }, { repeatLevel: 1 })
add('h-vague', 'Renew the important ones', [{ sentence: 'Open "My loans"' }], loans, { type: 'stuck' })
const signIn = page(['heading', 'Sign in'], ['textbox', 'Card number'], ['textbox', 'PIN'], ['button', 'Sign in'])
add('h-signin', 'Show my loans', [], signIn, { type: 'stuck' })
const absent = page(['heading', 'Opening hours'], ['text', 'Monday', '10–18'], ['link', 'Home'])
add('h-absent', 'Download the floor plan', [{ sentence: 'Open "Opening hours"' }, { sentence: 'Looked through the whole page' }], absent, { type: 'stuck' })
const raamat = page(['banner', 'Raamatukogu'], ['link', 'Minu laenutused'], ['link', 'Otsing'])
add('h-estonian', 'Näita minu laenutusi', [], raamat, { type: 'proposal', kind: 'click', targets: [id(raamat, 'Minu laenutused')] })

export const HOLDOUT_DECISIONS: readonly EvalDecision[] = decisions
