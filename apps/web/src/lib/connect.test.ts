import { describe, expect, it, vi } from 'vitest'
import { ACCOUNT_CHANGED, connectDevice, isUnverifiedRefusal, parseConnectHash, planConnect, readExtensionIds, type ConnectRuntime } from './connect'
import { parseRoute, isProtectedRoute } from './router'

const params = { ext: 'abc', nonce: 'n1' }
const same = { shownUserId: 'a', currentUserId: async () => 'a' }
const runtime = (reply: unknown, lastError?: { message: string }): ConnectRuntime & { sent: unknown[] } => {
  const sent: unknown[] = []
  return {
    sent,
    lastError,
    sendMessage: (id, message, callback) => {
      sent.push({ id, message })
      callback(reply)
    },
  }
}

describe('the connect page', () => {
  it('is public and reads the request from the fragment', () => {
    const route = parseRoute('/connect', '')
    expect(route).toEqual({ kind: 'connect' })
    expect(isProtectedRoute(route)).toBe(false)
    expect(parseConnectHash('#ext=abc&nonce=n1')).toEqual(params)
    for (const bad of ['', '#ext=abc', '#nonce=n1', '?ext=abc&nonce=n1x'.slice(0, 1)]) expect(parseConnectHash(bad)).toBeNull()
  })
  const where = { hasSendMessage: true, allowedIds: ['abc'], hostname: 'webchores.com' }
  it('says to start in the extension when nothing was started', () => {
    expect(planConnect({ ...where, params: null })).toEqual({ kind: 'unavailable', reason: 'not-started' })
    expect(planConnect({ ...where, params, hasSendMessage: false })).toEqual({ kind: 'unavailable', reason: 'outside-chrome' })
    expect(planConnect({ ...where, params })).toEqual({ kind: 'ready', params })
  })
  it('gives a code only to our own extension on the real site', () => {
    const other = { ext: 'attacker', nonce: 'n1' }
    expect(planConnect({ ...where, params: other })).toEqual({ kind: 'unavailable', reason: 'unknown-extension' })
    expect(planConnect({ ...where, params, allowedIds: [] })).toEqual({ kind: 'unavailable', reason: 'unknown-extension' })
    expect(planConnect({ ...where, params: other, hostname: 'localhost' })).toMatchObject({ kind: 'ready' })
    expect(readExtensionIds({ VITE_EXTENSION_IDS: ' abc, def ,' })).toEqual(['abc', 'def'])
    expect(readExtensionIds({})).toEqual([])
  })
  it('gives no code when another account is signed in than the one shown', async () => {
    const chrome = runtime({ type: 'connect-device-result', ok: true })
    const issueCode = vi.fn(async () => ({ code: 'ABCD-2345' }))
    await expect(connectDevice({ params, shownUserId: 'a', currentUserId: async () => 'b', issueCode, runtime: chrome })).resolves.toEqual({ ok: false, error: ACCOUNT_CHANGED })
    expect(issueCode).not.toHaveBeenCalled()
    expect(chrome.sent).toEqual([])
  })
  it('recognises the refusal for an unverified email', () => {
    expect(isUnverifiedRefusal({ status: 403, code: 'EMAIL_NOT_VERIFIED' })).toBe(true)
    expect(isUnverifiedRefusal({ status: 401, code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid' })).toBe(false)
  })
  it('sends a fresh code with the nonce', async () => {
    const chrome = runtime({ type: 'connect-device-result', ok: true })
    const issueCode = vi.fn(async () => ({ code: 'ABCD-2345' }))
    await expect(connectDevice({ params, ...same, issueCode, runtime: chrome })).resolves.toEqual({ ok: true })
    expect(chrome.sent).toEqual([{ id: 'abc', message: { type: 'connect-device', nonce: 'n1', code: 'ABCD-2345' } }])
  })
  it('tells the extension’s refusal, a missing extension and a failed code', async () => {
    const issueCode = async () => ({ code: 'ABCD-2345' })
    await expect(connectDevice({ params, ...same, issueCode, runtime: runtime({ type: 'connect-device-result', ok: false, error: 'That took too long.' }) })).resolves.toEqual({ ok: false, error: 'That took too long.' })
    await expect(connectDevice({ params, ...same, issueCode, runtime: runtime(undefined, { message: 'x' }) })).resolves.toMatchObject({ ok: false })
    await expect(connectDevice({ params, ...same, issueCode, runtime: undefined })).resolves.toMatchObject({ ok: false })
    const chrome = runtime({ type: 'connect-device-result', ok: true })
    await expect(connectDevice({ params, ...same, issueCode: async () => Promise.reject(new Error('Signed out')), runtime: chrome })).resolves.toEqual({ ok: false, error: 'Signed out' })
    expect(chrome.sent).toEqual([])
  })
})
