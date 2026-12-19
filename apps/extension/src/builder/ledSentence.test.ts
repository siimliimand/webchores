import { describe, expect, test } from 'vitest'
import { ledQuestion, type LedQuestionInput } from './ledSentence'

describe('the question for each step (add-ai-led-building 4.4)', () => {
  const cases: Array<[string, LedQuestionInput, string]> = [
    ['link', { kind: 'navigate', name: 'March invoice' }, 'I will open “March invoice”. Is this right?'],
    ['button', { kind: 'click', role: 'button', name: 'Search' }, 'I will press “Search”. Is this right?'],
    ['download', { kind: 'download', name: 'Invoice PDF' }, 'I will save the file behind “Invoice PDF”. Is this right?'],
    ['read', { kind: 'extract', value: 'job_salary', read: '2000 €' }, 'I read “2000 €” as the job salary. Is this right?'],
    ['type', { kind: 'type', name: 'Search', input: 'search_word' }, 'I will type your search word into “Search”. Is this right?'],
    ['condition', { kind: 'condition', value: 'salary', comparisons: [{ read: 's1', is: 'greater', value: '1500' }], holds: false }, 'I will go on only if the salary is more than “1500”. Here it does not. Is this right?'],
    ['every item', { kind: 'navigate', name: 'Chef', each: 30 }, 'I will open each of these 30 items, one after the other. Is this right?'],
    ['end of an item', { kind: 'itemDone', left: 29 }, 'I am done with this one and will do the same for the other 29. Is this right?'],
    ['result pages', { kind: 'nextPages' }, 'I will do the same on all the next pages of results. Is this right?'],
  ]

  test.each(cases)('%s', (_name, input, sentence) => {
    expect(ledQuestion(input)).toBe(sentence)
  })

  test('no id, locator or step type name, also for an element without a name', () => {
    for (const [, input] of cases) {
      const text = ledQuestion({ ...input, name: '' } as LedQuestionInput)
      expect(text).not.toMatch(/\be\d+\b|css=|role=|navigate|extract|wait_for|element|session/i)
    }
  })

  test('a very long value is cut', () => {
    expect(ledQuestion({ kind: 'extract', value: 'text', read: 'x'.repeat(500) }).length).toBeLessThan(130)
  })
})
