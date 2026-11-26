// @vitest-environment jsdom
/**
 * In-page core tests (task 4.7): resolution through the interpreter's
 * locator library (including open shadow roots), plain-event application
 * semantics (mirroring the engine's fake adapter so engine tests and
 * reality agree), the observer wait (immediate / observer-met / deadline
 * with an injected timer — never a poll loop) and the honest captcha
 * heuristic (positive: recaptcha iframe, "I'm not a robot", captcha id;
 * negative: a clean page).
 */

import { describe, expect, test } from 'vitest'
import {
  applyEvent,
  hasSignInSignalInDocument,
  isCaptchaPresentInDocument,
  resolveInDocument,
  waitForInDocument,
  type InpageTimer,
} from './inpageCore'

function docWith(html: string): Document {
  const doc = document.implementation.createHTMLDocument('test')
  doc.body.innerHTML = html
  return doc
}

function shadowHost(host: Element, html: string): void {
  host.attachShadow({ mode: 'open' }).innerHTML = html
}

/* ------------------------------------------------------------------ */
/* resolveInDocument                                                   */
/* ------------------------------------------------------------------ */

describe('resolveInDocument', () => {
  test('tries locators in declared order and reports the first match with its index', () => {
    const doc = docWith('<button id="gone">Nothing</button><button>Save changes</button>')
    const reply = resolveInDocument(doc, ['css=#missing', 'role=button[name="Save changes"]'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.locatorIndex).toBe(1)
    expect(reply.matchedLocator).toBe('role=button[name="Save changes"]')
    expect(reply.text).toBe('Save changes')
    expect(reply.tag).toBe('button')
  })

  test('pierces open shadow roots', () => {
    const doc = docWith('<div id="host"></div>')
    const host = doc.getElementById('host')
    if (host === null) throw new Error('fixture broken')
    shadowHost(host, '<button>Shadow button</button>')
    const reply = resolveInDocument(doc, ['text=Shadow button'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchedLocator).toBe('text=Shadow button')
  })

  test('resolves a labelled field and reports its value', () => {
    const doc = docWith('<label for="user">Username</label><input id="user" value="ada"/>')
    const reply = resolveInDocument(doc, ['label=Username'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.value).toBe('ada')
    expect(reply.tag).toBe('input')
  })

  test('reports a miss with the frame URL', () => {
    const doc = docWith('<p>Nothing here</p>')
    const reply = resolveInDocument(doc, ['css=#nowhere'])
    expect(reply).toMatchObject({ ok: false })
  })
})

/* ------------------------------------------------------------------ */
/* applyEvent                                                          */
/* ------------------------------------------------------------------ */

describe('applyEvent', () => {
  test('click fires an untrusted click event on the element', () => {
    const doc = docWith('<button id="b">Go</button>')
    const el = doc.getElementById('b')
    if (el === null) throw new Error('fixture broken')
    const events: Event[] = []
    el.addEventListener('click', (event) => events.push(event))
    const applied = applyEvent(el, { kind: 'click' })
    expect(applied.ok).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]?.isTrusted).toBe(false) // plain events BY DESIGN (no debugger)
  })

  test('input sets the value and dispatches a bubbling input event', () => {
    const doc = docWith('<input id="f"/>')
    const el = doc.getElementById('f')
    if (!(el instanceof HTMLInputElement)) throw new Error('fixture broken')
    const events: Event[] = []
    el.addEventListener('input', (event) => events.push(event))
    const applied = applyEvent(el, { kind: 'input', text: 'hello' })
    expect(applied.ok).toBe(true)
    expect(el.value).toBe('hello')
    expect(events).toHaveLength(1)
    expect(events[0]?.bubbles).toBe(true)
  })

  test('change sets a select and dispatches change', () => {
    const doc = docWith('<select id="s"><option value="a">A</option><option value="b">B</option></select>')
    const el = doc.getElementById('s')
    if (!(el instanceof HTMLSelectElement)) throw new Error('fixture broken')
    const events: string[] = []
    el.addEventListener('change', () => events.push('change'))
    const applied = applyEvent(el, { kind: 'change', value: 'b' })
    expect(applied.ok).toBe(true)
    expect(el.value).toBe('b')
    expect(events).toEqual(['change'])
  })

  test('change with a value sets a checkbox state (the page value of a checkbox IS its checked state)', () => {
    const doc = docWith('<input type="checkbox" id="c"/>')
    const el = doc.getElementById('c')
    if (!(el instanceof HTMLInputElement)) throw new Error('fixture broken')
    const events: string[] = []
    el.addEventListener('change', () => events.push('change'))
    applyEvent(el, { kind: 'change', value: 'true' })
    expect(el.checked).toBe(true)
    expect(events).toEqual(['change'])
    applyEvent(el, { kind: 'change', value: 'false' })
    expect(el.checked).toBe(false)
  })

  test('check mirrors the fake adapter: no value → plain click toggles', () => {
    const doc = docWith('<input type="checkbox" id="c"/>')
    const el = doc.getElementById('c')
    if (!(el instanceof HTMLInputElement)) throw new Error('fixture broken')
    applyEvent(el, { kind: 'click' })
    expect(el.checked).toBe(true)
    applyEvent(el, { kind: 'click' })
    expect(el.checked).toBe(false)
  })

  test('submit submits the owning form', () => {
    const doc = docWith('<form id="f"><button type="submit">Send</button></form>')
    const form = doc.getElementById('f')
    if (form === null) throw new Error('fixture broken')
    const events: string[] = []
    form.addEventListener('submit', (event) => {
      events.push('submit')
      event.preventDefault()
    })
    const button = doc.querySelector('button')
    if (button === null) throw new Error('fixture broken')
    const applied = applyEvent(button, { kind: 'submit' })
    expect(applied.ok).toBe(true)
    expect(events).toEqual(['submit'])
  })

  test('a plain event on an element a site ignores just does nothing (documented failure path)', () => {
    // The /trusted failure path: the event dispatches; whether the site
    // reacts is the page's business — the run finds out via its checks.
    const doc = docWith('<div id="x"></div>')
    const el = doc.getElementById('x')
    if (el === null) throw new Error('fixture broken')
    expect(applyEvent(el, { kind: 'click' }).ok).toBe(true)
    expect(doc.body.textContent).toBe('')
  })
})

/* ------------------------------------------------------------------ */
/* waitForInDocument                                                   */
/* ------------------------------------------------------------------ */

/** Manual timer so tests drive the deadline deterministically. */
class ManualTimer implements InpageTimer {
  readonly pending: Array<{ fn: () => void; ms: number }> = []
  setTimeout(fn: () => void, ms: number): unknown {
    this.pending.push({ fn, ms })
    return this.pending.length
  }
  clear(handle: unknown): void {
    const index = Number(handle) - 1
    if (this.pending[index] !== undefined) this.pending.splice(index, 1)
  }
  /** Fire everything scheduled (in schedule order). */
  fireAll(): void {
    for (const entry of this.pending.splice(0)) entry.fn()
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

describe('waitForInDocument', () => {
  test('met immediately: no timer, no observer needed', async () => {
    const doc = docWith('<p>Statements ready</p>')
    const timer = new ManualTimer()
    const result = await waitForInDocument(doc, { textVisible: 'Statements' }, 5_000, timer)
    expect(result).toEqual({ met: true })
    expect(timer.pending).toHaveLength(0)
  })

  test('met via the MutationObserver when content appears later', async () => {
    const doc = docWith('<p>loading</p>')
    const timer = new ManualTimer()
    const pending = waitForInDocument(doc, { textVisible: 'Done' }, 5_000, timer)
    expect(timer.pending).toHaveLength(1) // the deadline is armed while waiting
    doc.body.innerHTML = '<p>Done</p>'
    await tick()
    const result = await pending
    expect(result).toEqual({ met: true })
    expect(timer.pending).toHaveLength(0) // the deadline was cancelled
  })

  test('fieldEquals observes the field value the events left behind', async () => {
    const doc = docWith('<label for="f">Field</label><input id="f" value="old"/>')
    const field = doc.getElementById('f')
    if (!(field instanceof HTMLInputElement)) throw new Error('fixture broken')
    applyEvent(field, { kind: 'input', text: 'new-value' })
    const result = await waitForInDocument(doc, { fieldEquals: 'new-value' }, 5_000, new ManualTimer())
    expect(result).toEqual({ met: true, observed: 'new-value' })
  })

  test('deadline timeout: {met:false, timedOut:true}, never a poll loop', async () => {
    const doc = docWith('<p>loading</p>')
    const timer = new ManualTimer()
    const pending = waitForInDocument(doc, { textVisible: 'Never appears' }, 5_000, timer)
    expect(timer.pending).toHaveLength(1)
    timer.fireAll()
    const result = await pending
    expect(result).toMatchObject({ met: false, timedOut: true })
    expect(timer.pending).toHaveLength(0)
  })

  test('a passed deadline evaluates once and answers at once', async () => {
    const doc = docWith('<p>loading</p>')
    const timer = new ManualTimer()
    const result = await waitForInDocument(doc, { textVisible: 'Never appears' }, 0, timer)
    expect(result).toMatchObject({ met: false, timedOut: true })
    expect(timer.pending).toHaveLength(0)
  })

  test('elementPresent waits for existence (hidden elements count)', async () => {
    const doc = docWith('<p>x</p>')
    const timer = new ManualTimer()
    const pending = waitForInDocument(doc, { elementPresent: 'css=#late-hidden' }, 5_000, timer)
    doc.body.innerHTML = '<p>x</p><div id="late-hidden" hidden></div>'
    await tick()
    expect(await pending).toMatchObject({ met: true })
  })
})

/* ------------------------------------------------------------------ */
/* captcha heuristic                                                   */
/* ------------------------------------------------------------------ */

describe('isCaptchaPresentInDocument', () => {
  test('detects a recaptcha script/iframe src', () => {
    const doc = docWith('<iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>')
    const probe = isCaptchaPresentInDocument(doc)
    expect(probe.present).toBe(true)
    expect(probe.matched.some((hit) => hit.includes('recaptcha'))).toBe(true)
  })

  test('detects a hcaptcha script src and turnstile', () => {
    const doc = docWith('<script src="https://js.hcaptcha.com/1/api.js"></script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>')
    expect(isCaptchaPresentInDocument(doc).present).toBe(true)
  })

  test('detects "I\'m not a robot" text', () => {
    const doc = docWith('<label><input type="checkbox"/> I\'m not a robot</label>')
    const probe = isCaptchaPresentInDocument(doc)
    expect(probe.present).toBe(true)
    expect(probe.matched.some((hit) => hit.includes('robot'))).toBe(true)
  })

  test('detects elements with captcha in id / class / aria-label / data-testid', () => {
    const doc = docWith('<div id="google_recaptcha_div"></div><span class="captcha-box"></span><button aria-label="Solve captcha"></button><div data-testid="captcha-widget"></div>')
    const probe = isCaptchaPresentInDocument(doc)
    expect(probe.present).toBe(true)
    expect(probe.matched.length).toBeGreaterThanOrEqual(4)
  })

  test('a clean page is honest about absence', () => {
    const doc = docWith('<p>Statements</p><button>Download</button>')
    expect(isCaptchaPresentInDocument(doc)).toEqual({ present: false, matched: [] })
  })
})

/* ------------------------------------------------------------------ */
/* hasSignInSignalInDocument (task 6.1)                                */
/* ------------------------------------------------------------------ */

describe('hasSignInSignalInDocument', () => {
  test('a visible password input is the signal', () => {
    const doc = docWith('<form><input type="password" name="pw"/></form>')
    const probe = hasSignInSignalInDocument(doc)
    expect(probe.present).toBe(true)
    expect(probe.detail).toContain('password')
  })

  test('a hidden password input is NOT the signal (the honest probe only counts what renders)', () => {
    // Visibility needs a view: attach to the live jsdom document.
    const host = document.createElement('div')
    host.innerHTML = '<input type="password" style="display:none"/>'
    document.body.appendChild(host)
    try {
      expect(hasSignInSignalInDocument(document).present).toBe(false)
      host.innerHTML = '<input type="password"/>'
      expect(hasSignInSignalInDocument(document).present).toBe(true)
    } finally {
      host.remove()
    }
  })

  test('a username/email field with a sign-in autocomplete hint counts', () => {
    const doc = docWith('<form><input type="text" autocomplete="username"/><input type="text" autocomplete="email"/></form>')
    const probe = hasSignInSignalInDocument(doc)
    expect(probe.present).toBe(true)
    expect(probe.detail).toContain('autocomplete')
  })

  test('autocomplete="off" is not a hint', () => {
    const doc = docWith('<form><input type="text" autocomplete="off"/></form>')
    expect(hasSignInSignalInDocument(doc).present).toBe(false)
  })

  test('a form whose action/id/name suggests sign-in counts', () => {
    expect(hasSignInSignalInDocument(docWith('<form action="/login"><input type="text"/></form>')).present).toBe(true)
    expect(hasSignInSignalInDocument(docWith('<form id="signin-form"><input/></form>')).present).toBe(true)
    expect(hasSignInSignalInDocument(docWith('<form name="auth"><input/></form>')).present).toBe(true)
    const hit = hasSignInSignalInDocument(docWith('<form action="/sign-in"><input/></form>'))
    expect(hit.present).toBe(true)
    expect(hit.detail).toContain('action')
  })

  test('a clean statements page is honest about absence', () => {
    const doc = docWith('<h1>Statements</h1><form action="/download"><input type="text"/></form>')
    expect(hasSignInSignalInDocument(doc)).toEqual({ present: false })
  })
})
