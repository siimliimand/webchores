import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { user } from '../../src/db/schema.js'
import type { TestApp } from './test-app.js'
import { cookieHeaderFrom } from './test-app.js'
import type { TestDatabase } from './test-db.js'

/**
 * The chat connector's grant machinery (add-chat-connector tasks 2.2/2.3),
 * adapted from tests/connector-oauth.test.ts so the MCP tests drive the REAL
 * OAuth 2.1 flow: DCR → authorize (account session) → consent approval →
 * code → token (PKCE S256) → a Bearer access token with /mcp audience.
 *
 * The helpers live here (not in the OAuth tests) so the MCP suite can mint
 * tokens for SEVERAL accounts/clients without sharing mutable state with
 * that file. Nothing here edits the existing test files.
 */

/** The claude.ai callback the vendor allowlist accepts (decision-log 018 fact 5). */
export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback'

/** The canonical /mcp resource — the test env's BASE_URL + /mcp (helpers/test-app.ts). */
export const MCP_RESOURCE = 'http://localhost:3000/mcp'

/** pkce pair for tests (S256: BASE64URL(SHA256(verifier))). */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = createHash('sha256').update(`${Math.random()}`).digest('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** Decodes a JWT payload without verification (the token was just minted). */
export function jwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
}

/** RFC 7591 dynamic registration (JSON body, no session — Claude's path). */
export async function registerConnectorClient(app: TestApp, clientName: string): Promise<string> {
  const res = await app.app.inject({
    method: 'POST',
    url: '/api/auth/oauth2/register',
    headers: { 'content-type': 'application/json' },
    payload: {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: clientName,
      token_endpoint_auth_method: 'none',
    },
  })
  if (res.statusCode !== 201) throw new Error(`DCR failed (${res.statusCode}): ${res.body}`)
  return (res.json() as { client_id: string }).client_id
}

async function tokenRequest(app: TestApp, form: Record<string, string>) {
  const res = await app.app.inject({
    method: 'POST',
    url: '/api/auth/oauth2/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(form).toString(),
  })
  if (res.statusCode !== 200) throw new Error(`token request failed (${res.statusCode}): ${res.body}`)
  return res.json() as { access_token: string; refresh_token: string; scope: string }
}

export interface ConnectorGrant {
  clientId: string
  accessToken: string
  refreshToken: string
}

/**
 * Drives register → authorize → (consent approval on the first grant) → code
 * → token for ONE account's session cookie, minting a fresh client each
 * time. Matches tests/connector-oauth.test.ts's obtainCode + token exchange.
 */
export async function obtainConnectorGrant(app: TestApp, sessionCookie: string, clientName: string): Promise<ConnectorGrant> {
  const clientId = await registerConnectorClient(app, clientName)
  const { verifier, challenge } = pkce()
  const authorize = await app.app.inject({
    method: 'GET',
    url:
      `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(CLAUDE_CALLBACK)}` +
      `&response_type=code&scope=${encodeURIComponent('drafting offline_access')}&state=flow-state` +
      `&code_challenge=${challenge}&code_challenge_method=S256` +
      `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
    headers: { cookie: sessionCookie },
  })
  if (authorize.statusCode !== 302) throw new Error(`authorize failed (${authorize.statusCode}): ${authorize.body}`)
  const location = authorize.headers.location as string
  let codeRedirectUrl: string
  if (location.startsWith('/connector/consent?')) {
    const consent = await app.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/consent',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      payload: { accept: true, oauth_query: location.split('?')[1] ?? '' },
    })
    if (consent.statusCode !== 200) throw new Error(`consent failed (${consent.statusCode}): ${consent.body}`)
    codeRedirectUrl = (consent.json() as { redirect: true; url: string }).url
  } else {
    // Already consented → the authorize itself redirected to the callback.
    codeRedirectUrl = location
  }
  const redirected = new URL(codeRedirectUrl, 'http://localhost:3000')
  const code = redirected.searchParams.get('code')
  if (code === null) throw new Error(`authorize redirect carries no code: ${codeRedirectUrl}`)
  const tokens = await tokenRequest(app, {
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: CLAUDE_CALLBACK,
    code_verifier: verifier,
    resource: MCP_RESOURCE,
  })
  return { clientId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token }
}

/**
 * A verified account with a session cookie (sign-up → verify → sign-in),
 * the consent/grant driver.
 */
export async function createVerifiedAccount(
  app: TestApp,
  db: TestDatabase,
  email: string,
): Promise<{ userId: string; sessionCookie: string }> {
  const signUp = await app.app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    payload: { name: email.split('@')[0] ?? email, email, password: 'password-123456' },
  })
  if (signUp.statusCode !== 200) throw new Error(`sign-up failed (${signUp.statusCode}): ${signUp.body}`)
  const mail = app.mailer.sent.filter((m) => m.kind === 'email-verification' && m.to === email).at(-1)
  const token = mail?.text.match(/Token: ([A-Za-z0-9_.-]+)/)?.[1]
  if (token === undefined) throw new Error(`no verification email token for ${email}`)
  const verify = await app.app.inject({
    method: 'GET',
    url: `/api/auth/verify-email?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent('/verified')}`,
  })
  if (![200, 302].includes(verify.statusCode)) throw new Error(`verify-email failed (${verify.statusCode})`)
  const signIn = await app.app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/email',
    payload: { email, password: 'password-123456' },
  })
  if (signIn.statusCode !== 200) throw new Error(`sign-in failed (${signIn.statusCode}): ${signIn.body}`)
  const [row] = await db.db.select({ id: user.id }).from(user).where(eq(user.email, email))
  if (row === undefined) throw new Error(`no user row for ${email}`)
  return { userId: row.id, sessionCookie: cookieHeaderFrom(signIn) }
}
