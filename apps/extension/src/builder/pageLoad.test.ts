import { describe, expect, test } from 'vitest'
import { LOAD_GRACE_MS, waitForLoadedPage, type PageLoadDeps } from './pageLoad'

/** A tab that loads for `loadsFor` ms: until then the old page answers, afterwards the new one. */
function tab(loadsFor: number): PageLoadDeps {
  let time = 0
  return {
    frameUrl: async () => (time < loadsFor ? 'https://x.example/old' : 'https://x.example/new'),
    loading: async () => time < loadsFor,
    wait: async (ms) => {
      time += ms
    },
    now: () => time,
  }
}

describe('waiting for a navigation', () => {
  test('the old page answering while the new one loads is not taken', async () => {
    expect(await waitForLoadedPage(tab(3000), 20_000)).toBe('https://x.example/new')
  })

  test('a page that never finishes loading is taken as it is', async () => {
    expect(await waitForLoadedPage(tab(Number.POSITIVE_INFINITY), 20_000)).toBe('https://x.example/old')
    const slow = tab(Number.POSITIVE_INFINITY)
    await waitForLoadedPage(slow, 20_000)
    expect(slow.now()).toBeGreaterThanOrEqual(LOAD_GRACE_MS)
  })

  test('null when no frame answers in time', async () => {
    expect(await waitForLoadedPage({ ...tab(0), frameUrl: async () => null }, 2000)).toBeNull()
  })
})
