import { boolean, index, integer, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core'

/**
 * Better Auth core + two-factor plugin tables, exactly as its Drizzle adapter
 * expects (generated with `pnpm dlx auth generate` against better-auth
 * 1.7.28). Property names are load-bearing: the adapter maps columns by
 * property name. Timestamps use withTimezone (blessed by their docs) so every
 * instant in this database is an absolute point in time.
 *
 * The chat-connector OAuth provider tables (add-chat-connector, decision-log
 * 018) follow the same conventions, mapped by hand from the installed
 * @better-auth/oauth-provider schema — see the section below.
 *
 * Owned by Better Auth — never query these tables directly from feature code;
 * go through `auth.api.*` (the connector's documented exceptions live in
 * src/connector/).
 */

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
  twoFactorEnabled: boolean('two_factor_enabled').default(false),
})

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
)

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
)

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
)

export const twoFactor = pgTable(
  'two_factor',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    backupCodes: text('backup_codes').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    verified: boolean('verified').default(true),
    failedVerificationCount: integer('failed_verification_count').default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
  },
  (table) => [index('two_factor_secret_idx').on(table.secret), index('two_factor_user_id_idx').on(table.userId)],
)

// ---------------------------------------------------------------------------
// Chat-connector OAuth provider tables (change add-chat-connector, tasks
// 2.1/2.2; decision-log 018): the @better-auth/mcp plugin's store, mapped by
// hand from the plugin's schema (packages/oauth-provider — fields extracted
// from the installed @better-auth/oauth-provider 1.7.30 types) exactly like
// the tables above. The adapter maps columns by PROPERTY name and finds the
// table through the drizzleAdapter schema map in src/auth/auth.ts (keyed by
// the plugin's model names), so both are load-bearing.
//
// Crypto shape, pinned by tests/connector-oauth.test.ts: the plugin stores
// client secrets and refresh tokens HASHED at rest by default (storeTokens /
// storeClientSecret default 'hashed' — verified in the installed source);
// access tokens are short-lived JWTs (1 h) aud-bound to our /mcp resource and
// are NOT stored at all (the plugin persists only OPAQUE tokens), which is
// why Settings revocation plus the per-request revocation check in
// src/connector/revocation.ts are what make revocation immediate.
//
// Feature-code access: the plugin owns these tables' lifecycle (go through
// auth.api / the plugin endpoints where one exists). The connector module
// (src/connector/) reads/writes them DIRECTLY only where no plugin API
// exists — account-scoped listing, revocation markers and the last-use
// stamp — each documented at its use site.
// ---------------------------------------------------------------------------

/**
 * OAuth client registrations (RFC 7591 dynamic registrations land here with
 * `userId` set only when the registration was session-backed; Claude's
 * unauthenticated DCR rows carry userId null and bind accounts at consent
 * time via the token rows).
 */
export const oauthClient = pgTable(
  'oauth_client',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').notNull().unique(),
    /** HASHED at rest (plugin default 'hashed'); null for public clients. */
    clientSecret: text('client_secret'),
    /** Client ID Metadata Document id (CIMD) — unused while CIMD is off. */
    clientDiscoveryId: text('client_discovery_id'),
    disabled: boolean('disabled').default(false),
    skipConsent: boolean('skip_consent'),
    enableEndSession: boolean('enable_end_session'),
    subjectType: text('subject_type'),
    /** The client's allowed scope capabilities (narrowed at registration). */
    scopes: jsonb('scopes').$type<string[]>(),
    clientCredentialsScopes: jsonb('client_credentials_scopes').$type<string[]>(),
    /** The registering user, for session-backed registrations; null for DCR. */
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }),
    name: text('name'),
    uri: text('uri'),
    icon: text('icon'),
    contacts: jsonb('contacts').$type<string[]>(),
    tos: text('tos'),
    policy: text('policy'),
    softwareId: text('software_id'),
    softwareVersion: text('software_version'),
    softwareStatement: text('software_statement'),
    redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
    postLogoutRedirectUris: jsonb('post_logout_redirect_uris').$type<string[]>(),
    backchannelLogoutUri: text('backchannel_logout_uri'),
    backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
    applicationType: text('application_type'),
    /** private_key_jwt clients' inline JWK set (JSON). */
    jwks: text('jwks'),
    jwksUri: text('jwks_uri'),
    grantTypes: jsonb('grant_types').$type<string[]>(),
    responseTypes: jsonb('response_types').$type<string[]>(),
    requirePKCE: boolean('require_pkce'),
    dpopBoundAccessTokens: boolean('dpop_bound_access_tokens').default(false),
    referenceId: text('reference_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    /**
     * CONNECTOR-OWNED column (not a plugin field): the plugin has no last-use
     * tracking, but the pinned Settings contract shows one. The revocation
     * helper (src/connector/revocation.ts) stamps it best-effort per
     * verified MCP request; the plugin never touches it (its writes only
     * carry the fields it knows, so the column survives plugin inserts).
     */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (table) => [
    index('oauth_client_user_id_idx').on(table.userId),
    // The unused-registration purge sweep (task 2.5) scans by last use.
    index('oauth_client_last_used_at_idx').on(table.lastUsedAt),
  ],
)

/**
 * RFC 8707 protected resources. Our single entry (/mcp) is seeded at boot
 * from the mcp() plugin's `resource` option; rows here are plugin-managed.
 */
export const oauthResource = pgTable('oauth_resource', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull().unique(),
  name: text('name').notNull(),
  accessTokenTtl: integer('access_token_ttl'),
  refreshTokenTtl: integer('refresh_token_ttl'),
  signingAlgorithm: text('signing_algorithm'),
  signingKeyId: text('signing_key_id'),
  allowedScopes: jsonb('allowed_scopes').$type<string[]>(),
  customClaims: jsonb('custom_claims').$type<Record<string, unknown>>(),
  dpopBoundAccessTokensRequired: boolean('dpop_bound_access_tokens_required').default(false),
  disabled: boolean('disabled').default(false),
  createdAt: timestamp('created_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
  policyVersion: integer('policy_version').default(0),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
})

/** Client↔resource link (RFC 8707 per-client authorization). */
export const oauthClientResource = pgTable(
  'oauth_client_resource',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
    // NOTE: the plugin stores the resource IDENTIFIER here (the URL string
    // — verified in its source: link checks compare against
    // resource.identifier), not the oauth_resource row id, so this FK
    // targets the unique identifier column.
    resourceId: text('resource_id')
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: 'cascade' }),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }),
  },
  (table) => [
    index('oauth_client_resource_client_id_idx').on(table.clientId),
    index('oauth_client_resource_resource_id_idx').on(table.resourceId),
    unique('oauth_client_resource_client_resource_unique').on(table.clientId, table.resourceId),
  ],
)

/**
 * Refresh tokens — the plugin stores only the HASH here (default 'hashed'
 * storage) and rotates on every use: `rotatedAt` marks a spent token, and a
 * replay of a rotated token tears down the whole family for the
 * (client, user) pair (RFC 9700 §4.14; mcp() is configured with
 * refreshTokenReuseInterval 0, so there is NO reuse grace window).
 * `revoked` is set by refresh-family revocation and by Settings revocation
 * — the revocation check reads it.
 */
export const oauthRefreshToken = pgTable(
  'oauth_refresh_token',
  {
    id: text('id').primaryKey(),
    /** sha256 hash of the refresh token (plugin 'hashed' storage). */
    token: text('token').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
    /** The better-auth session the grant was minted from; dies with it. */
    sessionId: text('session_id').references(() => session.id, { onDelete: 'set null' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    authorizationCodeId: text('authorization_code_id'),
    /** RFC 8707 resources the token is bound to (our /mcp URL). */
    resources: jsonb('resources').$type<string[]>(),
    requestedUserInfoClaims: jsonb('requested_user_info_claims').$type<string[]>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }),
    /** Revocation marker (Settings revoke, family teardown). */
    revoked: timestamp('revoked', { withTimezone: true }),
    /** Set when this token was traded in for a newer pair (rotation). */
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    /** The cached rotation response, for reuse-interval replays (we run 0). */
    rotationReplayResponse: text('rotation_replay_response'),
    rotationReplayExpiresAt: timestamp('rotation_replay_expires_at', { withTimezone: true }),
    authTime: timestamp('auth_time', { withTimezone: true }),
    /** DPoP confirmation claim (unused while DPoP is off). */
    confirmation: jsonb('confirmation').$type<Record<string, unknown>>(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
  },
  (table) => [
    index('oauth_refresh_token_client_id_idx').on(table.clientId),
    index('oauth_refresh_token_session_id_idx').on(table.sessionId),
    index('oauth_refresh_token_user_id_idx').on(table.userId),
    index('oauth_refresh_token_authorization_code_id_idx').on(table.authorizationCodeId),
  ],
)

/**
 * Access tokens. With the jwt() plugin enabled (our configuration) access
 * tokens are stateless 1-hour JWTs and this table stays EMPTY — the plugin
 * persists rows only for opaque tokens. The column shape is kept verbatim
 * so `disableJwtPlugin` flips remain possible.
 */
export const oauthAccessToken = pgTable(
  'oauth_access_token',
  {
    id: text('id').primaryKey(),
    token: text('token').unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => session.id, { onDelete: 'set null' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    authorizationCodeId: text('authorization_code_id'),
    resources: jsonb('resources').$type<string[]>(),
    requestedUserInfoClaims: jsonb('requested_user_info_claims').$type<string[]>(),
    /** The refresh row this access token was issued alongside. */
    refreshId: text('refresh_id').references(() => oauthRefreshToken.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }),
    revoked: timestamp('revoked', { withTimezone: true }),
    confirmation: jsonb('confirmation').$type<Record<string, unknown>>(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
  },
  (table) => [
    index('oauth_access_token_client_id_idx').on(table.clientId),
    index('oauth_access_token_session_id_idx').on(table.sessionId),
    index('oauth_access_token_user_id_idx').on(table.userId),
    index('oauth_access_token_authorization_code_id_idx').on(table.authorizationCodeId),
    index('oauth_access_token_refresh_id_idx').on(table.refreshId),
  ],
)

/**
 * Recorded user consent per (client, user): the scopes and resources the
 * user accepted on the consent page. A later authorize for covered
 * scopes/resources skips the consent page (skipConsent is NOT set on
 * DCR clients — consent is mandatory by design).
 */
export const oauthConsent = pgTable(
  'oauth_consent',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    resources: jsonb('resources').$type<string[]>(),
    requestedUserInfoClaims: jsonb('requested_user_info_claims').$type<string[]>(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }),
  },
  (table) => [
    index('oauth_consent_client_id_idx').on(table.clientId),
    index('oauth_consent_user_id_idx').on(table.userId),
  ],
)

/** private_key_jwt replay protection (assertion jti tracking); expires rows. */
export const oauthClientAssertion = pgTable('oauth_client_assertion', {
  id: text('id').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

/**
 * The jwt() plugin's JWKS store (the key pair the connector's access tokens
 * are signed with). better-auth 1.7.30's schema-parity check fails boot
 * without this mapping ("Missing tables: jwks") — mapped from the plugin's
 * schema like everything else here.
 */
export const jwks = pgTable('jwks', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  alg: text('alg'),
  crv: text('crv'),
})
