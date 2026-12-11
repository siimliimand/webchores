import { randomUUID } from 'node:crypto'
import type { Db } from '../../src/db/client.js'
import {
  aiUsage,
  billingEvents,
  deviceWorkflowApprovals,
  devices,
  expectedRuns,
  pilotAccounts,
  runs,
  scheduleRegistrations,
  supportLog,
  user,
  workflowVersions,
  workflows,
  type AiUsagePurpose,
  type RunStatus,
  type RunTriggerKind,
  type SupportBucket,
  type VersionProvenanceJson,
} from '../../src/db/schema.js'

/**
 * Row factories for the launch-report fixture tests (add-launch-metrics
 * tasks 2.1–2.3). Direct inserts keep the fixtures small and precise — the
 * same pattern jobs-fixtures.ts uses. Every factory takes explicit instants:
 * the definitions are window arithmetic and the tests pin the windows, so
 * nothing here may read the clock. New files only — existing helpers are
 * shared with other changes and must not move under this one.
 */

/** Insert one account (auth `user` row). `createdAt` is pinned — the period/population queries read it. */
export async function insertAccount(
  db: Db,
  email: string,
  createdAt: Date,
): Promise<string> {
  const id = randomUUID()
  await db.insert(user).values({ id, name: email.split('@')[0] ?? 'user', email, emailVerified: true, createdAt })
  return id
}

export interface DeviceOptions {
  /** Defaults to a fixed long-past instant (heartbeat-INACTIVE for 2027 report windows). */
  lastSeenAt?: Date
  name?: string
}

/** Insert one paired device; returns its id (approvals and runs need it). */
export async function insertDevice(db: Db, accountId: string, options: DeviceOptions = {}): Promise<string> {
  const id = randomUUID()
  await db.insert(devices).values({
    id,
    accountId,
    name: options.name ?? 'Browser extension',
    tokenHash: randomUUID(), // uniqueness is all tests need here
    lastSeenAt: options.lastSeenAt ?? new Date('2026-01-01T00:00:00.000Z'),
  })
  return id
}

export interface VersionSeed {
  version: number
  provenance: VersionProvenanceJson | null
  /** The document's workflow kind — the gate reads the DECIDING version's kind. */
  kind?: 'fetch' | 'watch'
  importedAt?: Date
}

/**
 * Insert one workflow with its versions (doc envelope `{ doc, … }` exactly
 * as sync/backup.ts stores it) and return the workflow id.
 */
export async function insertWorkflowWithVersions(
  db: Db,
  accountId: string,
  name: string,
  versions: VersionSeed[],
): Promise<string> {
  const id = randomUUID()
  await db.insert(workflows).values({ id, accountId, clientId: `client-${randomUUID().slice(0, 8)}`, name })
  for (const seed of versions) {
    await db.insert(workflowVersions).values({
      workflowId: id,
      version: seed.version,
      doc: {
        doc: {
          id: 'client-doc',
          schema: '1.0',
          version: seed.version,
          name,
          kind: seed.kind ?? 'fetch',
          permissions: { domains: ['example.com'], writes: false },
          inputs: {},
          steps: [{ id: 's1', type: 'navigate', url: 'https://example.com' }],
        },
        testCases: [],
        ratings: [],
      },
      importedAt: seed.importedAt ?? new Date('2027-02-01T00:00:00.000Z'),
      provenance: seed.provenance,
    })
  }
  return id
}

/** Insert one device-scope approval (devices duplicate approvals — tests pin the dedupe). */
export async function insertApproval(
  db: Db,
  workflowId: string,
  deviceId: string,
  version: number,
  approvedAt: Date,
): Promise<void> {
  await db.insert(deviceWorkflowApprovals).values({ workflowId, deviceId, version, approvedAt })
}

export interface RegistrationSeed {
  workflowVersion?: number
  withdrawnAt?: Date | null
}

/** Insert a live (or withdrawn) schedule registration; returns its id (expected_runs need it). */
export async function insertRegistration(
  db: Db,
  workflowId: string,
  deviceId: string,
  seed: RegistrationSeed = {},
): Promise<string> {
  const id = randomUUID()
  await db.insert(scheduleRegistrations).values({
    id,
    workflowId,
    deviceId,
    trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC' },
    workflowVersion: seed.workflowVersion ?? 1,
    withdrawnAt: seed.withdrawnAt ?? null,
  })
  return id
}

export interface ExpectedRunSeed {
  dueTime: Date
  withdrawnAt?: Date | null
  state?: 'expected' | 'received' | 'missed-notice-sent'
  suffix?: string
}

/** Insert one expected-run occurrence (the "first due" derivation reads these). */
export async function insertExpectedRun(
  db: Db,
  workflowId: string,
  deviceId: string,
  registrationId: string,
  seed: ExpectedRunSeed,
): Promise<void> {
  await db.insert(expectedRuns).values({
    scheduleRegistrationId: registrationId,
    workflowId,
    deviceId,
    dueTime: seed.dueTime,
    identity: `${workflowId}@${seed.dueTime.toISOString()}${seed.suffix ?? ''}`,
    lateWindowEnd: new Date(seed.dueTime.getTime() + 2 * 60 * 60 * 1000),
    state: seed.state ?? 'expected',
    withdrawnAt: seed.withdrawnAt ?? null,
  })
}

export interface RunSeed {
  status: RunStatus
  startedAt: Date
  triggerKind: RunTriggerKind
  clientRunId?: string
}

/** Insert one delivered run result. */
export async function insertRun(db: Db, workflowId: string, deviceId: string, seed: RunSeed): Promise<void> {
  await db.insert(runs).values({
    deviceId,
    workflowId,
    clientRunId: seed.clientRunId ?? randomUUID(),
    status: seed.status,
    startedAt: seed.startedAt,
    triggerKind: seed.triggerKind,
  })
}

/** Insert one support_log entry (blocks are half-hours). */
export async function insertSupportEntry(
  db: Db,
  accountId: string,
  bucket: SupportBucket,
  blocks: number,
  happenedAt: Date,
): Promise<void> {
  await db.insert(supportLog).values({ accountId, bucket, blocks, happenedAt })
}

/** Mark an account as a PILOT account (decision 015's marker: pilot_accounts membership). */
export async function insertPilotAccount(db: Db, accountId: string): Promise<void> {
  await db.insert(pilotAccounts).values({
    accountId,
    priceGroupSeen: 15,
    priceConverted: 15,
    depositDollars: 15,
    pilotStartAt: new Date('2026-11-01T00:00:00.000Z'),
  })
}

export interface BillingEventSeed {
  eventId: string
  type: string
  occurredAt: Date
  /** Stored as payload.data.status (what the report's loader reads defensively). */
  status?: string
}

/** Insert one billing_events row (the append-only webhook feed). */
export async function insertBillingEvent(db: Db, accountId: string, seed: BillingEventSeed): Promise<void> {
  await db.insert(billingEvents).values({
    eventId: seed.eventId,
    type: seed.type,
    accountId,
    occurredAt: seed.occurredAt,
    payload: { data: { ...(seed.status !== undefined ? { status: seed.status } : {}) } },
  })
}

export interface AiUsageSeed {
  purpose: AiUsagePurpose
  costMicroUsd: number
  /** Defaults to 100/200 — pass distinct values to pin token math. */
  inputTokens?: number
  outputTokens?: number
  settledAt?: Date | null
  workflowId?: string | null
}

/** Insert one ai_usage row (the hosted AI cost ledger, add-hosted-ai-drafting). */
export async function insertAiUsage(db: Db, accountId: string, seed: AiUsageSeed): Promise<void> {
  await db.insert(aiUsage).values({
    accountId,
    workflowId: seed.workflowId ?? null,
    purpose: seed.purpose,
    sessionId: randomUUID(),
    vendor: 'google',
    model: 'test-model',
    inputTokens: seed.inputTokens ?? 100,
    outputTokens: seed.outputTokens ?? 200,
    inputPriceMicroUsdPerMtok: 0,
    outputPriceMicroUsdPerMtok: 0,
    costMicroUsd: seed.costMicroUsd,
    settledAt: seed.settledAt === undefined ? new Date('2027-02-02T00:00:00.000Z') : seed.settledAt,
  })
}

/**
 * Bulk-seed the free-plan denominator population (active post-launch
 * accounts) in two queries — the below-threshold scenario needs 200 of them
 * and one-by-one inserts would crawl. `everPaidCount` accounts (the LAST
 * ones) also get a subscription.updated activation event.
 */
export async function seedActivePostLaunchAccounts(
  db: Db,
  prefix: string,
  count: number,
  opts: { createdAt: Date; lastSeenAt: Date; everPaidCount?: number; eventOccurredAt?: Date },
): Promise<string[]> {
  const userRows = Array.from({ length: count }, (_, index) => ({
    id: randomUUID(),
    name: `${prefix}-${index}`,
    email: `${prefix}-${index}@example.com`,
    emailVerified: true,
    createdAt: opts.createdAt,
  }))
  await db.insert(user).values(userRows)
  await db.insert(devices).values(
    userRows.map((row) => ({
      id: randomUUID(),
      accountId: row.id,
      name: 'Browser extension',
      tokenHash: randomUUID(),
      lastSeenAt: opts.lastSeenAt,
    })),
  )
  const everPaidCount = opts.everPaidCount ?? 0
  const paidRows = userRows.slice(count - everPaidCount)
  if (paidRows.length > 0) {
    await db.insert(billingEvents).values(
      paidRows.map((row, index) => ({
        eventId: `${prefix}-evt-${index}`,
        type: 'subscription.updated',
        accountId: row.id,
        occurredAt: opts.eventOccurredAt ?? opts.createdAt,
        payload: { data: { status: 'active' } },
      })),
    )
  }
  return userRows.map((row) => row.id)
}
