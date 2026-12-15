// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { installOpenInTab, OPEN_IN_TAB_EVENT, OPEN_IN_TAB_WINDOW_MS } from './openInTab'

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
