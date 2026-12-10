/**
 * Router tests: every route branch, trailing slashes, query tokens, the
 * protected set, and the link builders. Plain Node — the router is pure.
 */

import { describe, expect, test } from 'vitest'
import { href, isProtectedRoute, parseRoute } from './router'

describe('parseRoute', () => {
  test('the pinned routes', () => {
    expect(parseRoute('/', '')).toEqual({ kind: 'dashboard' })
    expect(parseRoute('/account-deleted', '')).toEqual({ kind: 'account-deleted' })
    expect(parseRoute('/legal/privacy', '')).toEqual({ kind: 'legal-privacy' })
    expect(parseRoute('/legal/subprocessors', '')).toEqual({ kind: 'legal-subprocessors' })
    expect(parseRoute('/legal/terms', '')).toEqual({ kind: 'legal-terms' })
    expect(parseRoute('/signin', '')).toEqual({ kind: 'signin' })
    expect(parseRoute('/signup', '')).toEqual({ kind: 'signup' })
    expect(parseRoute('/totp', '')).toEqual({ kind: 'totp' })
    expect(parseRoute('/pairing', '')).toEqual({ kind: 'pairing' })
    expect(parseRoute('/devices', '')).toEqual({ kind: 'devices' })
    expect(parseRoute('/settings', '')).toEqual({ kind: 'settings' })
    expect(parseRoute('/billing', '?checkout=returned')).toEqual({ kind: 'billing', checkoutReturned: true })
    expect(parseRoute('/bring-forward', '?ext=abc&site=x')).toEqual({ kind: 'bring-forward' })
    // add-chat-connector 3.1: the consent route carries the query VERBATIM
    // (leading '?' dropped) — the consent POST sends it straight back.
    expect(
      parseRoute(
        '/connector/consent',
        '?response_type=code&client_id=mcp_1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=s&code_challenge=c&sig=h',
      ),
    ).toEqual({
      kind: 'connector-consent',
      oauthQuery: 'response_type=code&client_id=mcp_1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=s&code_challenge=c&sig=h',
    })
    expect(parseRoute('/connector/consent/', '?a=1')).toEqual({ kind: 'connector-consent', oauthQuery: 'a=1' })
    expect(parseRoute('/connector/consent', '')).toEqual({ kind: 'connector-consent', oauthQuery: '' })
  })

  test('billing carries the checkout-return flag from the query; blank/other counts as absent', () => {
    expect(parseRoute('/billing', '')).toEqual({ kind: 'billing', checkoutReturned: false })
    expect(parseRoute('/billing', '?checkout=returned')).toEqual({ kind: 'billing', checkoutReturned: true })
    expect(parseRoute('/billing', '?checkout=')).toEqual({ kind: 'billing', checkoutReturned: false })
    expect(parseRoute('/billing', '?checkout=other&x=1')).toEqual({ kind: 'billing', checkoutReturned: false })
    expect(parseRoute('/billing/', '')).toEqual({ kind: 'billing', checkoutReturned: false })
  })

  test('token routes read the token from the query; blank counts as absent', () => {
    expect(parseRoute('/verify-email', '?token=abc123')).toEqual({ kind: 'verify-email', token: 'abc123' })
    expect(parseRoute('/verify-email', '?token=')).toEqual({ kind: 'verify-email', token: null })
    expect(parseRoute('/verify-email', '')).toEqual({ kind: 'verify-email', token: null })
    expect(parseRoute('/reset-password', '?token=tok_1&extra=2')).toEqual({ kind: 'reset-password', token: 'tok_1' })
    expect(parseRoute('/reset-password', '')).toEqual({ kind: 'reset-password', token: null })
  })

  test('parameterised routes carry the id', () => {
    expect(parseRoute('/workflows/abc-uuid', '')).toEqual({ kind: 'workflow-runs', workflowId: 'abc-uuid' })
    expect(parseRoute('/runs/456', '')).toEqual({ kind: 'run-detail', runId: '456' })
  })

  test('empty ids are not-found, not a route with an empty id', () => {
    expect(parseRoute('/workflows/', '')).toEqual({ kind: 'not-found' })
    expect(parseRoute('/runs/', '')).toEqual({ kind: 'not-found' })
  })

  test('one trailing slash is normalised away', () => {
    expect(parseRoute('/devices/', '')).toEqual({ kind: 'devices' })
    expect(parseRoute('/', '')).toEqual({ kind: 'dashboard' })
  })

  test('unknown paths are an honest not-found', () => {
    expect(parseRoute('/nope', '')).toEqual({ kind: 'not-found' })
    expect(parseRoute('/workflows/abc/extra', '')).toEqual({ kind: 'not-found' })
    expect(parseRoute('/signin/extra', '')).toEqual({ kind: 'not-found' })
  })
})

describe('isProtectedRoute', () => {
  test('the app routes need a session; auth pages and bring-forward do not', () => {
    expect(isProtectedRoute({ kind: 'dashboard' })).toBe(true)
    expect(isProtectedRoute({ kind: 'account-deleted' })).toBe(false)
    expect(isProtectedRoute({ kind: 'legal-privacy' })).toBe(false)
    expect(isProtectedRoute({ kind: 'legal-subprocessors' })).toBe(false)
    expect(isProtectedRoute({ kind: 'legal-terms' })).toBe(false)
    expect(isProtectedRoute({ kind: 'totp' })).toBe(true)
    expect(isProtectedRoute({ kind: 'pairing' })).toBe(true)
    expect(isProtectedRoute({ kind: 'devices' })).toBe(true)
    expect(isProtectedRoute({ kind: 'settings' })).toBe(true)
    expect(isProtectedRoute({ kind: 'connector-consent', oauthQuery: 'a=1' })).toBe(true)
    expect(isProtectedRoute({ kind: 'billing', checkoutReturned: false })).toBe(true)
    expect(isProtectedRoute({ kind: 'workflow-runs', workflowId: 'w' })).toBe(true)
    expect(isProtectedRoute({ kind: 'run-detail', runId: 'r' })).toBe(true)
    expect(isProtectedRoute({ kind: 'signin' })).toBe(false)
    expect(isProtectedRoute({ kind: 'signup' })).toBe(false)
    expect(isProtectedRoute({ kind: 'verify-email', token: null })).toBe(false)
    expect(isProtectedRoute({ kind: 'reset-password', token: null })).toBe(false)
    expect(isProtectedRoute({ kind: 'bring-forward' })).toBe(false)
    expect(isProtectedRoute({ kind: 'not-found' })).toBe(false)
  })
})

describe('href', () => {
  test('the builders match the parser (round trip)', () => {
    expect(href.workflowRuns('w-1')).toBe('/workflows/w-1')
    expect(parseRoute(href.workflowRuns('w-1'), '')).toEqual({ kind: 'workflow-runs', workflowId: 'w-1' })
    expect(href.runDetail('r/1')).toBe('/runs/r%2F1')
    // The parser decodes the captured id back to the raw id.
    expect(parseRoute(href.runDetail('r/1'), '')).toEqual({ kind: 'run-detail', runId: 'r/1' })
    expect(parseRoute('/runs/r%20x', '')).toEqual({ kind: 'run-detail', runId: 'r x' })
    expect(href.signin).toBe('/signin')
    expect(href.accountDeleted).toBe('/account-deleted')
    expect(parseRoute(href.accountDeleted, '')).toEqual({ kind: 'account-deleted' })
    expect(href.legalPrivacy).toBe('/legal/privacy')
    expect(parseRoute(href.legalPrivacy, '')).toEqual({ kind: 'legal-privacy' })
    expect(href.legalSubprocessors).toBe('/legal/subprocessors')
    expect(parseRoute(href.legalSubprocessors, '')).toEqual({ kind: 'legal-subprocessors' })
    expect(href.legalTerms).toBe('/legal/terms')
    expect(parseRoute(href.legalTerms, '')).toEqual({ kind: 'legal-terms' })
    expect(href.settings).toBe('/settings')
    expect(parseRoute(href.settings, '')).toEqual({ kind: 'settings' })
    expect(href.connectorConsent).toBe('/connector/consent')
    expect(parseRoute(href.connectorConsent, '?a=1')).toEqual({ kind: 'connector-consent', oauthQuery: 'a=1' })
    expect(href.billing).toBe('/billing')
    expect(parseRoute(href.billing, '?checkout=returned')).toEqual({ kind: 'billing', checkoutReturned: true })
    expect(href.bringForward).toBe('/bring-forward')
  })
})
