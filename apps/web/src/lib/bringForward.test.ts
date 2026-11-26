/**
 * Pure decision-logic tests for the bring-forward landing page (task 6.3):
 * query parsing → action plan → send outcome → view sentence. Plain Node —
 * the `chrome` runtime arrives injected, so every branch runs without a
 * browser.
 */

import { describe, expect, test } from 'vitest'
import {
  FALLBACK_TEXT,
  OK_TEXT,
  detectSendMessage,
  outcomeView,
  parseSearchParams,
  planBringForward,
  sendMessageToExtension,
  type ExternalChromeRuntime,
} from './bringForward'

/* ------------------------------------------------------------------ */
/* parseSearchParams                                                   */
/* ------------------------------------------------------------------ */

describe('parseSearchParams', () => {
  test('reads ext and site from the link contract format', () => {
    expect(parseSearchParams('?ext=abcdefghijklmnop&site=portal.supplier.example')).toEqual({
      ext: 'abcdefghijklmnop',
      site: 'portal.supplier.example',
    })
  })

  test('handles a bare search string and missing params', () => {
    expect(parseSearchParams('ext=abc')).toEqual({ ext: 'abc', site: null })
    expect(parseSearchParams('')).toEqual({ ext: null, site: null })
  })

  test('blank values count as absent', () => {
    expect(parseSearchParams('?ext=%20&site=')).toEqual({ ext: null, site: null })
  })
})

/* ------------------------------------------------------------------ */
/* planBringForward                                                    */
/* ------------------------------------------------------------------ */

describe('planBringForward', () => {
  const params = { ext: 'ext-id-1', site: 'portal.supplier.example' }

  test('Chrome with the extension: send the bring-window-forward message', () => {
    const plan = planBringForward({ params, hasSendMessage: true })
    expect(plan).toEqual({
      kind: 'send',
      extId: 'ext-id-1',
      message: { type: 'bring-window-forward', site: 'portal.supplier.example' },
    })
  })

  test('no ext in the link: fallback before anything else (nobody to message)', () => {
    const plan = planBringForward({ params: { ext: null, site: params.site }, hasSendMessage: true })
    expect(plan).toEqual({ kind: 'fallback', reason: 'missing-extension-id' })
  })

  test('no chrome.runtime.sendMessage (other browser, or extension/origin pair missing): fallback', () => {
    const plan = planBringForward({ params, hasSendMessage: false })
    expect(plan).toEqual({ kind: 'fallback', reason: 'outside-chrome' })
  })

  test('ext present but site missing: fallback (the external message requires a site)', () => {
    const plan = planBringForward({ params: { ext: 'ext-id-1', site: null }, hasSendMessage: true })
    expect(plan).toEqual({ kind: 'fallback', reason: 'missing-site' })
  })

  test('detectSendMessage reads the injected global, not a hardcoded true', () => {
    expect(detectSendMessage()).toBe(false) // plain Node: no chrome global
  })
})

/* ------------------------------------------------------------------ */
/* sendMessageToExtension                                              */
/* ------------------------------------------------------------------ */

function runtimeWithReply(reply: unknown, lastErrorMessage?: string): ExternalChromeRuntime {
  return {
    ...(lastErrorMessage !== undefined ? { lastError: { message: lastErrorMessage } } : {}),
    sendMessage: (_extensionId: string, _message: unknown, callback: (reply: unknown) => void) => {
      callback(reply)
    },
  }
}

describe('sendMessageToExtension', () => {
  const message = { type: 'bring-window-forward', site: 'portal.supplier.example' } as const

  test('a well-formed reply resolves with it — ok and not-ok both pass through', async () => {
    const ok = await sendMessageToExtension('ext-1', message, runtimeWithReply({ type: 'bring-window-forward-result', ok: true }))
    expect(ok).toEqual({ ok: true, reply: { type: 'bring-window-forward-result', ok: true } })

    const refused = await sendMessageToExtension(
      'ext-1',
      message,
      runtimeWithReply({ type: 'bring-window-forward-result', ok: false, error: 'no window' }),
    )
    expect(refused).toEqual({ ok: true, reply: { type: 'bring-window-forward-result', ok: false, error: 'no window' } })
  })

  test('chrome.runtime.lastError (wrong id, receiving end gone) is an honest failure, never a throw', async () => {
    const outcome = await sendMessageToExtension('ext-1', message, runtimeWithReply(undefined, 'Could not establish connection.'))
    expect(outcome).toEqual({ ok: false, error: 'Could not establish connection.' })
  })

  test('a malformed or missing reply is a failure, not a fake success', async () => {
    expect(await sendMessageToExtension('ext-1', message, runtimeWithReply(undefined))).toEqual({ ok: false, error: null })
    expect(await sendMessageToExtension('ext-1', message, runtimeWithReply({ type: 'something-else' }))).toEqual({ ok: false, error: null })
    expect(await sendMessageToExtension('ext-1', message, runtimeWithReply(null))).toEqual({ ok: false, error: null })
  })

  test('a throwing sendMessage is caught (no browser in Node, no runtime at all)', async () => {
    const throwing: ExternalChromeRuntime = {
      sendMessage: () => {
        throw new Error('sync boom')
      },
    }
    expect(await sendMessageToExtension('ext-1', message, throwing)).toEqual({ ok: false, error: 'sync boom' })
    expect(await sendMessageToExtension('ext-1', message, undefined)).toEqual({ ok: false, error: null })
  })
})

/* ------------------------------------------------------------------ */
/* outcomeView                                                         */
/* ------------------------------------------------------------------ */

describe('outcomeView', () => {
  test('ok says the window came forward', () => {
    expect(outcomeView({ state: 'ok' })).toEqual({ status: 'ok', text: OK_TEXT })
    expect(OK_TEXT).toBe('The automation window was brought forward.')
  })

  test('working shows the in-flight sentence', () => {
    expect(outcomeView({ state: 'working' }).status).toBe('working')
  })

  test('error carries the browser detail when there is one, guidance when not', () => {
    const withDetail = outcomeView({ state: 'error', detail: 'Could not establish connection.' })
    expect(withDetail.status).toBe('error')
    expect(withDetail.text).toContain('Could not establish connection.')

    const bare = outcomeView({ state: 'error' })
    expect(bare.status).toBe('error')
    expect(bare.text).toContain('not brought forward')
    expect(bare.text).toContain('side panel')
  })

  test('fallback is the honest out-of-Chrome sentence (design 10)', () => {
    const view = outcomeView({ state: 'fallback' })
    expect(view).toEqual({ status: 'fallback', text: FALLBACK_TEXT })
    expect(FALLBACK_TEXT).toBe(
      'Open Chrome on your computer and sign in — the automation window can be brought forward from the side panel.',
    )
  })
})
