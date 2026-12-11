import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { buildTestEnv, cookieHeaderFrom, createTestApp, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, obtainConnectorGrant } from './helpers/connector-grant.js'
import { buildApp } from '../src/server.js'
import { oauthClient, oauthRefreshToken, user } from '../src/db/schema.js'
import {
  connectorTokenRevocation,
  isConnectorTokenRevoked,
  stampConnectorClientUse,
} from '../src/connector/revocation.js'
import { totpCode, secretFromTotpUri } from './helpers/totp.js'

/**
 * The chat connector's OAuth 2.1 surface (add-chat-connector tasks 2.1/2.2,
 * decision-log 018): the @better-auth/mcp plugin IS the authorization server
 * — these tests pin OUR configuration and OUR contracts on it, not its
 * internals (the MCP SDK round trip is task 2.3's e2e).
 *
 * Pinned here:
 * - discovery: root-level RFC 9728 PRM (both Claude probe paths) and RFC
 *   8414 AS metadata (root canonical path + mounted path), all forwarded to
 *   the plugin so the documents cannot drift from it;
 * - DCR: unauthenticated registration works, scope capabilities are NARROWED
 *   to drafting+offline_access, public clients get no secret;
 * - the vendor redirect allowlist: claude.ai's callback and RFC 8252
 *   loopback (port-agnostic) authorize; a foreign host is refused before any
 *   code exists;
 * - the full grant: register → authorize (session) → consent approval →
 *   code → token (PKCE S256) → refresh rotation → reuse tears the family
 *   down;
 * - revocation: the per-request helper answers honestly after Settings
 *   revoke / family teardown, the Settings list/revoke contract, and the
 *   at-rest hashing (no raw secrets/tokens in the plugin tables);
 * - the 2FA gate: a pending two-factor challenge is NOT a session, so
 *   authorize still redirects to sign-in.
 */

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const MCP_RESOURCE = 'http://localhost:3000/mcp'

interface Account {
  email: string
  sessionCookie: string
  userId: string
}

/** pkce pair for tests (S256: BASE64URL(SHA256(verifier))). */
function pkce(): { verifier: string; challenge: string } {
  const verifier = createHash('sha256').update(`${Math.random()}`).digest('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** Decodes a JWT payload without verification (the token was just minted). */
function jwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
}

async function tokenRequest(app: TestApp, form: Record<string, string>) {
  return app.app.inject({
    method: 'POST',
    url: '/api/auth/oauth2/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(form).toString(),
  })
}

/** RFC 7591 dynamic registration (JSON body, no session — Claude's path). */
async function registerClient(app: TestApp, body: Record<string, unknown>) {
  return app.app.inject({
    method: 'POST',
    url: '/api/auth/oauth2/register',
    headers: { 'content-type': 'application/json' },
    payload: body,
  })
}

describe.skipIf(!hasTestDatabase)('chat connector OAuth (plugin)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account

  beforeAll(async () => {
    db = await createTestDatabase('connector_oauth')
    app = await createTestApp(db)

    // A verified account with a session (the consent/grant driver).
    const signUp = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      payload: { name: 'Ada', email: 'ada@example.com', password: 'password-123456' },
    })
    expect(signUp.statusCode).toBe(200)
    const mail = app.mailer.sent.filter((m) => m.kind === 'email-verification').at(-1)
    const token = mail?.text.match(/Token: ([A-Za-z0-9_.-]+)/)?.[1]
    expect(token).toBeTruthy()
    const verify = await app.app.inject({
      method: 'GET',
      url: `/api/auth/verify-email?token=${encodeURIComponent(token!)}&callbackURL=${encodeURIComponent('/verified')}`,
    })
    expect([200, 302]).toContain(verify.statusCode)
    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email: 'ada@example.com', password: 'password-123456' },
    })
    expect(signIn.statusCode).toBe(200)
    const [row] = await db.db.select({ id: user.id }).from(user).where(eq(user.email, 'ada@example.com'))
    account = { email: 'ada@example.com', sessionCookie: cookieHeaderFrom(signIn), userId: row!.id }
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('serves RFC 9728 protected-resource metadata at BOTH root probe paths Claude uses', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await app.app.inject({ method: 'GET', url: path })
      expect(res.statusCode).toBe(200)
      const body = res.json() as Record<string, unknown>
      expect(body.resource).toBe(MCP_RESOURCE)
      // First entry only is used by Claude (decision-log 018 fact 2) — ours
      // names the auth mount (better-auth resolves baseURL = BASE_URL + /api/auth).
      expect(body.authorization_servers).toEqual(['http://localhost:3000/api/auth'])
      // offline_access is refresh machinery: AS metadata, not resource metadata.
      expect(body.scopes_supported).toEqual(['drafting'])
      expect(body.bearer_methods_supported).toEqual(['header'])
    }
  })

  it('serves RFC 8414 authorization-server metadata at the canonical root path and the mounted path', async () => {
    for (const path of [
      '/.well-known/oauth-authorization-server/api/auth',
      '/api/auth/.well-known/oauth-authorization-server',
    ]) {
      const res = await app.app.inject({ method: 'GET', url: path })
      expect(res.statusCode, path).toBe(200)
      const body = res.json() as Record<string, unknown>
      expect(body.issuer).toBe('http://localhost:3000/api/auth')
      expect(body.authorization_endpoint).toBe('http://localhost:3000/api/auth/oauth2/authorize')
      expect(body.token_endpoint).toBe('http://localhost:3000/api/auth/oauth2/token')
      expect(body.registration_endpoint).toBe('http://localhost:3000/api/auth/oauth2/register')
      expect(body.revocation_endpoint).toBe('http://localhost:3000/api/auth/oauth2/revoke')
      expect(body.code_challenge_methods_supported).toEqual(['S256'])
      expect(body.scopes_supported).toEqual(['drafting', 'offline_access'])
      // Public clients (Claude's DCR shape) must see 'none' advertised.
      expect(body.token_endpoint_auth_methods_supported).toContain('none')
      // RFC 9207 issuer identification — already on (future ChatGPT path).
      expect(body.authorization_response_iss_parameter_supported).toBe(true)
    }
  })

  it('registers an unauthenticated public client with narrowed scope capabilities and no secret', async () => {
    const res = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
    })
    expect(res.statusCode).toBe(201)
    const body = res.json() as Record<string, unknown>
    expect(typeof body.client_id).toBe('string')
    expect(body.client_name).toBe('Claude')
    expect(body.client_secret).toBeUndefined()
    expect(body.token_endpoint_auth_method).toBe('none')

    const [row] = await db.db
      .select()
      .from(oauthClient)
      .where(eq(oauthClient.clientId, body.client_id as string))
    expect(row).toBeTruthy()
    // The pinned narrowing: a dynamic registration never carries more
    // capability than drafting + the refresh mechanism (the plugin's
    // default would advertise ALL scopes).
    expect(row!.scopes).toEqual(['drafting', 'offline_access'])
    expect(row!.clientSecret).toBeNull()
    expect(row!.redirectUris).toEqual([CLAUDE_CALLBACK])
    expect(row!.userId).toBeNull() // unauthenticated DCR binds no account
  })

  it('rejects a foreign-host callback at authorize before any code exists', async () => {
    // A client that managed to register a foreign https callback (the
    // plugin gates registration on transport policy, not our vendor list —
    // authorize is the boundary the allowlist enforces).
    const reg = await registerClient(app, {
      redirect_uris: ['https://evil.example.com/callback'],
      client_name: 'Attacker',
      token_endpoint_auth_method: 'none',
    })
    expect(reg.statusCode).toBe(201)
    const clientId = (reg.json() as { client_id: string }).client_id
    const challenge = pkce()
    const res = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent('https://evil.example.com/callback')}` +
        `&response_type=code&scope=drafting%20offline_access&state=s1` +
        `&code_challenge=${challenge.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    // RFC 6749 §4.1.2.1 carve-out: an invalid redirect_uri must NEVER carry
    // an error — let alone a code — to the requested URI. The provider
    // redirects to its OWN local error endpoint instead (verified behavior).
    expect(res.statusCode).toBe(302)
    const location = res.headers.location as string
    expect(location.startsWith('https://evil.example.com')).toBe(false)
    expect(location).toContain('error=invalid_redirect')
    expect(location).not.toContain('code=')
  })

  it('accepts the claude.ai callback and the RFC 8252 loopback callback port-agnostically', async () => {
    // Hosted Claude: exact https callback → unauthenticated authorize
    // redirects to OUR sign-in page carrying the signed authorize query.
    const hosted = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
    })
    const hostedId = (hosted.json() as { client_id: string }).client_id
    const challenge = pkce()
    const res = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(hostedId)}` +
        `&redirect_uri=${encodeURIComponent(CLAUDE_CALLBACK)}` +
        `&response_type=code&scope=drafting%20offline_access&state=hosted-1` +
        `&code_challenge=${challenge.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
    })
    expect(res.statusCode).toBe(302)
    const location = res.headers.location as string
    // The login resume contract: the sign-in page receives the FULL signed
    // authorize query; after sign-in it re-GETs /api/auth/oauth2/authorize
    // with it (now carrying a session, it proceeds to consent).
    expect(location.startsWith('/signin?')).toBe(true)
    expect(location).toContain(`client_id=${encodeURIComponent(hostedId)}`)
    expect(location).toContain('sig=')

    // Claude Code: registered loopback path, authorize with the REAL port.
    const code = await registerClient(app, {
      redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
      client_name: 'Claude Code',
      token_endpoint_auth_method: 'none',
    })
    const codeId = (code.json() as { client_id: string }).client_id
    const loopChallenge = pkce()
    const loop = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(codeId)}` +
        `&redirect_uri=${encodeURIComponent('http://localhost:8765/callback')}` +
        `&response_type=code&scope=drafting%20offline_access&state=code-1` +
        `&code_challenge=${loopChallenge.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    // Signed-in: past redirect validation → the CONSENT page (not sign-in).
    expect(loop.statusCode).toBe(302)
    const loopLocation = loop.headers.location as string
    expect(loopLocation.startsWith('/connector/consent?')).toBe(true)
  })

  it('a pending two-factor challenge is NOT a session: authorize still redirects to sign-in', async () => {    // Enrol TOTP for a second account, then use the CHALLENGE cookie (the
    // password was right, the second factor is not done).
    const email = 'totp-gate@example.com'
    const signUp = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      payload: { name: 'Grace', email, password: 'password-123456' },
    })
    expect(signUp.statusCode).toBe(200)
    const mail = app.mailer.sent.filter((m) => m.kind === 'email-verification' && m.to === email).at(-1)
    const verify = await app.app.inject({
      method: 'GET',
      url: `/api/auth/verify-email?token=${encodeURIComponent(mail!.text.match(/Token: ([A-Za-z0-9_.-]+)/)![1]!)}&callbackURL=${encodeURIComponent('/verified')}`,
    })
    expect([200, 302]).toContain(verify.statusCode)
    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'password-123456' },
    })
    const sessionCookie = cookieHeaderFrom(signIn)
    const enable = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/enable',
      headers: { cookie: sessionCookie },
      payload: { password: 'password-123456', method: 'totp' },
    })
    expect(enable.statusCode).toBe(200)
    const secret = secretFromTotpUri((enable.json() as { totpURI: string }).totpURI)
    const activate = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-totp',
      headers: { cookie: sessionCookie },
      payload: { code: totpCode(secret) },
    })
    expect(activate.statusCode).toBe(200)

    const challenge = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'password-123456' },
    })
    expect(challenge.json()).toMatchObject({ twoFactorRedirect: true })
    const challengeCookie = cookieHeaderFrom(challenge)

    const hosted = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
    })
    const hostedId = (hosted.json() as { client_id: string }).client_id
    const challenge2 = pkce()
    const res = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(hostedId)}` +
        `&redirect_uri=${encodeURIComponent(CLAUDE_CALLBACK)}` +
        `&response_type=code&scope=drafting%20offline_access&state=totp-1` +
        `&code_challenge=${challenge2.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: challengeCookie },
    })
    // No session until the second factor completes (auth-flow pins the
    // better-auth behavior) → the sign-in redirect, never a consent page.
    expect(res.statusCode).toBe(302)
    expect((res.headers.location as string).startsWith('/signin?')).toBe(true)
  })
})

describe.skipIf(!hasTestDatabase)('chat connector: vendor switch (add-chatgpt-connector task 2.1)', () => {
  /**
   * The per-vendor switch over the REAL authorize endpoint (design decision
   * 2): the ChatGPT callback exists on the allowlist but authorizes only
   * while `chatgpt` is switched on in CONNECTOR_VENDORS. The default app
   * (claude only) refuses it BEFORE any code can exist; Claude's callbacks
   * authorize exactly as before; an app with `claude,chatgpt` grants
   * through the ChatGPT callback end to end.
   */
  const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect'

  let db: TestDatabase
  let app: TestApp
  let account: Account

  beforeAll(async () => {
    db = await createTestDatabase('connector_vendors_off')
    // DEFAULT env: CONNECTOR_VENDORS unset → parseConnectorVendors defaults
    // to [claude] — production changes nothing until the owner opts in.
    app = await createTestApp(db)
    const created = await createVerifiedAccount(app, db, 'vendor-off@example.com')
    account = { email: 'vendor-off@example.com', sessionCookie: created.sessionCookie, userId: created.userId }
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('refuses a switched-off vendor at authorize with no code issued', async () => {
    // A client that REGISTERED the ChatGPT callback (registration is not
    // vendor-gated — authorize is the boundary).
    const reg = await registerClient(app, {
      redirect_uris: [CHATGPT_CALLBACK],
      client_name: 'ChatGPT',
      token_endpoint_auth_method: 'none',
    })
    expect(reg.statusCode).toBe(201)
    const clientId = (reg.json() as { client_id: string }).client_id
    const challenge = pkce()
    const res = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(CHATGPT_CALLBACK)}` +
        `&response_type=code&scope=drafting%20offline_access&state=gpt-off` +
        `&code_challenge=${challenge.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    // The signed-in user is NOT sent to chatgpt.com and NO code exists:
    // the provider redirects to its own local error endpoint instead (the
    // same shape the foreign-host refusal pins — RFC 6749 §4.1.2.1).
    expect(res.statusCode).toBe(302)
    const location = res.headers.location as string
    expect(location.startsWith(CHATGPT_CALLBACK)).toBe(false)
    expect(location).toContain('error=')
    expect(location).not.toContain('code=')
    // And nothing was minted server-side either: no verification row for a
    // code (the plugin stores codes hashed in the verification table).
    const rows = await db.db.execute(sql`select identifier from verification`)
    expect(rows.rows).toHaveLength(0)
  })

  it('leaves Claude unchanged on the same default app', async () => {
    // The SAME server, the SAME session: Claude's hosted callback still
    // passes redirect validation and lands on the consent page.
    const reg = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
    })
    const clientId = (reg.json() as { client_id: string }).client_id
    const challenge = pkce()
    const res = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(CLAUDE_CALLBACK)}` +
        `&response_type=code&scope=drafting%20offline_access&state=claude-still-on` +
        `&code_challenge=${challenge.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    expect(res.statusCode).toBe(302)
    expect((res.headers.location as string).startsWith('/connector/consent?')).toBe(true)
  })
})

describe.skipIf(!hasTestDatabase)('chat connector: ChatGPT callback grant (add-chatgpt-connector tasks 2.1/2.2)', () => {
  /**
   * With `CONNECTOR_VENDORS=claude,chatgpt` the ChatGPT callback grants end
   * to end, and every authorization response carries `iss` (RFC 9207,
   * decision-log 019): the success redirect, the consent DENIAL redirect
   * and the invalid-scope error redirect. ChatGPT selects its stable
   * callback only when `iss` is on ALL of them — asserted here, not
   * assumed.
   */
  const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect'
  const ISSUER = 'http://localhost:3000/api/auth'

  let db: TestDatabase
  let app: TestApp
  let account: Account
  let clientId: string

  beforeAll(async () => {
    db = await createTestDatabase('connector_vendors_gpt')
    app = await createTestApp(db, { CONNECTOR_VENDORS: 'claude,chatgpt' })
    const created = await createVerifiedAccount(app, db, 'vendor-gpt@example.com')
    account = { email: 'vendor-gpt@example.com', sessionCookie: created.sessionCookie, userId: created.userId }
    const reg = await registerClient(app, {
      redirect_uris: [CHATGPT_CALLBACK],
      client_name: 'ChatGPT',
      token_endpoint_auth_method: 'none',
    })
    expect(reg.statusCode).toBe(201)
    clientId = (reg.json() as { client_id: string }).client_id
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  /**
   * Authorizes with the ChatGPT callback using the GIVEN pkce pair (the
   * token exchange needs the matching verifier) and returns the
   * signed-in redirect Location.
   */
  async function authorizeWithChatGPT(
    pair: { verifier: string; challenge: string },
    scope: string,
    state: string,
  ): Promise<string> {
    const authorize = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(CHATGPT_CALLBACK)}` +
        `&response_type=code&scope=${encodeURIComponent(scope)}&state=${state}` +
        `&code_challenge=${pair.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    expect(authorize.statusCode).toBe(302)
    return authorize.headers.location as string
  }

  /** Follows a consent-page redirect with the given decision, returning the callback URL. */
  async function decideConsent(location: string, accept: boolean): Promise<string> {
    expect(location.startsWith('/connector/consent?')).toBe(true)
    const consent = await app.app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/consent',
      headers: { cookie: account.sessionCookie, 'content-type': 'application/json' },
      payload: { accept, oauth_query: location.split('?')[1] ?? '' },
    })
    expect(consent.statusCode).toBe(200)
    const body = consent.json() as { redirect: true; url: string }
    expect(body.redirect).toBe(true)
    return body.url
  }

  it('grants through the ChatGPT callback: authorize → consent → code carrying iss → token', async () => {
    const pair = pkce()
    const codeRedirectUrl = await decideConsent(
      await authorizeWithChatGPT(pair, 'drafting offline_access', 'gpt-on'),
      true,
    )
    const redirected = new URL(codeRedirectUrl, 'http://localhost:3000')
    // The stable ChatGPT callback, the round-tripped state, and RFC 9207
    // issuer identification — the flag the metadata advertises (pinned in
    // the discovery test above) made real on the ChatGPT grant.
    expect(redirected.origin + redirected.pathname).toBe(CHATGPT_CALLBACK)
    expect(redirected.searchParams.get('state')).toBe('gpt-on')
    expect(redirected.searchParams.get('iss')).toBe(ISSUER)
    const code = redirected.searchParams.get('code')
    expect(code).toBeTruthy()

    const token = await tokenRequest(app, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: code!,
      redirect_uri: CHATGPT_CALLBACK,
      code_verifier: pair.verifier,
      resource: MCP_RESOURCE,
    })
    expect(token.statusCode).toBe(200)
    expect((token.json() as { scope: string }).scope).toBe('drafting offline_access')
  })

  it('the consent DENIAL redirect carries the error AND the issuer', async () => {
    // A FRESH client: consent is recorded per (client, account, scopes,
    // resource), and the grant test above consented for the first client —
    // a second registration makes this authorize show the consent page
    // again so the denial path can run.
    const reg = await registerClient(app, {
      redirect_uris: [CHATGPT_CALLBACK],
      client_name: 'ChatGPT again',
      token_endpoint_auth_method: 'none',
    })
    expect(reg.statusCode).toBe(201)
    const denialClientId = (reg.json() as { client_id: string }).client_id
    const pair = pkce()
    const authorize = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(denialClientId)}` +
        `&redirect_uri=${encodeURIComponent(CHATGPT_CALLBACK)}` +
        `&response_type=code&scope=${encodeURIComponent('drafting offline_access')}&state=gpt-deny` +
        `&code_challenge=${pair.challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    expect(authorize.statusCode).toBe(302)
    const denialUrl = new URL(await decideConsent(authorize.headers.location as string, false), 'http://localhost:3000')
    expect(denialUrl.origin + denialUrl.pathname).toBe(CHATGPT_CALLBACK)
    expect(denialUrl.searchParams.get('error')).toBe('access_denied')
    expect(denialUrl.searchParams.get('iss')).toBe(ISSUER)
  })

  it('the invalid-scope ERROR redirect carries the error AND the issuer', async () => {
    const pair = pkce()
    const location = await authorizeWithChatGPT(pair, 'drafting bogus_scope', 'gpt-scope')
    const errorUrl = new URL(location, 'http://localhost:3000')
    // The plugin redirects an invalid SCOPE back to the client's callback
    // with an OAuth error (a scope error is the client's to see — unlike an
    // invalid redirect_uri, which must never reach the requested URI).
    expect(errorUrl.origin + errorUrl.pathname).toBe(CHATGPT_CALLBACK)
    expect(errorUrl.searchParams.get('error')).toBe('invalid_scope')
    expect(errorUrl.searchParams.get('code')).toBeNull()
    expect(errorUrl.searchParams.get('iss')).toBe(ISSUER)
  })

  it('the vendor lookup names the CALLBACK, never the client\'s registered name', async () => {
    // The consent page's lookup (tasks 2.4/3.1): pure allowlist mapping —
    // public, unauthenticated, data-free.
    const cases: Array<[string, string | null]> = [
      [CLAUDE_CALLBACK, 'claude'],
      [CHATGPT_CALLBACK, 'chatgpt'],
      // Claude Code's RFC 8252 loopback (any port) is Claude's.
      ['http://localhost:8765/callback', 'claude'],
      ['http://127.0.0.1:9000/callback', 'claude'],
      // The callback_id form ChatGPT uses WITHOUT RFC 9207 is NOT allowlisted.
      ['https://chatgpt.com/connector/oauth/abc123', null],
      ['https://evil.example.com/callback', null],
      ['garbage', null],
      ['', null],
    ]
    for (const [uri, expected] of cases) {
      const res = await app.app.inject({ method: 'GET', url: `/api/v1/connector/vendor?redirect_uri=${encodeURIComponent(uri)}` })
      expect(res.statusCode).toBe(200)
      expect(res.json(), uri).toEqual({ vendor: expected })
    }
  })

  it('Settings: the LOOK-ALIKE client names Claude by its callback, "ChatGPT" only as the registered name', async () => {
    // The privacy-compliance scenario: anyone can register a client called
    // "ChatGPT"; this one even carries Claude's allowlisted callback. The
    // list must lead with the callback's vendor, not the self-declared name.
    const grant = await obtainConnectorGrant(app, account.sessionCookie, 'ChatGPT')
    const list = await app.app.inject({
      method: 'GET',
      url: '/api/v1/connector/apps',
      headers: { cookie: account.sessionCookie },
    })
    expect(list.statusCode).toBe(200)
    const apps = (list.json() as { apps: Array<{ clientId: string; clientName: string; vendor: string | null }> }).apps
    const lookalike = apps.find((a) => a.clientId === grant.clientId)
    expect(lookalike).toBeTruthy()
    expect(lookalike!.clientName).toBe('ChatGPT') // the registered name, unchanged
    expect(lookalike!.vendor).toBe('claude') // the CALLBACK's vendor — the lead
  })
})

describe.skipIf(!hasTestDatabase)('chat connector: full grant, rotation, revocation, Settings', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  /** The registered client driving the full flow. */
  let clientId: string

  beforeAll(async () => {
    db = await createTestDatabase('connector_grant')
    app = await createTestApp(db)

    const signUp = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      payload: { name: 'Ada', email: 'ada@example.com', password: 'password-123456' },
    })
    expect(signUp.statusCode).toBe(200)
    const mail = app.mailer.sent.filter((m) => m.kind === 'email-verification').at(-1)
    const verify = await app.app.inject({
      method: 'GET',
      url: `/api/auth/verify-email?token=${encodeURIComponent(mail!.text.match(/Token: ([A-Za-z0-9_.-]+)/)![1]!)}&callbackURL=${encodeURIComponent('/verified')}`,
    })
    expect([200, 302]).toContain(verify.statusCode)
    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email: 'ada@example.com', password: 'password-123456' },
    })
    expect(signIn.statusCode).toBe(200)
    const [row] = await db.db.select({ id: user.id }).from(user).where(eq(user.email, 'ada@example.com'))
    account = { email: 'ada@example.com', sessionCookie: cookieHeaderFrom(signIn), userId: row!.id }

    const reg = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
    })
    expect(reg.statusCode).toBe(201)
    clientId = (reg.json() as { client_id: string }).client_id
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  /**
   * Drives register → authorize → (consent-approval, first grant only) →
   * code with the real HTTP surface and returns the pieces the token
   * endpoint needs. Once consent is recorded for the (client, account,
   * scopes, resource), a later authorize SKIPS the consent page and lands
   * straight on Claude's callback — both shapes are handled.
   */
  async function obtainCode(overrides: { scope?: string } = {}): Promise<{
    code: string
    verifier: string
    scope: string
  }> {
    const scope = overrides.scope ?? 'drafting offline_access'
    const { verifier, challenge } = pkce()
    const authorize = await app.app.inject({
      method: 'GET',
      url:
        `/api/auth/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(CLAUDE_CALLBACK)}` +
        `&response_type=code&scope=${encodeURIComponent(scope)}&state=flow-state` +
        `&code_challenge=${challenge}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(MCP_RESOURCE)}`,
      headers: { cookie: account.sessionCookie },
    })
    expect(authorize.statusCode).toBe(302)
    const location = authorize.headers.location as string
    let codeRedirectUrl: string
    if (location.startsWith('/connector/consent?')) {
      const consent = await app.app.inject({
        method: 'POST',
        url: '/api/auth/oauth2/consent',
        headers: { cookie: account.sessionCookie, 'content-type': 'application/json' },
        payload: { accept: true, oauth_query: location.split('?')[1] ?? '' },
      })
      expect(consent.statusCode).toBe(200)
      const consentBody = consent.json() as { redirect: true; url: string }
      expect(consentBody.redirect).toBe(true)
      codeRedirectUrl = consentBody.url
    } else {
      // Already consented → the authorize itself redirected to the callback.
      codeRedirectUrl = location
    }
    const redirected = new URL(codeRedirectUrl, 'http://localhost:3000')
    expect(redirected.origin + redirected.pathname).toBe('https://claude.ai/api/mcp/auth_callback')
    expect(redirected.searchParams.get('state')).toBe('flow-state')
    expect(redirected.searchParams.get('iss')).toBe('http://localhost:3000/api/auth')
    const code = redirected.searchParams.get('code')
    expect(code).toBeTruthy()
    return { code: code!, verifier, scope }
  }

  it('runs DCR → authorize → consent → code → token (PKCE S256) with narrowed claims', async () => {
    const { code, verifier } = await obtainCode()

    // The code is stored HASHED (verification table, plugin 'hashed'
    // storage): sha256 of the raw code, base64url — never the raw code.
    const verifications = await db.db.execute(sql`select identifier from verification`)
    const identifiers = verifications.rows.map((r) => r.identifier as string)
    expect(identifiers).not.toContain(code)

    const token = await tokenRequest(app, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      resource: MCP_RESOURCE,
    })
    expect(token.statusCode).toBe(200)
    const body = token.json() as Record<string, unknown>
    expect(body.token_type).toBe('Bearer')
    expect(typeof body.access_token).toBe('string')
    expect(typeof body.refresh_token).toBe('string')
    expect(body.scope).toBe('drafting offline_access')

    // Access-token claims: account-bound, client-bound, resource-bound.
    const claims = jwtPayload(body.access_token as string)
    expect(claims.sub).toBe(account.userId)
    expect(claims.azp).toBe(clientId)
    expect(claims.client_id).toBe(clientId)
    expect(claims.scope).toBe('drafting offline_access')
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    expect(audiences).toContain(MCP_RESOURCE)

    // At rest: the refresh token is ONLY its hash (sha256 → base64url, the
    // plugin's defaultHasher) — the raw token appears nowhere in the table.
    const [refreshRow] = await db.db
      .select()
      .from(oauthRefreshToken)
      .where(eq(oauthRefreshToken.clientId, clientId))
    expect(refreshRow).toBeTruthy()
    const rawRefresh = body.refresh_token as string
    expect(refreshRow!.token).not.toBe(rawRefresh)
    expect(refreshRow!.token).toBe(createHash('sha256').update(rawRefresh).digest('base64url'))
  })

  it('rotates refresh tokens; replaying a rotated one tears the family down', async () => {
    const { code, verifier } = await obtainCode()
    const first = await tokenRequest(app, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      resource: MCP_RESOURCE,
    })
    expect(first.statusCode).toBe(200)
    const firstBody = first.json() as { access_token: string; refresh_token: string }

    // Rotation: a refresh grants a FRESH pair.
    const rotated = await tokenRequest(app, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: firstBody.refresh_token,
      resource: MCP_RESOURCE,
    })
    expect(rotated.statusCode).toBe(200)
    const rotatedBody = rotated.json() as { access_token: string; refresh_token: string }
    expect(rotatedBody.refresh_token).not.toBe(firstBody.refresh_token)

    // Pre-teardown, the rotated token's claims are LIVE for the helper…
    const rotatedClaims = jwtPayload(rotatedBody.access_token)
    expect(await isConnectorTokenRevoked(db.db, rotatedClaims)).toBe(false)

    // …but replaying the SPENT refresh token (reuseInterval 0 → replay)
    // tears the whole family down — and the provider's teardown DELETES the
    // refresh rows (verified: invalidateRefreshFamily deleteMany), which is
    // exactly the empty-family residue the revocation helper's rule 5 reads.
    const replay = await tokenRequest(app, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: firstBody.refresh_token,
      resource: MCP_RESOURCE,
    })
    expect(replay.statusCode).toBe(400)
    expect((replay.json() as { error?: string }).error ?? replay.body).toContain('invalid_grant')

    const rows = await db.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, clientId))
    expect(rows).toEqual([])

    // The helper agrees: tokens issued BEFORE the teardown are revoked…
    expect(await isConnectorTokenRevoked(db.db, rotatedClaims)).toBe(true)
    expect(await isConnectorTokenRevoked(db.db, jwtPayload(firstBody.access_token))).toBe(true)
    // …and the refreshed access token no longer refreshes anything.
    const dead = await tokenRequest(app, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: rotatedBody.refresh_token,
      resource: MCP_RESOURCE,
    })
    expect(dead.statusCode).toBe(400)
  })

  it('Settings: lists only connected clients with narrowed data and revokes the grant', async () => {
    // A registered-but-never-authorized client must NOT appear.
    const other = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Never authorized',
      token_endpoint_auth_method: 'none',
    })
    expect(other.statusCode).toBe(201)
    const otherId = (other.json() as { client_id: string }).client_id

    // Connect the main client (fresh consent → tokens).
    const { code, verifier } = await obtainCode()
    const token = await tokenRequest(app, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      resource: MCP_RESOURCE,
    })
    expect(token.statusCode).toBe(200)
    const tokenBody = token.json() as { access_token: string; refresh_token: string }
    const claims = jwtPayload(tokenBody.access_token)

    const list = await app.app.inject({
      method: 'GET',
      url: '/api/v1/connector/apps',
      headers: { cookie: account.sessionCookie },
    })
    expect(list.statusCode).toBe(200)
    const apps = (list.json() as { apps: Array<{ clientId: string; clientName: string; vendor: string | null; createdAt: string; lastUsedAt: string | null }> }).apps
    const mine = apps.find((a) => a.clientId === clientId)
    expect(mine).toBeTruthy()
    expect(mine!.clientName).toBe('Claude')
    // The vendor named by the registered callback (add-chatgpt-connector
    // task 2.4) — Claude's callback, so Claude — never a guess.
    expect(mine!.vendor).toBe('claude')
    expect(mine!.lastUsedAt).toBeNull()
    expect(Number.isNaN(Date.parse(mine!.createdAt))).toBe(false)
    expect(apps.find((a) => a.clientId === otherId)).toBeUndefined()

    // The last-use stamp (the MCP unit calls it per verified request).
    await stampConnectorClientUse(db.db, clientId)
    const afterUse = await app.app.inject({
      method: 'GET',
      url: '/api/v1/connector/apps',
      headers: { cookie: account.sessionCookie },
    })
    const mineAfter = (afterUse.json() as { apps: Array<{ clientId: string; lastUsedAt: string | null }> }).apps.find(
      (a) => a.clientId === clientId,
    )
    expect(mineAfter!.lastUsedAt).not.toBeNull()
    expect(Number.isNaN(Date.parse(mineAfter!.lastUsedAt!))).toBe(false)

    // Pre-revoke: live. Revoke: 200, rows marked, helper flips, list drops it.
    expect(await isConnectorTokenRevoked(db.db, claims)).toBe(false)
    const revoke = await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/connector/apps/${encodeURIComponent(clientId)}`,
      headers: { cookie: account.sessionCookie },
    })
    expect(revoke.statusCode).toBe(200)
    expect(revoke.json()).toEqual({ ok: true })
    expect(await isConnectorTokenRevoked(db.db, claims)).toBe(true)

    const afterRevoke = await app.app.inject({
      method: 'GET',
      url: '/api/v1/connector/apps',
      headers: { cookie: account.sessionCookie },
    })
    expect(
      (afterRevoke.json() as { apps: Array<{ clientId: string }> }).apps.find((a) => a.clientId === clientId),
    ).toBeUndefined()

    // Idempotence is a 404: nothing left to revoke (the list no longer
    // offers the app, so a second DELETE is client error territory).
    const again = await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/connector/apps/${encodeURIComponent(clientId)}`,
      headers: { cookie: account.sessionCookie },
    })
    expect(again.statusCode).toBe(404)

    // Unknown + never-authorized clients 404 too.
    for (const target of ['mcp_does-not-exist', otherId]) {
      const res = await app.app.inject({
        method: 'DELETE',
        url: `/api/v1/connector/apps/${encodeURIComponent(target)}`,
        headers: { cookie: account.sessionCookie },
      })
      expect(res.statusCode).toBe(404)
    }

    // No session → 401 on both contract routes.
    const anon = await app.app.inject({ method: 'GET', url: '/api/v1/connector/apps' })
    expect(anon.statusCode).toBe(401)
  })

  it('revocation helper unit paths: unknown client, deleted account, unusable claims', async () => {
    const verdict = await connectorTokenRevocation(db.db, { azp: 'mcp_ghost', sub: account.userId, iat: 1 })
    expect(verdict.revoked).toBe(true)
    expect(verdict.reason).toBe('client-missing')

    const [client] = await db.db.select().from(oauthClient).limit(1)
    const missingAccount = await connectorTokenRevocation(db.db, { azp: client!.clientId, sub: 'user-gone', iat: 1 })
    expect(missingAccount.revoked).toBe(true)
    expect(missingAccount.reason).toBe('account-missing')

    const unusable = await connectorTokenRevocation(db.db, { sub: account.userId })
    expect(unusable.revoked).toBe(true)
    expect(unusable.reason).toBe('unusable-claims')
  })
})

describe.skipIf(!hasTestDatabase)('chat connector: unauthenticated DCR rate limit (plugin built-in)', () => {
  let db: TestDatabase
  let app: TestApp

  beforeAll(async () => {
    db = await createTestDatabase('connector_rate')
    // This app keeps better-auth's limiter ON (createTestApp disables it for
    // determinism everywhere else). The provider ships its own
    // /oauth2/register rule: 5 per 60 s per IP.
    const handle = await buildApp({
      envSource: buildTestEnv(db),
      authRateLimit: true,
    })
    app = handle as TestApp
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('answers 429 after five unauthenticated registrations from one IP', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await registerClient(app, {
        redirect_uris: [CLAUDE_CALLBACK],
        client_name: `Rate ${i}`,
        token_endpoint_auth_method: 'none',
      })
      expect(res.statusCode).toBe(201)
    }
    const sixth = await registerClient(app, {
      redirect_uris: [CLAUDE_CALLBACK],
      client_name: 'Rate 6',
      token_endpoint_auth_method: 'none',
    })
    expect(sixth.statusCode).toBe(429)
  })
})
