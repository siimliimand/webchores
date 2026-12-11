import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { fromNodeHeaders } from 'better-auth/node'
import type { Auth } from '../auth/auth.js'
import type { Db } from '../db/client.js'
import { oauthClient, oauthRefreshToken } from '../db/schema.js'
import { httpError, requireUser } from '../routes/helpers.js'
import { revokeClientTokensForAccount } from './revocation.js'
import { registerMcpRoute } from './mcp.js'
import { vendorForRedirectUri, type ConnectorVendorId } from './redirect-allowlist.js'

/**
 * The connector's Fastify surface (change add-chat-connector, task 2.2).
 * The OAuth endpoints themselves (/api/auth/oauth2/*, the well-known
 * documents under the mount, register/authorize/token/revoke/consent) are
 * the @better-auth/mcp plugin's, reached through the existing
 * `/api/auth/*` catch-all in src/server.ts — this module owns only what the
 * plugin does NOT provide:
 *
 * 1. ROOT-LEVEL discovery (registerConnectorDiscoveryRoutes). The plugin
 *    serves the RFC 9728 protected-resource metadata and the RFC 8414
 *    authorization-server metadata only where better-auth's router reaches:
 *    under /api/auth. RFC 9728 §3.1 (and Claude's documented probe order,
 *    decision-log 018 fact 2) puts the protected-resource document at the
 *    RESOURCE ORIGIN ROOT — `/.well-known/oauth-protected-resource` and
 *    `/.well-known/oauth-protected-resource/<mcp-path>` — and RFC 8414 §3.1
 *    puts the authorization-server document at
 *    `/.well-known/oauth-authorization-server` + the issuer's path
 *    (`/api/auth` here). These routes FORWARD to auth.handler with the path
 *    the plugin matches on, so the document is built by the plugin itself
 *    (zero duplication, it can never drift from what the plugin serves).
 * 2. THE SETTINGS CONTRACT (pinned, consumed by the web unit's task 3.1):
 *    GET/DELETE /api/v1/connector/apps, session auth, below.
 */

/** The Fastify routes we forward to the better-auth handler, verbatim path. */
const PROTECTED_RESOURCE_PATHS = [
  // Claude's probe order (decision-log 018 fact 2): resource-pended first…
  '/.well-known/oauth-protected-resource/mcp',
  // …then the bare document.
  '/.well-known/oauth-protected-resource',
] as const

/**
 * RFC 8414 §3.1: insert /.well-known/oauth-authorization-server between the
 * authority and the issuer's path. Our issuer is BASE_URL + '/api/auth'
 * (better-auth resolves baseURL = BASE_URL + the default basePath), so the
 * canonical path carries the /api/auth suffix. The plugin's discovery
 * handler accepts exactly this form (and its mounted twin, which the normal
 * /api/auth mount already serves).
 */
const AUTHORIZATION_SERVER_PATHS = [
  '/.well-known/oauth-authorization-server/api/auth',
  // Tolerated alias: some clients probe the bare root path.
  '/.well-known/oauth-authorization-server',
] as const

export interface ConnectorRoutesDeps {
  db: Db
  auth: Auth
}

/**
 * Forwards a discovery request to the better-auth handler with a rewritten
 * path. The plugin's onRequest hooks match on the URL pathname exactly, so
 * the forwarded Request carries the path the plugin expects; everything
 * else (method, headers, query) passes through untouched. The handler's
 * response is mapped back as-is (status, headers, body).
 */
async function forwardToAuth(
  deps: ConnectorRoutesDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  pathWithQuery: string,
): Promise<void> {
  const host = request.headers.host ?? 'localhost'
  const url = new URL(pathWithQuery, `http://${host}`)
  const forwarded = new Request(url.toString(), {
    method: request.method,
    headers: fromNodeHeaders(request.headers),
  })
  const response = await deps.auth.handler(forwarded)
  reply.status(response.status)
  response.headers.forEach((value, key) => reply.header(key, value))
  return reply.send(response.body ? await response.text() : null)
}

/** Registers the root-level discovery forwarders (GET + HEAD, like the plugin). */
export function registerConnectorDiscoveryRoutes(app: FastifyInstance, deps: ConnectorRoutesDeps): void {
  for (const path of [...PROTECTED_RESOURCE_PATHS, ...AUTHORIZATION_SERVER_PATHS]) {
    app.route({
      method: ['GET', 'HEAD'],
      url: path,
      async handler(request, reply) {
        // The forwarded path is the REQUEST path itself for the
        // protected-resource documents (the plugin matches them verbatim);
        // the bare authorization-server root is rewritten to its RFC 8414
        // canonical form so the plugin's issuer-path check recognizes it.
        const suffix =
          path === '/.well-known/oauth-authorization-server' ? '/api/auth' : ''
        return forwardToAuth(deps, request, reply, `${request.url}${suffix}`)
      },
    })
  }
}

/* ------------------------------------------------------------------ */
/* Settings contract (pinned — the web unit's task 3.1 builds on this) */
/* ------------------------------------------------------------------ */

/** GET /api/v1/connector/apps row (the wire shape the web app parses). */
export interface ConnectorAppSummary {
  clientId: string
  clientName: string
  /**
   * The chat vendor NAMED BY THE CALLBACK (add-chatgpt-connector task 2.4,
   * privacy-compliance spec): the allowlist entry the client's registered
   * redirect URI matched — never the client's self-declared registration
   * name (a look-alike client can register as "ChatGPT"; it cannot
   * register someone else's callback). null = no allowlisted callback
   * matched (a client granted before any vendor entry matched, or a foreign
   * shape) — the web app then falls back to the registered name.
   */
  vendor: ConnectorVendorId | null
  /** When the app connected (client registration instant; ISO). */
  createdAt: string
  /** Last verified MCP request (our stamp), ISO — null = never used. */
  lastUsedAt: string | null
}

export interface ConnectorAppsDeps {
  db: Db
}

/**
 * Lists the chat apps CONNECTED to this account: clients holding at least
 * one LIVE (un-revoked) refresh token row. That row IS the durable evidence
 * of a live grant — access tokens are stateless JWTs and leave no rows, so
 * "has a non-revoked token" is exactly "has a non-revoked refresh token"
 * here (a registered-but-never-authorized client has no token rows and is
 * correctly absent; a revoked grant's rows are all marked and it disappears
 * from the list). Expired-but-un-revoked rows still count — the plugin keeps
 * them until the task-2.5 sweep, and an expired refresh token is dead at
 * USE time regardless of the listing.
 *
 * DIRECT-TABLE READ (the documented exception to "auth tables via auth.api
 * only"): no plugin endpoint lists clients by token-holder account.
 */
export async function listConnectorApps(db: Db, accountId: string): Promise<ConnectorAppSummary[]> {
  const rows = await db
    .select({
      clientId: oauthClient.clientId,
      clientName: oauthClient.name,
      clientCreatedAt: oauthClient.createdAt,
      lastUsedAt: oauthClient.lastUsedAt,
      // The registered callbacks — the vendor lookup reads THESE (the
      // allowlist entries the authorize step matched), never the
      // self-declared name.
      redirectUris: oauthClient.redirectUris,
      // Coalesce for the (never observed in practice) row without a
      // createdAt: the first live grant's instant is the honest fallback.
      firstGrantAt: sql<string | null>`min(${oauthRefreshToken.createdAt})`,
    })
    .from(oauthRefreshToken)
    .innerJoin(oauthClient, eq(oauthRefreshToken.clientId, oauthClient.clientId))
    .where(and(eq(oauthRefreshToken.userId, accountId), isNull(oauthRefreshToken.revoked)))
    .groupBy(oauthClient.clientId, oauthClient.name, oauthClient.createdAt, oauthClient.lastUsedAt, oauthClient.redirectUris)
    .orderBy(desc(oauthClient.createdAt))
  return rows.map((row) => {
    const createdAt = row.clientCreatedAt ?? (row.firstGrantAt ? new Date(row.firstGrantAt) : null)
    // The vendor is whichever allowlisted callback this client registered —
    // the FIRST match across its redirect URIs (a client registers one
    // vendor's callbacks; matching any of them names the same vendor).
    const redirectUris = Array.isArray(row.redirectUris) ? row.redirectUris.filter((uri): uri is string => typeof uri === 'string') : []
    // One vendor only when every allowlisted callback the client registered
    // names the same one: a client registered with both Claude's and
    // ChatGPT's callbacks is not labelled with whichever came first.
    const vendors = new Set(redirectUris.map((uri) => vendorForRedirectUri(uri)).filter((v): v is ConnectorVendorId => v !== null))
    const vendor = vendors.size === 1 ? [...vendors][0]! : null
    return {
      clientId: row.clientId,
      // RFC 7591 client_name is optional; an unnamed chat app shows a
      // stable generic label rather than null (the contract pins a string).
      clientName: row.clientName ?? 'Chat app',
      vendor,
      createdAt: (createdAt ?? new Date(0)).toISOString(),
      lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    }
  })
}

export type RegisterConnectorRoutesDeps = ConnectorRoutesDeps

/**
 * Registers everything this task owns on the Fastify app (called from
 * src/server.ts).
 */
export function registerConnectorRoutes(app: FastifyInstance, deps: RegisterConnectorRoutesDeps): void {
  registerConnectorDiscoveryRoutes(app, deps)

  // The remote MCP server at /mcp (add-chat-connector task 2.3): the four
  // account-scoped tools on the official SDK's stateless Streamable HTTP
  // transport behind requireMcpAuth — see src/connector/mcp.ts (design
  // decisions 1 and 3).
  registerMcpRoute(app, deps)

  // GET /api/v1/connector/apps — session auth; the Settings page's list.
  app.get('/api/v1/connector/apps', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const apps = await listConnectorApps(deps.db, request.account!.id)
    return reply.code(200).send({ apps })
  })

  // GET /api/v1/connector/vendor?redirect_uri=… — the CONSENT PAGE's vendor
  // lookup (add-chatgpt-connector tasks 2.4/3.1, design decision 3): which
  // chat vendor does this callback belong to? The page cannot be trusted to
  // parse this itself (the allowlist lives here, and a client's
  // self-declared name proves nothing), so it asks. Deliberately
  // UNAUTHENTICATED and data-free: the answer is only the vendor id of a
  // fixed public allowlist mapping — never account data — so the page can
  // render honestly without inventing a session dependency. Unknown or
  // garbage → `vendor: null`, and the page keeps its registered-name copy.
  app.get('/api/v1/connector/vendor', async (request, reply) => {
    const redirectUri = (request.query as { redirect_uri?: string }).redirect_uri ?? ''
    return reply.code(200).send({ vendor: vendorForRedirectUri(redirectUri) })
  })

  // DELETE /api/v1/connector/apps/:clientId — session auth; the Settings
  // page's revoke (privacy-compliance spec "Revoked app calls → refused as
  // unauthorized"). Revocation marks EVERY live refresh-token row of the
  // (client, account) grant with the plugin's own `revoked` marker — the
  // same marker the provider's refresh path checks, so the NEXT refresh
  // answers invalid_grant and Claude falls back to re-auth; the stateless
  // access JWT dies on its next use through the revocation check the MCP
  // route runs (src/connector/revocation.ts). Consent and client rows are
  // left alone on purpose: a revoked app re-connects as a NEW registration
  // (fresh client id, fresh consent), never by silently resuming the old
  // grant. 404 covers unknown client ids AND clients that hold no tokens
  // for this account (foreign clients are indistinguishable from unknown
  // ones — no existence leak).
  app.delete('/api/v1/connector/apps/:clientId', { preValidation: [requireUser(deps)] }, async (request, reply) => {
    const clientId = (request.params as { clientId?: string }).clientId ?? ''
    const revoked = await revokeClientTokensForAccount(deps.db, { clientId, accountId: request.account!.id })
    if (revoked === 0) throw httpError(404, 'connector-app-not-found')
    return reply.code(200).send({ ok: true })
  })
}
