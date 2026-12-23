// @vitest-environment jsdom
/**
 * The builder frame controller's tests (add-guided-builder wiring): the
 * outline build returns the masking ONCE and keeps the index; the proposal
 * highlight resolves ids and hands back the ranked locator candidates; the
 * several-matches display counts real matches; pick mode reports the picked
 * element's outline entry (or null outside the outline); the step run
 * applies plain events and evaluates `expect` (decision 3's first check);
 * the data-sent feed windows the MAIN-world observer's messages (decision
 * 2). jsdom drives everything through real dispatches; the global document
 * is staged per test like pickMode.test.ts.
 */

import { afterEach, describe, expect, test } from 'vitest'
import { createBuilderFrame, type BuilderFrameController } from './builderFrame'
import type { BuilderToContent } from '../lib/protocol'

/** Stages the global document's body for one test and cleans up after. */
function stage(html: string): void {
  document.body.innerHTML = html
}

const reports: unknown[] = []
const live: BuilderFrameController[] = []

function frame(overrides: Partial<Parameters<typeof createBuilderFrame>[0]> = {}): BuilderFrameController {
  const controller = createBuilderFrame({
    doc: document,
    postBackground: (message) => reports.push(message),
    waitFor: async () => ({ met: true }),
    ...overrides,
  })
  live.push(controller)
  return controller
}

async function buildOutlineInFrame(controller: BuilderFrameController): Promise<void> {
  const reply = await controller.handleCommand({ type: 'builder-outline', sessionId: 's1' })
  expect(reply).not.toBeNull()
}

afterEach(() => {
  for (const controller of live.splice(0)) controller.destroy()
  document.body.innerHTML = ''
  reports.length = 0
})

describe('builder-outline', () => {
  test('builds the outline, returns the masking ONCE, keeps the index', async () => {
    stage('<input type="search" aria-label="Search" value="Acme Ltd"><button>Go</button>')
    const controller = frame()
    const reply = await controller.handleCommand({ type: 'builder-outline', sessionId: 's1' })
    if (reply === null || reply.type !== 'builder-outline-result') throw new Error('no outline reply')
    expect(reply.outline.entries.some((entry) => entry.name === 'Go')).toBe(true)
    expect(reply.masking).toEqual([{ placeholderName: 'v1', type: 'text', value: 'Acme Ltd' }])
    // The raw value appears NOWHERE in the reply's outline (privacy spec).
    expect(JSON.stringify(reply.outline)).not.toContain('Acme Ltd')
    expect(controller.currentOutline()?.entries.length).toBeGreaterThan(0)
  })
})

describe('builder-outline with marks (add-ai-led-building 4.1)', () => {
  const list = '<ul><li><a href="/1">One</a></li><li><a href="/2">Two</a></li><li><a href="/3">Three</a></li></ul>'

  test('the marks are there only when asked for', async () => {
    stage(list)
    const controller = frame()
    const plain = await controller.handleCommand({ type: 'builder-outline', sessionId: 's1' })
    if (plain === null || plain.type !== 'builder-outline-result') throw new Error('no outline reply')
    expect(plain.outline.entries.some((entry) => entry.group !== undefined)).toBe(false)
    const marked = await controller.handleCommand({ type: 'builder-outline', sessionId: 's1', marks: true })
    if (marked === null || marked.type !== 'builder-outline-result') throw new Error('no outline reply')
    expect(marked.outline.entries.filter((entry) => entry.group?.of === 3)).toHaveLength(3)
  })
})

describe('builder-highlight-proposal', () => {
  test('resolves an outline id to the proposal state + the ranked candidates', async () => {
    stage('<a href="https://portal.example/reports" id="reports">Reports</a>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    const reply = await controller.handleCommand({
      type: 'builder-highlight-proposal',
      sessionId: 's1',
      id: 'e1',
      step: 1,
      kind: 'click',
    })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    expect(reply.ok).toBe(true)
    expect(reply.entry?.name).toBe('Reports')
    expect(reply.locators?.length).toBeGreaterThan(0)
    expect(reply.locators?.some((candidate) => candidate.matches === 1)).toBe(true)
    // The link's address rides for navigate steps.
    expect(reply.href).toBe('https://portal.example/reports')
  })

  test('a caption entry is found again by its caption, never by a position', async () => {
    stage('<dl><dt>Töö tüüp</dt><dd>Osaline</dd></dl>')
    const controller = frame()
    const built = await buildOutlineInFrame(controller)
    void built
    const caption = controller.currentOutline()?.entries.find((entry) => entry.role === 'caption')
    if (caption === undefined) throw new Error('no caption entry')
    const reply = await controller.handleCommand({
      type: 'builder-highlight-proposal',
      sessionId: 's1',
      id: caption.id,
      step: 1,
      kind: 'extract',
    })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    expect(reply.locators).toEqual([{ locator: 'beside=Töö tüüp', matches: 1 }])
  })

  test('the title of an item is read by the main heading first, not by its own words', async () => {
    stage('<main><h1>Jurist</h1><p>Info</p></main>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    const title = controller.currentOutline()?.entries.find((entry) => entry.name === 'Jurist')
    if (title === undefined) throw new Error('no title entry')
    const reply = await controller.handleCommand({ type: 'builder-highlight-proposal', sessionId: 's1', id: title.id, step: 1, kind: 'extract' })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    expect(reply.locators?.[0]).toEqual({ locator: 'css=h1', matches: 1 })
    // In the schema's order: nothing that ranks before css, so no words of this one item.
    expect(reply.locators?.every((candidate) => /^(css|pos)=/.test(candidate.locator))).toBe(true)
  })

  test('a captioned value with a role of its own (a link) is read by its caption, with no role locator behind it', async () => {
    stage('<div><span>Asukoht</span><a href="https://x.example/tallinn">Tallinn</a></div>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    const field = controller.currentOutline()?.entries.find((entry) => entry.role === 'link')
    if (field === undefined) throw new Error('no field entry')
    const reply = await controller.handleCommand({ type: 'builder-highlight-proposal', sessionId: 's1', id: field.id, step: 1, kind: 'extract' })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    expect(reply.locators?.[0]?.locator).toBe('beside=Asukoht')
    expect(reply.locators?.some((candidate) => candidate.locator.startsWith('role='))).toBe(false)
  })

  test('an id outside the (current) outline is refused with unknown-id', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    const reply = await controller.handleCommand({
      type: 'builder-highlight-proposal',
      sessionId: 's1',
      id: 'e999',
      step: 1,
      kind: 'click',
    })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    expect(reply.ok).toBe(false)
    expect(reply.reason).toBe('unknown-id')
  })

  test('before any outline build the answer is honestly no-outline', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const reply = await controller.handleCommand({
      type: 'builder-highlight-proposal',
      sessionId: 's1',
      id: 'e1',
      step: 1,
      kind: 'click',
    })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    expect(reply.ok).toBe(false)
    expect(reply.reason).toBe('no-outline')
  })
})

describe('builder-highlight-locator (the several-matches state)', () => {
  test('counts the locator\'s real matches and shows them numbered', async () => {
    stage('<button class="go">Go</button><button class="go">Go 2</button>')
    const controller = frame()
    const reply = await controller.handleCommand({ type: 'builder-highlight-locator', sessionId: 's1', locator: 'css=button.go' })
    if (reply === null || reply.type !== 'builder-highlight-locator-result') throw new Error('wrong reply')
    expect(reply.matched).toBe(true)
    expect(reply.matches).toBe(2)
  })

  test('a locator matching nothing answers matched:false', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const reply = await controller.handleCommand({ type: 'builder-highlight-locator', sessionId: 's1', locator: 'css=.missing' })
    if (reply === null || reply.type !== 'builder-highlight-locator-result') throw new Error('wrong reply')
    expect(reply.matched).toBe(false)
    expect(reply.matches).toBe(0)
  })
})

describe('builder-find-element (the element a step uses now)', () => {
  const find = async (controller: BuilderFrameController, locators: string[], more: { rows?: string; mark?: true } = {}): Promise<boolean> => {
    const reply = await controller.handleCommand({ type: 'builder-find-element', sessionId: 's1', locators, ...more })
    if (reply === null || reply.type !== 'builder-find-element-result') throw new Error('wrong reply')
    return reply.found
  }

  test('says whether the element is there and neither clicks nor changes it', async () => {
    stage('<a id="go" href="#x">Go</a><ul><li><b>One</b></li><li><b>Two</b><i class="price">5</i></li></ul>')
    let clicks = 0
    const count = (): void => void (clicks += 1)
    document.addEventListener('click', count)
    const before = document.getElementById('go')?.outerHTML
    const controller = frame()
    expect(await find(controller, ['css=.missing', 'css=#go'], { mark: true })).toBe(true)
    expect(await find(controller, ['css=.missing'])).toBe(false)
    // In a list the first row that has the field counts.
    expect(await find(controller, ['css=.price'], { rows: 'css=li' })).toBe(true)
    expect(await find(controller, ['css=#go'], { rows: 'css=li' })).toBe(false)
    document.removeEventListener('click', count)
    expect(clicks).toBe(0)
    expect(document.getElementById('go')?.outerHTML).toBe(before)
  })
})

describe('pick mode', () => {
  test('a picked element reports its outline entry (the model learns the id)', async () => {
    stage('<button id="go">Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    const started = await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    if (started === null || started.type !== 'builder-pick-start-result') throw new Error('wrong reply')
    expect(started.ok).toBe(true)
    // The user clicks (pick mode intercepts — the page listener must see nothing).
    let pageHits = 0
    document.getElementById('go')?.addEventListener('click', () => {
      pageHits += 1
    })
    const target = document.getElementById('go') as Element
    // The click IS the pick (no Enter needed — the panel says "click").
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pageHits).toBe(0) // the page NEVER received the click
    expect(reports).toHaveLength(1)
    const report = reports[0] as { type: string; sessionId: string; entry: { id: string; name: string } | null }
    expect(report.type).toBe('builder-picked')
    expect(report.sessionId).toBe('s1')
    expect(report.entry?.name).toBe('Go')
  })

  test('a click on the text INSIDE a button reports the button (nearest outlined ancestor)', async () => {
    stage('<button id="go"><span id="label">Go</span></button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    ;(document.getElementById('label') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reports).toHaveLength(1)
    expect((reports[0] as { entry: { name: string } | null }).entry?.name).toBe('Go')
  })

  test('a click on a plain element outside the outline still picks it (any element is pickable)', async () => {
    stage('<div id="off">Total 42 EUR</div><button id="go">Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    ;(document.getElementById('off') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reports).toHaveLength(1)
    const entry = (reports[0] as { entry: { id: string; name: string } | null }).entry
    expect(entry?.id).toMatch(/^e\d+$/)
    expect(entry?.id).not.toBe('e1') // past the outline's own ids
    expect(entry?.name).toContain('Total 42 EUR')
  })

  test('a click on plain nested divs (an info card) picks the clicked div', async () => {
    stage(
      '<main><div id="card" class="flex"><div><svg viewBox="0 0 24 24"><path d="M1 1"></path></svg></div><div><div id="t">Töö tüüp</div><div id="v">täistööaeg või osaline tööaeg</div></div></div></main>',
    )
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    for (const id of ['card', 'v']) {
      ;(document.getElementById(id) as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
      await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    }
    expect(reports).toHaveLength(2)
    expect((reports[1] as { entry: { name: string } | null }).entry?.name).toContain('täistööaeg')
  })

  test('pick-start without an outline builds one and returns it with its masking', async () => {
    stage('<button id="go">Go</button>')
    const controller = frame()
    const started = await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    if (started === null || started.type !== 'builder-pick-start-result') throw new Error('wrong reply')
    expect(started.outline?.entries.some((entry) => entry.name === 'Go')).toBe(true)
    expect(Array.isArray(started.masking)).toBe(true)
    ;(document.getElementById('go') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((reports.at(-1) as { entry: { name: string } | null }).entry?.name).toBe('Go')
  })

  test('"Larger area" picks the element around, "Smaller area" goes back; each reports like a pick', async () => {
    stage('<main><div id="card"><p id="name">Oak table</p><p>120 EUR</p></div></main>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    expect(await controller.handleCommand({ type: 'builder-pick-resize', sessionId: 's1', direction: 'larger' })).toMatchObject({ ok: false })
    ;(document.getElementById('name') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await controller.handleCommand({ type: 'builder-pick-resize', sessionId: 's1', direction: 'smaller' })).toMatchObject({ ok: false })
    const name = (): string | undefined => (reports.at(-1) as { entry: { name: string } | null }).entry?.name
    expect(name()).toContain('Oak table')
    expect(await controller.handleCommand({ type: 'builder-pick-resize', sessionId: 's1', direction: 'larger' })).toMatchObject({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(name()).toContain('120 EUR')
    expect(await controller.handleCommand({ type: 'builder-pick-resize', sessionId: 's1', direction: 'smaller' })).toMatchObject({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(name()).not.toContain('120 EUR')
  })

  test('a card that is only a link means the link, however it is pointed at; a card with more in it stays a card', async () => {
    stage('<main><article id="a"><a href="/ad/1"><h2 id="t">Cook</h2><p>Tallinn</p></a></article><article id="b"><a href="/ad/2">Driver</a><p>Tartu</p></article></main>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    const pointAt = async (id: string): Promise<{ role: string; name: string } | null> => {
      ;(document.getElementById(id) as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
      return (reports.at(-1) as { entry: { role: string; name: string } | null }).entry
    }
    expect((await pointAt('a'))?.role).toBe('link')
    expect((await pointAt('b'))?.role).not.toBe('link')
    // From the title: the link, and then past the card, which is nothing but that link.
    await pointAt('t')
    await controller.handleCommand({ type: 'builder-pick-resize', sessionId: 's1', direction: 'larger' })
    expect((reports.at(-1) as { entry: { role: string } }).entry.role).toBe('link')
    await controller.handleCommand({ type: 'builder-pick-resize', sessionId: 's1', direction: 'larger' })
    expect((reports.at(-1) as { entry: { name: string } }).entry.name).toContain('Driver')
  })

  test('Esc ends pointing and tells the session; the page status says whether pointing is on', async () => {
    stage('<button id="go">Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    expect(await controller.handleCommand({ type: 'builder-page-status', sessionId: 's1' })).toMatchObject({ picking: true })
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, composed: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reports.at(-1)).toEqual({ type: 'builder-pick-cancelled', sessionId: 's1' })
    expect(await controller.handleCommand({ type: 'builder-page-status', sessionId: 's1' })).toMatchObject({ picking: false })
  })

  test('a rebuilt outline keeps the picked element, also one outside it; a removed one is null', async () => {
    stage('<div id="off">Total 42 EUR</div><button id="go">Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    ;(document.getElementById('off') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const id = (reports.at(-1) as { entry: { id: string } }).entry.id
    const again = (await controller.handleCommand({ type: 'builder-outline', sessionId: 's1', keep: id })) as { kept: { id: string; name: string } | null }
    expect(again.kept?.name).toContain('Total 42 EUR')
    document.getElementById('off')?.remove()
    expect(await controller.handleCommand({ type: 'builder-outline', sessionId: 's1', keep: again.kept?.id ?? '' })).toMatchObject({ kept: null })
  })

  test('pick-stop removes the interception (events reach the page again)', async () => {
    stage('<button id="go">Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    await controller.handleCommand({ type: 'builder-pick-stop', sessionId: 's1' })
    let pageHits = 0
    document.getElementById('go')?.addEventListener('click', () => {
      pageHits += 1
    })
    ;(document.getElementById('go') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(pageHits).toBe(1)
  })
})

describe('builder-run-step (decision 1: the extension acts)', () => {
  test('a click applies the plain event and evaluates the expect', async () => {
    stage('<button id="go">Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    let clicked = 0
    document.getElementById('go')?.addEventListener('click', () => {
      clicked += 1
    })
    const reply = await controller.handleCommand({
      type: 'builder-run-step',
      sessionId: 's1',
      step: 1,
      kind: 'click',
      locators: ['css=#go'],
      expect: { textVisible: 'Go' },
    })
    if (reply === null || reply.type !== 'builder-run-step-result') throw new Error('wrong reply')
    expect(clicked).toBe(1)
    expect(reply.ok).toBe(true)
    expect(reply.matchCount).toBe(1)
    expect(reply.checks).toEqual([{ check: 'textVisible', passed: true, expected: 'Go' }])
    expect(reply.url).toContain('http')
  })

  test('a payment button is not clicked, and the answer names it; saving the page clicks nothing', async () => {
    stage('<button id="go">Pay now</button><button id="other">Maksa arve</button>')
    const controller = frame()
    let clicked = 0
    document.body.addEventListener('click', () => (clicked += 1))
    const run = (kind: 'click' | 'download' | 'save_page', locator: string) => controller.handleCommand({ type: 'builder-run-step', sessionId: 's1', step: 1, kind, locators: [locator] })
    expect(await run('click', 'css=#go')).toMatchObject({ ok: false, paymentButton: 'Pay now' })
    expect(await run('download', 'css=#go')).toMatchObject({ ok: false, paymentButton: 'Pay now' })
    expect(await run('save_page', 'css=#other')).toMatchObject({ ok: true })
    expect(clicked).toBe(0)
  })

  test('a type step sets the field value; a select step lands the option', async () => {
    stage('<input id="q" type="text" aria-label="Query"><select id="pick" aria-label="Pick"><option value="a">a</option><option value="b">b</option></select>')
    const controller = frame()
    const input = document.getElementById('q') as HTMLInputElement
    input.value = ''
    await controller.handleCommand({
      type: 'builder-run-step',
      sessionId: 's1',
      step: 1,
      kind: 'type',
      locators: ['css=#q'],
      value: 'March 2026',
    })
    expect(input.value).toBe('March 2026')
    const select = document.getElementById('pick') as HTMLSelectElement
    await controller.handleCommand({
      type: 'builder-run-step',
      sessionId: 's1',
      step: 2,
      kind: 'select',
      locators: ['css=#pick'],
      value: 'b',
    })
    expect(select.value).toBe('b')
  })

  test('an extract step returns the element\'s text once, named', async () => {
    stage('<p id="total">Total: 42,00 €</p>')
    const controller = frame()
    const reply = await controller.handleCommand({
      type: 'builder-run-step',
      sessionId: 's1',
      step: 1,
      kind: 'extract',
      locators: ['css=#total'],
      extractName: 'total',
    })
    if (reply === null || reply.type !== 'builder-run-step-result') throw new Error('wrong reply')
    expect(reply.ok).toBe(true)
    expect(reply.extracted).toEqual([{ name: 'total', value: 'Total: 42,00 €' }])
  })

  test('a failed resolution reports not-found (the model is told nothing ran)', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const reply = await controller.handleCommand({
      type: 'builder-run-step',
      sessionId: 's1',
      step: 1,
      kind: 'click',
      locators: ['css=.missing'],
    })
    if (reply === null || reply.type !== 'builder-run-step-result') throw new Error('wrong reply')
    expect(reply.ok).toBe(false)
    expect(reply.error).toBe('not-found')
  })
})

describe('builder-data-sent-since (decision 2)', () => {
  test('windows the MAIN-world observer feed against the requested instant', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const at = new Date(Date.now() - 1000).toISOString()
    window.dispatchEvent(
      new MessageEvent('message', { data: { source: 'bwa-recorder-observe', kind: 'fetch', url: 'https://x.example/api', at } }),
    )
    const after = await controller.handleCommand({ type: 'builder-data-sent-since', sessionId: 's1', sinceIso: new Date(Date.now() - 2000).toISOString() })
    if (after === null || after.type !== 'builder-data-sent-since-result') throw new Error('wrong reply')
    expect(after.sent).toBe(true)
    const before = await controller.handleCommand({ type: 'builder-data-sent-since', sessionId: 's1', sinceIso: new Date().toISOString() })
    if (before === null || before.type !== 'builder-data-sent-since-result') throw new Error('wrong reply')
    expect(before.sent).toBe(false)
  })
})

describe('builder-opened-urls-since (following a new tab)', () => {
  test('answers the addresses the page opened in new tabs since the instant', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const at = new Date(Date.now() - 1000).toISOString()
    window.dispatchEvent(new MessageEvent('message', { data: { source: 'bwa-open-observe', url: 'https://invoice.stripe.example/i/1#abc', at } }))
    const after = await controller.handleCommand({ type: 'builder-opened-urls-since', sessionId: 's1', sinceIso: new Date(Date.now() - 2000).toISOString() })
    if (after === null || after.type !== 'builder-opened-urls-since-result') throw new Error('wrong reply')
    expect(after.urls).toEqual(['https://invoice.stripe.example/i/1#abc'])
    const before = await controller.handleCommand({ type: 'builder-opened-urls-since', sessionId: 's1', sinceIso: new Date().toISOString() })
    if (before === null || before.type !== 'builder-opened-urls-since-result') throw new Error('wrong reply')
    expect(before.urls).toEqual([])
  })
})

describe('the remaining probes', () => {
  test('field-rects answers the textual fields (password fields excluded)', async () => {
    stage('<input id="a" type="text" aria-label="A"><input id="b" type="password" aria-label="B">')
    const controller = frame()
    const reply = await controller.handleCommand({ type: 'builder-field-rects', sessionId: 's1' })
    if (reply === null || reply.type !== 'builder-field-rects-result') throw new Error('wrong reply')
    // jsdom has no layout: every box is 0×0, so the honest answer is empty —
    // the shape is what the masker needs (the rects never carry values).
    expect(Array.isArray(reply.rects)).toBe(true)
    expect(JSON.stringify(reply)).not.toContain('value')
  })

  test('page-status answers the URL and readiness', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const reply = await controller.handleCommand({ type: 'builder-page-status', sessionId: 's1' })
    if (reply === null || reply.type !== 'builder-page-status-result') throw new Error('wrong reply')
    expect(typeof reply.url).toBe('string')
    expect(typeof reply.ready).toBe('boolean')
  })

  test('clear-highlight + destroy leave the document overlay-free', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller) // the first command creates the overlay
    await controller.handleCommand({ type: 'builder-clear-highlight', sessionId: 's1' })
    expect(document.querySelectorAll('[data-bwa-overlay-host]')).toHaveLength(1)
    controller.destroy()
    expect(document.querySelectorAll('[data-bwa-overlay-host]')).toHaveLength(0)
  })
})

describe('outline follow-ups', () => {
  test('more answers a window around the id; region filters to the landmark', async () => {
    stage('<main><h1>Invoices</h1><a href="https://portal.example/a">One</a><a href="https://portal.example/b">Two</a></main>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    const more = await controller.handleCommand({ type: 'builder-outline-more', sessionId: 's1', near: 'e1' })
    if (more === null || more.type !== 'builder-outline-more-result') throw new Error('no more reply')
    expect(more.outline.entries.length).toBeGreaterThan(0)
    expect(more.masking).toBeUndefined() // the index is fresh: no rebuild
    const region = await controller.handleCommand({ type: 'builder-outline-region', sessionId: 's1', landmark: 'main' })
    if (region === null || region.type !== 'builder-outline-region-result') throw new Error('no region reply')
    expect(region.outline.entries.length).toBeGreaterThan(0)
  })

  test('a STALE index (every id dead after a navigation) rebuilds and carries the fresh masking', async () => {
    stage('<input type="text" value="First page value" aria-label="Box"><button>Go</button>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    // The page navigated: the body's content is replaced wholesale.
    document.body.innerHTML = '<input type="text" value="Second page value" aria-label="Box">'
    const more = await controller.handleCommand({ type: 'builder-outline-more', sessionId: 's1', near: 'e1' })
    if (more === null || more.type !== 'builder-outline-more-result') throw new Error('no more reply')
    expect(more.masking).toEqual([{ placeholderName: 'v1', type: 'text', value: 'Second page value' }])
  })

  test('follow-ups before any outline answer null (honest, not empty)', async () => {
    stage('<button>Go</button>')
    const controller = frame()
    const more = await controller.handleCommand({ type: 'builder-outline-more', sessionId: 's1', near: 'e1' })
    expect(more).toBeNull()
  })
})

/** Type-level pin: the frame answers every BuilderToContent member. */
type AllCommands = BuilderToContent['type']
const COMMAND_TYPES: AllCommands[] = [
  'builder-outline',
  'builder-outline-more',
  'builder-outline-region',
  'builder-highlight-proposal',
  'builder-highlight-locator',
  'builder-find-list',
  'builder-find-element',
  'builder-clear-highlight',
  'builder-pick-start',
  'builder-pick-stop',
  'builder-pick-resize',
  'builder-run-step',
  'builder-check-expect',
  'builder-data-sent-since',
  'builder-opened-urls-since',
  'builder-field-rects',
  'builder-page-status',
]
export const pinnedCommandTypes = COMMAND_TYPES

describe('pointing at a group (add-point-first-building 2.4)', () => {
  const list = (extra = '') =>
    `<ul>${[1, 2, 3].map((n) => `<li class="ad"><a id="a${n}" href="/ad/${n}">Ad ${n}</a></li>`).join('')}<li class="banner"><a id="ban" href="/b">Sponsored</a></li>${extra}</ul><button id="other">Other</button>`
  const click = async (id: string): Promise<void> => {
    ;(document.getElementById(id) as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  const last = (): Record<string, unknown> => reports.at(-1) as Record<string, unknown>
  const count = (): number | undefined => (last().group as { count: number } | null)?.count

  async function start(): Promise<BuilderFrameController> {
    stage(list())
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    return controller
  }

  test('a click reports the picked element with its group and pick mode stays on', async () => {
    const controller = await start()
    let pageHits = 0
    document.getElementById('a2')?.addEventListener('click', () => (pageHits += 1))
    await click('a1')
    expect(last().type).toBe('builder-picked')
    expect(count()).toBe(4) // the banner looks like an ad
    await click('a2')
    expect(pageHits).toBe(0)
    expect(reports).toHaveLength(2) // "Only this one": the other element is picked instead
    expect(last().type).toBe('builder-picked')
    await controller.handleCommand({ type: 'builder-pick-stop', sessionId: 's1' })
  })

  test('"All N similar": an element outside the group is added, one inside is taken out, the first one does nothing', async () => {
    const controller = await start()
    await click('a1')
    await controller.handleCommand({ type: 'builder-pick-mode', sessionId: 's1', mode: 'all' })
    await click('ban') // inside the shown group of 4: taken out
    expect(last()).toMatchObject({ type: 'builder-group', change: 'removed' })
    expect(count()).toBe(3)
    expect(JSON.stringify(last().group)).toContain('Ad 3')
    await click('a1')
    expect(last()).toMatchObject({ change: 'unchanged' })
    await click('ban') // outside the group now: added back
    expect(last()).toMatchObject({ change: 'added' })
    expect(count()).toBe(4)
  })

  test('pointing again with the same group: a click takes the payment button out of it', async () => {
    stage('<ul><li><button id="a">Show</button></li><li><button id="p" class="pay">Pay now</button></li><li><button>Print</button></li><li><button>Save</button></li></ul>')
    for (const button of document.querySelectorAll('li > button:not(.pay)')) button.classList.add('plain')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    await click('a')
    expect((last().group as { paymentButtons: string[] }).paymentButtons).toEqual(['Pay now'])
    await controller.handleCommand({ type: 'builder-pick-mode', sessionId: 's1', mode: 'all' })
    await controller.handleCommand({ type: 'builder-pick-stop', sessionId: 's1' })
    const reply = (await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1', resume: true })) as { resumed?: { group: { count: number } } }
    expect(reply.resumed?.group.count).toBe(4)
    await click('p')
    expect(last()).toMatchObject({ type: 'builder-group', change: 'removed', group: { count: 3, paymentButtons: [] } })
  })

  test('a click that fits no rule is undone and said so; the group stays', async () => {
    stage('<div><p><a id="a" href="/a">A</a></p><p><a id="b" href="/b">B</a></p></div><footer><span><b><a id="z" href="/z">Z</a></b></span></footer>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    await click('a')
    expect(count()).toBe(2)
    await controller.handleCommand({ type: 'builder-pick-mode', sessionId: 's1', mode: 'all' })
    await click('z')
    expect(last()).toMatchObject({ type: 'builder-group', change: 'no-rule' })
    expect(count()).toBe(2)
  })

  test('with no group yet the next click is the second example, and when they cannot be told apart it says so', async () => {
    stage('<div><section><a id="a" href="/a">A</a></section></div><footer><span><b><a id="z" href="/z">Z</a></b></span></footer>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    await click('a')
    expect(last()).toMatchObject({ type: 'builder-picked', group: null })
    await controller.handleCommand({ type: 'builder-pick-mode', sessionId: 's1', mode: 'all' })
    await click('z')
    expect(last()).toMatchObject({ type: 'builder-group', change: 'no-rule', group: null })
  })

  test('no event reaches the page in either choice, and Esc and "Stop pointing" end pointing at once', async () => {
    const controller = await start()
    const heard: string[] = []
    for (const type of ['pointerdown', 'mousedown', 'click', 'keydown']) window.addEventListener(type, (event) => heard.push(event.type))
    const button = document.getElementById('other') as Element
    for (const mode of ['only', 'all'] as const) {
      await controller.handleCommand({ type: 'builder-pick-mode', sessionId: 's1', mode })
      for (const type of ['pointerdown', 'mousedown', 'click']) button.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
    }
    expect(heard).toEqual([])
    // Esc ends it: the next click reaches the page.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    let pageHits = 0
    button.addEventListener('click', () => (pageHits += 1))
    await click('other')
    expect(pageHits).toBe(1)
    // "Stop pointing" ends it the same way.
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    await controller.handleCommand({ type: 'builder-pick-stop', sessionId: 's1' })
    await click('other')
    expect(pageHits).toBe(2)
  })
})

describe('captions of the picked element (add-point-first-building 5)', () => {
  test('answers the caption of a picked value, the others with their values, and the outline entry of a caption', async () => {
    stage('<dl><dt>Töö tüüp</dt><dd id="a">täistööaeg</dd><dt>Töö aeg</dt><dd id="b">Päevane vahetus</dd></dl>')
    const controller = frame()
    await buildOutlineInFrame(controller)
    await controller.handleCommand({ type: 'builder-pick-start', sessionId: 's1' })
    ;(document.getElementById('b') as Element).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const entry = (reports.at(-1) as { entry: { id: string } }).entry
    const reply = await controller.handleCommand({ type: 'builder-captions', sessionId: 's1', id: entry.id })
    if (reply === null || reply.type !== 'builder-captions-result') throw new Error('wrong reply')
    expect(reply.own).toEqual({ caption: 'Töö aeg', value: 'Päevane vahetus' })
    expect(reply.others).toContainEqual({ caption: 'Töö tüüp', value: 'täistööaeg' })
    const named = await controller.handleCommand({ type: 'builder-caption-entry', sessionId: 's1', caption: 'Töö tüüp' })
    if (named === null || named.type !== 'builder-caption-entry-result') throw new Error('wrong reply')
    expect(named.entry).toMatchObject({ role: 'caption', name: 'Töö tüüp' })
    expect(JSON.stringify(named.entry)).not.toContain('täistööaeg')
  })
})

describe('builder-mark-seen', () => {
  const page = '<ul><li><a href="/1">One</a></li><li><a href="/2">Two</a></li></ul><div role="dialog" id="panel" hidden><button>Apply</button></div>'
  const outline = async (controller: BuilderFrameController, marks: boolean) => {
    const reply = await controller.handleCommand({ type: 'builder-outline', sessionId: 's1', ...(marks ? { marks: true } : {}) })
    if (reply === null || reply.type !== 'builder-outline-result') throw new Error('no outline reply')
    return reply
  }

  test('the next marked outline lists what appeared first; an unmarked one is as before', async () => {
    stage(page)
    const controller = frame()
    expect((await outline(controller, true)).appeared).toBeUndefined()
    expect(await controller.handleCommand({ type: 'builder-mark-seen', sessionId: 's1' })).toEqual({ type: 'builder-mark-seen-result', ok: true })
    document.getElementById('panel')?.removeAttribute('hidden')
    const marked = await outline(controller, true)
    expect(marked.appeared).toEqual({ entries: 2, dialog: true })
    expect(marked.outline.entries[1]?.name).toBe('Apply')
    const plain = await outline(controller, false)
    expect(plain.appeared).toBeUndefined()
    expect(plain.outline.entries[0]?.name).toBe('One')
  })

  test('closing the panel again does not make the other ids stale', async () => {
    stage(page)
    const controller = frame()
    await controller.handleCommand({ type: 'builder-mark-seen', sessionId: 's1' })
    document.getElementById('panel')?.removeAttribute('hidden')
    const marked = await outline(controller, true)
    const one = marked.outline.entries.find((entry) => entry.name === 'One')
    document.getElementById('panel')?.remove()
    const more = await controller.handleCommand({ type: 'builder-outline-more', sessionId: 's1', near: one?.id ?? '' })
    if (more === null || more.type !== 'builder-outline-more-result') throw new Error('wrong reply')
    expect(more.masking).toBeUndefined()
    expect(more.outline.entries.find((entry) => entry.id === one?.id)?.name).toBe('One')
  })
})

describe('builder-item-link', () => {
  const link = async (locator: string) => frame().handleCommand({ type: 'builder-item-link', sessionId: 's1', locator })
  const found = (href: string) => ({ type: 'builder-item-link-result', ok: true, href })
  const none = { type: 'builder-item-link-result', ok: false }

  test('answers the link around the element, else the only link inside it, also for one item of a list', async () => {
    stage('<ul><li class="job"><a href="https://jobs.example/1"><span class="t">One</span></a></li><li class="job"><div><a href="https://jobs.example/2">Two</a></div></li></ul>')
    expect(await link('css=span.t')).toEqual(found('https://jobs.example/1'))
    expect(await link('nth=2|css=li.job')).toEqual(found('https://jobs.example/2'))
  })

  test('answers nothing for two links inside, no web address, or nothing found', async () => {
    stage('<div id="two"><a href="https://x.example/a">A</a><a href="https://x.example/b">B</a></div><a id="script" href="javascript:void(0)">Run</a><p>Text</p>')
    expect(await link('css=#two')).toEqual(none)
    expect(await link('css=#script')).toEqual(none)
    expect(await link('css=p')).toEqual(none)
    expect(await link('css=#gone')).toEqual(none)
  })
})

describe('the proposal of an item in a list: its address', () => {
  const rows = (hrefs: string[]) => `<ul>${hrefs.map((href, i) => `<li class="job"><h3>Job ${i + 1}</h3><a href="${href}">Open</a></li>`).join('')}</ul>`
  const propose = async (html: string) => {
    stage(html)
    const controller = frame()
    await buildOutlineInFrame(controller)
    const open = controller.currentOutline()?.entries.find((entry) => entry.role === 'link')
    if (open === undefined) throw new Error('no link entry')
    const reply = await controller.handleCommand({ type: 'builder-highlight-proposal', sessionId: 's1', id: open.id, step: 1, kind: 'click' })
    if (reply === null || reply.type !== 'builder-highlight-proposal-result') throw new Error('wrong reply')
    return reply
  }

  test('says linked when every item has an address of its own', async () => {
    const reply = await propose(rows(['https://jobs.example/1', 'https://jobs.example/2#top', 'https://jobs.example/3']))
    expect(reply.href).toBe('https://jobs.example/1')
    expect(reply.similar).toMatchObject({ count: 3, linked: true })
  })

  test('not when two addresses differ only after #, or one is the open page', async () => {
    const same = await propose(rows(['https://jobs.example/1#a', 'https://jobs.example/1#b', 'https://jobs.example/3']))
    expect(same.similar?.count).toBe(3)
    expect(same.similar?.linked).toBeUndefined()
    for (const controller of live.splice(0)) controller.destroy()
    const here = await propose(rows(['https://jobs.example/1', `${window.location.href.split('#')[0]}#job`, 'https://jobs.example/3']))
    expect(here.similar?.linked).toBeUndefined()
  })
})

describe('builder-fields', () => {
  test('answers the short fields, and which words the long ones hold', async () => {
    stage(`<dl><dt>Job type</dt><dd>Full-time</dd><dt>Skills</dt><dd>${'AWSAzureReact'.repeat(6)}</dd></dl>`)
    expect(await frame().handleCommand({ type: 'builder-fields', sessionId: 's1', words: ['azure', 'Java'] })).toEqual({
      type: 'builder-fields-result',
      fields: [{ caption: 'Job type', value: 'Full-time' }],
      long: [{ caption: 'Skills', words: ['azure'] }],
    })
  })
})
