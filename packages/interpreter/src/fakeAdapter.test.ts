import { describe, expect, test } from 'vitest'
import { FakeClock, FakePageAdapter, matchesNothingPage } from './fakeAdapter'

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
})
