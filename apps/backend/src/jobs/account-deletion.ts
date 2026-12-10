import { eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  accountSettings,
  deletionLog,
  deviceWorkflowApprovals,
  devices,
  emailLog,
  expectedRuns,
  pairingCodes,
  revokedDeviceTokens,
  runAttachments,
  runs,
  scheduleRegistrations,
  stepLogs,
  user,
  verification,
  workflowVersions,
  workflows,
} from '../db/schema.js'
import { QUEUES } from '../boss.js'
import type { AccountDeletionJob } from './payloads.js'

/**
 * Whole-account deletion (add-account-data-rights task 1.3): the job behind
 * POST /api/v1/account/delete. "Delete my account" removes EVERY trace of the
 * account — app tables, the Better Auth user row (which cascades session,
 * account/password-hash and twoFactor), the better-auth verification rows
 * that refer to the user by VALUE (no FK — see the delete below), and the
 * device tokens' ability to keep authenticating.
 *
 * Order of operations:
 *
 * 1. Idempotence: a user row that is already gone ends the run quietly (pg-boss
 *    retries must never turn into a half-run or an error loop).
 * 2. The account's device-token hashes move into `revoked_device_tokens`
 *    (expiresAt = now + REVOKED_DEVICE_TOKEN_DAYS): a paired extension asking
 *    for work afterwards gets 410 account-deleted instead of a bare 401.
 * 3. Pending pg-boss email jobs of the account are CANCELLED before any row
 *    dies — a pending email cannot go out after deletion (design decision 1).
 *    pg-boss jobs live on their own connection, so this cannot ride the
 *    deletion transaction: the tiny race is a job picked up as 'active'
 *    between findJobs(queued) and the commit. Accepted: the send itself is
 *    best-effort and the window is milliseconds.
 * 4. ONE transaction with the EXPLICIT FK order
 *    step_logs → runs → expected_runs → schedule_registrations →
 *    device_workflow_approvals → workflow_versions → workflows → devices →
 *    email_log → account_settings → pairing_codes, then the better-auth
 *    `user` row LAST (its cascades remove session/account/twoFactor, plus
 *    any table added later with an account FK — e.g. the pilot tables).
 *    The better-auth `verification` table has NO FK to `user` — a pending
 *    password-reset row carries the user id in its `value` column
 *    (better-auth's forgetPassword stores `value = user.id`,
 *    `identifier = "reset-password:<token>"`) — so it is deleted EXPLICITLY
 *    by that value alongside the app tables; the user cascade alone would
 *    leave it behind.
 *    run_attachments (add-email-file-attachments) joins the
 *    run-scoped prefix ahead of runs, whose FK it carries. Every FK in the
 *    chain is ON DELETE CASCADE, so the order
 *    is not needed for correctness — it is needed for TESTABILITY (design
 *    decision 2): each table's count is captured via `.returning({ id })` and
 *    lands in the `deletion_log` row written in the same transaction.
 *
 * The deletion_log row has, by design, no account id, no email, no token — a
 * deletion that leaves an identifier behind would defeat itself.
 */

/** The narrow pg-boss surface this job needs (tests inject a capturing stub). */
export interface AccountDeletionBoss {
  findJobs(
    name: string,
    options?: { data?: object; queued?: boolean; limit?: number },
  ): Promise<Array<{ id: string }>>
  cancel(name: string, id: string | string[]): Promise<unknown>
}

export interface AccountDeletionDeps {
  db: Db
  /** Started pg-boss — email cancellation is skipped (with a log) when null. */
  boss: AccountDeletionBoss | null
  log: (line: string) => void
}

export interface AccountDeletionOptions {
  now?: Date
  /** Revocation window in days (env REVOKED_DEVICE_TOKEN_DAYS; default 90). */
  revokedTokenDays?: number
}

/** Per-table deletion counts (deletion_log.counts; numbers only, no ids). */
export type AccountDeletionCounts = {
  users: number
  stepLogs: number
  /** add-email-file-attachments: stored attachment bytes, deleted ahead of runs. */
  runAttachments: number
  runs: number
  expectedRuns: number
  scheduleRegistrations: number
  deviceWorkflowApprovals: number
  workflowVersions: number
  workflows: number
  devices: number
  emailLog: number
  accountSettings: number
  pairingCodes: number
  /** Pending better-auth verification rows (reset tokens carry the user id in `value`). */
  verifications: number
}

export interface AccountDeletionResult {
  /** False when the user row was already gone (idempotent no-op). */
  userFound: boolean
  counts: AccountDeletionCounts
  /** Device-token hashes written into revoked_device_tokens. */
  revokedTokens: number
  /** Pending email jobs cancelled before the deletion. */
  cancelledEmailJobs: number
}

/** Spec default: a revoked token keeps answering 410 for 90 days. */
export const DEFAULT_REVOKED_TOKEN_DAYS = 90

const FIND_JOBS_LIMIT = 1000

/**
 * Cancels every queued (not-yet-active) email job carrying this accountId
 * (email payloads are a pinned seam and always carry `accountId`). Loops
 * because cancel is bounded by findJobs' limit; a job that becomes 'active'
 * mid-loop is left to finish (see module doc on the race).
 */
async function cancelPendingEmailJobs(boss: AccountDeletionBoss, accountId: string): Promise<number> {
  let cancelled = 0
  for (;;) {
    const pending = await boss.findJobs(QUEUES.email, { data: { accountId }, queued: true, limit: FIND_JOBS_LIMIT })
    if (pending.length === 0) break
    await boss.cancel(QUEUES.email, pending.map((job) => job.id))
    cancelled += pending.length
    if (pending.length < FIND_JOBS_LIMIT) break
  }
  return cancelled
}

export async function runAccountDeletion(
  deps: AccountDeletionDeps,
  payload: AccountDeletionJob,
  options: AccountDeletionOptions = {},
): Promise<AccountDeletionResult> {
  const now = options.now ?? new Date()
  const revokedTokenDays = options.revokedTokenDays ?? DEFAULT_REVOKED_TOKEN_DAYS

  // 1. Idempotence: already deleted (a retry after a committed run) → done.
  const [userRow] = await deps.db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, payload.accountId))
    .limit(1)
  if (!userRow) {
    deps.log(`[jobs:account-deletion] account ${payload.accountId} already gone — nothing to do`)
    return {
      userFound: false,
      counts: {
        users: 0,
        stepLogs: 0,
        runAttachments: 0,
        runs: 0,
        expectedRuns: 0,
        scheduleRegistrations: 0,
        deviceWorkflowApprovals: 0,
        workflowVersions: 0,
        workflows: 0,
        devices: 0,
        emailLog: 0,
        accountSettings: 0,
        pairingCodes: 0,
        verifications: 0,
      },
      revokedTokens: 0,
      cancelledEmailJobs: 0,
    }
  }

  // 2. Revoke the account's device tokens (BEFORE the rows die — the hashes
  //    must outlive the devices they name).
  const deviceTokens = await deps.db
    .select({ tokenHash: devices.tokenHash })
    .from(devices)
    .where(eq(devices.accountId, payload.accountId))
  const tokenHashes = deviceTokens.map((row) => row.tokenHash).filter(isSha256Hex)
  const revocationExpiresAt = new Date(now.getTime() + revokedTokenDays * 24 * 60 * 60 * 1000)
  let revokedTokens = 0
  if (tokenHashes.length > 0) {
    // Upsert: a hash may already be present from a previous revocation; the
    // fresh expiry wins (fresh revocation, fresh window).
    const inserted = await deps.db
      .insert(revokedDeviceTokens)
      .values(tokenHashes.map((tokenHash) => ({ tokenHash, expiresAt: revocationExpiresAt })))
      .onConflictDoUpdate({
        target: revokedDeviceTokens.tokenHash,
        set: { expiresAt: revocationExpiresAt },
      })
      .returning({ tokenHash: revokedDeviceTokens.tokenHash })
    revokedTokens = inserted.length
  }

  // 3. A pending email cannot go out after deletion — cancel before the
  //    transaction (see module doc for why this cannot ride the same tx).
  let cancelledEmailJobs = 0
  if (deps.boss) {
    try {
      cancelledEmailJobs = await cancelPendingEmailJobs(deps.boss, payload.accountId)
    } catch (cause) {
      // Cancellation must not block the deletion (the design's hard
      // requirement is the row removal); a failed cancel is logged loudly.
      deps.log(
        `[jobs:account-deletion] email cancellation failed for ${payload.accountId}: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  } else {
    deps.log('[jobs:account-deletion] no pg-boss handle — skipping pending-email cancellation (dev/test mode)')
  }

  // 4. The deletion transaction: explicit FK order, per-table counts.
  const emptyCounts: AccountDeletionCounts = {
    users: 0,
    stepLogs: 0,
    runAttachments: 0,
    runs: 0,
    expectedRuns: 0,
    scheduleRegistrations: 0,
    deviceWorkflowApprovals: 0,
    workflowVersions: 0,
    workflows: 0,
    devices: 0,
    emailLog: 0,
    accountSettings: 0,
    pairingCodes: 0,
    verifications: 0,
  }

  return deps.db.transaction(async (tx) => {
    const counts: AccountDeletionCounts = { ...emptyCounts }

    const deviceIds = tx.select({ id: devices.id }).from(devices).where(eq(devices.accountId, payload.accountId))
    const workflowIds = tx
      .select({ id: workflows.id })
      .from(workflows)
      .where(eq(workflows.accountId, payload.accountId))
    const runIds = tx.select({ id: runs.id }).from(runs).where(inArray(runs.deviceId, deviceIds))

    counts.stepLogs = (
      await tx.delete(stepLogs).where(inArray(stepLogs.runId, runIds)).returning({ id: stepLogs.id })
    ).length
    // add-email-file-attachments: the account's stored attachment bytes are
    // run-scoped file content — deleted here ahead of runs, whose FK each row
    // carries (same explicit-order discipline as step_logs above).
    counts.runAttachments = (
      await tx.delete(runAttachments).where(inArray(runAttachments.runId, runIds)).returning({ id: runAttachments.id })
    ).length
    counts.runs = (await tx.delete(runs).where(inArray(runs.deviceId, deviceIds)).returning({ id: runs.id })).length
    counts.expectedRuns = (
      await tx.delete(expectedRuns).where(inArray(expectedRuns.deviceId, deviceIds)).returning({ id: expectedRuns.id })
    ).length
    counts.scheduleRegistrations = (
      await tx
        .delete(scheduleRegistrations)
        .where(inArray(scheduleRegistrations.deviceId, deviceIds))
        .returning({ id: scheduleRegistrations.id })
    ).length
    counts.deviceWorkflowApprovals = (
      await tx
        .delete(deviceWorkflowApprovals)
        .where(inArray(deviceWorkflowApprovals.deviceId, deviceIds))
        .returning({ deviceId: deviceWorkflowApprovals.deviceId })
    ).length
    counts.workflowVersions = (
      await tx
        .delete(workflowVersions)
        .where(inArray(workflowVersions.workflowId, workflowIds))
        .returning({ id: workflowVersions.id })
    ).length
    counts.workflows = (
      await tx.delete(workflows).where(eq(workflows.accountId, payload.accountId)).returning({ id: workflows.id })
    ).length
    counts.devices = (
      await tx.delete(devices).where(eq(devices.accountId, payload.accountId)).returning({ id: devices.id })
    ).length
    counts.emailLog = (
      await tx.delete(emailLog).where(eq(emailLog.accountId, payload.accountId)).returning({ id: emailLog.id })
    ).length
    counts.accountSettings = (
      await tx
        .delete(accountSettings)
        .where(eq(accountSettings.accountId, payload.accountId))
        .returning({ accountId: accountSettings.accountId })
    ).length
    counts.pairingCodes = (
      await tx
        .delete(pairingCodes)
        .where(eq(pairingCodes.accountId, payload.accountId))
        .returning({ id: pairingCodes.id })
    ).length

    // The better-auth verification rows: a pending password-reset token is a
    // row whose `value` IS the user id (identifier `reset-password:<token>`)
    // and the table carries no FK to `user` — the user cascade would leave
    // it behind, so it is deleted explicitly by that value (the spec's "no
    // row referring to the account may remain"). Verified against
    // better-auth 1.7.28: email verification uses signed tokens, not rows.
    counts.verifications = (
      await tx.delete(verification).where(eq(verification.value, payload.accountId)).returning({ id: verification.id })
    ).length

    // The Better Auth user row LAST: its cascades remove session,
    // account (password hash) and twoFactor — plus any future
    // account-scoped table, which is why those need no explicit delete here.
    counts.users = (await tx.delete(user).where(eq(user.id, payload.accountId)).returning({ id: user.id })).length

    // 5. The durable receipt — same transaction, no identifiers by design.
    await tx.insert(deletionLog).values({
      kind: 'account',
      counts,
      requestedVia: payload.requestedVia,
    })

    deps.log(
      `[jobs:account-deletion] deleted account ${payload.accountId} (via ${payload.requestedVia}): ${JSON.stringify(counts)}`,
    )
    return { userFound: true, counts, revokedTokens, cancelledEmailJobs }
  })
}

/** devices.tokenHash is always a sha256 hex (hashDeviceToken); keep the guard cheap. */
function isSha256Hex(tokenHash: string): boolean {
  return /^[0-9a-f]{64}$/.test(tokenHash)
}
