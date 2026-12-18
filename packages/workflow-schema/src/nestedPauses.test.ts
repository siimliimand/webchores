import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION } from './schema'
import { drawPauseSeconds, describePause } from './pause'
import { validateWorkflow, type ValidationIssue } from './validate'

const nav = { id: 's1', type: 'navigate', url: 'https://jobs.example/list', expect: {} }

function doc(steps: unknown[]): Record<string, unknown> {
  return {
    id: 'wf_np',
    schema: SCHEMA_VERSION,
    version: 1,
    name: 'Ads',
    kind: 'fetch',
    permissions: { domains: ['jobs.example'], writes: false },
    inputs: {},
    steps,
  }
}
function errors(d: unknown): ValidationIssue[] {
  const result = validateWorkflow(d)
  return result.ok ? [] : result.errors
}
const codes = (d: unknown): string[] => errors(d).map((e) => e.code)

const click = (id: string, loop: string, list: string) => ({ id, type: 'click', effect: 'read', target: { locators: [`nth={{${loop}_item}}|${list}`] }, expect: {} })
const back = (id: string, url: string) => ({ id, type: 'navigate', url, expect: {} })

/** ads → files on each ad's page. */
function nested(extra: { outer?: Record<string, unknown>; inner?: Record<string, unknown> } = {}): unknown[] {
  return [
    nav,
    { id: 'ads', type: 'loop', each: ['css=li.ad a'], maxIterations: 30, steps: ['openAd', 'files', 'openFile', 'backFile', 'backAd'], ...extra.outer },
    click('openAd', 'ads', 'css=li.ad a'),
    { id: 'files', type: 'loop', each: ['css=ul.files a'], maxIterations: 10, steps: ['openFile', 'backFile'], ...extra.inner },
    click('openFile', 'files', 'css=ul.files a'),
    back('backFile', '{{files_page_url}}'),
    back('backAd', 'https://jobs.example/list'),
  ]
}

describe('nested repeats', () => {
  test('a repeat over the files of each ad validates', () => {
    expect(errors(doc(nested()))).toEqual([])
  })
  test('an inner repeat with a hole in the outer steps is refused', () => {
    const d = doc(nested({ outer: { steps: ['openAd', 'files', 'backAd', 'openFile', 'backFile'] } }))
    expect(codes(d)).toContain('LOOP_NESTED_INVALID')
  })
  test('a fourth level is refused and names it', () => {
    const d = doc([
      nav,
      { id: 'a', type: 'loop', each: ['css=a'], maxIterations: 3, steps: ['oa', 'b', 'ob', 'c', 'oc', 'd', 'od'] },
      click('oa', 'a', 'css=a'),
      { id: 'b', type: 'loop', each: ['css=b'], maxIterations: 3, steps: ['ob', 'c', 'oc', 'd', 'od'] },
      click('ob', 'b', 'css=b'),
      { id: 'c', type: 'loop', each: ['css=c'], maxIterations: 3, steps: ['oc', 'd', 'od'] },
      click('oc', 'c', 'css=c'),
      { id: 'd', type: 'loop', each: ['css=d'], maxIterations: 3, steps: ['od'] },
      click('od', 'd', 'css=d'),
    ])
    const issue = errors(d).find((e) => e.code === 'LOOP_NESTED_INVALID')
    expect(issue?.stepId).toBe('d')
  })
  test('three levels validate', () => {
    const d = doc([
      nav,
      { id: 'a', type: 'loop', each: ['css=a'], maxIterations: 3, steps: ['oa', 'b', 'ob', 'c', 'oc'] },
      click('oa', 'a', 'css=a'),
      { id: 'b', type: 'loop', each: ['css=b'], maxIterations: 3, steps: ['ob', 'c', 'oc'] },
      click('ob', 'b', 'css=b'),
      { id: 'c', type: 'loop', each: ['css=c'], maxIterations: 3, steps: ['oc'] },
      click('oc', 'c', 'css=c'),
    ])
    expect(errors(d).filter((e) => e.code === 'LOOP_NESTED_INVALID')).toEqual([])
  })
  test('an inner repeat over a variable is refused', () => {
    const d = doc(nested({ inner: { each: undefined, over: 'x' } }))
    expect(codes(d)).toContain('LOOP_NESTED_INVALID')
  })
  test('an inner repeat that goes back to a fixed address is refused', () => {
    const d = doc(nested().map((step) => ((step as { id: string }).id === 'backFile' ? back('backFile', 'https://jobs.example/ad') : step)))
    expect(errors(d).find((e) => e.code === 'LOOP_NESTED_INVALID')?.stepId).toBe('backFile')
  })
  test('an inner repeat with result pages and a way back through its own page address validates', () => {
    expect(errors(doc(nested({ inner: { pages: { by: 'number', target: ['css=ul.p'], max: 5 } } })))).toEqual([])
  })
})

describe('loop.pause', () => {
  const withPause = (pause: unknown) => doc(nested({ outer: { pause } }))
  test('a range of seconds validates', () => {
    expect(errors(withPause({ items: { unit: 'seconds', min: 3, max: 8 } }))).toEqual([])
  })
  test('two months between result pages count as 60 days', () => {
    const d = doc([
      nav,
      { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 30, pages: { by: 'number', target: ['css=ul.pager'], max: 9 }, pause: { pages: { unit: 'months', min: 2 } }, steps: ['open', 'back'] },
      click('open', 'each', 'css=li a'),
      back('back', '{{each_page_url}}'),
    ])
    expect(errors(d)).toEqual([])
    expect(drawPauseSeconds({ unit: 'months', min: 2 }, 0.5)).toBe(60 * 86_400)
  })
  test('an upside-down range is refused and names the step', () => {
    const issue = errors(withPause({ items: { unit: 'seconds', min: 10, max: 5 } })).find((e) => e.code === 'LOOP_PAUSE_INVALID')
    expect(issue?.stepId).toBe('ads')
  })
  test('400 days is refused', () => {
    expect(codes(withPause({ items: { unit: 'days', min: 400 } }))).toContain('LOOP_PAUSE_INVALID')
  })
  test('a pause between pages without result pages is refused', () => {
    expect(codes(withPause({ pages: { unit: 'seconds', min: 1 } }))).toContain('LOOP_PAUSE_INVALID')
  })
  test('a drawn pause stays inside its range and is described', () => {
    expect(drawPauseSeconds({ unit: 'seconds', min: 2, max: 6 }, 0)).toBe(2)
    expect(drawPauseSeconds({ unit: 'minutes', min: 1, max: 2 }, 0.999)).toBe(120)
    expect(describePause({ unit: 'minutes', min: 1, max: 3 })).toBe('1 to 3 minutes')
    expect(describePause({ unit: 'hours', min: 1 })).toBe('1 hour')
  })
})

describe('collect.overwrite', () => {
  const sheet = (extra: Record<string, unknown>) =>
    doc([
      nav,
      { id: 'save', type: 'collect', values: { url: '{{u}}', title: '{{t}}', price: '{{p}}' }, to: 'google_sheet', saveAs: 'ads', ...extra },
    ])
  test('a known column validates', () => {
    expect(codes(sheet({ overwrite: ['price'] }))).not.toContain('COLLECT_INVALID')
  })
  test('an unknown column is refused', () => {
    const issue = errors(sheet({ overwrite: ['seller'] })).find((e) => e.code === 'COLLECT_INVALID')
    expect(issue?.message).toContain('seller')
  })
  test('a CSV destination is refused', () => {
    const d = doc([nav, { id: 'save', type: 'collect', values: { price: '{{p}}' }, saveAs: 'ads.csv', overwrite: ['price'] }])
    expect(codes(d)).toContain('COLLECT_INVALID')
  })
})

describe('plain-language view', () => {
  test('shows nesting, the default pause and a set pause', async () => {
    const { renderWorkflow } = await import('./render')
    const d = doc(nested({ outer: { pause: { items: { unit: 'minutes', min: 1, max: 3 } } } }))
    const result = validateWorkflow(d)
    if (!result.ok) throw new Error('invalid')
    const text = JSON.stringify(renderWorkflow(result.doc))
    expect(text).toContain('Pause 1 to 3 minutes between items.')
    expect(text).toContain('Pause 2 to 6 seconds between items (the default).')
    expect(text).toContain('Inside the repeat \\"ads\\"')
  })
})
