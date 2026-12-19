import { describe, expect, it } from 'vitest'
import { LED_ANSWER_CONTRACT, parseLedAnswer } from './led'
import { buildLedTurn } from './ledPrompt'

const fence = (value: unknown): string => '```json\n' + JSON.stringify(value) + '\n```'
const click = { kind: 'click', target: 'e3', expect: { text: 'The jobs page opens' }, money: { moves: false, why: 'A link' } }

describe('parseLedAnswer: answers', () => {
  it('reads a proposal on any outline id, with the workflow name', () => {
    const parsed = parseLedAnswer(fence({ say: 'Open the jobs', name: 'Job ads', action: click }))
    expect(parsed).toMatchObject({ type: 'proposal', say: 'Open the jobs', name: 'Job ads', action: { kind: 'click', target: 'e3' } })
  })
  it('reads each on a click', () => {
    expect(parseLedAnswer(fence({ say: 'Every ad', action: { ...click, each: true } }))).toMatchObject({ type: 'proposal', action: { each: true } })
  })
  it('reads a condition', () => {
    const parsed = parseLedAnswer(fence({ say: 'Only part time', condition: { target: 'e9', is: 'contains', text: 'osaline' } }))
    expect(parsed).toMatchObject({ type: 'condition', condition: { target: 'e9', is: 'contains', text: 'osaline' } })
  })
  it('reads itemDone, nextPages, save, stuck and finished', () => {
    expect(parseLedAnswer(fence({ say: 'Done here', itemDone: true }))).toMatchObject({ type: 'item-done' })
    expect(parseLedAnswer(fence({ say: 'More pages', nextPages: { target: 'e77' } }))).toMatchObject({ type: 'next-pages', nextPages: { target: 'e77' } })
    expect(parseLedAnswer(fence({ say: 'Save', save: { values: ['title', 'salary', 'title'], kind: 'sheet' } }))).toMatchObject({
      type: 'save',
      save: { values: ['title', 'salary'], kind: 'sheet' },
    })
    expect(parseLedAnswer(fence({ say: 'No such button', stuck: { looked: 'a link to the salary' } }))).toMatchObject({ type: 'stuck', looked: 'a link to the salary' })
    expect(parseLedAnswer(fence({ say: 'All done', finished: true }))).toMatchObject({ type: 'finished' })
  })
  it('reads the bare JSON too', () => {
    expect(parseLedAnswer(JSON.stringify({ say: 'ok', finished: true }))).toMatchObject({ type: 'finished' })
  })
})

describe('parseLedAnswer: refusals carry the contract', () => {
  const refusal = (text: string) => {
    const parsed = parseLedAnswer(text)
    expect(parsed.type).toBe('refused')
    if (parsed.type !== 'refused') throw new Error('not refused')
    expect(parsed.feedbackTurn.role).toBe('user')
    expect(parsed.feedbackTurn.content).toContain(LED_ANSWER_CONTRACT)
    return parsed.reason
  }
  it('refuses text without JSON and non-objects', () => {
    expect(refusal('I would click the link')).toContain('no fenced JSON')
    expect(refusal('[1,2]')).toContain('not an object')
  })
  it('refuses no claim, several claims and arrays of steps', () => {
    expect(refusal(fence({ say: 'hm' }))).toContain('none of')
    expect(refusal(fence({ say: 'x', finished: true, itemDone: true }))).toContain('ONE answer')
    expect(refusal(fence({ say: 'x', actions: [click] }))).toContain('ONE step')
  })
  it('refuses the retired answers by name', () => {
    for (const key of ['row', 'back', 'done', 'questions', 'outline', 'screenshot']) {
      expect(refusal(fence({ say: 'x', [key]: true }))).toContain(`"${key}" is not part of this format`)
    }
  })
  it('refuses a selector target and a click without a money judgement', () => {
    expect(refusal(fence({ say: 'x', action: { ...click, target: 'css=a.jobs' } }))).toContain('outline id')
    const { money: _money, ...noMoney } = click
    void _money
    expect(refusal(fence({ say: 'x', action: noMoney }))).toContain('money')
  })
  it('refuses a save with a file name, a literal value, no values or a bad kind', () => {
    expect(refusal(fence({ say: 'x', save: { values: ['a'], file: 'ads.csv' } }))).toContain('never choose a file name')
    expect(refusal(fence({ say: 'x', save: { values: ['Senior dev 2000 EUR'] } }))).toContain('NAMES')
    expect(refusal(fence({ say: 'x', save: { values: [] } }))).toContain('1 to')
    expect(refusal(fence({ say: 'x', save: { values: ['a'], kind: 'excel' } }))).toContain('kind')
  })
  it('refuses a stuck without words, a false itemDone/finished, a bad nextPages and a long name', () => {
    expect(refusal(fence({ say: 'x', stuck: {} }))).toContain('looked')
    expect(refusal(fence({ say: 'x', itemDone: false }))).toContain('itemDone')
    expect(refusal(fence({ say: 'x', finished: 'yes' }))).toContain('finished')
    expect(refusal(fence({ say: 'x', nextPages: { target: 'next' } }))).toContain('nextPages')
    expect(refusal(fence({ say: 'x', finished: true, name: 'n'.repeat(61) }))).toContain('name')
  })
})

describe('buildLedTurn', () => {
  const base = {
    sentence: 'Save the title and salary of every ad',
    site: 'https://jobs.example',
    confirmed: [{ sentence: 'Open the jobs page' }, { sentence: 'Read the title', read: 'title' }],
    refused: [{ sentence: 'Click "Log in"' }],
    corrections: [{ about: 'Click "Log in"', words: 'I do not need to log in', pointed: 'e5' }],
    repeatLevel: 1,
    unsaved: ['title'],
    outline: {
      entries: [
        { id: 'e5', role: 'link', name: 'Ad A', nearby: '', group: { n: 1, of: 12 } },
        { id: 'e77', role: 'link', name: 'Next', nearby: '', pager: true as const },
      ],
    },
  }
  it('has the job, numbered steps, open repeat, unsaved names, refusals, corrections and the marked outline', () => {
    const text = buildLedTurn({ ...base, first: true }).content
    expect(text).toContain('Save the title and salary of every ad')
    expect(text).toContain('1. Open the jobs page')
    expect(text).toContain('2. Read the title [read as "title"]')
    expect(text).toContain('A repeat is OPEN (level 1)')
    expect(text).toContain('Values read and not saved: title.')
    expect(text).toContain('never propose them again')
    expect(text).toContain('your target MUST be that element')
    expect(text).toContain('"group": "1/12"')
    expect(text).toContain('"pager": true')
    expect(text).toContain(LED_ANSWER_CONTRACT)
    expect(text).toContain('PAGE OUTLINE')
  })
  it('says the first answer carries a name only on the first turn', () => {
    expect(buildLedTurn({ ...base, first: true }).content).toContain('The first answer carries "name"')
    expect(buildLedTurn(base).content).not.toContain('The first answer carries "name"')
  })
  it('never carries a read value: only the name of a read', () => {
    const text = buildLedTurn({ ...base, lastResult: 'Read "title"' }).content
    expect(text).not.toContain('Senior')
  })
})
