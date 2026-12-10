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
  fetchUrlInPage,
  hasSignInSignalInDocument,
  isCaptchaPresentInDocument,
  resolveDownloadTargetInDocument,
  resolveInDocument,
  serializePageInDocument,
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

  test('regression-2: a matched table ROW reports its role but NEVER its accessible name (the name is the whole row text)', () => {
    // The watch flow matches `css=tbody tr`: the row's accessible name is
    // its ENTIRE text — page content the step log must never carry. The
    // role (not page content) rides for every element.
    const doc = docWith('<table><tbody><tr><td>Notice #1</td><td>Scheduled maintenance</td></tr></tbody></table>')
    const reply = resolveInDocument(doc, ['css=tbody tr'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchedRole).toBe('row')
    expect(reply.matchedName).toBeUndefined()
  })

  test('regression-2: a matched control reports BOTH role and name', () => {
    const doc = docWith('<button>Save changes</button>')
    const reply = resolveInDocument(doc, ['role=button[name="Save changes"]'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchedRole).toBe('button')
    expect(reply.matchedName).toBe('Save changes')
  })

  test('regression-2: a control whose aria-label runs past 120 characters is capped', () => {
    const label = 'Save'.padEnd(140, 'x')
    const doc = docWith(`<button aria-label="${label}">Save</button>`)
    const reply = resolveInDocument(doc, ['css=button'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchedRole).toBe('button')
    expect(reply.matchedName).toBe(label.slice(0, 120))
    expect(reply.matchedName?.length).toBe(120)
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

/* ------------------------------------------------------------------ */
/* fetchUrlInPage (task 7.1)                                           */
/* ------------------------------------------------------------------ */

describe('fetchUrlInPage', () => {
  function okResponse(body: string, mime = 'application/pdf'): Response {
    return new Response(body, { status: 200, headers: { 'content-type': mime } })
  }

  /** A doc anchored at the fixture portal origin (jsdom-created docs have an about:blank base without it). */
  function docAt(html: string): Document {
    const doc = docWith(html)
    const base = doc.createElement('base')
    base.setAttribute('href', 'https://portal.example/statements')
    doc.head.appendChild(base)
    return doc
  }

  const PAGE_ORIGIN = 'https://portal.example'

  test('a same-origin GET captures the bytes base64 with the response MIME', async () => {
    const doc = docAt('<a href="/files/statement.pdf">Download</a>')
    const seen: Array<{ input: string; init?: { credentials?: string } }> = []
    const result = await fetchUrlInPage(`${PAGE_ORIGIN}/files/statement.pdf`, async (input, init) => {
      seen.push({ input, init })
      return okResponse('%PDF-1.4 test')
    }, doc)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.byteLength).toBe(13)
    expect(result.mime).toBe('application/pdf')
    expect(atob(result.bytesBase64)).toBe('%PDF-1.4 test')
    expect(seen[0]?.init?.credentials).toBe('include') // rides the page's session
    expect(seen[0]?.input).toBe(`${PAGE_ORIGIN}/files/statement.pdf`)
  })

  test('an HTTP failure is a typed failure naming the status', async () => {
    const doc = docAt('<p>x</p>')
    const result = await fetchUrlInPage(`${PAGE_ORIGIN}/files/gone.pdf`, async () => new Response('nope', { status: 503 }), doc)
    expect(result).toMatchObject({ ok: false, status: 503 })
    expect(result.ok ? '' : result.error).toContain('503')
  })

  test('a cross-origin href is refused before any fetch', async () => {
    const doc = docAt('<p>x</p>')
    let called = 0
    const result = await fetchUrlInPage('https://other.example/files/f.pdf', async () => {
      called += 1
      return okResponse('x')
    }, doc)
    expect(result.ok).toBe(false)
    expect(called).toBe(0)
  })

  test('a network error is a typed failure', async () => {
    const doc = docAt('<p>x</p>')
    const result = await fetchUrlInPage(`${PAGE_ORIGIN}/files/f.pdf`, async () => {
      throw new Error('socket hang up')
    }, doc)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('socket hang up')
  })
})

/* ------------------------------------------------------------------ */
/* resolveDownloadTargetInDocument (task 7.4)                          */
/* ------------------------------------------------------------------ */

describe('resolveDownloadTargetInDocument', () => {
  function docAt(html: string): Document {
    const doc = docWith(html)
    const base = doc.createElement('base')
    base.setAttribute('href', 'https://portal.example/statements')
    doc.head.appendChild(base)
    return doc
  }

  test('a plain file-like link is classified fetchable with its href and basename', () => {
    const doc = docAt('<a href="/files/statement-2026-01.pdf">Download</a>')
    const reply = resolveDownloadTargetInDocument(doc, ['role=link[name="Download"]'])
    expect(reply.matched).toBe(true)
    expect(reply.isPlainLink).toBe(true)
    expect(reply.href).toBe('https://portal.example/files/statement-2026-01.pdf')
    expect(reply.suggestedName).toBe('statement-2026-01.pdf')
  })

  test('a download attribute makes even an extension-less href a plain link', () => {
    const doc = docAt('<a href="/export" download="export.csv">Export</a>')
    const reply = resolveDownloadTargetInDocument(doc, ['text=Export'])
    expect(reply.isPlainLink).toBe(true)
    expect(reply.suggestedName).toBe('export.csv')
  })

  test('javascript: and fragment hrefs are not download links', () => {
    expect(resolveDownloadTargetInDocument(docAt('<a href="javascript:void(0)">x</a>'), ['text=x']).isPlainLink).toBe(false)
    expect(resolveDownloadTargetInDocument(docAt('<a href="#top">x</a>'), ['text=x']).isPlainLink).toBe(false)
  })

  test('an extension-less href without a download attribute is honest about the unknown', () => {
    // The Content-Disposition attachment case is undetectable client-side:
    // classified NOT plain, so blob-catch + watch arm (the watcher catches it).
    const doc = docAt('<a href="/download/form">Download</a>')
    const reply = resolveDownloadTargetInDocument(doc, ['text=Download'])
    expect(reply.isPlainLink).toBe(false)
    expect(reply.href).toBe('https://portal.example/download/form')
    expect(reply.detail).toContain('does not look file-like')
  })

  test('a button (script-built blob, form post) matches without a plain-link verdict', () => {
    const doc = docAt('<button type="button">Export CSV</button>')
    const reply = resolveDownloadTargetInDocument(doc, ['role=button[name="Export CSV"]'])
    expect(reply.matched).toBe(true)
    expect(reply.isPlainLink).toBe(false)
    expect(reply.detail).toContain('<button>')
  })

  test('nothing matching is a miss', () => {
    const doc = docAt('<p>Nothing</p>')
    expect(resolveDownloadTargetInDocument(doc, ['css=#nowhere']).matched).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* serializePageInDocument (save_page, task 7.7)                       */
/* ------------------------------------------------------------------ */

describe('serializePageInDocument', () => {
  /** A doc anchored at the fixture portal origin (same trick as fetchUrlInPage's). */
  function docAt(html: string, title = 'Statements'): Document {
    const doc = docWith(html)
    const base = doc.createElement('base')
    base.setAttribute('href', 'https://portal.example/statements')
    doc.head.appendChild(base)
    doc.title = title
    return doc
  }

  const PAGE_ORIGIN = 'https://portal.example'

  function fakeFetch(responses: Record<string, { body: string; mime?: string; status?: number }>, seen: Array<{ input: string; credentials?: string }> = []) {
    return async (input: string, init?: { credentials?: RequestCredentials }): Promise<Response> => {
      seen.push({ input, credentials: init?.credentials })
      const response = responses[input]
      if (response === undefined) return new Response('gone', { status: 404 })
      return new Response(response.body, {
        status: response.status ?? 200,
        headers: response.mime !== undefined ? { 'content-type': response.mime } : {},
      })
    }
  }

  test('text kind: title plus whitespace-normalized body text', async () => {
    const doc = docAt('<main><h1>Statement</h1>  <p>Amount   100</p>\t<p>Next</p></main>')
    const result = await serializePageInDocument(doc, 'text')
    expect(result.ok).toBe(true)
    if (!result.ok || result.kind !== 'text') return
    expect(result.text).toBe('Statements\n\nStatement Amount 100 Next')
    expect(result.mime).toBe('text/plain')
  })

  test('html kind: same-origin stylesheets become inline styles; @import is skipped and counted', async () => {
    const doc = docAt(
      '<head><link rel="stylesheet" href="/assets/site.css"></head><body><h1>x</h1></body>',
    )
    const seen: Array<{ input: string; credentials?: string }> = []
    const result = await serializePageInDocument(doc, 'html', {
      fetch: fakeFetch({ [`${PAGE_ORIGIN}/assets/site.css`]: { body: 'body { color: red }\n@import url("more.css")' } }, seen),
    })
    expect(result.ok).toBe(true)
    if (!result.ok || result.kind !== 'html') return
    expect(doc.querySelector('link')).not.toBeNull() // the LIVE document is untouched
    expect(result.html).toContain('<style>body { color: red }')
    expect(result.html).not.toContain('link rel')
    expect(result.stats).toMatchObject({ stylesheetsInlined: 1, stylesheetsKept: 0, stylesheetsFailed: 0, importsSkipped: 1 })
    expect(seen[0]?.credentials).toBe('include') // rides the page's session
    expect(seen[0]?.input).toBe(`${PAGE_ORIGIN}/assets/site.css`)
  })

  test('html kind: cross-origin stylesheets keep their links; failed fetches are counted', async () => {
    const doc = docAt(
      '<head><link rel="stylesheet" href="https://cdn.example/x.css"><link rel="stylesheet" href="/assets/broken.css"></head><body></body>',
    )
    let fetched = 0
    const result = await serializePageInDocument(doc, 'html', {
      fetch: async (input) => {
        if (input === `${PAGE_ORIGIN}/assets/broken.css`) {
          fetched += 1
          return new Response('no', { status: 500 })
        }
        return new Response('no', { status: 200 })
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok || result.kind !== 'html') return
    expect(result.stats).toMatchObject({ stylesheetsKept: 1, stylesheetsFailed: 1, stylesheetsInlined: 0 })
    expect(result.html).toContain('https://cdn.example/x.css')
    expect(fetched).toBe(1) // the cross-origin link was never fetched
  })

  test('html kind: small same-origin images inline as data URIs; bigger ones keep their src (the cap)', async () => {
    const tiny = 'a'.repeat(64)
    const big = 'b'.repeat(300)
    const doc = docAt(
      `<body><img src="/img/tiny.png"><img src="/img/big.png"><img src="https://cdn.example/remote.png"></body>`,
    )
    const result = await serializePageInDocument(doc, 'html', {
      imageCapBytes: 128, // shrink the documented 256 KiB cap for the test
      fetch: async (input) => {
        const body = input === `${PAGE_ORIGIN}/img/tiny.png` ? tiny : input === `${PAGE_ORIGIN}/img/big.png` ? big : 'remote-asset'
        return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } })
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok || result.kind !== 'html') return
    expect(result.stats).toMatchObject({ imagesInlined: 1, imagesSkipped: 2 })
    expect(result.html).toContain('data:image/png;base64,')
    expect(result.html).toContain('/img/big.png') // over the cap: original src kept
    expect(result.html).toContain('https://cdn.example/remote.png') // cross-origin: never inlined
  })

  test('html kind: scripts are removed and counted; the document stays intact otherwise', async () => {
    const doc = docAt(
      '<body><h1>Heading</h1><script>alert(1)</script><script src="/app.js"></script><p>Body</p></body>',
    )
    const result = await serializePageInDocument(doc, 'html')
    expect(result.ok).toBe(true)
    if (!result.ok || result.kind !== 'html') return
    expect(result.html).not.toContain('<script')
    expect(result.html).toContain('<h1>Heading</h1>')
    expect(result.html).toContain('<p>Body</p>')
    expect(result.stats).toMatchObject({ scriptsRemoved: 2 })
    expect(doc.querySelector('script')).not.toBeNull() // the clone was serialized, not the page
    expect(result.html).toMatch(/^<!DOCTYPE html>/)
    expect(result.mime).toBe('text/html')
  })

  test('already-inlined data: image srcs are left untouched and uncounted', async () => {
    const doc = docAt('<body><img src="data:image/gif;base64,R0lGOD"></body>')
    let called = 0
    const result = await serializePageInDocument(doc, 'html', {
      fetch: async () => {
        called += 1
        return new Response('x', { status: 200 })
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok || result.kind !== 'html') return
    expect(called).toBe(0)
    expect(result.stats).toMatchObject({ imagesInlined: 0, imagesSkipped: 0 })
    expect(result.html).toContain('data:image/gif;base64,R0lGOD')
  })
})

/* ------------------------------------------------------------------ */
/* within scopes + counting (harden-run-correctness tasks 2.1/2.3)      */
/* ------------------------------------------------------------------ */

describe('resolveInDocument with a within scope', () => {
  /** A table with two rows; only October's row carries the "Download" link. */
  function scopedDoc(): Document {
    return docWith(`
      <table>
        <tr><td>September 2026</td><td><a id="sep-link" href="#">Download</a></td></tr>
        <tr><td>October 2026</td><td><a id="oct-link" href="#">Download</a></td></tr>
      </table>
    `)
  }

  test('without the scope the first document-order match wins (the wrong row)', () => {
    const reply = resolveInDocument(scopedDoc(), ['css=a'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.text).toBe('Download')
  })

  test('with the scope the locator resolves INSIDE the row that contains the text', () => {
    const reply = resolveInDocument(scopedDoc(), ['css=a'], { role: 'row', containsText: 'October 2026' })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchedLocator).toBe('css=a')
    // The matched element is the October row's link (only one <a> in that
    // row; the count confirms the resolution stayed inside the container).
    expect(reply.matchCount).toBe(1)
  })

  test('an ambiguous container (two rows contain the text) reports the scope outcome, no locator is tried', () => {
    const doc = docWith(`
      <table>
        <tr><td>October 2026 statement</td><td><a href="#">Download</a></td></tr>
        <tr><td>October 2026 receipt</td><td><a href="#">Download</a></td></tr>
      </table>
    `)
    const reply = resolveInDocument(doc, ['css=a'], { role: 'row', containsText: 'October 2026' })
    expect(reply.ok).toBe(false)
    if (reply.ok) return
    expect(reply.scope).toEqual({ kind: 'ambiguous', count: 2 })
  })

  test('a container that matches nothing reports not-found, no locator is tried', () => {
    const reply = resolveInDocument(scopedDoc(), ['css=a'], { role: 'row', containsText: 'November 2026' })
    expect(reply.ok).toBe(false)
    if (reply.ok) return
    expect(reply.scope).toEqual({ kind: 'not-found', count: 0 })
  })

  test('an ambiguous locator INSIDE the scope carries the candidate count', () => {
    const doc = docWith(`
      <table>
        <tr><td>October 2026</td><td><a href="#">Download</a></td><td><a href="#">Download</a></td></tr>
        <tr><td>September 2026</td><td><a href="#">Download</a></td><td><a href="#">Download</a></td></tr>
      </table>
    `)
    const reply = resolveInDocument(doc, ['css=a'], { role: 'row', containsText: 'October 2026' })
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchCount).toBe(2) // the engine fails uniqueness-bound steps on this
  })

  test('the count rides an UNSCOPED match too (document-wide candidates)', () => {
    const doc = docWith('<button>Save</button><button>Save</button>')
    const reply = resolveInDocument(doc, ['role=button[name="Save"]'])
    expect(reply.ok).toBe(true)
    if (!reply.ok) return
    expect(reply.matchCount).toBe(2)
  })
})
