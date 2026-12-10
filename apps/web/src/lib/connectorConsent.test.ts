/**
 * Pure connector-surface logic tests (add-chat-connector task 3.1): the
 * consent query parser, the pinned can/cannot + retention copy, the consent
 * POST body, and the Connected-chat-apps list/revoke copy. Plain Node — no
 * react, no DOM (ApiError is constructed directly).
 */

import { describe, expect, test } from 'vitest'
import { ApiError } from './api'
import {
  AUTHORIZE_RESUME_BASE,
  CONSENT_CANNOT_DO,
  CONSENT_CAN_DO,
  CONSENT_FALLBACK_APP_NAME,
  CONSENT_INVALID_MESSAGE,
  CONSENT_RETENTION_SENTENCE,
  CONNECTED_APPS_EMPTY,
  REVOKE_ALREADY_GONE_NOTICE,
  buildAuthorizeResumeUrl,
  buildConsentBody,
  consentDecisionErrorMessage,
  connectorAppLastUsedLabel,
  isOAuthAuthorizeQuery,
  isRevokeNotFound,
  parseConsentQuery,
  revokeConnectorAppConfirmMessage,
  revokeConnectorAppDoneMessage,
} from './connectorConsent'

/* The shape of the plugin's consent redirect (tests/connector-oauth.test.ts):
 * the FULL signed authorize query, extras included. */
const SIGNED_QUERY =
  'response_type=code&client_id=mcp_abc123&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback' +
  '&scope=drafting%20offline_access&state=flow-state&code_challenge=CHALLENGE&code_challenge_method=S256' +
  '&resource=https%3A%2F%2Fexample.test%2Fmcp&exp=1765363300&iat=1765363000&sig=hmac'

describe('parseConsentQuery', () => {
  test('the full signed authorize query parses to the display view', () => {
    expect(parseConsentQuery(SIGNED_QUERY)).toEqual({
      clientId: 'mcp_abc123',
      clientName: CONSENT_FALLBACK_APP_NAME,
      callbackHost: 'claude.ai',
      state: 'flow-state',
      scope: 'drafting offline_access',
    })
  })

  test('client_name is used when present', () => {
    const view = parseConsentQuery(`${SIGNED_QUERY}&client_name=${encodeURIComponent('Claude')}`)
    expect(view?.clientName).toBe('Claude')
  })

  test('a blank client_name falls back, never renders an empty name', () => {
    expect(parseConsentQuery(`${SIGNED_QUERY}&client_name=`)?.clientName).toBe(CONSENT_FALLBACK_APP_NAME)
    expect(parseConsentQuery(`${SIGNED_QUERY}&client_name=%20%20`)?.clientName).toBe(CONSENT_FALLBACK_APP_NAME)
  })

  test('the callback host is the redirect_uri hostname — ports stripped (Claude Code loopback)', () => {
    expect(parseConsentQuery(SIGNED_QUERY)?.callbackHost).toBe('claude.ai')
    const loopback = parseConsentQuery(
      SIGNED_QUERY.replace('redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback', `redirect_uri=${encodeURIComponent('http://localhost:8765/callback')}`),
    )
    expect(loopback?.callbackHost).toBe('localhost')
  })

  test('missing required params are null — no guessed consent', () => {
    expect(parseConsentQuery('')).toBeNull()
    expect(parseConsentQuery('redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=s&code_challenge=c')).toBeNull() // no client_id
    expect(parseConsentQuery('client_id=x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&code_challenge=c')).toBeNull() // no state
    expect(parseConsentQuery(`client_id=x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=s`)).toBeNull() // no code_challenge
  })

  test('a corrupt redirect_uri is null — the callback host cannot be shown honestly', () => {
    expect(parseConsentQuery('client_id=x&redirect_uri=not-a-url&state=s&code_challenge=c')).toBeNull()
  })

  test('blank required params count as missing (same rule as the router)', () => {
    expect(parseConsentQuery('client_id=&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=s&code_challenge=c')).toBeNull()
    expect(parseConsentQuery('client_id=x&redirect_uri=&state=s&code_challenge=c')).toBeNull()
  })

  test('scope and resource are optional for display', () => {
    const bare = parseConsentQuery('client_id=x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=s&code_challenge=c')
    expect(bare?.scope).toBeNull()
    expect(bare?.clientId).toBe('x')
  })
})

describe('buildConsentBody', () => {
  test('the query goes through VERBATIM — never rebuilt or re-encoded', () => {
    const weird = 'a=1&b=x%20y&c=&d=%2B'
    expect(buildConsentBody(true, weird)).toEqual({ accept: true, oauth_query: weird })
    expect(buildConsentBody(false, SIGNED_QUERY)).toEqual({ accept: false, oauth_query: SIGNED_QUERY })
  })

  test('a blank query is refused — nothing honest to send back', () => {
    expect(buildConsentBody(true, '')).toBeNull()
    expect(buildConsentBody(true, '   ')).toBeNull()
  })
})

describe('the pinned consent copy', () => {
  test('WHAT IT CAN DO — exactly the connector tool surface (teaching-loop spec)', () => {
    expect(CONSENT_CAN_DO).toEqual([
      'See the recordings you explicitly shared from the extension.',
      'Read the workflow drafting guide.',
      'Send a drafted workflow to your computer as a draft — for your approval.',
    ])
  })

  test('WHAT IT CANNOT DO — nothing that approves, runs, schedules, or reads results', () => {
    expect(CONSENT_CANNOT_DO).toEqual([
      'Approve or change anything.',
      'Run or schedule workflows.',
      'Read your run results, files, credentials, or anything else in your account.',
    ])
  })

  test('the retention sentence names all three deletion triggers', () => {
    expect(CONSENT_RETENTION_SENTENCE).toBe(
      'Shared recordings are deleted when your draft arrives (within an hour), when you delete the share, or after 30 days.',
    )
  })

  test('the invalid-link sentence is the pinned plain line', () => {
    expect(CONSENT_INVALID_MESSAGE).toBe('This consent link is no longer valid — start again from your chat app.')
  })
})

describe('consentDecisionErrorMessage', () => {
  test('always retryable — nothing was decided server-side', () => {
    expect(consentDecisionErrorMessage(new ApiError('nope (HTTP 500)', 500, 'http-500'))).toBe(
      'The answer could not be sent — nothing was decided yet, so you can try again. (nope (HTTP 500))',
    )
    expect(consentDecisionErrorMessage(new Error('Network request failed: offline'))).toContain('you can try again.')
  })

  test('a non-Error still gets the plain retry line', () => {
    expect(consentDecisionErrorMessage('junk')).toBe(
      'The answer could not be sent — nothing was decided yet, so you can try again.',
    )
  })
})

describe('connectorAppLastUsedLabel', () => {
  const now = Date.parse('2026-12-10T12:00:00Z')

  test('null (never used) reads as the plain word "never"', () => {
    expect(connectorAppLastUsedLabel(null, now)).toBe('never')
  })

  test('a past stamp reads as the shared relative time', () => {
    expect(connectorAppLastUsedLabel('2026-12-10T11:55:00Z', now)).toBe('5 minutes ago')
    expect(connectorAppLastUsedLabel('2026-12-09T12:00:00Z', now)).toBe('1 day ago')
  })
})

describe('revoke copy', () => {
  test('the confirm message names the app and the immediate sign-out', () => {
    const message = revokeConnectorAppConfirmMessage('Claude')
    expect(message).toContain('Claude')
    expect(message).toContain('signed out immediately')
    expect(message).toContain('its next request is refused')
  })

  test('the done notice states the guarantee (design decision 7)', () => {
    expect(revokeConnectorAppDoneMessage('Claude')).toBe(
      'Revoked Claude. It is signed out immediately — its next request is refused.',
    )
  })

  test('the empty state points at the extension flow', () => {
    expect(CONNECTED_APPS_EMPTY).toBe(
      'No chat apps connected. Connecting happens from the extension’s “Draft in my chat” flow — nothing to do here.',
    )
  })

  test('the 404 notice is soft — "already disconnected", not an error', () => {
    expect(REVOKE_ALREADY_GONE_NOTICE).toBe('That app was already disconnected — the list is refreshed.')
  })
})

describe('isRevokeNotFound', () => {
  test('the revoke route\'s pinned 404 is true; everything else is false', () => {
    expect(isRevokeNotFound(new ApiError('connector-app-not-found (HTTP 404)', 404, 'connector-app-not-found'))).toBe(true)
    expect(isRevokeNotFound(new ApiError('forbidden (HTTP 403)', 403, 'forbidden'))).toBe(false)
    expect(isRevokeNotFound(new Error('plain'))).toBe(false)
    expect(isRevokeNotFound(undefined)).toBe(false)
  })
})

describe('the sign-in resume (backend contract 1)', () => {
  /* The plugin drops the user on /signin with exactly this shape (the FULL
   * signed authorize query; tests/connector-oauth.test.ts pins it). */
  const SIGNED =
    'response_type=code&client_id=mcp_abc123&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback' +
    '&scope=drafting%20offline_access&state=flow-state&code_challenge=CHALLENGE&code_challenge_method=S256' +
    '&resource=https%3A%2F%2Fexample.test%2Fmcp&exp=1765363300&iat=1765363000&sig=hmac'

  test('the plugin-shaped sign-in query is detected (leading ? optional)', () => {
    expect(isOAuthAuthorizeQuery(SIGNED)).toBe(true)
    expect(isOAuthAuthorizeQuery(`?${SIGNED}`)).toBe(true)
    expect(isOAuthAuthorizeQuery(SIGNED.replace('code_challenge_method=S256', 'code_challenge_method=plain'))).toBe(true)
  })

  test('junk and partial queries are not an OAuth sign-in', () => {
    expect(isOAuthAuthorizeQuery('')).toBe(false)
    expect(isOAuthAuthorizeQuery('?')).toBe(false)
    expect(isOAuthAuthorizeQuery('?foo=bar')).toBe(false)
    expect(isOAuthAuthorizeQuery('?client_id=x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx')).toBe(false) // no code_challenge
    expect(isOAuthAuthorizeQuery('?client_id=x&code_challenge=c')).toBe(false) // no redirect_uri
    expect(isOAuthAuthorizeQuery('?redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&code_challenge=c')).toBe(false) // no client_id
  })

  test('blank required params count as missing (same rule as the router)', () => {
    expect(isOAuthAuthorizeQuery('?client_id=&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&code_challenge=c')).toBe(false)
    expect(isOAuthAuthorizeQuery('?client_id=x&redirect_uri=&code_challenge=c')).toBe(false)
    expect(isOAuthAuthorizeQuery('?client_id=x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&code_challenge=')).toBe(false)
  })

  test('buildAuthorizeResumeUrl concatenates byte-for-byte — encoding and extras survive', () => {
    // A raw space inside a value must NOT be re-encoded; %20 must NOT be touched.
    const withSpaces = 'client_id=mcp 1&code_challenge=c&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx&state=a%20b'
    expect(buildAuthorizeResumeUrl(withSpaces)).toBe(`${AUTHORIZE_RESUME_BASE}?${withSpaces}`)
    expect(buildAuthorizeResumeUrl(`?${SIGNED}`)).toBe(`/api/auth/oauth2/authorize?${SIGNED}`)
  })

  test('not an OAuth sign-in → null, so the caller keeps its normal target', () => {
    expect(buildAuthorizeResumeUrl('')).toBeNull()
    expect(buildAuthorizeResumeUrl('?foo=bar')).toBeNull()
    expect(buildAuthorizeResumeUrl('?client_id=x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fx')).toBeNull()
  })
})
