// @vitest-environment jsdom
import { beforeEach, describe, expect, test } from 'vitest'
import { clickUntilAlive } from './deadClick'
import { PAGE_ACTIVE_EVENT } from './openInTab'

/** Clicks #b; `react(n)` is the page's reaction to the n-th click. */
async function run(react: (click: number, event: Event) => void, html = '<button id="b">View invoice</button>'): Promise<number> {
  document.body.innerHTML = html
  const button = document.querySelector('#b') as HTMLElement
  let count = 0
  button.addEventListener('click', (event) => react((count += 1), event))
  return clickUntilAlive(
    { doc: document, find: () => document.querySelector('#b'), click: (element) => (element as HTMLElement).click(), delay: () => new Promise((resolve) => setTimeout(resolve, 0)) },
    button,
  )
}

describe('clickUntilAlive', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  test('repeats a click the page ignored until the page reacts', async () => {
    expect(await run((click) => click === 3 && document.body.append('opening…'))).toBe(3)
  })

  test('any sign of life means one click: a request, a page change, a handled event', async () => {
    expect(await run(() => document.dispatchEvent(new Event(PAGE_ACTIVE_EVENT)))).toBe(1)
    expect(await run(() => document.body.setAttribute('data-busy', ''))).toBe(1)
    expect(await run((_click, event) => event.preventDefault())).toBe(1)
  })

  test('links and fields are clicked once, whatever happens', async () => {
    expect(await run(() => {}, '<a id="b" href="#x">Invoice</a>')).toBe(1)
    expect(await run(() => {}, '<input id="b" type="checkbox">')).toBe(1)
  })

  test('gives up on a button that never reacts', async () => {
    expect(await run(() => {})).toBe(11)
  })
})
