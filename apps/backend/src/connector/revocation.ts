import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { oauthClient, oauthRefreshToken, user } from '../db/schema.js'

/**
 * Connector token revocation (change add-chat-connector, task 2.2; the seam
 * the MCP server unit (task 2.3) consumes per request).
 *
 * WHY THIS EXISTS: the provider issues short-lived JWT access tokens (1 h,
 * aud-bound to the /mcp resource). JWTs are self-contained — the provider's
 * own /oauth2/revoke answers `unsupported_token_type` for them (verified in
 * the installed @better-auth/oauth-provider 1.7.30 source) and a JWKS
 * signature check keeps passing after any database-side revocation. The
 * privacy-compliance spec's pinned behavior — "WHEN the user revokes a
 * connected chat app and that app calls a tool THEN the call is refused as
 * unauthorized" — therefore needs THIS database check on every tool call.
 *
 * The MCP route's flow is: `requireMcpAuth` (from @better-auth/mcp) verifies
 * the bearer JWT (signature, issuer, /mcp audience, expiry, scopes) and
 * hands the verified claims to the handler; the handler calls
 * `isConnectorTokenRevoked(db, claims)` FIRST and refuses the call when it
 * answers true. Claims consumed here (all verified by requireMcpAuth
 * already): `azp`/`client_id` (the client), `sub` (the account), `iat` (the
 * token's issue time, seconds).
 */

/** The verified JWT claims requireMcpAuth hands to the MCP handler. */
export interface ConnectorTokenClaims {
  sub?: string
  azp?: string
  client_id?: string
  iat?: number
}

export type ConnectorRevocationReason =
  | 'unusable-claims' // missing azp/sub/iat — fail closed
  | 'client-missing' // client row gone (purged/deleted)
  | 'client-disabled' // plugin-disabled client
  | 'account-missing' // account deleted (its grants cascaded away)
  | 'family-torn-down' // refresh-capable client with NO refresh rows left (teardown/code-replay)
  | 'grant-revoked-after-issue' // a Settings/family/rotation revocation is newer than the token
  | 'live'

export interface ConnectorRevocationVerdict {
  revoked: boolean
  reason: ConnectorRevocationReason
  /** The client/account the claims resolved to (when usable). */
  clientId: string | null
  accountId: string | null
}

/**
 * The revocation rule, evaluated against rows this server controls:
 *
 * 1. Claims unusable (no azp/client_id, no sub, no iat) → revoked. A token
 *    that cannot name its grant must not pass.
 * 2. The client row missing or disabled → revoked. Covers client deletion
 *    and the unused-registration purge.
 * 3. The account row missing → revoked. Account deletion cascades the
 *    grant's refresh rows away; the JWT itself outlives them, so liveness of
 *    the USER row is the surviving evidence.
 * 4. A refresh-token row of THIS (client, account) carries a `revoked`
 *    marker stamped after the token's issue instant → revoked. NOTE what the
 *    marker means: rotation itself stamps the OLD row (`revoked =
 *    rotatedAt`) when it issues the replacement, and Settings revocation /
 *    family teardown stamp or remove the rest — so rule 4 refuses
 *    access tokens whose grant generation was already superseded (stricter
 *    than the provider, which lets an un-rotated access token linger until
 *    expiry; for a connector that is the safe direction). Tokens issued
 *    AFTER a revocation (a later re-consent) have a newer `iat` and are not
 *    caught — correct, they are a new grant. The comparison is strict `>`:
 *    rotation revokes the old row and issues the replacement in the SAME
 *    transaction with the SAME timestamp — `>=` would fail-close on every
 *    freshly rotated token (observed in the rotation test). Postgres NULL
 *    never matches, so live rows pass the predicate untouched.
 * 5. The client can refresh (its registered scopes include offline_access —
 *    the plugin persists exactly the capability set we narrow DCR to) but
 *    holds NO refresh rows at all → revoked. Rows are only ever DELETED by
 *    refresh-family teardown (RFC 9700 §4.14 replay response) and
 *    authorization-code replay cleanup — both are attacks against this
 *    grant — so an empty family is the deletable evidence those defenses
 *    leave behind. A client WITHOUT the offline_access capability never has
 *    refresh rows, so the rule is skipped for it (its drafting-only tokens
 *    are bounded by the 1-hour access TTL anyway).
 *
 * JWT access tokens leave NO rows (the plugin persists only opaque tokens),
 * which is why the check looks at the REFRESH family — refresh tokens are
 * issued with the first token pair (Claude always requests `offline_access`)
 * and survive until revoked or cascaded.
 */
export async function connectorTokenRevocation(
  db: Db,
  claims: ConnectorTokenClaims,
  opts: { now?: Date } = {},
): Promise<ConnectorRevocationVerdict> {
  const clientId = typeof claims.azp === 'string' && claims.azp !== '' ? claims.azp : typeof claims.client_id === 'string' && claims.client_id !== '' ? claims.client_id : null
  const accountId = typeof claims.sub === 'string' && claims.sub !== '' ? claims.sub : null
  const issuedAt = typeof claims.iat === 'number' && Number.isFinite(claims.iat) ? new Date(claims.iat * 1000) : null
  if (clientId === null || accountId === null || issuedAt === null) {
    return { revoked: true, reason: 'unusable-claims', clientId, accountId }
  }

  const [client] = await db
    .select({ disabled: oauthClient.disabled, scopes: oauthClient.scopes })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1)
  if (!client) return { revoked: true, reason: 'client-missing', clientId, accountId }
  if (client.disabled === true) return { revoked: true, reason: 'client-disabled', clientId, accountId }

  const [account] = await db.select({ id: user.id }).from(user).where(eq(user.id, accountId)).limit(1)
  if (!account) return { revoked: true, reason: 'account-missing', clientId, accountId }

  // Rule 5 (see above): an empty refresh family for a refresh-capable
  // client is the residue of family teardown / code-replay cleanup.
  const canRefresh = (client.scopes ?? []).includes('offline_access')
  const [familyRow] = await db
    .select({ revoked: oauthRefreshToken.revoked })
    .from(oauthRefreshToken)
    .where(and(eq(oauthRefreshToken.clientId, clientId), eq(oauthRefreshToken.userId, accountId)))
    .orderBy(asc(oauthRefreshToken.revoked))
    .limit(1)
  if (canRefresh && !familyRow) {
    return { revoked: true, reason: 'family-torn-down', clientId, accountId }
  }

  const [revokedRow] = await db
    .select({ revoked: oauthRefreshToken.revoked })
    .from(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.clientId, clientId),
        eq(oauthRefreshToken.userId, accountId),
        // `revoked` is set, and set strictly AFTER the token's issue instant.
        // Postgres NULL fails the comparison on its own, so one raw compound
        // expresses "revoked, and revoked after issuance" exactly. STRICT >:
        // rotation legitimately revokes the OLD row and issues the NEW
        // token pair inside the same second/transaction — a >= here would
        // kill every freshly rotated token (observed in the rotation test).
        // Millisecond-precision `revoked` stamps still catch every
        // revocation that happens after the token's issue second begins.
        sql`revoked is not null and revoked > ${issuedAt}`,
      ),
    )
    .orderBy(asc(oauthRefreshToken.revoked))
    .limit(1)
  if (revokedRow) return { revoked: true, reason: 'grant-revoked-after-issue', clientId, accountId }

  return { revoked: false, reason: 'live', clientId, accountId }
}

/**
 * Boolean form for the MCP unit's guard: `true` = refuse the call.
 * Deliberately the SAME query path as connectorTokenRevocation (no caching)
 * so revocation takes effect on the very next request after Settings flips
 * the marker.
 */
export async function isConnectorTokenRevoked(db: Db, claims: ConnectorTokenClaims): Promise<boolean> {
  return (await connectorTokenRevocation(db, claims)).revoked
}

export interface ConnectorGrant {
  clientId: string
  accountId: string
}

/**
 * Settings revocation (DELETE /api/v1/connector/apps/:clientId): marks
 * EVERY live (un-revoked) refresh-token row of the (client, account) grant
 * with the plugin's `revoked` marker — the same marker the provider's
 * refresh path checks and the family teardown sets, so this one write is
 * the plugin-native revocation primitive applied grant-wide. The stateless
 * access JWTs of the grant die on their next use through
 * isConnectorTokenRevoked (rule 4: a revocation newer than the token's
 * issue instant).
 *
 * Returns the number of rows newly marked (0 = no live grant for this
 * account+client — the caller answers 404; already-revoked rows are left
 * alone, so the count is honest, not cumulative).
 */
export async function revokeClientTokensForAccount(db: Db, grant: ConnectorGrant): Promise<number> {
  const rows = await db
    .update(oauthRefreshToken)
    .set({ revoked: new Date() })
    .where(
      and(
        eq(oauthRefreshToken.clientId, grant.clientId),
        eq(oauthRefreshToken.userId, grant.accountId),
        isNull(oauthRefreshToken.revoked),
      ),
    )
    .returning({ id: oauthRefreshToken.id })
  return rows.length
}

/**
 * Best-effort last-use stamp for the Settings list (the pinned contract
 * shows a last-use column; the plugin has no such tracking). Called by the
 * MCP unit after a successful revocation check. A failed stamp never fails
 * the request — usage tracking must not take an authorized call down.
 */
export async function stampConnectorClientUse(db: Db, clientId: string): Promise<void> {
  try {
    await db.update(oauthClient).set({ lastUsedAt: new Date() }).where(eq(oauthClient.clientId, clientId))
  } catch {
    // intentional: verification already succeeded; the stamp is cosmetic
  }
}
