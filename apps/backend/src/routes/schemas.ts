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
})

export type StepLogEntry = z.infer<typeof stepLogEntrySchema>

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
  })
  // Cross-field rule: supersededBy is meaningless without the status that
  // carries it — contract drift must surface as a 400, not as silent data.
  .superRefine((entry, ctx) => {
    if (entry.supersededBy !== undefined && entry.status !== 'skipped-superseded') {
      ctx.addIssue({
        code: 'custom',
        path: ['supersededBy'],
        message: 'supersededBy is only allowed with status "skipped-superseded"',
      })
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

export const syncBackupBodySchema = z.strictObject({
  workflows: z.array(
    z.strictObject({
      clientId: z.string().min(1),
      name: z.string().min(1),
      /** version (as decimal string) → workflow document. */
      versions: z.record(z.string(), z.unknown()),
      activeVersion: z.number().int().min(1).nullable(),
      approvals: z.record(
        z.string(),
        z.strictObject({ approvedAt: isoInstant }),
      ),
      testCases: z.array(z.unknown()),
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
})

export type HeartbeatBody = z.infer<typeof heartbeatBodySchema>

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
