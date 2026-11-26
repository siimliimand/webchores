import { describe, expect, test } from 'vitest'
import { DEFAULT_BACKEND_URL } from './config'
import { MAX_UNINSTALL_URL_LENGTH, UNINSTALL_PATH, buildUninstallUrl, computeUninstallUrl } from './uninstall'

/**
 * The uninstall capability URL (task 9.12): pure decision logic — no storage,
 * no chrome.*. The background's refreshUninstallUrl feeds these functions the
 * stored settings and hands the result to browser.runtime.setUninstallURL.
 */

const TOKEN = 'a'.repeat(43) // the device-token shape: 32 bytes base64url

describe('buildUninstallUrl (task 9.12)', () => {
  test('builds the capability URL against the default backend origin', () => {
    const url = buildUninstallUrl(DEFAULT_BACKEND_URL, TOKEN)
    expect(url).toBe(`${DEFAULT_BACKEND_URL}${UNINSTALL_PATH}?token=${TOKEN}`)
    expect(url?.startsWith('https://')).toBe(true)
    expect(url?.length).toBeLessThanOrEqual(MAX_UNINSTALL_URL_LENGTH)
  })

  test('a 43-char token keeps the URL well under the 255-char limit', () => {
    const url = buildUninstallUrl('https://backend.example.invalid', TOKEN)!
    expect(url.length).toBeLessThanOrEqual(255)
    expect(url).toBe(`https://backend.example.invalid${UNINSTALL_PATH}?token=${TOKEN}`)
  })

  test('custom backend URLs are honoured and trailing slashes are trimmed', () => {
    expect(buildUninstallUrl('https://api.example.com/', TOKEN)).toBe(
      `https://api.example.com${UNINSTALL_PATH}?token=${TOKEN}`,
    )
    // Local http is the dev exception.
    expect(buildUninstallUrl('http://localhost:3000', TOKEN)).toBe(
      `http://localhost:3000${UNINSTALL_PATH}?token=${TOKEN}`,
    )
    expect(buildUninstallUrl('http://127.0.0.1:3000/', TOKEN)).toBe(
      `http://127.0.0.1:3000${UNINSTALL_PATH}?token=${TOKEN}`,
    )
  })

  test('refuses non-https, non-local origins (Chrome requires https)', () => {
    expect(buildUninstallUrl('http://backend.example.invalid', TOKEN)).toBeNull()
    expect(buildUninstallUrl('ftp://backend.example.invalid', TOKEN)).toBeNull()
    expect(buildUninstallUrl('chrome-extension://abc', TOKEN)).toBeNull()
    expect(buildUninstallUrl('', TOKEN)).toBeNull()
  })

  test('refuses an empty token and overlong URLs', () => {
    expect(buildUninstallUrl(DEFAULT_BACKEND_URL, '')).toBeNull()
    // A contrived 255+ URL (long path prefix) must be refused, not truncated.
    const longBase = `https://${'a'.repeat(260)}.example.invalid`
    expect(buildUninstallUrl(longBase, TOKEN)).toBeNull()
  })
})

describe('computeUninstallUrl — the wiring seam (task 9.12)', () => {
  test('paired with the default origin → the URL string', () => {
    expect(computeUninstallUrl({ deviceToken: TOKEN })).toBe(
      `${DEFAULT_BACKEND_URL}${UNINSTALL_PATH}?token=${TOKEN}`,
    )
  })

  test('paired with a custom backendUrl setting → URL against it', () => {
    expect(computeUninstallUrl({ deviceToken: TOKEN, backendUrl: 'http://localhost:3000' })).toBe(
      `http://localhost:3000${UNINSTALL_PATH}?token=${TOKEN}`,
    )
  })

  test('unpaired / token cleared → EMPTY STRING (the caller clears the URL)', () => {
    expect(computeUninstallUrl({})).toBe('')
    expect(computeUninstallUrl({ deviceToken: '' })).toBe('')
    expect(computeUninstallUrl({ deviceToken: undefined, backendUrl: 'https://ok.example' })).toBe('')
  })

  test('paired but no valid URL → null (leave the current URL untouched)', () => {
    expect(computeUninstallUrl({ deviceToken: TOKEN, backendUrl: 'http://insecure.example' })).toBeNull()
    expect(computeUninstallUrl({ deviceToken: TOKEN, backendUrl: '' })).toBeNull()
  })
})
