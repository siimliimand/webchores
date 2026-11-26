/** Request/response schemas for the pinned /api/v1 contract. */

import { z } from 'zod'

/** ISO-8601 instant (Z or ±hh:mm offset) — what Date.toISOString() produces. */
const isoInstant = z.iso.datetime({ offset: true })

export const RUN_RESULT_STATUSES = [
  'succeeded',
  'failed-and-notified',
  'expired-missed',
  'skipped-duplicate',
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
  error: z.string().optional(),
})

export type StepLogEntry = z.infer<typeof stepLogEntrySchema>

export const runResultEntrySchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('run-result').optional(),
  runId: z.string().min(1),
  workflowClientId: z.string().min(1),
  workflowName: z.string().min(1),
  status: z.enum(RUN_RESULT_STATUSES),
  startedAt: isoInstant,
  finishedAt: isoInstant.nullable(),
  scheduledDueTime: isoInstant.nullable(),
  triggerKind: z.enum(['schedule', 'on-demand']),
  noticeWanted: z.boolean(),
  log: z.array(stepLogEntrySchema),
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

export const pairRequestBodySchema = z.strictObject({
  code: z.string().min(1).max(32),
})

export type PairRequestBody = z.infer<typeof pairRequestBodySchema>
