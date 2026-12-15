// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { installOpenInTab, PAGE_ACTIVE_EVENT, OPEN_IN_TAB_EVENT, OPEN_IN_TAB_WINDOW_MS } from './openInTab'

interface OpenedWindow {
  location: { href: string } | string
}

function setup() {
  const doc = document.implementation.createHTMLDocument('page')
  const opened: unknown[][] = []
  const went: string[] = []
  const clicked: Array<string | null> = []
  let now = 0
  const win = { open: (...args: unknown[]): unknown => (opened.push(args), 'real window') }
  const anchorPrototype = {
    click(this: HTMLAnchorElement): void {
      clicked.push(this.getAttribute('target'))
    },
  }
  installOpenInTab({ win, doc, anchorPrototype, navigate: (url) => went.push(url), now: () => now })
  return { doc, win, anchorPrototype, opened, went, clicked, arm: () => doc.dispatchEvent(new Event(OPEN_IN_TAB_EVENT)), at: (ms: number) => (now = ms) }
}

describe('installOpenInTab', () => {
  test('leaves the page alone unless a run just clicked', () => {
    const s = setup()
    s.at(1)
    expect(s.win.open('https://pay.example/i', '_blank')).toBe('real window')
    s.arm()
    s.at(OPEN_IN_TAB_WINDOW_MS + 2)
    expect(s.win.open('https://pay.example/i', '_blank')).toBe('real window')
    expect(s.went).toEqual([])
  })

  test('an armed window.open moves this tab, a blank-first one when its address is set', () => {
    const s = setup()
    s.arm()
    s.win.open('https://pay.example/1', '_blank')
    const viaHref = s.win.open('', '_blank') as OpenedWindow
    ;(viaHref.location as { href: string }).href = 'https://pay.example/2'
    const viaLocation = s.win.open() as OpenedWindow
    viaLocation.location = 'https://pay.example/3'
    expect(s.went).toEqual(['https://pay.example/1', 'https://pay.example/2', 'https://pay.example/3'])
    expect(s.opened).toEqual([])
  })

  test('same-tab targets and non-web addresses stay the page’s own', () => {
    const s = setup()
    s.arm()
    s.win.open('https://pay.example/1', '_self')
    s.win.open('blob:https://pay.example/x', '_blank')
    expect(s.opened).toHaveLength(2)
    expect(s.went).toEqual([])
  })

  test('a script-clicked new-tab link opens here; a download link keeps its target', () => {
    const s = setup()
    s.arm()
    const link = s.doc.createElement('a')
    link.setAttribute('href', 'https://pay.example/1')
    link.setAttribute('target', '_blank')
    s.anchorPrototype.click.call(link)
    expect(link.getAttribute('target')).toBe('_blank')
    link.setAttribute('download', '')
    s.anchorPrototype.click.call(link)
    expect(s.clicked).toEqual(['_self', '_blank'])
  })
})

describe('forms and activity', () => {
  test('a form sent to a new tab stays here, only while armed; its target comes back', async () => {
    const doc = document.implementation.createHTMLDocument('page')
    const targets: Array<string | null> = []
    const formPrototype = { submit(this: HTMLFormElement): void { targets.push(this.getAttribute('target')) } }
    installOpenInTab({ win: { open: () => null }, doc, anchorPrototype: { click() {} }, formPrototype, navigate: () => {}, now: () => 1 })
    const form = doc.createElement('form')
    form.setAttribute('target', '_blank')
    formPrototype.submit.call(form)
    doc.dispatchEvent(new Event(OPEN_IN_TAB_EVENT))
    formPrototype.submit.call(form)
    expect(targets).toEqual(['_blank', '_self'])
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(form.getAttribute('target')).toBe('_blank')
  })

  test('requests signal activity after a run click; before one the page keeps its own fetch', () => {
    const doc = document.implementation.createHTMLDocument('page')
    const own = async (): Promise<unknown> => 'ok'
    const win: { open(): unknown; fetch(input?: unknown): Promise<unknown> } = { open: () => null, fetch: own }
    let signals = 0
    doc.addEventListener(PAGE_ACTIVE_EVENT, () => (signals += 1))
    installOpenInTab({ win, doc, anchorPrototype: { click() {} }, navigate: () => {}, now: () => 1 })
    expect(win.fetch).toBe(own)
    doc.dispatchEvent(new Event(OPEN_IN_TAB_EVENT))
    void win.fetch('/link')
    expect(signals).toBe(1)
  })
})
