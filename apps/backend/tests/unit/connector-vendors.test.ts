import { describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/env.js'
import {
  CONNECTOR_VENDOR_IDS,
  isAllowedVendorRedirectUri,
  parseConnectorVendors,
  vendorForRedirectUri,
} from '../../src/connector/redirect-allowlist.js'

/**
 * The vendor switch (add-chatgpt-connector task 2.1, design decision 2):
 * `CONNECTOR_VENDORS` parsing (boot-validated), the vendor identity a
 * callback carries, and the enablement split — authorize-time matching is
 * vendor-gated, identity (`vendorForRedirectUri`) never is. Pure tests, no
 * DB; the authorize-time refusal is pinned over HTTP in
 * tests/connector-oauth.test.ts.
 */

const MIN_ENV = {
  DATABASE_URL: 'postgres://x/y',
  AUTH_SECRET: '0123456789abcdef0123456789abcdef',
} as const

describe('parseConnectorVendors', () => {
  it('unset or blank → the default [claude] — production changes nothing until the owner opts in', () => {
    expect(parseConnectorVendors(undefined)).toEqual(['claude'])
    expect(parseConnectorVendors('')).toEqual(['claude'])
    expect(parseConnectorVendors('   ')).toEqual(['claude'])
  })

  it('a comma list parses, trims, lowercases and de-duplicates', () => {
    expect(parseConnectorVendors('claude,chatgpt')).toEqual(['claude', 'chatgpt'])
    expect(parseConnectorVendors(' chatgpt , CHATGPT ,claude')).toEqual(['chatgpt', 'claude'])
  })

  it('an unknown id throws with the known ids named — fail at boot, never at authorize', () => {
    expect(() => parseConnectorVendors('claude,gemini')).toThrow(/unknown chat vendor "gemini"/)
    expect(() => parseConnectorVendors('claude,gemini')).toThrow(/claude, chatgpt/)
  })

  it('comma-only junk throws — set but parses to no vendor ids', () => {
    expect(() => parseConnectorVendors(' , , ')).toThrow(/parses to no vendor ids/)
  })

  it('loadEnv defaults to [claude] and parses the list on Env', () => {
    expect(loadEnv(MIN_ENV).CONNECTOR_VENDORS).toEqual(['claude'])
    expect(loadEnv({ ...MIN_ENV, CONNECTOR_VENDORS: 'claude,chatgpt' }).CONNECTOR_VENDORS).toEqual([
      'claude',
      'chatgpt',
    ])
    expect(() => loadEnv({ ...MIN_ENV, CONNECTOR_VENDORS: 'gemini' })).toThrow(/CONNECTOR_VENDORS/)
  })

  it('the known id list is exactly claude + chatgpt (Gemini is out of scope, decision-log 018/019)', () => {
    expect(CONNECTOR_VENDOR_IDS).toEqual(['claude', 'chatgpt'])
  })
})

describe('vendorForRedirectUri — identity ignores enablement', () => {
  it('names the vendor from the matched allowlisted callback', () => {
    expect(vendorForRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe('claude')
    expect(vendorForRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('chatgpt')
    // Loopback entries are Claude Code (RFC 8252, any port).
    expect(vendorForRedirectUri('http://localhost:8765/callback')).toBe('claude')
    expect(vendorForRedirectUri('http://127.0.0.1:9000/callback')).toBe('claude')
  })

  it('null for anything not on the list — no guessed vendor', () => {
    expect(vendorForRedirectUri('https://evil.example.com/callback')).toBeNull()
    expect(vendorForRedirectUri('https://chatgpt.com/connector/oauth/abc123')).toBeNull() // the callback_id form: never allowed
    expect(vendorForRedirectUri('https://claude.ai/api/mcp/auth_callback?x=1')).toBeNull() // query: never matches
    expect(vendorForRedirectUri('not a url')).toBeNull()
  })
})

describe('isAllowedVendorRedirectUri — enablement gates authorize', () => {
  it('Claude-only (the default) accepts Claude callbacks and refuses the ChatGPT callback', () => {
    const vendors = parseConnectorVendors(undefined)
    expect(isAllowedVendorRedirectUri('https://claude.ai/api/mcp/auth_callback', vendors)).toBe(true)
    expect(isAllowedVendorRedirectUri('http://localhost:8765/callback', vendors)).toBe(true)
    expect(isAllowedVendorRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect', vendors)).toBe(false)
  })

  it('claude,chatgpt accepts the stable ChatGPT callback — and still only the stable one', () => {
    const vendors = parseConnectorVendors('claude,chatgpt')
    expect(isAllowedVendorRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect', vendors)).toBe(true)
    expect(isAllowedVendorRedirectUri('https://chatgpt.com/connector/oauth/abc123', vendors)).toBe(false)
    expect(isAllowedVendorRedirectUri('https://claude.ai/api/mcp/auth_callback', vendors)).toBe(true)
  })

  it('chatgpt-only refuses Claude callbacks — vendors are switched, not accumulated', () => {
    const vendors = parseConnectorVendors('chatgpt')
    expect(isAllowedVendorRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect', vendors)).toBe(true)
    expect(isAllowedVendorRedirectUri('https://claude.ai/api/mcp/auth_callback', vendors)).toBe(false)
  })
})
