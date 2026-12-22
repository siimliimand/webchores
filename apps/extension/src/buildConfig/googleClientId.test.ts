import { describe, expect, test } from 'vitest'
import { dotenvValue, googleClientId } from './googleClientId'

const ROOT = process.cwd()
const noFile = () => null

describe('googleClientId', () => {
  test('the environment wins', () => {
    expect(googleClientId({ env: { BWA_GOOGLE_CLIENT_ID: ' a.apps ' }, cwd: ROOT, read: () => 'BWA_GOOGLE_CLIENT_ID=b' })).toBe('a.apps')
  })

  test('falls back to the repo-root .env', () => {
    const read = (path: string) => (path.endsWith('.env') ? '# x\nOTHER=1\nBWA_GOOGLE_CLIENT_ID="b.apps"\n' : null)
    expect(googleClientId({ env: {}, cwd: ROOT, read })).toBe('b.apps')
  })

  test('a build without a client id fails', () => {
    expect(() => googleClientId({ env: {}, cwd: ROOT, read: noFile })).toThrow(/BWA_GOOGLE_CLIENT_ID is not set/)
  })

  test('builds without Google say so', () => {
    const read = () => 'BWA_GOOGLE_CLIENT_ID=b'
    expect(googleClientId({ env: { STORE_THIN: '1', BWA_GOOGLE_CLIENT_ID: 'a' }, cwd: ROOT, read })).toBe('')
    expect(googleClientId({ env: { BWA_NO_GOOGLE: '1' }, cwd: ROOT, read })).toBe('')
    expect(googleClientId({ env: { E2E_AUTO_GRANT: '1' }, cwd: ROOT, read: noFile })).toBe('')
  })

  test('dotenvValue reads one key', () => {
    expect(dotenvValue("export K='v'\nKX=w", 'K')).toBe('v')
    expect(dotenvValue('KX=w', 'K')).toBe('')
  })
})
