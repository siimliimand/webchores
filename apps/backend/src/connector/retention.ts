import { and, inArray, isNull, lt, lte, or } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  connectorDrafts,
  oauthAccessToken,
  oauthClient,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
  sharedRecordings,
} from '../db/schema.js'

/**
 * The connector's retention sweep (change add-chat-connector, task 2.5 —
 * design decision 6 + the privacy-compliance spec "Shared recordings are
 * short-lived"). One run performs four independent passes; every count is a
 * real `returning()` count, never an assumption (the attachment-cleanup
 * discipline). The whole sweep is IDEMPOTENT: a second run immediately after
 * the first deletes nothing.
 *
 * 1. TOMBSTONE sweep (hourly — the ack+1h grace makes a daily sweep too
 *    slow: privacy spec "the recording is deleted within one hour" of the
 *    first acknowledged draft; a daily run would let content linger up to
 *    ~24 h past that). Hard-deletes shared_recordings whose `deletedAt` has
 *    passed. `deletedAt` is written by the ack endpoint (now + 1 h, the
 *    chat's fix window — src/connector/device.ts) and by nothing else on
 *    the live path; drafts still attached to a swept recording cascade with
 *    it, which is correct — past the grace the chat can no longer fix
 *    anything, and an undeliverable draft would only linger.
 * 2. 30-DAY sweep: shared_recordings older than 30 days are hard-deleted
 *    whether tombstoned or not (the privacy spec's "Unused share expires"
 *    scenario — the backstop for recordings the device never acknowledged),
 *    and connector_drafts older than 30 days are hard-deleted (device-sync
 *    spec: unacknowledged drafts expire too — the device was off for a
 *    month; the chat's suggestion is stale).
 * 3. ORPHAN sweep — DELIBERATELY NONE, documented so it stays a decision:
 *    the only shape that can outlive its workflow row is a NULL-workflowId
 *    recording (the FK cascades rows whose workflow dies; a re-created
 *    workflow gets a NEW id and the old row — still pointing at the dead
 *    id — cascaded away with it), and the 30-day rule above already
 *    collects exactly those (the schema comment in app.ts names this same
 *    rule). An explicit orphan pass would duplicate it for no rows; add one
 *    only if a real leak is ever demonstrated, do not invent one.
 * 4. CLIENT purge (design risk "Dynamic client registration is abused for
 *    spam → …clients unused for 30 days are purged"): oauth_client rows the
 *    connector last used more than 30 days ago — `lastUsedAt` is the
 *    connector-OWNED column (schema/auth.ts; stampConnectorClientUse stamps
 *    it per verified MCP request, the plugin never touches it) — where
 *    "unused" means NULL-and-old (registered and never once used) or
 *    older-than-30-days. A client whose age cannot be established
 *    (`createdAt` NULL, the column is nullable in the plugin schema) is
 *    NEVER purged — conservative by design. A client holding ANY un-revoked
 *    refresh-token row is NEVER purged, even an expired-but-un-revoked one
 *    (the same liveness convention as the Settings list in settings.ts: an
 *    un-revoked row IS a live grant; the purge must never kill one).
 *    Plugin-table FK order for the doomed clients — access tokens →
 *    refresh tokens → consents → client↔resource links → client (all
 *    ON DELETE CASCADE, so the order exists for the counts and clarity, the
 *    account-deletion job's rationale). `oauth_client_assertion` carries no
 *    client FK (it is jti replay protection keyed by id alone) — there is
 *    nothing per-client to delete there, deliberately.
 */

export interface ConnectorRetentionDeps {
  db: Db
  log: (line: string) => void
}

export interface ConnectorRetentionOptions {
  now?: Date
  /** The 30-day window in days (design decision 6 / privacy spec default 30). */
  days?: number
}

export interface ConnectorRetentionResult {
  /** Tombstoned recordings past the ack+1h grace, hard-deleted. */
  deletedTombstonedRecordings: number
  /** Recordings older than `days` (tombstoned or not), hard-deleted. */
  deletedExpiredRecordings: number
  /** Unacknowledged drafts older than `days`, hard-deleted. */
  deletedExpiredDrafts: number
  /** Unused OAuth clients purged (the DCR-spam design risk). */
  purgedClients: number
  /** The purged clients' stored token rows (access + refresh; normally empty — access tokens are stateless JWTs). */
  purgedTokenRows: number
  /** The purged clients' consent + client↔resource rows. */
  purgedGrantRows: number
}

/** Spec default: everything shared with the connector lives at most 30 days. */
export const CONNECTOR_RETENTION_DAYS = 30

export async function runConnectorRetention(deps: ConnectorRetentionDeps, options: ConnectorRetentionOptions = {}): Promise<ConnectorRetentionResult> {
  const now = options.now ?? new Date()
  const days = options.days ?? CONNECTOR_RETENTION_DAYS
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000)

  // 1. Tombstone sweep (see module doc): deletedAt has passed → hard delete.
  const tombstoned = await deps.db
    .delete(sharedRecordings)
    .where(lte(sharedRecordings.deletedAt, now))
    .returning({ id: sharedRecordings.id })

  // 2a. The 30-day recording backstop — applies to tombstoned and live rows
  //     alike, so it also catches a recording tombstoned for the ack grace
  //     whose createdAt is ALREADY past the window.
  const expiredRecordings = await deps.db
    .delete(sharedRecordings)
    .where(lt(sharedRecordings.createdAt, cutoff))
    .returning({ id: sharedRecordings.id })

  // 2b. Unacknowledged drafts expire too (device-sync spec) — this cascades
  //     nothing (drafts reference recordings, not the other way round).
  const expiredDrafts = await deps.db
    .delete(connectorDrafts)
    .where(lt(connectorDrafts.createdAt, cutoff))
    .returning({ id: connectorDrafts.id })

  // 4. Unused-client purge (see module doc for the exact rule). One
  //    transaction: candidate selection, the live-grant exclusion and the
  //    FK-ordered deletes belong together, so the counts can never describe
  //    a half-purge.
  const purge = await deps.db.transaction(async (tx) => {
    // Candidates: unused for 30 days — never used AND old enough, or last
    // used before the cutoff. A NULL createdAt never becomes a candidate via
    // the first arm (NULL fails lt()), which IS the conservative rule.
    const candidates = await tx
      .select({ clientId: oauthClient.clientId })
      .from(oauthClient)
      .where(
        or(
          and(isNull(oauthClient.lastUsedAt), lt(oauthClient.createdAt, cutoff)),
          lt(oauthClient.lastUsedAt, cutoff),
        ),
      )
    const candidateIds = candidates.map((row) => row.clientId)
    if (candidateIds.length === 0) return { clients: 0, tokenRows: 0, grantRows: 0 }

    // NEVER purge a live grant: one un-revoked refresh row (expired or not)
    // keeps the client (settings.ts's listing uses the same liveness rule).
    const granted = await tx
      .selectDistinct({ clientId: oauthRefreshToken.clientId })
      .from(oauthRefreshToken)
      .where(and(inArray(oauthRefreshToken.clientId, candidateIds), isNull(oauthRefreshToken.revoked)))
    const grantedSet = new Set(granted.map((row) => row.clientId))
    const doomed = candidateIds.filter((clientId) => !grantedSet.has(clientId))
    if (doomed.length === 0) return { clients: 0, tokenRows: 0, grantRows: 0 }

    // FK order (module doc): tokens → consents → links → client. Each count
    // is real, the log stays honest.
    const accessRows = await tx
      .delete(oauthAccessToken)
      .where(inArray(oauthAccessToken.clientId, doomed))
      .returning({ id: oauthAccessToken.id })
    const refreshRows = await tx
      .delete(oauthRefreshToken)
      .where(inArray(oauthRefreshToken.clientId, doomed))
      .returning({ id: oauthRefreshToken.id })
    const consentRows = await tx
      .delete(oauthConsent)
      .where(inArray(oauthConsent.clientId, doomed))
      .returning({ id: oauthConsent.id })
    const linkRows = await tx
      .delete(oauthClientResource)
      .where(inArray(oauthClientResource.clientId, doomed))
      .returning({ id: oauthClientResource.id })
    const clientRows = await tx
      .delete(oauthClient)
      .where(inArray(oauthClient.clientId, doomed))
      .returning({ clientId: oauthClient.clientId })

    return {
      clients: clientRows.length,
      tokenRows: accessRows.length + refreshRows.length,
      grantRows: consentRows.length + linkRows.length,
    }
  })

  const result: ConnectorRetentionResult = {
    deletedTombstonedRecordings: tombstoned.length,
    deletedExpiredRecordings: expiredRecordings.length,
    deletedExpiredDrafts: expiredDrafts.length,
    purgedClients: purge.clients,
    purgedTokenRows: purge.tokenRows,
    purgedGrantRows: purge.grantRows,
  }
  deps.log(
    `[jobs:connector-retention] recordings tombstoned=${result.deletedTombstonedRecordings} ` +
      `expired30d=${result.deletedExpiredRecordings} drafts30d=${result.deletedExpiredDrafts} ` +
      `clientsPurged=${result.purgedClients} (tokenRows=${result.purgedTokenRows} grantRows=${result.purgedGrantRows}) ` +
      `cutoff=${cutoff.toISOString()}`,
  )
  return result
}
