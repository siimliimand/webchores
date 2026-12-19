import { beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { acceptConnect, CONNECT_WINDOW_MS, startConnect } from './connect'

const ORIGIN = 'https://webchores.example'
const PAGE = `${ORIGIN}/connect`

describe('the connection request', () => {
  let pair: ReturnType<typeof vi.fn<(code: string) => Promise<{ ok: boolean; error?: string }>>>
  const deps = (now = 1000, connected = false) => ({ now, pair, isConnected: async () => connected })
  const start = () => startConnect({ now: 0, webOrigin: ORIGIN, extensionId: 'abc' })

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    pair = vi.fn(async () => ({ ok: true }))
  })

  test('opens /connect with the id and nonce in the fragment only', async () => {
    const { url, nonce } = await start()
    const parsed = new URL(url)
    expect(parsed.pathname).toBe('/connect')
    expect(parsed.search).toBe('')
    expect(new URLSearchParams(parsed.hash.slice(1)).get('nonce')).toBe(nonce)
    expect(new URLSearchParams(parsed.hash.slice(1)).get('ext')).toBe('abc')
  })

  test('pairs once with the code of the started request', async () => {
    const { nonce } = await start()
    await expect(acceptConnect({ nonce, code: 'ABCD-2345' }, `${PAGE}#x`, deps())).resolves.toEqual({ ok: true })
    expect(pair).toHaveBeenCalledWith('ABCD-2345')
    await expect(acceptConnect({ nonce, code: 'ABCD-2345' }, PAGE, deps())).resolves.toMatchObject({ reason: 'not-started' })
    expect(pair).toHaveBeenCalledTimes(1)
  })

  test('two copies of the answer arriving together pair once', async () => {
    const { nonce } = await start()
    const answers = await Promise.all([1, 2].map(() => acceptConnect({ nonce, code: 'ABCD-2345' }, PAGE, deps())))
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1)
    expect(pair).toHaveBeenCalledTimes(1)
  })

  test('refuses a wrong page and keeps the request for the real one', async () => {
    const { nonce } = await start()
    for (const sender of ['https://evil.example/connect', `${ORIGIN}/google-file`, undefined, 'not a url']) {
      await expect(acceptConnect({ nonce, code: 'ABCD-2345' }, sender, deps())).resolves.toMatchObject({ reason: 'wrong-page' })
    }
    expect(pair).not.toHaveBeenCalled()
    await expect(acceptConnect({ nonce, code: 'ABCD-2345' }, PAGE, deps())).resolves.toEqual({ ok: true })
  })

  test('refuses an old request', async () => {
    const { nonce } = await start()
    await expect(acceptConnect({ nonce, code: 'ABCD-2345' }, PAGE, deps(CONNECT_WINDOW_MS + 1))).resolves.toMatchObject({ reason: 'too-old' })
    expect(pair).not.toHaveBeenCalled()
  })

  test('refuses when nothing was started, and another nonce', async () => {
    await expect(acceptConnect({ nonce: 'x', code: 'ABCD-2345' }, PAGE, deps())).resolves.toMatchObject({ reason: 'not-started' })
    await start()
    await expect(acceptConnect({ nonce: 'other', code: 'ABCD-2345' }, PAGE, deps())).resolves.toMatchObject({ reason: 'not-started' })
    expect(pair).not.toHaveBeenCalled()
  })

  test('never replaces an existing connection', async () => {
    const { nonce } = await start()
    await expect(acceptConnect({ nonce, code: 'ABCD-2345' }, PAGE, deps(1000, true))).resolves.toMatchObject({ reason: 'already-connected' })
    expect(pair).not.toHaveBeenCalled()
  })

  test('a bad code and a failed pairing are told plainly and use the request up', async () => {
    const first = await start()
    await expect(acceptConnect({ nonce: first.nonce, code: 'nope' }, PAGE, deps())).resolves.toMatchObject({ reason: 'bad-code' })
    const second = await start()
    pair.mockResolvedValueOnce({ ok: false, error: 'The code expired.' })
    await expect(acceptConnect({ nonce: second.nonce, code: 'ABCD2345' }, PAGE, deps())).resolves.toEqual({ ok: false, reason: 'pair-failed', message: 'The code expired.' })
  })
})
