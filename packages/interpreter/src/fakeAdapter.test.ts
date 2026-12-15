import { describe, expect, test } from 'vitest'
import { FakeClock, FakePageAdapter, FakeSeenItems, matchesNothingPage } from './fakeAdapter'

describe('FakePageAdapter', () => {
  test('openPage returns a session on the requested URL and currentSession tracks it', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock() })
    const session = await adapter.openPage('https://portal.example.com/list')
    expect(await session.currentUrl()).toBe('https://portal.example.com/list')
    expect(await adapter.currentSession()).not.toBeNull()
    await session.close()
    expect(await adapter.currentSession()).toBeNull()
  })

  test('a redirect injection lands the session elsewhere', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [{ urlPrefix: 'https://portal.example.com/', redirectsTo: 'https://login.provider.example/signin' }],
    })
    const session = await adapter.openPage('https://portal.example.com/list')
    expect(await session.currentUrl()).toBe('https://login.provider.example/signin')
    expect(adapter.liveSessionUrls()).toEqual(['https://login.provider.example/signin'])
  })

  test('dispatch applies scripted reactions: goto, reveal, setField, captcha', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [
        {
          urlPrefix: 'https://portal.example.com/list',
          elements: [
            {
              locators: ['role=link[name="Next month"]'],
              onEvent: { goto: 'https://portal.example.com/list/2', reveal: 'February', setField: 'x', showCaptcha: true },
            },
          ],
        },
      ],
    })
    const session = await adapter.openPage('https://portal.example.com/list')

    await session.dispatch('role=link[name="Next month"]', { kind: 'click' })
    expect(await session.currentUrl()).toBe('https://portal.example.com/list/2')

    const met = await session.waitFor({ textVisible: 'February' }, new Date(0))
    expect(met.met).toBe(true)
    expect(await session.waitFor({ fieldEquals: 'x' }, new Date(0)).then((o) => o.met)).toBe(true)
    expect(await session.isCaptchaPresent()).toBe(true)
  })

  test('dispatch onto an unscripted locator throws loudly', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock() })
    const session = await adapter.openPage('https://portal.example.com/list')
    await expect(session.dispatch('role=button', { kind: 'click' })).rejects.toThrow(/no scripted element/)
  })

  test('read resolves locators by declared index and reports a fallback match', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [
        {
          urlPrefix: 'https://portal.example.com/list',
          elements: [{ matchLocatorIndex: 0, text: 'primary text' }],
        },
        {
          // The drifted variant: the primary locator no longer has an
          // element; only the fallback one matches (locator task 3.4 logs
          // a warning for exactly this).
          urlPrefix: 'https://portal.example.com/list-drifted',
          elements: [{ matchLocatorIndex: 1, text: 'fallback text', tag: 'a' }],
        },
      ],
    })

    const session = await adapter.openPage('https://portal.example.com/list')
    const primary = await session.read({ locators: ['role=link[name="Next"]', 'css=a.next'] })
    expect(primary.matched).toBe(true)
    expect(primary.locatorIndex).toBe(0)
    expect(primary.matchedLocator).toBe('role=link[name="Next"]')
    expect(primary.text).toBe('primary text')

    const drifted = await adapter.openPage('https://portal.example.com/list-drifted')
    const fallback = await drifted.read({ locators: ['role=link[name="Drifted"]', 'css=a.next'] })
    expect(fallback.matched).toBe(true)
    expect(fallback.locatorIndex).toBe(1)
    expect(fallback.matchedLocator).toBe('css=a.next')
    expect(fallback.text).toBe('fallback text')

    const nothing = await adapter.openPage('https://portal.example.com/list-drifted')
    const missed = await nothing.read({ locators: ['role=link[name="Gone"]'] })
    expect(missed.matched).toBe(false)
    expect(missed.locatorIndex).toBeNull()
  })

  test('matchesNothing fails every locator', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [matchesNothingPage('https://portal.example.com/')],
    })
    const session = await adapter.openPage('https://portal.example.com/list')
    const result = await session.read({ locators: ['role=table', 'css=table'] })
    expect(result.matched).toBe(false)
    expect(result.locatorIndex).toBeNull()
    expect(await session.waitFor({ textVisible: 'Statements' }, new Date(0)).then((o) => o.met)).toBe(false)
  })

  test('a stalled call blocks until releaseStalls; the deadline event ends the run meanwhile', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [{ urlPrefix: 'https://portal.example.com/', stall: 'openPage' }],
    })
    const sessionPromise = adapter.openPage('https://portal.example.com/list')
    let settled = false
    void sessionPromise.then(() => {
      settled = true
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    adapter.releaseStalls()
    await sessionPromise
    expect(settled).toBe(true)
  })

  test('an unscripted URL gets a blank page whose waits fail', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock() })
    const session = await adapter.openPage('https://portal.example.com/anything')
    const outcome = await session.waitFor({ elementPresent: 'css=h1' }, new Date(0))
    expect(outcome.met).toBe(false)
  })

  test('window hooks record the calls for log assertions', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock() })
    expect(adapter.automationWindowOpened).toBe(false)
    await adapter.openAutomationWindow()
    await adapter.windowStateFallback()
    expect(adapter.automationWindowOpened).toBe(true)
    expect(adapter.windowStateFallbackCalled).toBe(true)
  })

  test('input and change events land in the field value; click does not', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [
        {
          urlPrefix: 'https://portal.example.com/form',
          elements: [
            { locators: ['css=input.month'] },
            { locators: ['css=select.month'] },
            { locators: ['css=button.go'] },
          ],
        },
      ],
    })
    const session = await adapter.openPage('https://portal.example.com/form')

    await session.dispatch('css=input.month', { kind: 'input', text: '2026-02' })
    expect(await session.waitFor({ fieldEquals: '2026-02' }, new Date(0)).then((o) => o.met)).toBe(true)

    await session.dispatch('css=select.month', { kind: 'change', value: 'March' })
    expect(await session.waitFor({ fieldEquals: 'March' }, new Date(0)).then((o) => o.met)).toBe(true)

    await session.dispatch('css=button.go', { kind: 'click' })
    expect(await session.waitFor({ fieldEquals: 'March' }, new Date(0)).then((o) => o.met)).toBe(true)
  })

  test('an element with appearsAfterMs is absent until the clock passes it', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [
        {
          urlPrefix: 'https://portal.example.com/list',
          elements: [{ matchLocatorIndex: 0, locators: ['css=h1.late'], text: 'Late heading', appearsAfterMs: 5000 }],
        },
      ],
    })
    const session = await adapter.openPage('https://portal.example.com/list')
    expect(await session.read({ locators: ['css=h1.late'] }).then((r) => r.matched)).toBe(false)

    // The observer wait is pending while the content is absent.
    const pending = session.waitFor({ textVisible: 'Late heading' }, new Date(adapter.clock.now().getTime() + 60_000))
    let resolved = false
    void pending.then(() => {
      resolved = true
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(resolved).toBe(false)

    adapter.clock.advance(5000)
    expect(await pending).toMatchObject({ met: true })
    expect(await session.read({ locators: ['css=h1.late'] }).then((r) => r.matched)).toBe(true)
  })

  test('on a page with deferred elements waitFor wakes on clock advances and answers unmet past the deadline', async () => {
    const adapter = new FakePageAdapter({
      clock: new FakeClock('2026-03-01T00:00:00.000Z'),
      pages: [
        {
          urlPrefix: 'https://portal.example.com/list',
          elements: [{ locators: ['css=h1.late'], text: 'Late heading', appearsAfterMs: 5000 }],
        },
      ],
    })
    const session = await adapter.openPage('https://portal.example.com/list')
    const deadline = new Date('2026-03-01T00:00:10.000Z')

    const met = session.waitFor({ textVisible: 'Late heading' }, deadline)
    let resolved = false
    void met.then(() => {
      resolved = true
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(resolved).toBe(false) // still waiting in the page

    adapter.clock.advance(5000) // the content appears before the deadline
    expect((await met).met).toBe(true)

    const missed = session.waitFor({ textVisible: 'Something else' }, deadline)
    adapter.clock.advance(60_000) // far past the deadline, condition never held
    expect((await missed).met).toBe(false)
  })

  test('the sign-in signal defaults to absent, and script or adapter arming turns it on', async () => {
    // Task 6.1 test support: default is the honest `{ present: false }`.
    const plain = new FakePageAdapter({ clock: new FakeClock() })
    const plainSession = await plain.openPage('https://portal.example.com/list')
    expect(await plainSession.hasSignInSignal()).toEqual({ present: false })

    // Script-level: this page has the form, others stay absent.
    const scripted = new FakePageAdapter({
      clock: new FakeClock(),
      pages: [
        { urlPrefix: 'https://portal.example.com/signin', signInSignal: true },
        { urlPrefix: 'https://portal.example.com/list', signInSignal: 'username field with autocomplete=current-password' },
      ],
    })
    expect((await (await scripted.openPage('https://portal.example.com/signin')).hasSignInSignal()).present).toBe(true)
    const listSignal = await (await scripted.openPage('https://portal.example.com/list')).hasSignInSignal()
    expect(listSignal).toEqual({ present: true, detail: 'username field with autocomplete=current-password' })

    // Adapter-wide arming overrides every script; disarming restores.
    scripted.armSignInSignal('armed for the gate test')
    expect(await (await scripted.openPage('https://portal.example.com/other')).hasSignInSignal()).toEqual({
      present: true,
      detail: 'armed for the gate test',
    })
    scripted.disarmSignInSignal()
    expect(await (await scripted.openPage('https://portal.example.com/other')).hasSignInSignal()).toEqual({ present: false })
  })
})

describe('readRows: the scoped multiplicity read (add-watch-workflows task 2.1)', () => {
  const noticesPage = {
    urlPrefix: 'https://portal.example.com/list',
    elements: [
      { text: 'Notices board' },
      { id: 'board', role: 'list', text: 'Notices board' },
      { inside: 'board', locators: ['css=ul.notices li'], text: 'First notice' },
      { inside: 'board', locators: ['css=ul.notices li'], text: 'Second notice' },
      // Outside the container: never a row.
      { locators: ['css=ul.notices li'], text: 'Footer notice' },
    ],
  }

  test('returns every row inside the resolved container, in page order', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [noticesPage] })
    const session = await adapter.openPage('https://portal.example.com/list')
    const result = await session.readRows({ locators: ['css=ul.notices li'], within: { role: 'list', containsText: 'Notices board' } })
    expect(result.matched).toBe(true)
    expect(result.matchedLocator).toBe('css=ul.notices li')
    expect(result.rows).toEqual([{ text: 'First notice' }, { text: 'Second notice' }])
  })

  test('zero rows inside a found container is a valid empty answer, not a miss', async () => {
    const emptyPage = {
      urlPrefix: 'https://portal.example.com/list',
      elements: [{ id: 'board', role: 'list', text: 'Empty inbox' }],
    }
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [emptyPage] })
    const session = await adapter.openPage('https://portal.example.com/list')
    const result = await session.readRows({ locators: ['css=ul.inbox li'], within: { role: 'list', containsText: 'Empty inbox' } })
    expect(result).toEqual({ matched: false, locatorIndex: null, matchedLocator: null, rows: [] })
    expect(result.scope).toBeUndefined()
  })

  test('reports the scope outcome instead of rows when the container is ambiguous or missing', async () => {
    const doubled = {
      urlPrefix: 'https://portal.example.com/list',
      elements: [
        { id: 'a', role: 'list', text: 'Notices board' },
        { id: 'b', role: 'list', text: 'Notices board (archive)' },
      ],
    }
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [doubled] })
    const session = await adapter.openPage('https://portal.example.com/list')
    expect(await session.readRows({ locators: ['css=li'], within: { role: 'list', containsText: 'Notices board' } })).toEqual({
      matched: false,
      locatorIndex: null,
      matchedLocator: null,
      scope: { kind: 'ambiguous', count: 2 },
      rows: [],
    })
    const missing = await new FakePageAdapter({ clock: new FakeClock(), pages: [matchesNothingPage('https://portal.example.com/list')] })
    const gone = await missing.openPage('https://portal.example.com/list')
    expect((await gone.readRows({ locators: ['css=li'], within: { role: 'list', containsText: 'Notices' } })).scope).toEqual({
      kind: 'not-found',
      count: 0,
    })
  })

  test('table rows carry their scripted fields', async () => {
    const tablePage = {
      urlPrefix: 'https://portal.example.com/orders',
      elements: [
        { id: 'tbl', role: 'table', text: 'Orders' },
        {
          inside: 'tbl',
          locators: ['css=tbody tr'],
          text: 'A-1 pending',
          fields: { orderNumber: 'A-1', status: 'pending' },
        },
        {
          inside: 'tbl',
          locators: ['css=tbody tr'],
          text: 'A-2 shipped',
          fields: { orderNumber: 'A-2', status: 'shipped' },
        },
      ],
    }
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [tablePage] })
    const session = await adapter.openPage('https://portal.example.com/orders')
    const result = await session.readRows({ locators: ['css=tbody tr'], within: { role: 'table', containsText: 'Orders' } })
    expect(result.rows).toEqual([
      { text: 'A-1 pending', fields: { orderNumber: 'A-1', status: 'pending' } },
      { text: 'A-2 shipped', fields: { orderNumber: 'A-2', status: 'shipped' } },
    ])
  })
})

describe('FakeSeenItems (add-watch-workflows task 2.1)', () => {
  test('seed, load and lookup answer from one per-workflow store', async () => {
    const store = new FakeSeenItems()
    store.seed('wf-watch', { fingerprint: 'fp-1', items: [{ text: 'A' }], seen: ['key-a'] })
    store.seed('wf-other', { fingerprint: 'fp-2' })

    expect(await store.load('wf-watch')).toEqual({ fingerprint: 'fp-1', items: [{ text: 'A' }] })
    expect(await store.load('wf-other')).toEqual({ fingerprint: 'fp-2', items: [] })
    // An unseeded workflow is an empty store: no baseline yet.
    expect(await store.load('wf-unknown')).toEqual({ fingerprint: null, items: [] })

    // lookup answers the SEEN subset; unknown keys are absent (added items).
    expect(await store.lookup('wf-watch', ['key-a', 'key-b'])).toEqual(new Set(['key-a']))
    expect(await store.lookup('wf-other', ['key-a'])).toEqual(new Set())
  })

  test('records every read; the port exposes no write path (design decision 2)', async () => {
    const store = new FakeSeenItems()
    store.seed('wf-watch', { fingerprint: 'fp-1', seen: ['key-a'] })
    await store.load('wf-watch')
    await store.lookup('wf-watch', ['key-a', 'key-b'])
    expect(store.loadCalls).toEqual(['wf-watch'])
    expect(store.lookupCalls).toEqual([{ workflowId: 'wf-watch', keys: ['key-a', 'key-b'] }])
    // The store state is exactly what was seeded — nothing a run did moved it.
    expect(store.snapshot('wf-watch')).toEqual({ fingerprint: 'fp-1', items: [], seen: ['key-a'] })
    // The port TYPE has no write method; the write lives in the host's
    // terminal-commit path (task 3.1), never in the interpreter.
    const port: ReadonlySet<keyof FakeSeenItems> = new Set(['load', 'lookup'])
    for (const method of port) expect(typeof store[method]).toBe('function')
  })
})

describe('readRows with columns (add-workflow-memory task 2.1)', () => {
  const cardsPage = {
    urlPrefix: 'https://portal.example.com/list',
    elements: [
      { id: 'grid', role: 'list', text: 'Products' },
      {
        inside: 'grid',
        locators: ['role=listitem'],
        text: 'Kettle 25 EUR',
        rowCells: [
          { locator: 'role=heading', text: 'Kettle' },
          { locator: 'role=link', text: 'More', link: 'https://shop.example/kettle' },
        ],
      },
      {
        inside: 'grid',
        locators: ['role=listitem'],
        text: 'Toaster',
        // No link in this card; two headings (ambiguous).
        rowCells: [
          { locator: 'role=heading', text: 'Toaster' },
          { locator: 'role=heading', text: 'Toaster XL' },
        ],
      },
    ],
  }
  const columns = [
    { name: 'Name', locators: ['role=heading'] },
    { name: 'Link', locators: ['role=link'], read: 'link' as const },
  ]
  const target = { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } }

  test('reads text and link cells inside each row; a missing cell has no key', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [cardsPage] })
    const session = await adapter.openPage('https://portal.example.com/list')
    const result = await session.readRows(target, columns)
    expect(result.rows[0]).toEqual({ text: 'Kettle 25 EUR', cells: { Name: 'Kettle', Link: 'https://shop.example/kettle' } })
    expect(result.rows[1]?.cells).toEqual({ Name: 'Toaster' })
  })

  test('several matches inside one row are reported as ambiguous', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [cardsPage] })
    const session = await adapter.openPage('https://portal.example.com/list')
    const result = await session.readRows(target, columns)
    expect(result.rows[0]?.ambiguous).toBeUndefined()
    expect(result.rows[1]?.ambiguous).toEqual(['Name'])
  })

  test('without columns the rows carry no cells', async () => {
    const adapter = new FakePageAdapter({ clock: new FakeClock(), pages: [cardsPage] })
    const session = await adapter.openPage('https://portal.example.com/list')
    const result = await session.readRows(target)
    expect(result.rows[0]).toEqual({ text: 'Kettle 25 EUR' })
  })
})
