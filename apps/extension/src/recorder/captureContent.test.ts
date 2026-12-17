// @vitest-environment jsdom
/**
 * Capture controller tests (task 2.2): click capture on composed paths
 * (including shadow-DOM targets), typing finalized with the value at the
 * finalizer (Enter / blur / change), select and check events, the password
 * path (sensitive, NO value), the dataSent flag from a fake observer feed,
 * sign-in suspension, and stop(). Drives the controller with real DOM
 * events through an injectable 5 ms observation window.
 *
 * Documents are created in the test realm via `document.implementation`
 * (the inpageCore.test.ts pattern): the controller's `instanceof` checks
 * bind to the environment realm, and jsdom-created documents have no view,
 * so `urlOf`/`titleOf` are injected.
 */

import { describe, expect, test } from 'vitest'
import { createCaptureController, type CaptureControllerOptions } from './captureContent'
import type { CapturedAction } from './captureTypes'

const URL = 'https://portal.example/statements'
const TITLE = 'Fixture Portal'

function makeDom(html: string): { doc: Document } {
  const doc = document.implementation.createHTMLDocument(TITLE)
  doc.body.innerHTML = html
  return { doc }
}

async function flush(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** A controller with a 5 ms observation window and a recording send seam. */
function makeController(doc: Document, overrides: Partial<CaptureControllerOptions> = {}): { sent: CapturedAction[]; controller: ReturnType<typeof createCaptureController> } {
  const sent: CapturedAction[] = []
  const controller = createCaptureController({
    doc,
    send: (action) => sent.push(action),
    observationWindowMs: 5,
    urlOf: () => URL,
    titleOf: () => TITLE,
    ...overrides,
  })
  return { sent, controller }
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: true }))
}

function emit(el: Element, type: string, init: EventInit & { key?: string } = { bubbles: true }): void {
  el.dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, composed: true, key: init.key }) : new Event(type, init))
}

function pressEnter(el: Element): void {
  emit(el, 'keydown', { bubbles: true, key: 'Enter' })
}

function inputEl(doc: Document, id: string): HTMLInputElement {
  const el = doc.getElementById(id)
  if (!(el instanceof HTMLInputElement)) throw new Error('fixture broken')
  return el
}

/* ------------------------------------------------------------------ */
/* Clicks                                                              */
/* ------------------------------------------------------------------ */

describe('click capture', () => {
  test('a button click produces one click action with locators, a11y, url and title', async () => {
    const { doc } = makeDom('<button id="search">Search</button>')
    const { sent, controller } = makeController(doc)
    controller.start()
    click(doc.getElementById('search') ?? doc.body)
    await flush()
    expect(sent).toHaveLength(1)
    const action = sent[0] ?? ({} as CapturedAction)
    expect(action.kind).toBe('click')
    expect(action.url).toBe(URL)
    expect(action.title).toBe(TITLE)
    expect(action.mainFrame).toBe(true)
    expect(action.locators.length).toBeGreaterThan(0)
    expect(action.a11y?.role).toBe('button')
    expect(action.a11y?.name).toBe('Search')
    expect(action.sensitive).toBe(false)
    expect(action.value).toBeUndefined() // plain clicks carry no value
    expect(action.dataSent).toBe(false)
  })

  test('a click tells whether it pressed a clear payment button', async () => {
    const { doc } = makeDom('<button id="pay"><span id="in">Pay now</span></button><button id="hist">Payment history</button><a id="link" href="https://shop.example/buy">Buy now</a><a id="code" href="#">Buy now</a>')
    const { sent, controller } = makeController(doc)
    doc.addEventListener('click', (event) => event.preventDefault())
    controller.start()
    for (const id of ['in', 'hist', 'link', 'code']) click(doc.getElementById(id) ?? doc.body)
    await flush()
    expect(sent.map((action) => action.paymentButton)).toEqual([true, false, false, true])
  })

  test('clicks on text fields and selects are NOT click actions (their change records the step)', async () => {
    const { doc } = makeDom('<input id="q"/><select id="s"></select>')
    const { sent, controller } = makeController(doc)
    controller.start()
    for (const id of ['q', 's']) click(doc.getElementById(id) ?? doc.body)
    await flush()
    expect(sent).toHaveLength(0)
  })

  test('a checkbox click is recorded by the change event it causes, never as a click step', async () => {
    const { doc } = makeDom('<input id="c" type="checkbox"/>')
    const { sent, controller } = makeController(doc)
    controller.start()
    // jsdom (like a real browser) runs the checkbox's activation behaviour:
    // the click toggles it and fires change — exactly one check action.
    click(doc.getElementById('c') ?? doc.body)
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.kind).toBe('check')
    expect(sent[0]?.value).toBe('true')
  })

  test('a label click captures its control, deduplicated against the synthesized control click', async () => {
    const { doc } = makeDom('<label for="user">Username</label><input id="user"/>')
    const { sent, controller } = makeController(doc)
    controller.start()
    click(doc.querySelector('label') ?? doc.body)
    click(doc.getElementById('user') ?? doc.body) // what the browser synthesizes right after
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.locators.some((candidate) => candidate.locator === 'label=Username')).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Typing                                                              */
/* ------------------------------------------------------------------ */

describe('typing capture', () => {
  function typeInto(input: HTMLInputElement, text: string): void {
    input.value = text
    emit(input, 'input')
  }

  test('Enter finalizes with the value AT Enter; later typing waits for the next finalizer', async () => {
    const { doc } = makeDom('<input id="q"/>')
    const { sent, controller } = makeController(doc)
    controller.start()
    const input = inputEl(doc, 'q')
    typeInto(input, 'statements 202')
    pressEnter(input)
    typeInto(input, 'statements 2026') // dirty again after Enter, no finalizer yet
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.kind).toBe('type')
    expect(sent[0]?.value).toBe('statements 202')
    emit(input, 'focusout')
    await flush()
    expect(sent).toHaveLength(2)
    expect(sent[1]?.value).toBe('statements 2026')
  })

  test('blur (focusout) finalizes; the later change event does not duplicate', async () => {
    const { doc } = makeDom('<input id="q"/>')
    const { sent, controller } = makeController(doc)
    controller.start()
    const input = inputEl(doc, 'q')
    typeInto(input, 'ada@example.com')
    emit(input, 'focusout')
    emit(input, 'change')
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.value).toBe('ada@example.com')
  })

  test('an empty final value (typed then cleared) records nothing', async () => {
    const { doc } = makeDom('<input id="q"/>')
    const { sent, controller } = makeController(doc)
    controller.start()
    const input = inputEl(doc, 'q')
    typeInto(input, 'tmp')
    input.value = ''
    emit(input, 'input')
    emit(input, 'focusout')
    await flush()
    expect(sent).toHaveLength(0)
  })

  test('a textarea types the same way', async () => {
    const { doc } = makeDom('<textarea id="note"></textarea>')
    const { sent, controller } = makeController(doc)
    controller.start()
    const area = doc.getElementById('note')
    if (!(area instanceof HTMLTextAreaElement)) throw new Error('fixture broken')
    area.value = 'monthly summary'
    emit(area, 'input')
    emit(area, 'focusout')
    await flush()
    expect(sent[0]?.kind).toBe('type')
    expect(sent[0]?.value).toBe('monthly summary')
    expect(sent[0]?.a11y?.role).toBe('textbox')
  })
})

/* ------------------------------------------------------------------ */
/* Select and check                                                    */
/* ------------------------------------------------------------------ */

describe('select and check capture', () => {
  test('a select change records kind select with the value', async () => {
    const { doc } = makeDom('<select id="month"><option value="2026-02">February 2026</option><option value="2026-03">March 2026</option></select>')
    const { sent, controller } = makeController(doc)
    controller.start()
    const select = doc.getElementById('month')
    if (!(select instanceof HTMLSelectElement)) throw new Error('fixture broken')
    select.value = '2026-03'
    emit(select, 'change')
    await flush()
    expect(sent[0]?.kind).toBe('select')
    expect(sent[0]?.value).toBe('2026-03')
    expect(sent[0]?.sensitive).toBe(false)
  })

  test('a checkbox change records kind check with true/false', async () => {
    const { doc } = makeDom('<input id="c" type="checkbox"/>')
    const { sent, controller } = makeController(doc)
    controller.start()
    const checkbox = inputEl(doc, 'c')
    checkbox.checked = true
    emit(checkbox, 'change')
    checkbox.checked = false
    emit(checkbox, 'change')
    await flush()
    expect(sent.map((action) => [action.kind, action.value])).toEqual([['check', 'true'], ['check', 'false']])
  })
})

/* ------------------------------------------------------------------ */
/* Shadow DOM (composed paths)                                         */
/* ------------------------------------------------------------------ */

describe('shadow-DOM capture via composedPath', () => {
  test('a click inside an open shadow root captures the real shadow target — no attachShadow patch involved', async () => {
    const { doc } = makeDom('<div id="host"></div>')
    const host = doc.getElementById('host')
    if (host === null) throw new Error('fixture broken')
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button>Shadow button</button>'
    const { sent, controller } = makeController(doc)
    controller.start()
    const shadowButton = shadow.querySelector('button')
    if (shadowButton === null) throw new Error('fixture broken')
    click(shadowButton)
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.a11y?.name).toBe('Shadow button')
    expect(sent[0]?.locators.some((candidate) => candidate.locator === 'role=button[name=Shadow button]')).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Sensitive fields (task 2.7)                                         */
/* ------------------------------------------------------------------ */

describe('password fields', () => {
  test('typing a password marks the action sensitive and the RAW value never leaves the page', async () => {
    const { doc } = makeDom('<input id="pw" type="password"/>')
    // A page with a password field WOULD suspend via the real probe; this
    // test isolates the sensitive-value path (suspension has its own tests).
    const { sent, controller } = makeController(doc, { isSignInPage: () => false })
    controller.start()
    const input = inputEl(doc, 'pw')
    input.value = 'hunter2-secret'
    emit(input, 'input')
    emit(input, 'focusout')
    await flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.sensitive).toBe(true)
    expect(sent[0]?.value).toBeUndefined()
    // The secret appears NOWHERE in the outgoing action.
    expect(JSON.stringify(sent)).not.toContain('hunter2-secret')
  })

  test('autocomplete="current-password" marks sensitivity even on a text input', async () => {
    const { doc } = makeDom('<input id="pw" autocomplete="current-password"/>')
    // The fixture IS a sign-in page under the real probe (password
    // autocomplete hint); isolate the sensitivity path from suspension.
    const { sent, controller } = makeController(doc, { isSignInPage: () => false })
    controller.start()
    const input = inputEl(doc, 'pw')
    input.value = 'topsecret-value'
    emit(input, 'input')
    emit(input, 'focusout')
    await flush()
    expect(sent[0]?.sensitive).toBe(true)
    expect(JSON.stringify(sent)).not.toContain('topsecret-value')
  })
})

/* ------------------------------------------------------------------ */
/* dataSent (task 2.5)                                                 */
/* ------------------------------------------------------------------ */

describe('dataSent flag from the observer feed', () => {
  function buttonDom(): { doc: Document; button: Element } {
    const { doc } = makeDom('<button>Search</button>')
    const button = doc.querySelector('button')
    if (button === null) throw new Error('fixture broken')
    return { doc, button }
  }

  test('an observer event within the observation window sets dataSent=true', async () => {
    const { doc, button } = buttonDom()
    const { sent, controller } = makeController(doc)
    controller.start()
    click(button)
    controller.noteObserverEvent({ kind: 'fetch', url: '/api/search', at: new Date().toISOString() })
    await flush()
    expect(sent[0]?.dataSent).toBe(true)
  })

  test('without observer traffic the flag stays false', async () => {
    const { doc, button } = buttonDom()
    const { sent, controller } = makeController(doc)
    controller.start()
    click(button)
    await flush()
    expect(sent[0]?.dataSent).toBe(false)
  })

  test('an observer event long before the action does not count', async () => {
    const { doc, button } = buttonDom()
    const { sent, controller } = makeController(doc)
    controller.start()
    controller.noteObserverEvent({ kind: 'xhr', at: new Date(Date.now() - 60_000).toISOString() })
    click(button)
    await flush()
    expect(sent[0]?.dataSent).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* Sign-in suspension (task 2.10)                                      */
/* ------------------------------------------------------------------ */

describe('sign-in suspension', () => {
  test('a sign-in page suspends capture once, reports it, and stores nothing', async () => {
    const { doc } = makeDom('<input type="text" autocomplete="username"/>')
    const suspendedUrls: string[] = []
    const { sent, controller } = makeController(doc, {
      isSignInPage: () => true,
      onSuspend: (info) => suspendedUrls.push(info.url),
    })
    controller.start()
    expect(suspendedUrls).toEqual([URL])
    expect(controller.isSuspended()).toBe(true)
    click(doc.querySelector('input') ?? doc.body)
    await flush()
    expect(sent).toHaveLength(0)
    expect(suspendedUrls).toHaveLength(1) // reported once, not per dropped action
  })

  test('leaving the sign-in flow resumes and reports, then actions flow again', async () => {
    const { doc } = makeDom('<button>Search</button>')
    const button = doc.querySelector('button')
    if (button === null) throw new Error('fixture broken')
    let signIn = true
    const events: string[] = []
    const { sent, controller } = makeController(doc, {
      isSignInPage: () => signIn,
      onSuspend: () => events.push('suspended'),
      onResume: (info) => events.push(`resumed:${info.url}`),
    })
    controller.start()
    expect(events).toEqual(['suspended'])
    click(button)
    await flush()
    expect(sent).toHaveLength(0) // still suspended

    signIn = false
    click(button)
    await flush()
    expect(events).toEqual(['suspended', `resumed:${URL}`])
    expect(sent).toHaveLength(1) // the resuming action is captured
    expect(controller.isSuspended()).toBe(false)
  })

  test('an SPA capture that lands on a fresh non-sign-in page in the SAME frame resumes (and suspends again on the next sign-in page)', async () => {
    const { doc } = makeDom('<button>Search</button>')
    const button = doc.querySelector('button')
    if (button === null) throw new Error('fixture broken')
    let signIn = true
    const events: string[] = []
    const { sent, controller } = makeController(doc, {
      isSignInPage: () => signIn,
      onSuspend: () => events.push('suspended'),
      onResume: () => events.push('resumed'),
    })
    controller.start()
    signIn = false
    click(button)
    await flush()
    expect(events).toEqual(['suspended', 'resumed'])
    signIn = true
    click(button)
    await flush()
    expect(events).toEqual(['suspended', 'resumed', 'suspended'])
    expect(sent).toHaveLength(1) // only the resumed-page action survived
  })
})

/* ------------------------------------------------------------------ */
/* stop()                                                              */
/* ------------------------------------------------------------------ */

describe('stop', () => {
  test('removes listeners and flushes the action held in its observation window', async () => {
    const { doc } = makeDom('<button>Search</button>')
    const button = doc.querySelector('button')
    if (button === null) throw new Error('fixture broken')
    const { sent, controller } = makeController(doc)
    controller.start()
    click(button)
    controller.noteObserverEvent({ kind: 'fetch', at: new Date().toISOString() })
    controller.stop()
    // Flushed despite the 5 ms window not having elapsed.
    expect(sent).toHaveLength(1)
    expect(sent[0]?.dataSent).toBe(true)
    // Listeners removed: nothing further is captured.
    click(button)
    controller.stop()
    await flush()
    expect(sent).toHaveLength(1)
  })

  test('is idempotent', async () => {
    const { doc } = makeDom('<button>Search</button>')
    const button = doc.querySelector('button')
    if (button === null) throw new Error('fixture broken')
    const { sent, controller } = makeController(doc)
    controller.start()
    controller.stop()
    expect(() => controller.stop()).not.toThrow()
    click(button)
    await flush()
    expect(sent).toHaveLength(0)
  })
})
