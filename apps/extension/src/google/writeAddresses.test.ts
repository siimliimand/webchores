import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

/** Task 7.5: Google's addresses appear in ONE module; every other file reaches Google through it. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

describe('Google addresses', () => {
  const root = new URL('..', import.meta.url).pathname
  const mentions = sources(root).filter((path) => /(sheets|docs)\.googleapis\.com|googleapis\.com\/(drive|upload)/.test(readFileSync(path, 'utf8')))
  test('only google/client.ts and the test fake name them', () => {
    expect(mentions.map((path) => path.slice(root.length)).sort()).toEqual(['google/client.ts', 'google/fakeGoogle.ts'])
  })
})
