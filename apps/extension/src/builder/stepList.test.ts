import { describe, expect, test } from 'vitest'
import type { RecordingStep } from '@bwa/workflow-schema'
import type { BuilderStepBlock, BuilderStepView } from '../lib/protocol'
import { stepFromRanStep, type ConfirmedStepInput } from './log'
import { stepListOf, titlesFrom } from './stepList'
import { withChosenTexts } from './fieldLook'

const LIST = 'https://jobs.example/ads'
const AD = 'https://jobs.example/ads/17'
const entry = (role: string, name: string) => ({ id: 'e1', role, name, nearby: '' })

function step(input: Partial<ConfirmedStepInput> & { step: number; kind: string }): RecordingStep {
  return stepFromRanStep({ locators: [{ locator: 'css=a', matches: 1 }], entry: null, url: AD, dataSent: false, ...input }) as RecordingStep
}

const jobs = step({ step: 1, kind: 'click', entry: entry('link', 'Jobs'), url: 'https://jobs.example/' })
const open = step({ step: 2, kind: 'click', entry: entry('link', 'Kokk'), url: LIST, each: { locator: 'css=ul > li > a', count: 24 } })
const only = step({ step: 3, kind: 'extract', entry: entry('generic', 'Töö aeg: osaline'), extractName: 'cond_1', condition: { is: 'contains', text: 'osaline' } })
const read = step({ step: 4, kind: 'extract', entry: entry('heading', 'Pizza cook'), extractName: 'title' })
const back = step({ step: 5, kind: 'navigate', navigateUrl: LIST, url: LIST, endsEach: true })
const pages = step({ step: 6, kind: 'click', url: LIST })
pages.capture.pages = { by: 'link', count: 24 }

const flat = (entryOf: BuilderStepView | BuilderStepBlock | import('../lib/protocol').BuilderPathBlock | undefined): string[] => (entryOf === undefined ? [] : 'steps' in entryOf ? entryOf.steps.map((s) => `${s.number} ${s.title}`) : [`${entryOf.number} ${entryOf.title}`])

describe('the step list of the panel', () => {
  test('numbers run on through the block; the way back and the pages are parts of it', () => {
    const list = stepListOf([jobs, open, only, read, back, pages], ['s2'])
    expect(list).toHaveLength(2)
    expect(flat(list[0])).toEqual(['1 Open “Jobs”'])
    expect(flat(list[1])).toEqual(['2 Open the item', '3 Only if it contains “osaline”', '4 Read “Pizza cook” as title'])
    expect(list[1]).toMatchObject({ repeatId: 's2', count: 24, open: false, tried: true, triable: true, opensItems: true, endStepId: 's5', pages: true, pagesStepId: 's6' })
  })

  test('an open repeat is open and not tried', () => {
    expect(stepListOf([open, read])[0]).toMatchObject({ open: true, tried: false, pages: false })
    expect(stepListOf([open, read])[0]).not.toHaveProperty('endStepId')
  })

  test('a long name goes below the title, and no locator is in the list', () => {
    const long = 'A very long name of a link that takes far more than one line in the panel'
    const [view] = stepListOf([step({ step: 1, kind: 'click', entry: entry('link', long) })])
    expect(view).toMatchObject({ title: 'Open a link', detail: long })
    expect(JSON.stringify(stepListOf([jobs, open, only, read, back]))).not.toContain('css=')
  })

  test('a field with several chosen texts names each text once', () => {
    const kind = withChosenTexts(step({ step: 3, kind: 'extract', entry: entry('generic', 'Job type: full-time'), extractName: 'kind' }), ['Job type', 'Töö tüüp'], ['full-time', 'täistööaeg', 'Full-time / part-time'])
    const [, block] = stepListOf([jobs, open, kind, read, back])
    const view = block !== undefined && 'steps' in block ? block.steps[1] : undefined
    expect(view?.title).toBe('Only if Job type equals “full-time” or Job type equals “täistööaeg” or Job type equals “Full-time / part-time”')
  })

  test('the steps a removal would take are named in the same words', () => {
    expect(titlesFrom([jobs, open, read, back, pages], 2)).toEqual(['Read “Pizza cook” as title', 'Back to the list', 'All result pages'])
    expect(titlesFrom([], 0)).toEqual([])
  })
})

describe('repeats inside repeats (7.7)', () => {
  test('steps of the inner repeat carry their level, the inner way back is a step, the outer way back ends the block', () => {
    const e = (n: number, kind: string, extra: Partial<ConfirmedStepInput> = {}): RecordingStep => stepFromRanStep({ step: n, kind, locators: [], entry: null, url: 'https://x.example/l', dataSent: false, ...extra }) as RecordingStep
    const log = [
      e(1, 'click', { each: { locator: 'css=a', count: 3 }, locators: [{ locator: 'css=a', matches: 3 }] }),
      e(2, 'click', { each: { locator: 'css=b', count: 2 }, locators: [{ locator: 'css=b', matches: 2 }] }),
      e(3, 'extract', { extractName: 'file', locators: [{ locator: 'css=h2', matches: 1 }] }),
      e(4, 'navigate', { navigateUrl: 'https://x.example/ad', endsEach: true }),
      e(5, 'navigate', { navigateUrl: 'https://x.example/l', endsEach: true }),
    ]
    const block = stepListOf(log)[0] as BuilderStepBlock
    expect(block.open).toBe(false)
    expect(block.steps.map((s) => [s.id, s.level])).toEqual([['s1', undefined], ['s2', 2], ['s3', 2], ['s4', 2]])
    expect(block.endStepId).toBe('s5')
  })
})
