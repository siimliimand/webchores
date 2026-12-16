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
  'builder-clear-highlight',
  'builder-pick-start',
  'builder-pick-stop',
  'builder-run-step',
  'builder-check-expect',
  'builder-data-sent-since',
  'builder-opened-urls-since',
  'builder-field-rects',
  'builder-page-status',
]
export const pinnedCommandTypes = COMMAND_TYPES
