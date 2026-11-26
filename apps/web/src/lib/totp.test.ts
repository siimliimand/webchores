/**
 * Two-factor helper tests: otpauth URI parsing, the enable-response shape,
 * the sign-in challenge signal, the user flag.
 */

import { describe, expect, test } from 'vitest'
import { isTwoFactorChallenge, parseEnableResult, parseTotpUri, userTwoFactorEnabled } from './totp'

describe('parseTotpUri', () => {
  test('the backend\u2019s URI shape: issuer from the query, label split at the colon', () => {
    const info = parseTotpUri(
      'otpauth://totp/Browser%20Workflow%20Automation:ada%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Browser%20Workflow%20Automation',
    )
    expect(info).toEqual({ issuer: 'Browser Workflow Automation', accountLabel: 'ada@example.com', secret: 'JBSWY3DPEHPK3PXP' })
  })

  test('issuer falls back to the label prefix when the query lacks it', () => {
    const info = parseTotpUri('otpauth://totp/Issuer:account?secret=ABC')
    expect(info.issuer).toBe('Issuer')
    expect(info.accountLabel).toBe('account')
  })

  test('a bare label with no colon is the account label', () => {
    const info = parseTotpUri('otpauth://totp/ada@example.com?secret=ABC')
    expect(info).toEqual({ issuer: null, accountLabel: 'ada@example.com', secret: 'ABC' })
  })

  test('missing secret is null, wrong scheme degrades to all-null, garbage does not throw', () => {
    expect(parseTotpUri('otpauth://totp/a?issuer=X').secret).toBeNull()
    expect(parseTotpUri('https://example.com/x?secret=ABC')).toEqual({ issuer: null, accountLabel: null, secret: null })
    expect(parseTotpUri('otpauth://hotp/x?secret=ABC')).toEqual({ issuer: null, accountLabel: null, secret: null })
    expect(parseTotpUri('')).toEqual({ issuer: null, accountLabel: null, secret: null })
  })
})

describe('parseEnableResult', () => {
  test('the enable response: URI + one-time backup codes, secret lifted from the URI', () => {
    const view = parseEnableResult({ totpURI: 'otpauth://totp/BWA:ada@x.com?secret=SECRET123', backupCodes: ['1111-2222', '3333-4444'] })
    expect(view).toEqual({ totpURI: 'otpauth://totp/BWA:ada@x.com?secret=SECRET123', secret: 'SECRET123', backupCodes: ['1111-2222', '3333-4444'] })
  })

  test('empty or non-string URI, empty codes, non-objects are all refused', () => {
    expect(parseEnableResult(null)).toBeNull()
    expect(parseEnableResult('x')).toBeNull()
    expect(parseEnableResult({ totpURI: '', backupCodes: ['a'] })).toBeNull()
    expect(parseEnableResult({ totpURI: 'otpauth://totp/a?secret=S', backupCodes: [] })).toBeNull()
    expect(parseEnableResult({ totpURI: 'otpauth://totp/a?secret=S', backupCodes: [42] })).toBeNull()
  })
})

describe('isTwoFactorChallenge', () => {
  test('true only for {twoFactorRedirect: true} — the password was right', () => {
    expect(isTwoFactorChallenge({ twoFactorRedirect: true })).toBe(true)
    expect(isTwoFactorChallenge({ twoFactorRedirect: false })).toBe(false)
    expect(isTwoFactorChallenge(null)).toBe(false)
    expect(isTwoFactorChallenge({ user: { id: 'u' } })).toBe(false)
    expect(isTwoFactorChallenge(undefined)).toBe(false)
  })
})

describe('userTwoFactorEnabled', () => {
  test('reads the flag defensively off the session user', () => {
    expect(userTwoFactorEnabled({ twoFactorEnabled: true })).toBe(true)
    expect(userTwoFactorEnabled({ twoFactorEnabled: false })).toBe(false)
    expect(userTwoFactorEnabled({})).toBe(false)
    expect(userTwoFactorEnabled(null)).toBe(false)
  })
})
