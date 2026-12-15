// @vitest-environment jsdom
/**
 * Data-sent detection tests (task 2.5): the pure windowing helper
 * (`isDataSendWithin`), the message guard (`parseDataSentMessage`), and a
 * jsdom smoke test that drives the MAIN-world installer's patching (fetch,
 * XHR open/send, sendBeacon, form submit) through an injectable fake
 * window slice — the same scope shape the WXT entrypoint passes.
 */

import { describe, expect, test } from 'vitest'
import {
  couldChangeSomething,
  installDataSentObserver,
  isDataSendWithin,
  parseDataSentMessage,
  DATA_SENT_MARKER,
  DATA_SENT_WINDOW_MS,
  OBSERVE_MESSAGE_SOURCE,
  OPEN_MESSAGE_SOURCE,
  openedUrlsSince,
  parseOpenedUrlMessage,
  type DataSentFeedEvent,
} from './dataSent'

/* ------------------------------------------------------------------ */
/* The observation window                                              */
/* ------------------------------------------------------------------ */

describe('isDataSendWithin', () => {
  const actionAt = '2026-03-15T10:00:00.000Z'

  function eventAt(offsetMs: number): DataSentFeedEvent {
    return { kind: 'fetch', at: new Date(new Date(actionAt).getTime() + offsetMs).toISOString() }
  }

  test('an event inside the window counts', () => {
    expect(isDataSendWithin([eventAt(100)], actionAt)).toBe(true)
    expect(isDataSendWithin([eventAt(DATA_SENT_WINDOW_MS)], actionAt)).toBe(true) // inclusive boundary
  })

  test('an event after the window and before the action does not count', () => {
    expect(isDataSendWithin([eventAt(DATA_SENT_WINDOW_MS + 1)], actionAt)).toBe(false)
    expect(isDataSendWithin([eventAt(-1)], actionAt)).toBe(false)
  })

  test('any observed kind counts', () => {
    const feed: DataSentFeedEvent[] = [
      { kind: 'xhr', at: new Date(new Date(actionAt).getTime() + 10).toISOString() },
      { kind: 'beacon', at: 'not-a-timestamp' },
    ]
    expect(isDataSendWithin(feed, actionAt)).toBe(true)
  })

  test('unparseable timestamps never count (honest empty answer)', () => {
    expect(isDataSendWithin([{ kind: 'fetch', at: 'garbage' }], actionAt)).toBe(false)
    expect(isDataSendWithin([{ kind: 'fetch', at: new Date(new Date(actionAt).getTime() + 5).toISOString() }], 'garbage')).toBe(false)
  })

  test('an empty feed is false', () => {
    expect(isDataSendWithin([], actionAt)).toBe(false)
  })

  test('a custom window widens/narrows the answer', () => {
    expect(isDataSendWithin([eventAt(5000)], actionAt, 5000)).toBe(true)
    expect(isDataSendWithin([eventAt(5000)], actionAt, 100)).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* The message guard                                                   */
/* ------------------------------------------------------------------ */

describe('parseDataSentMessage', () => {
  test('accepts a well-formed observer message', () => {
    const parsed = parseDataSentMessage({ source: OBSERVE_MESSAGE_SOURCE, kind: 'fetch', url: 'https://x/api', at: '2026-03-15T10:00:00.000Z' })
    expect(parsed).toEqual({ kind: 'fetch', url: 'https://x/api', at: '2026-03-15T10:00:00.000Z' })
  })

  test('url is optional; an empty url is omitted', () => {
    expect(parseDataSentMessage({ source: OBSERVE_MESSAGE_SOURCE, kind: 'form-submit', at: '2026-03-15T10:00:00.000Z' })).toEqual({
      kind: 'form-submit',
      at: '2026-03-15T10:00:00.000Z',
    })
    expect(parseDataSentMessage({ source: OBSERVE_MESSAGE_SOURCE, kind: 'form-submit', url: '', at: '2026-03-15T10:00:00.000Z' })?.url).toBeUndefined()
  })

  test('rejects everything that is not an observer message', () => {
    expect(parseDataSentMessage(null)).toBeNull()
    expect(parseDataSentMessage('string')).toBeNull()
    expect(parseDataSentMessage({ source: 'other-extension', kind: 'fetch', at: '2026-03-15T10:00:00.000Z' })).toBeNull()
    expect(parseDataSentMessage({ source: OBSERVE_MESSAGE_SOURCE, kind: 'websocket', at: '2026-03-15T10:00:00.000Z' })).toBeNull()
    expect(parseDataSentMessage({ source: OBSERVE_MESSAGE_SOURCE, kind: 'fetch', at: 12345 })).toBeNull()
    expect(parseDataSentMessage({ source: OBSERVE_MESSAGE_SOURCE, kind: 'fetch', at: 'not-a-date' })).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* The MAIN-world installer (jsdom smoke test through injectable scope) */
/* ------------------------------------------------------------------ */

describe('installDataSentObserver', () => {
  interface FakeScope {
    posted: Array<Record<string, unknown>>
    scope: Parameters<typeof installDataSentObserver>[0]
    /** What the stub XHR originals recorded (the call-through evidence). */
    xhrTarget: Record<string, unknown>
  }

  /** A fake window slice with stubbed fetch / sendBeacon / XHR prototype. */
  function makeScope(doc: Document = document): FakeScope {
    const posted: Array<Record<string, unknown>> = []
    const xhrTarget: Record<string, unknown> = {}
    const scope = {
      win: {
        postMessage: (message: unknown) => {
          posted.push(message as Record<string, unknown>)
        },
        fetch: async () => ({ ok: true }),
        navigator: {
          sendBeacon: () => true,
        },
      },
      xhrPrototype: {
        open() {
          xhrTarget.opened = true
        },
        send() {
          xhrTarget.sent = true
        },
      },
      doc,
      markerHolder: {},
    } as unknown as Parameters<typeof installDataSentObserver>[0]
    return { posted, scope, xhrTarget }
  }

  test('wraps fetch: reports and calls through', async () => {
    const { posted, scope } = makeScope()
    expect(installDataSentObserver(scope)).toBe(true)
    const result = await scope.win.fetch?.('https://portal.example/api/search', { method: 'POST' })
    expect(result).toEqual({ ok: true }) // the original answered
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ source: OBSERVE_MESSAGE_SOURCE, kind: 'fetch', url: 'https://portal.example/api/search' })
    expect(typeof posted[0]?.at).toBe('string')
    expect(Number.isNaN(Date.parse(String(posted[0]?.at)))).toBe(false)
  })

  test('wraps XHR open/send: the send reports the opened URL and calls through', () => {
    const { posted, scope, xhrTarget } = makeScope()
    installDataSentObserver(scope)
    const proto = scope.xhrPrototype
    if (proto === undefined) throw new Error('fixture broken')
    const xhrThis: Record<string, unknown> = {}
    proto.open.call(xhrThis, 'POST', 'https://portal.example/api/data')
    proto.send.call(xhrThis)
    expect(xhrTarget.opened).toBe(true) // original open ran
    expect(xhrTarget.sent).toBe(true) // original send ran
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ source: OBSERVE_MESSAGE_SOURCE, kind: 'xhr', url: 'https://portal.example/api/data' })
  })

  test('reads go through unreported: fetch, XHR and a GET form', async () => {
    const { posted, scope, xhrTarget } = makeScope()
    installDataSentObserver(scope)
    expect(await scope.win.fetch?.('https://portal.example/api/list')).toEqual({ ok: true })
    const xhrThis: Record<string, unknown> = {}
    scope.xhrPrototype?.open.call(xhrThis, 'get', 'https://portal.example/api/list')
    scope.xhrPrototype?.send.call(xhrThis)
    expect(xhrTarget.sent).toBe(true)
    const form = document.createElement('form')
    document.body.appendChild(form)
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(posted).toEqual([])
  })

  test('a Request object carries its own method; init overrides it', async () => {
    const { posted, scope } = makeScope()
    installDataSentObserver(scope)
    await scope.win.fetch?.({ url: 'https://portal.example/a', method: 'DELETE' })
    await scope.win.fetch?.({ url: 'https://portal.example/b', method: 'GET' }, { method: 'PUT' })
    await scope.win.fetch?.({ url: 'https://portal.example/c', method: 'GET' })
    expect(posted.map((message) => message.url)).toEqual(['https://portal.example/a', 'https://portal.example/b'])
  })

  test('wraps sendBeacon', () => {
    const { posted, scope } = makeScope()
    installDataSentObserver(scope)
    const navigator_ = scope.win.navigator
    if (navigator_?.sendBeacon === undefined) throw new Error('fixture broken')
    expect(navigator_.sendBeacon('https://portal.example/track')).toBe(true)
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ source: OBSERVE_MESSAGE_SOURCE, kind: 'beacon', url: 'https://portal.example/track' })
  })

  test('reports form submissions (capture phase, passive — the form still submits)', () => {
    const { posted, scope } = makeScope()
    installDataSentObserver(scope)
    const doc = scope.doc
    if (doc === undefined) throw new Error('fixture broken')
    const form = doc.createElement('form')
    form.setAttribute('action', '/signin')
    form.setAttribute('method', 'post')
    doc.body.appendChild(form)
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ source: OBSERVE_MESSAGE_SOURCE, kind: 'form-submit', url: '/signin' })
  })

  test('a second installation is a no-op (no double patching, no double reporting)', async () => {
    const { posted, scope } = makeScope()
    expect(installDataSentObserver(scope)).toBe(true)
    expect(installDataSentObserver(scope)).toBe(false)
    await scope.win.fetch?.('https://portal.example/once', { method: 'POST' })
    expect(posted).toHaveLength(1)
  })

  test('window.open reports the opened address (not as data sent) and calls through', () => {
    const { posted, scope } = makeScope(document.implementation.createHTMLDocument('opener'))
    const opened: unknown[] = []
    ;(scope.win as { open?: (...args: unknown[]) => unknown }).open = (...args: unknown[]) => {
      opened.push(args)
      return null
    }
    installDataSentObserver(scope)
    scope.win.open?.('https://invoice.stripe.example/i/1#abc', '_blank')
    expect(opened).toEqual([['https://invoice.stripe.example/i/1#abc', '_blank', undefined]])
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ source: OPEN_MESSAGE_SOURCE, url: 'https://invoice.stripe.example/i/1#abc' })
    expect(parseDataSentMessage(posted[0])).toBeNull()
    expect(parseOpenedUrlMessage(posted[0])).toMatchObject({ url: 'https://invoice.stripe.example/i/1#abc' })
    scope.win.open?.() // a blank window: nothing to report
    expect(posted).toHaveLength(1)
  })

  test('a click on a new-tab link reports its address; a same-tab link does not', () => {
    const doc = document.implementation.createHTMLDocument('links')
    const { posted, scope } = makeScope(doc)
    installDataSentObserver(scope)
    const newTab = doc.createElement('a')
    newTab.setAttribute('href', 'https://pay.example/invoice/7')
    newTab.setAttribute('target', '_blank')
    const inner = doc.createElement('span')
    newTab.appendChild(inner)
    const sameTab = doc.createElement('a')
    sameTab.setAttribute('href', 'https://portal.example/credits')
    doc.body.append(newTab, sameTab)
    sameTab.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    inner.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(posted).toEqual([expect.objectContaining({ source: OPEN_MESSAGE_SOURCE, url: 'https://pay.example/invoice/7' })])
  })

  test('the marker lands on the injected holder', () => {
    const { scope } = makeScope()
    installDataSentObserver(scope)
    expect(scope.markerHolder?.[DATA_SENT_MARKER]).toBe(true)
  })
})

describe('openedUrlsSince', () => {
  test('only addresses opened at or after the moment, oldest first', () => {
    const feed = [
      { url: 'https://a.example/', at: '2026-12-15T10:00:00.000Z' },
      { url: 'https://b.example/', at: '2026-12-15T10:00:05.000Z' },
      { url: 'https://c.example/', at: '2026-12-15T10:00:09.000Z' },
    ]
    expect(openedUrlsSince(feed, '2026-12-15T10:00:05.000Z')).toEqual(['https://b.example/', 'https://c.example/'])
    expect(openedUrlsSince(feed, 'not a time')).toEqual([])
  })

  test('the guard refuses other sources and non-web addresses', () => {
    expect(parseOpenedUrlMessage({ source: OPEN_MESSAGE_SOURCE, url: 'javascript:alert(1)', at: '2026-12-15T10:00:00.000Z' })).toBeNull()
    expect(parseOpenedUrlMessage({ source: OBSERVE_MESSAGE_SOURCE, url: 'https://a.example/', at: '2026-12-15T10:00:00.000Z' })).toBeNull()
  })
})

describe('couldChangeSomething', () => {
  test('reads never; writes do, unclear cases included', () => {
    expect(['GET', 'head', 'OPTIONS'].some((method) => couldChangeSomething(method, 'https://portal.example/x'))).toBe(false)
    expect(['POST', 'put', 'PATCH', 'DELETE', 'unknown'].every((method) => couldChangeSomething(method, 'https://portal.example/x'))).toBe(true)
    expect(couldChangeSomething('POST', undefined)).toBe(true)
    expect(couldChangeSomething('POST', '/api/save', 'https://portal.example/page')).toBe(true)
  })

  test('known analytics do not count; a look-alike host does', () => {
    expect(couldChangeSomething('POST', 'https://www.google-analytics.com/g/collect')).toBe(false)
    expect(couldChangeSomething('POST', 'https://eu.i.posthog.com/e/')).toBe(false)
    expect(couldChangeSomething('POST', 'https://notposthog.com/e/')).toBe(true)
  })
})
