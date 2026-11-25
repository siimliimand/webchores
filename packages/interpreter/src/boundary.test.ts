import { describe, expect, test } from 'vitest'
import { assertWithinSites, checkUrlAllowed } from './boundary'

const DOMAINS = ['portal.example.com']

describe('checkUrlAllowed', () => {
  test('the exact host of a declared domain is allowed', () => {
    expect(checkUrlAllowed('https://portal.example.com/list?x=1', DOMAINS)).toEqual({ allowed: true })
  })

  test('a subdomain of a declared domain is allowed', () => {
    expect(checkUrlAllowed('https://www.portal.example.com/list', DOMAINS)).toEqual({ allowed: true })
    expect(checkUrlAllowed('https://a.b.portal.example.com/x', DOMAINS)).toEqual({ allowed: true })
  })

  test('an undeclared host is refused, naming it', () => {
    const result = checkUrlAllowed('https://other.example.org/report', DOMAINS)
    expect(result).toEqual({ allowed: false, host: 'other.example.org' })
  })

  test('a host that merely ends with the domain string is refused (suffix trick)', () => {
    expect(checkUrlAllowed('https://evilexample.com/', DOMAINS)).toEqual({ allowed: false, host: 'evilexample.com' })
    expect(checkUrlAllowed('https://portal.example.com.evil.io/', DOMAINS)).toEqual({
      allowed: false,
      host: 'portal.example.com.evil.io',
    })
  })

  test('comparison is case-insensitive on both sides', () => {
    expect(checkUrlAllowed('https://PORTAL.EXAMPLE.COM/', DOMAINS)).toEqual({ allowed: true })
    expect(checkUrlAllowed('https://portal.example.com/', ['PORTAL.EXAMPLE.COM'])).toEqual({ allowed: true })
  })

  test('an unparseable URL fails closed', () => {
    expect(checkUrlAllowed('not a url', DOMAINS)).toEqual({ allowed: false, host: '' })
    expect(checkUrlAllowed('', DOMAINS)).toEqual({ allowed: false, host: '' })
  })
})

describe('assertWithinSites', () => {
  test('a tab on a declared domain is fine', () => {
    expect(assertWithinSites('https://portal.example.com/list', DOMAINS)).toEqual({ ok: true })
  })

  test('a tab that redirected off-site is refused, naming the domain', () => {
    const result = assertWithinSites('https://login.provider.example/signin', DOMAINS)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('OFF_SITE')
    expect(result.host).toBe('login.provider.example')
    expect(result.message).toContain('login.provider.example')
    expect(result.message).toContain('portal.example.com')
  })

  test('an unparseable tab URL is refused', () => {
    const result = assertWithinSites('about:blank^', DOMAINS)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('OFF_SITE')
    expect(result.host).toBe('')
  })
})
