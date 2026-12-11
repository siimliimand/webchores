import { type AnyPgColumn, boolean, customType, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { user } from './auth.js'

/**
 * Product tables. Every row is account-scoped, directly (accountId) or via a
 * device. All instants are timestamptz. UUIDs come from Postgres
 * gen_random_uuid() (core since PG13).
 *
 * Wave map (task 9.x):
 * - 9.4 sync/backup writes workflows + workflow_versions, restores without
 *   approvals (approvals are device-scoped on purpose).
 * - 9.5 sync/schedules writes schedule_registrations + expected_runs.
 * - 9.6 ingest writes runs + step_logs, matches expected_runs.
 * - 9.7 detector/reconciliation reads expected_runs, writes state + email_log.
 * - 9.8 mailer writes email_log delivery outcomes.
 * - 9.9 retention deletes old step_logs.
 */

/** Terminal and waiting run states, mirroring the interpreter's run model. */
export type RunStatus =
  | 'succeeded'
  | 'failed-and-notified'
  | 'expired-missed'
  | 'skipped-duplicate'
  | 'skipped-superseded'
  | 'stopped-by-user'
  | 'sign-in-requested'
  | 'ask-human'

export type RunTriggerKind = 'schedule' | 'on-demand'

export type DeviceStatus = 'active' | 'removed'

/**
 * Expected-run lifecycle states. 'awaiting-device' (design decision 2 of
 * add-offline-aware-scheduling) holds a run whose late window ended while the
 * device was offline: no missed-run email is sent and the row waits for the
 * device to deliver a terminal state (decision 3), which settles it to
 * 'received'.
 */
export type ExpectedRunState =
  | 'expected'
  | 'awaiting-device'
  | 'received'
  | 'missed-notice-sent'
  | 'received-after-notice'
  /**
   * 'deleted-by-user' (change add-account-data-rights): the user erased their
   * run history. PAST occurrences (dueTime <= now at deletion time) flip to
   * this state so the detector and reconciliation stay quiet on them forever
   * (the linked run rows are gone); FUTURE occurrences stay 'expected' so
   * monitoring continues uninterrupted.
   */
  | 'deleted-by-user'

export type EmailLogKind =
  | 'run-notice'
  | 'failure'
  | 'sign-in'
  | 'missed-run'
  | 'grouped-sign-in'
  | 'offline-device'
  // The late-attachment email (add-email-file-attachments): a follow-up email
  // carrying a file whose upload landed after the run notice already went out.
  | 'attachment-email'

/**
 * The occurrence a `skipped-superseded` run names as its replacement
 * (interpreter's OccurrenceRef): the occurrence id and its due instant.
 */
export interface SupersededByRef {
  id: string
  dueTimeIso: string
}

/**
 * Delivery outcomes. 'plan-gated' (change add-billing, task 2.5): the send was
 * REFUSED because the account's plan lacks the kind's entitlement while
 * BILLING_ENFORCED is on — recorded honestly instead of sent (the job
 * completes without error; `failure_reason` names the missing entitlement).
 * Plain text column — adding this value needs no migration.
 */
export type EmailLogStatus = 'sent' | 'failed' | 'plan-gated'

/**
 * Why a schedule registration was withdrawn. Null while the row is live.
 *
 * - 'ownership-moved' (design decision 8 of harden-run-correctness): another
 *   device registered the schedule and took ownership. The withdrawal is a
 *   PENDING NOTICE: the former owner's contact responses list the workflow
 *   (`withdrawnWorkflows`) until one of its own schedules syncs no longer
 *   carries it — which stamps 'device' and acknowledges the notice.
 * - 'device': the device dropped the schedule itself (absent from its
 *   full-state payload or in its explicit `withdrawn` list) — it already
 *   knows, no notice is owed. Also covers rows withdrawn before this column
 *   existed (legacy rows stay notice-free).
 */
export type ScheduleWithdrawnReason = 'ownership-moved' | 'device'

/**
 * Devices paired to an account. The device token itself is never stored; only
 * its sha256 hex hash (unique index = auth lookup). Removing a device does not
 * delete the row (run history must survive unpairing).
 */
export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Display name. Pairing assigns a constant for now (see src/pairing.ts). */
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    status: text('status').$type<DeviceStatus>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    /**
     * The offline period the last offline-alert email covered (design decision
     * 4 of add-offline-aware-scheduling) — "one email per offline period". A
     * period is identified by the device's current `lastSeenAt` instant
     * (`offline:<iso>`): contact starts a new period, so a later offline
     * stretch can email again. Null = no offline email sent yet.
     */
    offlineNotifiedPeriodId: text('offline_notified_period_id'),
  },
  (table) => [index('devices_account_id_idx').on(table.accountId)],
)

/** One-time pairing codes. Stored HMAC-hashed; single-use enforced at redeem time. */
export const pairingCodes = pgTable(
  'pairing_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('pairing_codes_code_hash_idx').on(table.codeHash)],
)

/**
 * Workflows backed up from devices. `clientId` is the device-local workflow id
 * (the extension's store key); the pair (accountId, clientId) is the stable
 * identity across versions. Backup semantics live in the sync wave (9.4).
 */
export const workflows = pgTable(
  'workflows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    name: text('name').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [unique('workflows_account_client_unique').on(table.accountId, table.clientId)],
)

/**
 * Where one workflow version came from (change add-launch-metrics, task 1.2).
 * Set ONCE at version creation on the device and never changed (design
 * decision 1: write-once) — the backend only stores and returns it.
 *
 * - `source`: which flow created the version. `repair` and the routes
 *   `hosted`/`connector` are written by their own (not-yet-landed) changes;
 *   the backend stores whatever valid value arrives.
 * - `route`: for `ai`-drafted versions, which AI route drafted it.
 * - `autoApplied`: whether the device applied the draft without user review.
 *
 * This is METADATA on the workflow_versions row, NEVER part of the workflow
 * document — so it cannot affect validation, the diff or approval. camelCase
 * JSON, exactly the wire shape the backup carries.
 */
export type VersionProvenanceSource =
  | 'recording'
  | 'ai'
  | 'repair'
  | 'import'
  | 'sample'
  | 'restore'

/** How an `ai`-source version was drafted (see VersionProvenanceJson). */
export type VersionProvenanceRoute = 'paste' | 'own-key' | 'hosted' | 'connector'

export interface VersionProvenanceJson {
  source: VersionProvenanceSource
  route?: VersionProvenanceRoute
  autoApplied?: boolean
}

/** Every version of every workflow (full-version backup, all versions kept). */
export const workflowVersions = pgTable(
  'workflow_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** The validated workflow document (JSON). */
    doc: jsonb('doc').notNull(),
    importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Version provenance (add-launch-metrics, task 1.2) — see
     * VersionProvenanceJson. Nullable: legacy rows (and rows pushed without a
     * provenance entry, or with a malformed one) have null, and a null reads
     * as "unknown" (the device falls back to source 'restore' for those).
     */
    provenance: jsonb('provenance').$type<VersionProvenanceJson>(),
  },
  (table) => [unique('workflow_versions_workflow_version_unique').on(table.workflowId, table.version)],
)

/**
 * Defensive parse of one wire provenance value (add-launch-metrics task 1.2):
 * valid when it is an object whose `source` is one of the six strings, whose
 * `route` (if present) is one of the four strings and whose `autoApplied` (if
 * present) is a boolean. Anything else — non-object, wrong source, wrong
 * route, wrong autoApplied — parses to null. The backup push NEVER fails over
 * a metrics field (a malformed entry stores null for that version); the same
 * parse guards the restore/export reads, so a hand-edited row cannot leak a
 * broken value either.
 */
export function parseVersionProvenance(value: unknown): VersionProvenanceJson | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as { source?: unknown; route?: unknown; autoApplied?: unknown }
  const sources: VersionProvenanceSource[] = ['recording', 'ai', 'repair', 'import', 'sample', 'restore']
  const routes: VersionProvenanceRoute[] = ['paste', 'own-key', 'hosted', 'connector']
  if (!sources.includes(candidate.source as VersionProvenanceSource)) return null
  if (candidate.route !== undefined && !routes.includes(candidate.route as VersionProvenanceRoute)) return null
  if (candidate.autoApplied !== undefined && typeof candidate.autoApplied !== 'boolean') return null
  return {
    source: candidate.source as VersionProvenanceSource,
    ...(candidate.route !== undefined ? { route: candidate.route as VersionProvenanceRoute } : {}),
    ...(candidate.autoApplied !== undefined ? { autoApplied: candidate.autoApplied } : {}),
  }
}

/**
 * Approvals are DEVICE-scoped, not account-scoped: a restored workflow arrives
 * unapproved on its new device. The server copy is backup only.
 */
export const deviceWorkflowApprovals = pgTable(
  'device_workflow_approvals',
  {
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Composite PK: one approval per device per workflow version.
    unique('device_workflow_approvals_pk').on(table.deviceId, table.workflowId, table.version),
    index('device_workflow_approvals_device_idx').on(table.deviceId),
  ],
)

/**
 * The server-side workflow audit log (change harden-for-public-launch, task
 * 1.1; privacy-compliance spec "Users can see the history of their workflows
 * on the server"): one append-only row per server-side workflow change — a
 * version backed up, restored (fetched for import by a device), approved as
 * reported by a device, a schedule that moved devices, a workflow deleted —
 * with the actor (device, web session, connector client or system) and the
 * time. METADATA ONLY by design: no document content and no diff ever lands
 * here (the "History has no content" scenario); the diff can always be
 * recomputed from `workflow_versions` when a reader needs it.
 *
 * Every row is written by the SAME transaction as the change it describes
 * (device-sync spec "Workflow changes on the server are recorded with the
 * change"), so a change cannot exist without its event and a rolled-back
 * change leaves no event behind. Rows live as long as their workflow (kept
 * for the life of the workflow) and die with the account (cascade).
 *
 * `detail` is the one nullable escape hatch the spec needs: the
 * `schedule-moved` entry must name BOTH devices ("one schedule-moved entry
 * names both devices' ids") — the new owner is the actor (`actor_id`), the
 * former owner rides in `detail.from_device_id`. Still metadata only.
 */
export type WorkflowAuditEvent =
  | 'version-backed-up'
  | 'version-restored'
  | 'version-approved-on-device'
  | 'workflow-deleted'
  | 'schedule-moved'
  // Wired by add-chat-connector when it lands (whichever of the two changes
  // is implemented second adds the write site).
  | 'connector-draft-submitted'

export type WorkflowAuditActorKind = 'device' | 'session' | 'connector' | 'system'

export interface WorkflowAuditDetail {
  /** `schedule-moved`: the device that owned the schedule before the move. */
  fromDeviceId?: string
  /** `schedule-moved`: the device that owns it after the move (the actor). */
  toDeviceId?: string
}

export const workflowAudit = pgTable(
  'workflow_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    /** The workflow version the event names; null for events without one. */
    version: integer('version'),
    event: text('event').$type<WorkflowAuditEvent>().notNull(),
    actorKind: text('actor_kind').$type<WorkflowAuditActorKind>().notNull(),
    /** The device id, session/user id or connector client id — opaque. */
    actorId: text('actor_id').notNull(),
    detail: jsonb('detail').$type<WorkflowAuditDetail>(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The History view reads one workflow's entries newest first.
    index('workflow_audit_workflow_at_idx').on(table.workflowId, table.at),
    // Account-scoped reads (export, account deletion).
    index('workflow_audit_account_at_idx').on(table.accountId, table.at),
  ],
)

/**
 * Run results ingested from devices. (deviceId, clientRunId) is the
 * idempotency key: re-delivery of the same entry is accepted once (9.6).
 * scheduledDueTime + occurrenceIdentity tie a run to its scheduled occurrence.
 */
export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    clientRunId: text('client_run_id').notNull(),
    status: text('status').$type<RunStatus>().notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** The occurrence's scheduled due time; null for on-demand runs. */
    scheduledDueTime: timestamp('scheduled_due_time', { withTimezone: true }),
    triggerKind: text('trigger_kind').$type<RunTriggerKind>().notNull(),
    /** Whether the user asked to be emailed about this run. */
    noticeWanted: boolean('notice_wanted').notNull().default(false),
    /** workflowId + scheduled due time (see workflow-schema occurrence code). */
    occurrenceIdentity: text('occurrence_identity'),
    /**
     * Set only on 'skipped-superseded' runs: the occurrence that superseded
     * this one (run-observability spec "Superseded occurrence"). Names and
     * times only — never page content.
     */
    supersededBy: jsonb('superseded_by').$type<SupersededByRef>(),
    /** Set when the notice email for this run was sent (dedup in 9.7/9.8). */
    noticeSentAt: timestamp('notice_sent_at', { withTimezone: true }),
    /**
     * Set when the result arrived from a device that did not own the
     * workflow's schedule at ingest time (task 5.3, design decision 8 of
     * harden-run-correctness): the accepted edge where a former owner's
     * catch-up lands before its first successful contact. The run is STORED
     * (never rejected) and flagged for the run history. Scheduled runs only —
     * an on-demand run has no schedule to co-own.
     */
    duplicateDevice: boolean('duplicate_device').notNull().default(false),
  },
  (table) => [
    unique('runs_device_client_run_unique').on(table.deviceId, table.clientRunId),
    index('runs_workflow_id_idx').on(table.workflowId),
    index('runs_device_started_idx').on(table.deviceId, table.startedAt),
  ],
)

/**
 * Per-step run logs. No page content anywhere — checks results and metadata
 * only (privacy spec). seq orders the steps within one run.
 */
export const stepLogs = pgTable(
  'step_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    stepId: text('step_id').notNull(),
    type: text('type').notNull(),
    status: text('status').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** Which locator in the ranked list matched (null = none / non-page step). */
    locatorMatched: text('locator_matched'),
    /** Array of { name, passed, expected? } check results. */
    checks: jsonb('checks').notNull(),
    /** Doc-derived warnings (fallback locators, retries) — never page content. */
    warnings: jsonb('warnings').$type<string[]>(),
    error: text('error'),
    /**
     * add-soak-evidence-report (task 1.2): the capture method that produced a
     * download step's file ('fetch' | 'blob-catch' | 'watch') — the
     * structured field the step-log entry carries (the backend wire schema
     * rejects it on non-download steps). Null for every other step and for
     * pre-field payloads. Pruned with the log by the retention job.
     */
    captureMethod: text('capture_method'),
  },
  (table) => [
    unique('step_logs_run_seq_unique').on(table.runId, table.seq),
    index('step_logs_run_id_idx').on(table.runId),
  ],
)

/**
 * The waiting periods of a run (add-soak-evidence-report, design decision 1):
 * one row per waiting status a run REPORTED, with the page origin (scheme +
 * host) of the step that waited. `runs` is upserted last-write-wins, so a
 * run that waited for sign-in and then succeeded keeps no record of the wait
 * on its own row — the session-lifetime measurement lives here instead. The
 * run row keeps its current meaning; this is a pure side table (cascade on
 * the run, pruned with the log retention).
 *
 * Idempotency (ingest, task 1.3): a waiting entry opens the run's row for
 * that kind unless one already exists (open OR closed — a re-delivered or
 * stale wait entry never reopens one); the next entry of any other status
 * closes every open row (`ended_at` set). Partial unique index: at most one
 * OPEN wait per (run, kind).
 */
export const runWaits = pgTable(
  'run_waits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The waiting status that opened the wait ('sign-in-requested' | 'ask-human'). */
    kind: text('kind').$type<RunStatus>().notNull(),
    /** The waiting page's origin (scheme + host only); null when the device could not read it. */
    siteOrigin: text('site_origin'),
    /** When the backend received the waiting entry (the wait's start, best known). */
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    /** When the same run next reported another state; null while the wait is open. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('run_waits_run_kind_open_unique')
      .on(table.runId, table.kind)
      .where(sql`ended_at is null`),
    index('run_waits_run_id_idx').on(table.runId),
  ],
)

/**
 * Per-device per-day heartbeat counts (add-soak-evidence-report, design
 * decision 5): how often a device made contact on each UTC day — the
 * 15-vs-30-minute cadence measurement decision 007's revisit trigger waits
 * for. Deliberately an AGGREGATE: no per-contact timestamps and no content
 * (one `count` column next to the day key), so the table cannot become a
 * contact log. Rows are pruned with the run-log retention.
 */
export const deviceContactDays = pgTable(
  'device_contact_days',
  {
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    /** The UTC day the contacts belong to, `YYYY-MM-DD` (the submitDayKey convention). */
    day: text('day').notNull(),
    /** Heartbeats received that day (upserted with `count + 1` per contact). */
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.day] })],
)

/**
 * Raw binary column for run-notice attachment bytes (add-email-file-attachments).
 * bytea round-trips as a Buffer on both ends (node-postgres), so no mode dance.
 */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

/**
 * Run notice file attachments (add-email-file-attachments): bytes a device
 * captured for a step named by the workflow document's `email_notice` `attach`.
 * TRANSIENT BY DESIGN — the email worker deletes the run's rows right after the
 * provider accepts the notice, and a cleanup sweep deletes anything never sent
 * once `expiresAt` (upload + 72 h) passes. Account-scoped like every table.
 * (runId, stepId) is the idempotency key: a re-uploaded file conflicts and is a
 * quiet no-op, so a retried outbox delivery cannot double-store.
 */
export const runAttachments = pgTable(
  'run_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** The workflow step whose captured bytes these are (client step id). */
    stepId: text('step_id').notNull(),
    filename: text('filename').notNull(),
    mime: text('mime').notNull(),
    /** Decoded byte count (the stored `bytes` length, not the base64 length). */
    size: integer('size').notNull(),
    bytes: bytea('bytes').notNull(),
    /** Upload + 72 h — the cleanup sweep's cutoff (file-capture spec). */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The idempotency key: one attachment per run + step.
    unique('run_attachments_run_step_unique').on(table.runId, table.stepId),
    // The cleanup sweep scans by expiry.
    index('run_attachments_expires_at_idx').on(table.expiresAt),
  ],
)

/**
 * Watch-run change summaries (add-watch-workflows): the transient data a Watch
 * notice is composed from — the count of NEW items, the baseline marker, and
 * (only when the workflow's email output declares `includeChanges`) the changed
 * lines themselves. One row per run; a run without a row is simply not a
 * watch result (or its notice already went out and the row was deleted).
 *
 * TRANSIENT BY DESIGN — the run-attachments pattern again (decision 7 of
 * add-watch-workflows): the email worker deletes the run's row right after the
 * provider accepts the notice (send-then-delete), and a cleanup sweep deletes
 * anything never sent once `expiresAt` (ingest + 72 h) passes. The changed
 * lines are the ONLY page content the backend ever holds, only by the user's
 * explicit `includeChanges` choice — they are NEVER copied into `runs` or
 * `step_logs` (privacy spec). `runId` is unique: re-delivered watch results
 * update the row in place (last write wins, like the runs upsert).
 */
export const runChangeLines = pgTable(
  'run_change_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** New items the compare found (0 on a baseline check or a no-change run). */
    changeCount: integer('change_count').notNull(),
    /**
     * Set ONLY on baseline checks: the number of items the baseline saved
     * (the "Baseline saved: N items." notice's N). Null = not a baseline.
     */
    baselineSavedCount: integer('baseline_saved_count'),
    /**
     * The changed lines (≤ 50, ≤ 10 KB — the device truncates, the ingest
     * schema rejects overflow). Null when the workflow did not declare
     * `includeChanges` — a count-only notice.
     */
    lines: jsonb('lines').$type<string[]>(),
    /** Ingest + 72 h — the cleanup sweep's cutoff (decision 7: a 72 h ceiling). */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One summary per run (the idempotency key for re-delivery).
    unique('run_change_lines_run_unique').on(table.runId),
    // The cleanup sweep scans by expiry.
    index('run_change_lines_expires_at_idx').on(table.expiresAt),
  ],
)

/**
 * Run flags (change add-ratings-and-autonomy, task 5.2): a web-app user's
 * "this run was wrong" mark on one of the account's runs. Created by
 * POST /api/v1/runs/:id/flag (session auth, own runs only); delivered to the
 * run's OWNING device as a heartbeat `pendingFlags` entry (unacknowledged
 * rows, oldest first — design decision 7: a flag can only demote, so a
 * compromised server gains nothing by sending them) and acknowledged by the
 * device through the heartbeat's `acknowledgedFlagIds`. `device_id` is the
 * run's device (the heartbeat query is device-scoped) and `workflow_id` is
 * denormalized from the run at insert time, so the delivery join stays one
 * indexed probe. Rows die with their run (cascade); an acknowledged flag
 * KEEPS its row — it is history, and re-flagging the same run after the
 * device acknowledged the first flag is a new row.
 */
export const runFlags = pgTable(
  'run_flags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    /** The user's free-text reason; null when none. ≤500 chars enforced by the route schema. */
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Set when the owning device confirmed delivery (heartbeat ack). */
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
  },
  (table) => [index('run_flags_device_acknowledged_idx').on(table.deviceId, table.acknowledgedAt)],
)

/**
 * A device's live schedule for one workflow. `trigger` is the workflow-schema
 * trigger JSON verbatim (device is source of truth). A live row has
 * `withdrawnAt` null; withdrawn rows keep history (delete-or-mark is supported
 * by this shape — the schedule wave picks per case).
 *
 * Ownership (design decision 8 of harden-run-correctness): a workflow's
 * schedule has ONE owning device — the account's single live registration.
 * Registering on another device moves ownership: the old row is stamped
 * `withdrawnAt` + `withdrawnReason: 'ownership-moved'` (its pending notice is
 * delivered through that device's contact responses) in the SAME transaction
 * that revives the new device's row, so the partial unique index below never
 * sees two live rows.
 */
export const scheduleRegistrations = pgTable(
  'schedule_registrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    /** The trigger JSON from the workflow document, as sent by the device. */
    trigger: jsonb('trigger').notNull(),
    workflowVersion: integer('workflow_version').notNull(),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    /** Why the row was withdrawn (see ScheduleWithdrawnReason); null while live. */
    withdrawnReason: text('withdrawn_reason').$type<ScheduleWithdrawnReason>(),
  },
  (table) => [
    // One registration per device per workflow; re-registering revives the row.
    unique('schedule_registrations_device_workflow_unique').on(table.deviceId, table.workflowId),
    // ONE owning device per workflow schedule: at most one LIVE registration
    // per workflow (account scoping rides workflow_id — workflow rows are
    // per-account). Partial index, so withdrawn history keeps its rows.
    uniqueIndex('schedule_registrations_workflow_live_unique')
      .on(table.workflowId)
      .where(sql`withdrawn_at is null`),
    index('schedule_registrations_device_idx').on(table.deviceId),
  ],
)

/**
 * Runs the backend expects to see, computed from schedule registrations by the
 * shared occurrence code (task 9.5). `identity` is the occurrence identity
 * (workflow + scheduled due time); unique per device. Withdrawal (unpair /
 * unregistration) sets withdrawnAt so the detector (9.7) skips the row while
 * history stays auditable.
 */
export const expectedRuns = pgTable(
  'expected_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleRegistrationId: uuid('schedule_registration_id')
      .notNull()
      .references(() => scheduleRegistrations.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    dueTime: timestamp('due_time', { withTimezone: true }).notNull(),
    identity: text('identity').notNull(),
    /** Past this instant (plus the detector's grace) the run counts as missed. */
    lateWindowEnd: timestamp('late_window_end', { withTimezone: true }).notNull(),
    state: text('state').$type<ExpectedRunState>().notNull().default('expected'),
    /**
     * The device's FIRST contact after the row flipped to 'awaiting-device'
     * (defect 2 of fix-offline-and-recorder-review, device-sync spec). The
     * device-auth path (requireDevice) stamps it once — while the row is
     * awaiting and the column is still null. Reconciliation measures its
     * one-hour stuck rule from this instant and stays quiet while it is null
     * (the device has not come back): lastSeenAt alone cannot tell "still
     * off" from "back but never delivering". Set once per awaiting row: a
     * device that returns, goes off again and never delivers is still
     * flagged an hour after that first return — it had its chance.
     */
    deviceReturnedAt: timestamp('device_returned_at', { withTimezone: true }),
    /** Set when the matching run result is ingested (9.6). */
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** Set when the owning schedule registration (or device) is withdrawn. */
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  },
  (table) => [
    unique('expected_runs_device_identity_unique').on(table.deviceId, table.identity),
    index('expected_runs_registration_idx').on(table.scheduleRegistrationId),
    index('expected_runs_due_time_idx').on(table.dueTime),
  ],
)

/**
 * Delivery outcomes for product notification emails (run notices, failures,
 * sign-in requests, missed runs). Written by the email wave (9.8) so delivery
 * failures are visible instead of disappearing.
 *
 * `dedupeKey` makes sends idempotent at the application layer: one send per
 * (account, key) — e.g. `notice:<runId>` for run notices,
 * `missed-run:<expectedRunId>` for missed-run notices. The partial unique
 * index (dedupe_key IS NOT NULL) lets the email worker's dedupe check answer
 * with one index lookup while Better Auth's own emails (no dedupe key) stay
 * un-constrained.
 */
export const emailLog = pgTable(
  'email_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    recipient: text('recipient').notNull(),
    kind: text('kind').$type<EmailLogKind>().notNull(),
    subject: text('subject').notNull(),
    providerMessageId: text('provider_message_id'),
    status: text('status').$type<EmailLogStatus>().notNull(),
    failureReason: text('failure_reason'),
    /** Application-level send identity (see class doc); null for auth emails. */
    dedupeKey: text('dedupe_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('email_log_account_created_idx').on(table.accountId, table.createdAt),
    index('email_log_status_idx').on(table.status),
    // One send per (account, dedupe key); auth emails (key null) are exempt.
    uniqueIndex('email_log_account_dedupe_key_unique')
      .on(table.accountId, table.dedupeKey)
      .where(sql`dedupe_key is not null`),
  ],
)

/**
 * Per-account settings (design decision 4 of add-offline-aware-scheduling).
 * One row per account, created lazily on first PUT — reads fall back to the
 * defaults when the row is absent, so no seed migration is needed. The
 * "account" is the Better Auth `user` row (this product has one user per
 * account; devices reference the same id as account_id).
 */
export const accountSettings = pgTable('account_settings', {
  accountId: text('account_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  /**
   * How many days of silence before the offline-period email fires
   * (web app setting "Alert me when my computer has been offline for … days").
   */
  offlineAlertAfterDays: integer('offline_alert_after_days').notNull().default(3),
})

/**
 * Pilot instrumentation (change add-pilot-instrumentation, phase 2). Three
 * account-scoped, operator-entered tables backing the pilot: the operator
 * records per-pilot commercial facts and support time with CLI scripts, and
 * a report computes the phase 2 gate numbers from them.
 *
 * Payments and support entries are APPEND-ONLY: no UPDATE path exists for
 * either table. Corrections are new rows — a payment correction carries a
 * negative amount and names the entry it retracts — so the report sums
 * entries and the history of every number stays visible. The pilot account
 * row itself only gets `endedAt` set when a pilot cancels: that is
 * lifecycle, not a correction.
 */

/** Price groups the pilot reports split by (implementation plan phase 2): what the visitor saw. */
export type PriceGroup = 15 | 39

/** Support-minute buckets: 'setup' = onboarding/building/first runs, 'ongoing' = everything after approval and scheduling. */
export type SupportBucket = 'setup' | 'ongoing'

/**
 * One row per pilot account: the commercial facts the phase 2 report needs.
 * Written by operator CLI scripts, not the product. `priceConverted` is what
 * the pilot actually pays per month (USD) and may differ from the group they
 * saw; `depositPaidAt` stays null when no deposit was taken.
 */
export const pilotAccounts = pgTable('pilot_accounts', {
  accountId: text('account_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  priceGroupSeen: integer('price_group_seen').$type<PriceGroup>().notNull(),
  /** USD per month the pilot actually pays; may differ from the group seen. */
  priceConverted: integer('price_converted').notNull(),
  /** The demand-test deposit, credited against the first month. */
  depositDollars: integer('deposit_dollars').notNull().default(0),
  /** Null when no deposit. */
  depositPaidAt: timestamp('deposit_paid_at', { withTimezone: true }),
  pilotStartAt: timestamp('pilot_start_at', { withTimezone: true }).notNull(),
  /** Set when the pilot cancels/ends; null = active pilot. */
  endedAt: timestamp('ended_at', { withTimezone: true }),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Append-only manual-payment entries. There is no UPDATE path: a mistaken
 * entry is retracted by a NEW row with a negative `amountDollars` and
 * `correctsPaymentId` naming the entry it retracts, so the report's sums
 * keep the history of every number visible.
 */
export const pilotPayments = pgTable(
  'pilot_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Whole dollars; NEGATIVE entries are corrections. */
    amountDollars: integer('amount_dollars').notNull(),
    /** When the payment happened. */
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull(),
    /**
     * Set on correction entries: the payment being retracted. Cascade delete
     * keeps a retracted entry from outliving its correction.
     */
    correctsPaymentId: uuid('corrects_payment_id').references(
      (): AnyPgColumn => pilotPayments.id,
      { onDelete: 'cascade' },
    ),
    /** Required in practice for corrections — enforced by the CLI, not the DB. */
    note: text('note'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('pilot_payments_account_idx').on(table.accountId)],
)

/**
 * Append-only support-minute entries (time spent supporting one pilot
 * account). Corrections are new rows like everywhere else in this section:
 * the report sums blocks per bucket, so the history of a number stays
 * visible.
 */
export const supportLog = pgTable(
  'support_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    bucket: text('bucket').$type<SupportBucket>().notNull(),
    /** Half-hour blocks, rounded UP from the minutes worked: 40 min → 2. */
    blocks: integer('blocks').notNull(),
    /** The day the support time was spent. */
    happenedAt: timestamp('happened_at', { withTimezone: true }).notNull(),
    /**
     * Optional workflow reference; 'set null' so workflow deletion must not
     * erase support history.
     */
    workflowId: uuid('workflow_id').references(() => workflows.id, { onDelete: 'set null' }),
    note: text('note'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('support_log_account_idx').on(table.accountId)],
)

/**
 * Data-rights tables (change add-account-data-rights). Both are deliberately
 * ACCOUNT-ANONYMOUS — no user/account FK and no identifier columns at all:
 *
 * - `deletion_log` must SURVIVE the account deletion it records (the log row
 *   written by the deletion job commits in the same transaction that removes
 *   the user row, and an FK to `user` would cascade it away again);
 * - `revoked_device_tokens` outlives its (deleted) devices so a device token
 *   presented AFTER its account was deleted answers 410 account-deleted
 *   instead of 401.
 */

/** What a deletion_log row records: a whole-account deletion or a history wipe. */
export type DeletionLogKind = 'account' | 'runs'

/** Who triggered the deletion: the user (self) or an operator script. */
export type DeletionRequestedVia = 'self' | 'operator'

/**
 * One row per completed data-rights deletion. Written by the account-deletion
 * job (kind 'account') and the delete-runs route (kind 'runs') in the SAME
 * transaction as the deletions themselves. `counts` is the honest per-table
 * deletion report (e.g. `{ runs, stepLogs, expectedRunsMarked }` for kind
 * 'runs'); by design it carries numbers only — never an account id, email or
 * device token (the whole point of a deletion is that nothing identifiable
 * remains).
 */
export const deletionLog = pgTable('deletion_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
  kind: text('kind').$type<DeletionLogKind>().notNull(),
  counts: jsonb('counts').$type<Record<string, number>>().notNull(),
  requestedVia: text('requested_via').$type<DeletionRequestedVia>().notNull(),
})

/**
 * sha256 hex hashes of device tokens belonging to DELETED accounts (same hash
 * format as `devices.tokenHash` — a plain sha256 of the 43-char base64url
 * token). Written by the account-deletion job so the device-auth path
 * (requireDevice) can tell "token of a deleted account" (410 account-deleted)
 * from "unknown token" (401). Rows expire (retention purges them once past
 * `expiresAt`); lookups filter on the expiry so a purged row degrades to the
 * plain 401.
 */
export const revokedDeviceTokens = pgTable('revoked_device_tokens', {
  /** sha256 hex of the raw device token (the PK — lookups are always by hash). */
  tokenHash: text('token_hash').primaryKey(),
  /** Past this instant the row is purgeable and no longer answers 410. */
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})

// ---------------------------------------------------------------------------
// Hosted AI cost ledger (change add-hosted-ai-drafting). `ai_usage` is the
// "AI cost is recorded and capped from the first day" baseline item: one row
// per hosted drafting/repair call, attributable to the account, the workflow
// and the purpose. PRIVACY SHAPE: the table has NO CONTENT COLUMNS — no
// prompt, answer or any other free text can rest here (teaching-loop spec
// "MUST NOT record any prompt or answer text", pinned by the redaction
// test). The only text-ish columns are categorical enums/ids: purpose,
// vendor and the model id (from the pinned tested-model list).
//
// Reservation semantics (design decision 4): the cap check INSERTS the row
// with the worst-case token counts under the per-account advisory lock
// (the reservation), and the route UPDATES it with the vendor's actual
// usage after the call settles (`settledAt` then set). A failed vendor call
// settles to zeros — the attempt still counts toward the workflow's daily
// cap (a modified client cannot flood through error paths), but records no
// cost it never incurred.
// ---------------------------------------------------------------------------

/**
 * What a hosted AI call was for. 'repair' arrived through add-repair-flow;
 * add-guided-builder (task 5.1) adds the builder purposes: 'build-step' is
 * one guided-session step call, 'edit' a guided edit of an existing workflow.
 * The column is PLAIN TEXT in Postgres (no native enum, no check constraint —
 * verified before extending), so a new value is a type-level change only and
 * needs no migration; the purposes still never carry content (categorical
 * values only, pinned by the redaction test's text-column allowlist).
 */
export type AiUsagePurpose = 'draft' | 'repair' | 'build-step' | 'edit'

/** The vendor id stored on ai_usage rows ('scripted' is the test fake, never in production). */
export type AiVendorId = 'google' | 'openrouter' | 'scripted'

/**
 * One hosted AI call's cost row. `workflowId` resolves the device's workflow
 * client id to this account's workflows row (resolve-or-create in the relay
 * — the daily cap counts these rows, so every request must have one). Set
 * null on workflow deletion: the cost history survives the workflow.
 */
export const aiUsage = pgTable(
  'ai_usage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id').references(() => workflows.id, { onDelete: 'set null' }),
    purpose: text('purpose').$type<AiUsagePurpose>().notNull(),
    /** The device's drafting-session id (uuid, validated at the relay). */
    sessionId: uuid('session_id').notNull(),
    vendor: text('vendor').$type<AiVendorId>().notNull(),
    /** The model id (categorical — the pinned tested-model list), never content. */
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    /** The exact prices used (micro-USD per million tokens) — the price version, per row (design decision 3). */
    inputPriceMicroUsdPerMtok: integer('input_price_micro_usd_per_mtok').notNull(),
    outputPriceMicroUsdPerMtok: integer('output_price_micro_usd_per_mtok').notNull(),
    /** in × in-price + out × out-price, at settle time (the reservation's worst case until then). */
    costMicroUsd: integer('cost_micro_usd').notNull(),
    /** Set when the vendor call settled (success or failure); null = the reservation is still open. */
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * add-guided-builder task 5.1: true when this call ran on the hosted
     * TRIAL (the free first workflow, decision-log 024 §3) rather than on an
     * entitlement. The trial's cost-to-date is the sum of `cost_micro_usd`
     * over exactly these rows (per account for the trial cap, across all
     * accounts for the global daily cap — open reservations included, the
     * same way the monthly cap sums), so nothing is denormalized here. A
     * boolean is categorical — it passes the redaction test's no-content
     * column guarantee.
     */
    trial: boolean('trial').notNull().default(false),
  },
  (table) => [
    // The monthly cap sums cost per account from month start; the operator
    // report reads the same span.
    index('ai_usage_account_created_idx').on(table.accountId, table.createdAt),
    // The daily attempt cap counts rows per workflow in a rolling day.
    index('ai_usage_workflow_created_idx').on(table.workflowId, table.createdAt),
  ],
)

/** The hosted trial's lifecycle (add-guided-builder design decision 9). 'used' is terminal. */
export type AiTrialState = 'unused' | 'in-progress' | 'used'

/**
 * Per-account hosted-trial state (add-guided-builder tasks 5.1/5.3). One row
 * per account, keyed by the account FK like the other per-account state
 * tables; a MISSING row reads as 'unused' (the trial is created lazily at
 * the first accepted trial request, which flips it to 'in-progress' inside
 * the relay's cap transaction). 'used' is set — with the trial workflow's id
 * — when a device first reports the approval of a guided, hosted-AI version
 * (src/sync/backup.ts); abandoned sessions never reach it, they only draw on
 * the cost cap.
 *
 * NO COST COLUMN on purpose: the trial's cost-to-date is computed as the sum
 * of the account's trial-flagged `ai_usage` rows (see aiUsage.trial), so the
 * open reservations always count and no second balance can drift.
 */
export const aiTrials = pgTable('ai_trials', {
  accountId: text('account_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  state: text('state').$type<AiTrialState>().notNull().default('unused'),
  /** The trial workflow's row — set together with 'used' (5.3). Set null only if the workflow row is ever hard-deleted (soft-delete keeps the row). */
  workflowId: uuid('workflow_id').references(() => workflows.id, { onDelete: 'set null' }),
  /** The first accepted trial request (the unused → in-progress flip). */
  startedAt: timestamp('started_at', { withTimezone: true }),
  /** The approval that used the trial up. */
  usedAt: timestamp('used_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// ---------------------------------------------------------------------------
// Chat connector (change add-chat-connector, tasks 2.1/2.2 — ONE migration
// for the whole change; the MCP server unit (task 2.3) and the device
// endpoints (task 2.4) build on these two tables without adding another).
//
// The OAuth 2.1 authorization server itself is the first-party
// @better-auth/mcp plugin (decision-log 018 — task 1.1 verified it meets
// design decision 2's list, so the hand-rolled endpoints are gone). Its
// tables (oauth_client, oauth_access_token, oauth_refresh_token, oauth_consent,
// oauth_resource, oauth_client_resource, oauth_client_assertion) live in
// schema/auth.ts with the other Better Auth tables; authorization codes ride
// the existing `verification` table. Nothing about THIS change's hand-rolled
// oauth_* store survives.
//
// Retention (task 2.5 sweeps, documented here so the shape is set now):
// shared recordings are tombstoned (deletedAt) on ack/user deletion and
// hard-deleted by the sweep; drafts die when acknowledged or after 30 days.
// ---------------------------------------------------------------------------

/**
 * Masked recordings shared with the chat connector (change add-chat-connector;
 * uploaded by the device endpoints, task 2.4, read by the MCP tools, task
 * 2.3). `text` is byte-identical to the preview the user approved (the same
 * builder as route D) — the placeholder values are NEVER uploaded, so this is
 * the first content-bearing table on the server and every retention rule in
 * the privacy spec is enforced against it:
 *
 * - deleted when the first draft for it is ACKNOWLEDGED (+1 hour grace so
 *   the chat can submit a fix — the sweep tombstones, the sweep hard-deletes
 *   past the grace),
 * - deleted when the user deletes it or its workflow (`deletedAt` tombstone;
 *   the workflow FK cascade removes the row when the workflow itself dies),
 * - deleted after 30 days (the daily retention sweep).
 *
 * Export and account deletion include these rows like every account-scoped
 * table (FK cascade for deletion).
 */
export const sharedRecordings = pgTable(
  'shared_recordings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /**
     * The workflow's server row, for cascade/deletion checks (workflow
     * deleted → recording dies). NULLABLE on purpose: the device may share a
     * recording before that workflow's first backup push has created the
     * row (pairing, record, share — no heartbeat between). The client id
     * below is always present; a row whose workflow row never appears still
     * dies in the 30-day sweep.
     */
    workflowId: uuid('workflow_id').references(() => workflows.id, { onDelete: 'cascade' }),
    /** The device-local workflow id the recording belongs to. */
    workflowClientId: text('workflow_client_id').notNull(),
    name: text('name').notNull(),
    /** The masked payload, byte-identical to the approved preview. */
    text: text('text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Tombstone: ack+1h grace, user deletion, or the 30-day sweep hard-deletes. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    /**
     * submit_draft's per-recording daily budget (design decision 3: at most
     * 20 submits per recording per day). `submitDayKey` is the UTC YYYY-MM-DD
     * the count belongs to; a submit on a newer day resets the count. Kept on
     * the recording row — acked drafts are DELETED, so they cannot be counted
     * from connector_drafts.
     */
    submitDayKey: text('submit_day_key').notNull().default(''),
    submitCountDay: integer('submit_count_day').notNull().default(0),
  },
  (table) => [
    // Export, account deletion, and the MCP tools' list are account-scoped.
    index('shared_recordings_account_idx').on(table.accountId),
    // Deletion checks (workflow deleted → its recordings go).
    index('shared_recordings_workflow_idx').on(table.workflowId),
  ],
)

/**
 * Drafts the chat submitted (MCP tool submit_draft, task 2.3), pending device
 * pickup. `document` is the raw workflow document jsonb — it is re-validated
 * ON THE DEVICE through the same import path as a restored version (an
 * unapproved draft version, approval screen + readiness self-test as on
 * every route), so the server treats it as untrusted text and the device
 * stays the source of truth. Rows are deleted when the device acknowledges
 * the draft, or after 30 days (retention sweep).
 */
export const connectorDrafts = pgTable(
  'connector_drafts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    recordingId: uuid('recording_id')
      .notNull()
      .references(() => sharedRecordings.id, { onDelete: 'cascade' }),
    workflowClientId: text('workflow_client_id').notNull(),
    /** The submitted workflow document, verbatim from the chat. */
    document: jsonb('document').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Pull + ack (task 2.4) and the pending-draft checks are per recording.
    index('connector_drafts_recording_idx').on(table.recordingId),
    // Export / account deletion / the pendingDrafts heartbeat count.
    index('connector_drafts_account_idx').on(table.accountId),
  ],
)

// ---------------------------------------------------------------------------
// Billing (change add-billing). `subscriptions` is the live subscription
// state per account; `billing_events` is the append-only webhook feed that
// is its ONLY source (design decision 5 — return URLs from checkout never
// write subscription state). Both store provider IDENTIFIERS only: card
// data and invoices stay with the merchant of record (design decision 1).
// ---------------------------------------------------------------------------

/**
 * Provider subscription statuses stored in `subscriptions.status`. Plain
 * text (no pg enum) so a new provider status never needs a migration; the
 * entitlement function (src/billing/entitlements.ts) branches on exactly
 * these five:
 *
 * - 'active'   — paid and current.
 * - 'trialing' — in a trial of the paid plan.
 * - 'past_due' — a renewal payment failed; `pastSince` stamps when the row
 *                entered this state (the ≤ 7-day grace keeps Solo running
 *                while the provider retries the charge).
 * - 'canceled' — cancelled. `canceledAt` records when; with
 *                `currentPeriodEnd` still in the future this is
 *                cancel-at-period-end (access until the period ends).
 * - 'paused'   — provider-side pause; carries no entitlements.
 */
export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'paused'

/**
 * One row per account's subscription (`account_id` is UNIQUE — upserted by
 * the webhook route, never duplicated). The "account" is the Better Auth
 * `user` row, the same id every other account-scoped table here carries.
 */
export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: text('account_id')
    .notNull()
    .unique()
    .references(() => user.id, { onDelete: 'cascade' }),
  /** Billing provider (design decision 1 keeps the choice swappable). */
  provider: text('provider').notNull().default('paddle'),
  /** Provider customer id, e.g. Paddle `ctm_…`. */
  providerCustomerId: text('provider_customer_id'),
  /** Provider subscription id, e.g. Paddle `sub_…`. */
  providerSubscriptionId: text('provider_subscription_id'),
  /** Provider status — see SubscriptionStatus above for the vocabulary. */
  status: text('status').$type<SubscriptionStatus>().notNull(),
  /** When the current paid/trial period ends; null until the provider reports a period. */
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  /** When the row entered 'past_due' — starts the ≤ 7-day grace window. */
  pastSince: timestamp('past_since', { withTimezone: true }),
  /** When the subscription was cancelled (set on 'canceled' rows). */
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  /** Price group subscribed at — see BillingPriceGroup (src/billing/types.ts). */
  priceGroup: text('price_group'),
  /**
   * When the paid period ended WITHOUT renewal (design decision 7): stored
   * backups are kept 90 days from this instant and then deleted by the
   * retention sweep, with an email at lapse and 7 days before deletion.
   * Null while the plan is current.
   */
  backupLapsedAt: timestamp('backup_lapsed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
})

/**
 * Append-only webhook feed. Rows are stored BEFORE the state they carry is
 * applied: `appliedAt` null = seen but not yet applied, and the webhook
 * route applies them in `occurredAt` order (provider timestamp), ignoring
 * stale ones. `eventId` is UNIQUE — the idempotency key that makes a
 * twice-delivered event apply once (spec: "Event delivered twice").
 */
export const billingEvents = pgTable(
  'billing_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Provider event id, e.g. Paddle `ntf_…`. UNIQUE = the idempotency key. */
    eventId: text('event_id').notNull().unique(),
    /** Provider event type, e.g. 'subscription.updated', 'transaction.paid'. */
    type: text('type').notNull(),
    provider: text('provider').notNull().default('paddle'),
    /**
     * Account the event belongs to (resolved from the checkout's
     * custom_data / the subscription row). Nullable: an event may name an
     * account this system does not know — the raw row still stays for audit.
     */
    accountId: text('account_id').references(() => user.id, { onDelete: 'cascade' }),
    /** Provider timestamp — the ordering key for applying events. */
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    /** The raw provider payload, kept verbatim for audit and replay. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    /** Set once the event's state change has been applied; null = pending. */
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('billing_events_occurred_at_idx').on(table.occurredAt)],
)
