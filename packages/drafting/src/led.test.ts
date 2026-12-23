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
    expect(parseLedAnswer(fence({ say: 'Save', save: { values: ['title', 'page_url', 'run_date'] } }))).toMatchObject({
      type: 'save',
      save: { values: ['title', 'page_url', 'run_date'] },
    })
    expect(parseLedAnswer(fence({ say: 'No such button', stuck: { looked: 'a link to the salary' } }))).toMatchObject({ type: 'stuck', looked: 'a link to the salary' })
    expect(parseLedAnswer(fence({ say: 'All done', finished: true }))).toMatchObject({ type: 'finished' })
  })
  it('reads back, and only as true', () => {
    expect(parseLedAnswer(fence({ say: 'Back to the list', back: true }))).toMatchObject({ type: 'back' })
    expect(parseLedAnswer(fence({ say: 'Back to the list', back: 1 }))).toMatchObject({ type: 'refused' })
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
    for (const key of ['row', 'done', 'screenshot']) {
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
  it('says in a build without Google that rows go to a CSV file, and says nothing about it otherwise', () => {
    expect(buildLedTurn({ ...base, noGoogle: true }).content).toContain('cannot save to Google Drive, Google Sheets or Google Docs')
    expect(buildLedTurn(base).content).not.toContain('cannot save to Google')
  })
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
    expect(text).toContain('put "page_url" in the "values" of "save"')
    expect(LED_ANSWER_CONTRACT).toContain('never read them from the page')
    expect(text).toContain('PAGE OUTLINE')
  })
  it('says the first answer carries a name only on the first turn', () => {
    expect(buildLedTurn({ ...base, first: true }).content).toContain('The first answer carries "name"')
    expect(buildLedTurn(base).content).not.toContain('The first answer carries "name"')
  })
  it('carries the answers to its questions', () => {
    expect(buildLedTurn({ ...base, answered: [{ question: 'Which words?', answer: 'Täistööaeg' }] }).content).toContain('- "Which words?" — answer: "Täistööaeg"')
  })
  it('never carries a read value: only the name of a read', () => {
    const text = buildLedTurn({ ...base, lastResult: 'Read "title"' }).content
    expect(text).not.toContain('Senior')
  })
})

describe('looking before asking (add-ai-led-building 9.1)', () => {
  const answer = (value: unknown) => parseLedAnswer(JSON.stringify({ say: 'ok', ...(value as object) }))

  it('lookAround, onlyWhen and drop are read', () => {
    expect(answer({ lookAround: { value: 'job_type', names: ['Job type', 'Job  type'], more: true, target: 'e5' } })).toMatchObject({ type: 'look', look: { value: 'job_type', names: ['Job type'], more: true, target: 'e5' } })
    expect(answer({ lookAround: { value: 'job_type' } })).toMatchObject({ type: 'look', look: { value: 'job_type', names: [] } })
    expect(answer({ onlyWhen: { value: 'job_type', names: ['Job type'], texts: ['Full-time'] } })).toMatchObject({ type: 'only-when', onlyWhen: { texts: ['Full-time'] } })
    expect(answer({ drop: { step: 3 } })).toMatchObject({ type: 'drop', step: 3 })
  })

  it.each([
    { lookAround: { value: 'job type' } },
    { lookAround: { value: 'job_type', target: 'css=a' } },
    { lookAround: { value: 'job_type', names: 'Job type' } },
    { onlyWhen: { value: 'job_type', texts: [] } },
    { onlyWhen: { value: 'job_type', texts: Array.from({ length: 11 }, (_, n) => `t${n}`) } },
    { drop: { step: 0 } },
    { drop: 3 },
    { drop: { step: 1 }, itemDone: true },
  ])('%j is refused', (value) => {
    expect(answer(value).type).toBe('refused')
  })
})

describe('acting on its own (ai-acts-and-investigates-on-its-own)', () => {
  const answer = (value: unknown): string => '```json\n' + JSON.stringify(value) + '\n```'
  const click = { kind: 'click', target: 'e1', money: { moves: false, why: 'opens a page' } }

  it('reads try, changes and newOnly on a step, and optional on a read', () => {
    expect(parseLedAnswer(answer({ say: 's', action: { ...click, try: true, changes: true } }))).toMatchObject({ type: 'proposal', action: { try: true, changes: true } })
    expect(parseLedAnswer(answer({ say: 's', action: { ...click, each: true, newOnly: true } }))).toMatchObject({ type: 'proposal', action: { newOnly: true } })
    expect(parseLedAnswer(answer({ say: 's', action: { kind: 'extract', target: 'e2', value: 'salary', optional: true } }))).toMatchObject({ type: 'proposal', action: { optional: true } })
  })

  it('refuses them where they do not belong', () => {
    expect(parseLedAnswer(answer({ say: 's', action: { ...click, optional: true } })).type).toBe('refused')
    expect(parseLedAnswer(answer({ say: 's', action: { ...click, newOnly: true } })).type).toBe('refused')
    expect(parseLedAnswer(answer({ say: 's', action: { ...click, try: 'yes' } })).type).toBe('refused')
    expect(parseLedAnswer(answer({ say: 's', action: { ...click, text: 'hello' } })).type).toBe('refused')
    expect(parseLedAnswer(answer({ say: 's', action: { kind: 'type', target: 'e1', value: 'query', text: 'developer' } })).type).toBe('refused')
  })

  it('takes words to type in place of an input name', () => {
    expect(parseLedAnswer(answer({ say: 's', action: { kind: 'type', target: 'e1', text: ' developer ' } }))).toMatchObject({ type: 'proposal', action: { text: 'developer' } })
  })

  it('reads a condition with several words, any of which is enough', () => {
    expect(parseLedAnswer(answer({ say: 's', condition: { target: 'e1', is: 'contains', texts: ['TypeScript', 'React', 'React'] } }))).toMatchObject({
      type: 'condition',
      condition: { is: 'contains', text: 'TypeScript', texts: ['TypeScript', 'React'] },
    })
    expect(parseLedAnswer(answer({ say: 's', condition: { target: 'e1', is: 'equals', texts: ['a'] } })).type).toBe('refused')
    expect(parseLedAnswer(answer({ say: 's', condition: { target: 'e1', is: 'contains', texts: [] } })).type).toBe('refused')
  })

  it('keeps what was tried before the AI gave up', () => {
    expect(parseLedAnswer(answer({ say: 's', stuck: { looked: 'the salary', tried: 'the preview and the job page' } }))).toMatchObject({ type: 'stuck', tried: 'the preview and the job page' })
  })
})

describe('opening a link is judged for money too', () => {
  const answer = (action: Record<string, unknown>): string => `\`\`\`json\n${JSON.stringify({ say: 'Opening it.', action })}\n\`\`\``

  it('a navigate without the judgement is refused', () => {
    expect(parseLedAnswer(answer({ kind: 'navigate', target: 'e1' }))).toMatchObject({ type: 'refused' })
  })

  it('a navigate with it is a step that carries it', () => {
    const money = { moves: true, why: 'the link places the order' }
    expect(parseLedAnswer(answer({ kind: 'navigate', target: 'e1', money }))).toMatchObject({ type: 'proposal', action: { kind: 'navigate', money } })
  })
})

