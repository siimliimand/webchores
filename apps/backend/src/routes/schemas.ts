/** Request/response schemas for the pinned /api/v1 contract. */

import { z } from 'zod'

/** ISO-8601 instant (Z or ±hh:mm offset) — what Date.toISOString() produces. */
const isoInstant = z.iso.datetime({ offset: true })

export const RUN_RESULT_STATUSES = [
  'succeeded',
  'failed-and-notified',
  'expired-missed',
  'skipped-duplicate',
  'skipped-superseded',
  'stopped-by-user',
  'sign-in-requested',
  'ask-human',
] as const

export const stepLogEntrySchema = z.strictObject({
  stepId: z.string().min(1),
  type: z.string().min(1),
  status: z.string().min(1),
  startedAt: isoInstant,
  finishedAt: isoInstant.nullable(),
  locatorMatched: z.string().nullable(),
  /**
   * add-repair-flow (task 1.1): the matched element's computed role and
   * accessible name — semantic identity only, never page content (the same
   * privacy discipline as `locatorMatched`); the device's repair self-apply
   * compares them. Nullable like `locatorMatched`; optional so payloads
   * predating the fields stay valid.
   */
  matchedRole: z.string().min(1).nullable().optional(),
  matchedName: z.string().min(1).nullable().optional(),
  checks: z.array(
    z.strictObject({
      name: z.string().min(1),
      passed: z.boolean(),
      expected: z.string().optional(),
    }),
  ),
  /**
   * Locator-fallback / retry annotations from the device (task 10.5 of the
   * soak). The interpreter pins these to doc-derived metadata only — never
   * page content — so they are safe to store verbatim. Optional: entries
   * without warnings simply omit it.
   */
  warnings: z.array(z.string().min(1)).optional(),
  error: z.string().optional(),
  /**
   * add-readiness-check (task 2.2): the item step's `nothingFound:
   * "succeed_empty"` ending logs `outcome: 'nothing-found'` on its step-log
   * entry; add-repair-flow (task 1.2) adds the `page-changed` value on a
   * step whose failure waits for repair (the waiting reason is a NEW string
   * value on THIS existing free-string field). Doc-derived, never page
   * content — accepted here so the "Nothing to fetch this time" success and
   * the repair-wait ingests like any other; absent on every other entry.
   */
  outcome: z.string().min(1).optional(),
  /**
   * add-soak-evidence-report (task 1.1): the capture method that produced a
   * download step's file — the device's structured record beside its
   * "download method: …" note, stored on step_logs.capture_method for the
   * per-site download-method table. Optional so payloads predating the
   * field stay valid; the refinement below rejects it on any non-download
   * step (contract drift is a 400, not silent data).
   */
  captureMethod: z.enum(['fetch', 'blob-catch', 'watch']).optional(),
})
  // Cross-field rule (add-soak-evidence-report task 1.1): the capture method
  // is meaningless on a step that cannot produce a download — contract drift
  // must surface as a 400, not as silent data (the same discipline as the
  // run-result refinement below).
  .superRefine((entry, ctx) => {
    if (entry.captureMethod !== undefined && entry.type !== 'download') {
      ctx.addIssue({
        code: 'custom',
        path: ['captureMethod'],
        message: 'captureMethod is only allowed on a download step',
      })
    }
  })

export type StepLogEntry = z.infer<typeof stepLogEntrySchema>

/**
 * Watch-result caps (add-watch-workflows design decision 7): the DEVICE
 * truncates the changed lines to these (appending an "and N more" line);
 * this schema rejects overflow, so page content can never slip past the
 * caps on re-sent or hand-built payloads either. 10 KB is measured over the
 * lines' UTF-8 bytes.
 */
export const MAX_CHANGE_LINES = 50
export const MAX_CHANGE_LINES_TOTAL_BYTES = 10 * 1024

export const runResultEntrySchema = z
  .strictObject({
    id: z.string().min(1),
    kind: z.literal('run-result').optional(),
    runId: z.string().min(1),
    workflowClientId: z.string().min(1),
    workflowName: z.string().min(1),
    status: z.enum(RUN_RESULT_STATUSES),
    /**
     * Present ONLY with status 'skipped-superseded' (pinned wire contract,
     * add-offline-aware-scheduling): the occurrence that superseded this one,
     * stored verbatim on the runs row. strictObject already rejects unknown
     * extras; the refinement below rejects the field on every other status.
     */
    supersededBy: z
      .strictObject({
        id: z.string().min(1),
        dueTimeIso: z.string().min(1),
      })
      .optional(),
    startedAt: isoInstant,
    finishedAt: isoInstant.nullable(),
    scheduledDueTime: isoInstant.nullable(),
    triggerKind: z.enum(['schedule', 'on-demand']),
    noticeWanted: z.boolean(),
    log: z.array(stepLogEntrySchema),
    /**
     * Watch-result fields (add-watch-workflows, additive — absent on every
     * Fetch result, and absent on a Watch run that produced no compare
     * result, such as a broken page). `changeCount` is the number of NEW
     * items the compare found. `baselineSavedCount` marks a BASELINE check
     * (the first check, or the first after the compared thing changed) and
     * carries the number of items the baseline saved — the encoding follows
     * the supersededBy pattern: a field that is only valid on one outcome
     * kind, with the cross-field rules below turning misuse into a 400. A
     * baseline check has changeCount 0. `changeLines` carries the changed
     * lines themselves — present ONLY when the workflow's email output
     * declares `includeChanges`, capped at MAX_CHANGE_LINES lines /
     * MAX_CHANGE_LINES_TOTAL_BYTES UTF-8 bytes. Lines are stored transiently
     * (run_change_lines, deleted once the notice email is accepted, expired
     * after 72 h) and NEVER copied into runs or step_logs (privacy spec).
     */
    changeCount: z.number().int().min(0).optional(),
    baselineSavedCount: z.number().int().min(0).optional(),
    changeLines: z.array(z.string().min(1)).max(MAX_CHANGE_LINES).optional(),
    /**
     * add-soak-evidence-report (task 1.1, design decision 2): the waiting
     * page's origin — scheme + host only (`https://bank.example`), the site
     * the backend keeps on the run wait row. Present ONLY on a waiting
     * status (the refinement below rejects it elsewhere); optional so
     * payloads predating the field stay valid, and so a device that could
     * not read the page simply omits it.
     */
    waitingOrigin: z.string().min(1).optional(),
  })
  // Cross-field rules: fields that are meaningless without the outcome that
  // carries them — contract drift must surface as a 400, not as silent data
  // (same discipline as the supersededBy rule below).
  .superRefine((entry, ctx) => {
    if (entry.supersededBy !== undefined && entry.status !== 'skipped-superseded') {
      ctx.addIssue({
        code: 'custom',
        path: ['supersededBy'],
        message: 'supersededBy is only allowed with status "skipped-superseded"',
      })
    }
    if (entry.waitingOrigin !== undefined && entry.status !== 'sign-in-requested' && entry.status !== 'ask-human') {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingOrigin'],
        message: 'waitingOrigin is only allowed with a waiting status ("sign-in-requested" or "ask-human")',
      })
    }
    if (entry.changeLines !== undefined && entry.changeCount === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['changeLines'],
        message: 'changeLines is only allowed together with changeCount',
      })
    }
    if (entry.baselineSavedCount !== undefined) {
      if (entry.status !== 'succeeded') {
        ctx.addIssue({
          code: 'custom',
          path: ['baselineSavedCount'],
          message: 'baselineSavedCount is only allowed with status "succeeded"',
        })
      }
      if (entry.changeCount !== undefined && entry.changeCount > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['baselineSavedCount'],
          message: 'a baseline check has changeCount 0 — it saved the baseline, it found no new items',
        })
      }
    }
    if (entry.changeLines !== undefined) {
      const totalBytes = entry.changeLines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8'), 0)
      if (totalBytes > MAX_CHANGE_LINES_TOTAL_BYTES) {
        ctx.addIssue({
          code: 'custom',
          path: ['changeLines'],
          message: `changeLines carries ${totalBytes} UTF-8 bytes — the cap is ${MAX_CHANGE_LINES_TOTAL_BYTES} (the device truncates; overflow is rejected here)`,
        })
      }
    }
  })

export type RunResultEntry = z.infer<typeof runResultEntrySchema>

export const signInEmailEntrySchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('sign-in-email'),
  payload: z.strictObject({
    sites: z.array(z.string().min(1)),
    reason: z.enum(['run', 'early-check']),
    raisedAt: isoInstant,
    /**
     * The device's extension id, carried through to the sign-in email's
     * bring-forward deep link. OPTIONAL for backwards compatibility: the
     * extension does NOT send it yet (a follow-up extension wave adds it) —
     * the backend accepts, stores (inside the enqueued job payload) and
     * forwards it verbatim when present.
     */
    extId: z.string().min(1).optional(),
  }),
})

export type SignInEmailEntry = z.infer<typeof signInEmailEntrySchema>

/** kind absent = run-result; discriminated by trying the sign-in shape first. */
export const ingestEntrySchema = z.union([signInEmailEntrySchema, runResultEntrySchema])

export type IngestEntry = z.infer<typeof ingestEntrySchema>

export const ingestBodySchema = z.strictObject({
  entries: z.array(ingestEntrySchema).max(5000),
})

export type IngestBody = z.infer<typeof ingestBodySchema>

export const syncSchedulesBodySchema = z.strictObject({
  schedules: z.array(
    z.strictObject({
      workflowClientId: z.string().min(1),
      workflowName: z.string().min(1),
      /** The workflow-schema trigger JSON, verbatim from the device. */
      trigger: z.unknown(),
      workflowVersion: z.number().int().min(1),
    }),
  ),
  withdrawn: z.array(z.string().min(1)),
})

export type SyncSchedulesBody = z.infer<typeof syncSchedulesBodySchema>

/**
 * One device-reported run rating riding the backup (add-ratings-and-autonomy,
 * server side of task 5.1): the verdict the user gave one run of one workflow
 * version. Stored verbatim inside the frozen version envelope (see
 * src/sync/backup.ts) — the device is the source of truth, the backend only
 * validates the shape.
 */
export const backupRatingEntrySchema = z.strictObject({
  /** The device-local run id the verdict names (opaque to the backend). */
  runId: z.string().min(1),
  version: z.number().int().min(1),
  verdict: z.enum(['good', 'needs-fix', 'wrong']),
  /** Optional free-text note; capped so one payload cannot grow unbounded. */
  note: z.string().min(1).max(2000).optional(),
  /** When the rating was given. */
  at: isoInstant,
})

export type BackupRatingEntry = z.infer<typeof backupRatingEntrySchema>

/**
 * The device-reported autonomy level riding the backup
 * (add-ratings-and-autonomy, server side of task 5.1). Read-only workflows
 * use three rungs — 0 Draft, 2 Automatic with review, 3 Quiet (1 is for write
 * workflows, phase 5) — so levels outside {0, 2, 3} are a 400.
 */
export const backupAutonomySchema = z.strictObject({
  level: z.union([z.literal(0), z.literal(2), z.literal(3)]),
})

export type BackupAutonomy = z.infer<typeof backupAutonomySchema>

export const syncBackupBodySchema = z.strictObject({
  workflows: z.array(
    z.strictObject({
      clientId: z.string().min(1),
      name: z.string().min(1),
      /** version (as decimal string) → workflow document. */
      versions: z.record(z.string(), z.unknown()),
      activeVersion: z.number().int().min(1).nullable(),
      approvals: z.record(z.string(), z.strictObject({ approvedAt: isoInstant })),
      testCases: z.array(z.unknown()),
      /**
       * Additive (add-ratings-and-autonomy, task 5.1): the workflow's earned
       * autonomy level and its run ratings. Absent from payloads predating
       * the fields; `ratings` defaults to [] so legacy senders stay valid.
       * Rejected levels: 1 (write workflows, phase 5) and anything else.
       */
      autonomy: backupAutonomySchema.optional(),
      ratings: z.array(backupRatingEntrySchema).max(200).default([]),
      /**
       * ADDITIVE OPTIONAL (add-launch-metrics, task 1.2): per-version
       * provenance — decimal version string → { source, route?, autoApplied? }
       * (see VersionProvenanceJson in src/db/schema/app.ts). The map rides
       * NEXT TO `versions` (it is metadata on the workflow_versions row, never
       * part of the document). Deliberately NOT shape-validated here: a
       * malformed entry stores null for that version instead of failing the
       * push (per-value parse in src/sync/backup.ts) — a metrics field must
       * never 400 a backup. Absent from payloads predating the field; those
       * versions keep provenance = null.
       */
      provenance: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
})

export type SyncBackupBody = z.infer<typeof syncBackupBodySchema>

/**
 * POST /api/v1/sync/heartbeat (pinned wire contract, add-offline-aware-
 * scheduling): the regular device contact. `nextDueTime` is the instant of
 * the alarm the device ACTUALLY holds for the schedule (read through
 * chrome.alarms since fix-offline-and-recorder-review — not recomputed from
 * the schedule store, which would paper over a deleted alarm). A REGISTERED
 * schedule missing from the list, or a listed clientId with no active
 * registration, is a scheduler-health discrepancy (surfaced at once, not
 * after a late window). `missing` names the schedules the device ITSELF
 * found no alarm for — alerted with the same kind; the device re-arms them
 * right after this contact. Pinned EXACTLY — the extension implements the
 * other side of this shape.
 */
export const heartbeatBodySchema = z.strictObject({
  nextDue: z
    .array(
      z.strictObject({
        workflowClientId: z.string().min(1),
        nextDueTime: z.string().min(1),
      }),
    )
    .max(1000),
  /** Schedules the device expects an alarm for but Chrome does not hold. Default empty — payloads predating the field stay valid. */
  missing: z.array(z.string().min(1)).max(1000).default([]),
  /**
   * Run-flag acknowledgement (add-ratings-and-autonomy, design decision 7):
   * the `id`s of the pendingFlags the device processed in its LAST contacts
   * (it acks each one exactly once, after applying it). Max 100 per contact
   * — the pending list is UI-sized. Unknown ids are SILENTLY ignored: the
   * device may ack a flag the backend already cleaned (a deleted run's flag
   * dies with the run). Default empty — payloads predating the field stay
   * valid.
   */
  acknowledgedFlagIds: z.array(z.uuid()).max(100).default([]),
})

export type HeartbeatBody = z.infer<typeof heartbeatBodySchema>

/**
 * One entry of the heartbeat response's `pendingFlags` list (pinned wire
 * shape, add-ratings-and-autonomy design decision 7 — the extension
 * consumes this EXACTLY):
 *
 * ```json
 * { "pendingFlags": [
 *   { "id": "<run_flags row id — the ack handle>",
 *     "workflowClientId": "wf-1",   // device-local workflow id (store key)
 *     "runId": "run-3",             // the DEVICE's client run id
 *     "reason": null }              // the web-app user's free text, or null
 * ]}
 * ```
 *
 * `runId` is the CLIENT run id (the device's own outbox/history key), NOT
 * the backend run uuid — the device looks the run up in its local history
 * and a flag naming a run it does not know is acknowledged and ignored.
 * (`id`, by contrast, IS the backend uuid — it is what the device echoes
 * back in `acknowledgedFlagIds`.)
 */
export const pendingFlagSchema = z.strictObject({
  id: z.uuid(),
  workflowClientId: z.string().min(1),
  runId: z.string().min(1),
  reason: z.string().nullable(),
})

export type PendingFlag = z.infer<typeof pendingFlagSchema>

/**
 * POST /api/v1/runs/:id/flag (add-ratings-and-autonomy, task 5.2): the web
 * app marks one of the account's runs as wrong. `reason` is the optional
 * free text shown to the device user; ≤ 500 chars (stored column cap).
 * strictObject: any extra field is a 400 before handler logic runs.
 */
export const flagRunBodySchema = z.strictObject({
  reason: z.string().max(500).optional(),
})

export type FlagRunBody = z.infer<typeof flagRunBodySchema>

export const pairRequestBodySchema = z.strictObject({
  code: z.string().min(1).max(32),
})

export type PairRequestBody = z.infer<typeof pairRequestBodySchema>

/**
 * POST /api/v1/runs/attachments (add-email-file-attachments, pinned wire
 * contract with the extension unit): one file upload per run + step. `runId`
 * is the CLIENT run id (the outbox's run reference); `bytesBase64` is the
 * base64-encoded file (the 10 MB cap is on DECODED bytes — enforced in the
 * handler). strictObject: any extra field is a 400 before handler logic runs.
 */
export const attachmentUploadSchema = z.strictObject({
  runId: z.string().min(1),
  stepId: z.string().min(1),
  filename: z.string().min(1),
  mime: z.string().min(1),
  bytesBase64: z.string().min(1),
})

export type AttachmentUploadBody = z.infer<typeof attachmentUploadSchema>

/**
 * POST /api/v1/drafting/turn (add-hosted-ai-drafting, task 2.3 — the hosted
 * drafting relay): the turn list `packages/drafting` builds, plus the three
 * attribution fields. `workflowClientId` is the DEVICE's workflow id (the
 * same id schedules and heartbeats carry); the relay resolves it to this
 * account's workflows row (resolve-or-create) so the ledger and the daily
 * cap key on a stable workflow. `sessionId` is the device's drafting-
 * session uuid. strictObject: any extra field is a 400 before handler
 * logic runs. Turn content is size-capped per turn (the 512 KB BODY cap is
 * the route's own bodyLimit; this keeps one absurd turn from surviving
 * validation alone).
 *
 * ADDITIVE (add-guided-builder task 5.2): `purpose` gains the builder
 * values `build-step` (one guided-session step call) and `edit` (a guided
 * edit), and now DEFAULTS to 'draft' so a purpose-omitting client still
 * validates. The value is LEDGER ATTRIBUTION and rule selection ONLY — the
 * server derives every entitlement/cap decision from its own state (a
 * modified client cannot buy a cheaper rule by renaming its purpose; the
 * trial checks run on the value whatever it names).
 *
 * ADDITIVE (add-guided-builder task 6.1): the builder session's relay body
 * may carry the CURRENT outline's SIZE — `outlineEntries`/`outlineChars`
 * (counts only, never the entries themselves; the chars are the same JSON
 * count the device's ~24k outline cap bounds). Optional so older clients
 * stay valid; accepted but NOT persisted yet — the `ai_usage` table has no
 * outline-size column and that insert/migration is deliberately deferred
 * (the device's usage store is task 6.1's source of truth for outline
 * sizes; see apps/extension/src/builder/usage.ts).
 */
export const draftingTurnBodySchema = z.strictObject({
  workflowClientId: z.string().min(1).max(200),
  purpose: z.enum(['draft', 'repair', 'build-step', 'edit']).default('draft'),
  sessionId: z.uuid(),
  outlineEntries: z.number().int().min(0).max(10_000).optional(),
  outlineChars: z.number().int().min(0).max(2_000_000).optional(),
  /** A build turn that follows a failure: a stronger model answers it when one is set. */
  afterFailure: z.boolean().optional(),
  turns: z
    .array(
      z.strictObject({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(400_000),
      }),
    )
    .min(1)
    .max(64),
})

export type DraftingTurnBody = z.infer<typeof draftingTurnBodySchema>

// ---------------------------------------------------------------------------
// Chat connector device endpoints (add-chat-connector, task 2.4). These are
// the pinned wire contract with the extension's client — the other half of
// every shape lives in apps/extension/src/lib/backend.ts
// (shareRecording / listConnectorDrafts / ackConnectorDrafts /
// deleteSharedRecording) and is already implemented; do not drift.
// ---------------------------------------------------------------------------

/**
 * The route-D payload ceiling: masked route-D uploads measure ~285 KB worst
 * case today; 1 M chars leaves >3× headroom while keeping one request from
 * pushing unbounded content onto the server (privacy spec: recordings are
 * the only content the backend ever holds, so the cap is part of the
 * retention story). The POST route's `bodyLimit` only exists so the parser
 * does not 413 a max-size multibyte payload before this schema rejects it —
 * THIS cap is the binding limit.
 */
export const MAX_RECORDING_TEXT_CHARS = 1_000_000

/**
 * POST /api/v1/connector/recordings (contract 1): share one masked recording
 * so the connected chat app can draft from it. `workflowClientId` is the
 * DEVICE's workflow id (the same id schedules and heartbeats carry); `text`
 * is the route-D payload EXACTLY as previewed (privacy-compliance spec: the
 * stored recording is byte-identical to the previewed text). strictObject:
 * any extra field is a 400 before handler logic runs.
 */
export const shareRecordingBodySchema = z.strictObject({
  workflowClientId: z.string().min(1).max(200),
  name: z.string().min(1).max(300),
  text: z.string().min(1).max(MAX_RECORDING_TEXT_CHARS),
})

export type ShareRecordingBody = z.infer<typeof shareRecordingBodySchema>

/**
 * POST /api/v1/connector/drafts/ack (contract 3): acknowledge pulled drafts;
 * the server DELETES each acknowledged row immediately (device-sync spec:
 * "after which the server deletes it"). 1..50 ids per contact (the pull list
 * is UI-sized). Unknown or FOREIGN ids are silently ignored — the device
 * treats ack as idempotent. strictObject: any extra field is a 400.
 */
export const ackConnectorDraftsBodySchema = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(50),
})

export type AckConnectorDraftsBody = z.infer<typeof ackConnectorDraftsBodySchema>

/**
 * One entry of GET /api/v1/connector/drafts' `drafts` list (contract 2,
 * pinned wire shape — ConnectorDraftWire on the extension side). `document`
 * is the raw workflow document jsonb, verbatim from the chat; the device
 * re-validates it before any import (design decision 5). The list carries
 * the account's UNACKNOWLEDGED drafts only (acked rows are deleted by the
 * ack endpoint), oldest first.
 */
export const connectorDraftEntrySchema = z.strictObject({
  /** The ack handle the device echoes in the ack call (contract 3). */
  id: z.uuid(),
  /** The shared recording the chat drafted from (server-side linkage). */
  recordingId: z.uuid(),
  /** The workflow's CLIENT-side id the draft belongs to. */
  workflowClientId: z.string().min(1),
  /** The submitted workflow document — untrusted until device validation. */
  document: z.unknown(),
  /** When the chat submitted it (ISO). */
  createdAt: isoInstant,
})

export type ConnectorDraftEntry = z.infer<typeof connectorDraftEntrySchema>

/**
 * The POST /api/v1/sync/heartbeat REPLY (documentation of the pinned
 * additive wire contract — the extension consumes these fields exactly;
 * see the comment block on the route in src/routes/sync.ts). NOT attached
 * as a Fastify response schema on purpose: a response schema would let
 * fastify strip unknown keys, and this contract grows additively (each wave
 * extends it below the way `pendingDrafts` was added). Tests parse real
 * replies against it so drift fails loudly.
 */
export const heartbeatReplySchema = z.strictObject({
  /** Schedule-ownership withdrawals not yet acknowledged (harden-run-correctness decision 8). */
  withdrawnWorkflows: z.array(
    z.strictObject({
      clientId: z.string().min(1),
      name: z.string().min(1),
      withdrawnAtIso: z.string().min(1),
    }),
  ),
  /** This device's unacknowledged web-app run flags (add-ratings-and-autonomy decision 7). */
  pendingFlags: z.array(pendingFlagSchema),
  /** The account's plan, REPORTED (add-billing — heartbeats are never gated). */
  plan: z.enum(['free', 'solo', 'pilot']),
  /** Server-feature flags (add-billing; the full set while enforcement is off). */
  entitlements: z.strictObject({
    emailNotices: z.boolean(),
    backup: z.boolean(),
    attachments: z.boolean(),
    watchEmails: z.boolean(),
    hostedAi: z.boolean(),
  }),
  /** Whether the hosted drafting route is switched on (add-hosted-ai-drafting task 3.1). */
  hostedAiAvailable: z.boolean(),
  /**
   * ADDITIVE (add-chat-connector task 2.4, contract 5, device-sync spec "The
   * heartbeat reply MUST announce pending connector drafts"): how many
   * UNACKNOWLEDGED connector drafts wait for this account (one COUNT — the
   * ack endpoint deletes acknowledged rows, so every remaining row counts).
   * `> 0` sends the device into the pull-and-acknowledge step right after
   * the contact; a lagging backend's omission reads as undefined → no pull.
   */
  pendingDrafts: z.number().int().min(0),
  /**
   * ADDITIVE (add-guided-builder task 4.4): the account's hosted-AI TRIAL
   * snapshot for the builder's route picker ("your first workflow is free"
   / in progress / used, with the trial cost so far). Read-only display
   * data — never a gate (heartbeats are never gated). A lagging backend's
   * omission reads as undefined → the device keeps its previous cache.
   */
  trial: z
    .strictObject({
      state: z.enum(['unused', 'in-progress', 'used']),
      costUsd: z.number(),
    })
    .optional(),
})

export type HeartbeatReply = z.infer<typeof heartbeatReplySchema>
