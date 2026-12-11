/**
 * Typed fetch wrappers for the pinned read + device routes (backend contract
 * rows 2–4 and 9–11), the account data-rights routes (add-account-data-rights),
 * the run-flag route (add-ratings-and-autonomy), the billing checkout/portal
 * routes (add-billing) and the response parsers for
 * them. Pure module — the
 * fetch implementation and base URL arrive as parameters (defaults:
 * `globalThis.fetch`, same-origin `/api/v1`), so vitest in plain Node drives
 * every path with a fake fetch and `new Response(...)`.
 *
 * Error contract: every backend failure is JSON `{ error: '<code>', details? }`
 * and is surfaced as an `ApiError` with the code attached. A response whose
 * body does not match the pinned shape is an honest `invalid-response` error,
 * never a guessed success.
 */

import { exportFallbackFilename, parseAttachmentFilename } from './dataRights'

/* ------------------------------------------------------------------ */
/* Wire shapes (mirror the backend's pinned contract — the apps do not */
/* import each other's sources, so the contract is restated here)      */
/* ------------------------------------------------------------------ */

export interface LastRunSummary {
  id: string
  status: string
  startedAt: string
  finishedAt: string | null
}

/** The per-workflow autonomy block on the wire (`{ level }`, device state). */
export interface WorkflowAutonomy {
  /** 0 = Draft, 2 = Automatic, 3 = Quiet (the level ladder on the device). */
  level: number
}

/** GET /api/v1/workflows row. */
export interface WorkflowSummary {
  id: string
  clientId: string
  name: string
  /** Highest stored version (frozen-schema compromise) — null when none. */
  activeVersion: number | null
  lastRun: LastRunSummary | null
  /** Autonomy level from the backup; null when the row predates the field. */
  autonomy: WorkflowAutonomy | null
}

export interface StepCheck {
  name: string
  passed: boolean
  expected?: string
}

export interface StepLog {
  seq: number
  stepId: string
  type: string
  status: string
  startedAt: string
  finishedAt: string | null
  locatorMatched: string | null
  checks: StepCheck[]
  error: string | null
}

/** GET /api/v1/workflows/:id/runs row and GET /api/v1/runs/:id body. */
export interface RunWithLogs {
  id: string
  clientRunId: string
  deviceId: string
  status: string
  triggerKind: string
  scheduledDueTime: string | null
  startedAt: string
  finishedAt: string | null
  /**
   * Set on 'skipped-superseded' runs: the occurrence that superseded this one
   * (run-observability spec). Null elsewhere; absent rows parse as null.
   */
  supersededBy: SupersededByRef | null
  logs: StepLog[]
}

/** The occurrence a superseded run names ({ id, dueTimeIso } on the wire). */
export interface SupersededByRef {
  id: string
  dueTimeIso: string
}

/** GET /api/v1/settings — the account's editable settings plus the reported plan. */
export interface AccountSettings {
  /** Days of device silence before the offline-period email (1–14). */
  offlineAlertAfterDays: number
  /** The account's plan, reported regardless of enforcement (add-billing). */
  plan: BillingPlan
  /** The server-feature entitlements behind that plan. */
  entitlements: BillingEntitlements
}

/** GET /api/v1/devices row. */
export interface DeviceSummary {
  id: string
  name: string
  createdAt: string
  lastSeenAt: string
  status: string
}

/**
 * GET /api/v1/connector/apps row (add-chat-connector task 3.1; the backend
 * pins the shape in src/connector/settings.ts). Only clients holding a LIVE
 * grant are listed — a revoked grant disappears from the list.
 */
export type ConnectorVendor = 'claude' | 'chatgpt'

export interface ConnectorAppSummary {
  clientId: string
  clientName: string
  /**
   * The chat vendor named by the client's registered callback
   * (add-chatgpt-connector task 2.4) — never the self-declared registration
   * name. null = no allowlisted callback matched; the UI then falls back to
   * the registered name.
   */
  vendor: ConnectorVendor | null
  /** When the app connected (client registration instant; ISO). */
  createdAt: string
  /** Last verified connector request (ISO); null = never used. */
  lastUsedAt: string | null
}

/** POST /api/auth/oauth2/consent response — follow `url` out of the SPA. */
export interface ConsentRedirect {
  redirect: boolean
  url: string
}

/** POST /api/v1/devices/pairing-code response. */
export interface PairingCode {
  code: string
  expiresAt: string
}

/** POST /api/v1/account/delete-runs response — what was removed. */
export interface DeleteRunsResult {
  ok: boolean
  deletedRuns: number
  deletedStepLogs: number
}

/** POST /api/v1/account/export body — the re-auth proof. */
export interface ExportMyDataInput {
  password: string
  /** Required only when the account has two-factor enrolled. */
  totpCode?: string
}

/** The export result: the file's bytes plus its download name. */
export interface ExportMyDataResult {
  blob: Blob
  filename: string
}

/** POST /api/v1/account/delete body — re-auth proof plus the typed confirmation. */
export interface DeleteAccountInput {
  password: string
  /** Required only when the account has two-factor enrolled. */
  totpCode?: string
  /** Must equal `delete my account` exactly (the server rejects anything else). */
  confirmation: string
}

/** POST /api/v1/runs/:id/flag body — the optional reason. */
export interface FlagRunInput {
  reason?: string
}

/** POST /api/v1/runs/:id/flag response (201) — the stored flag row. */
export interface RunFlag {
  id: string
  runId: string
  workflowClientId: string
  reason: string | null
  createdAt: string
}

/** GET /api/v1/workflows/:id/audit row — the server-side change history
 * (harden-for-public-launch task 1.2). Metadata only by contract. */
export interface WorkflowAuditEntry {
  id: string
  event: string
  version: number | null
  actorKind: string
  actorId: string
  /** Device actors arrive with their display name; others name themselves. */
  actorName: string
  /** schedule-moved: `{ fromDeviceId, toDeviceId }`; absent elsewhere. */
  detail: { fromDeviceId?: string; toDeviceId?: string } | null
  at: string
}

/** The price groups the checkout body accepts; pilots are FORCED onto
 * `solo-pilot` server-side, so the group here is only a default (add-billing). */
export type BillingPriceGroup = 'solo' | 'solo-pilot'

/** POST /api/v1/billing/checkout response — the provider's hosted-checkout URL. */
export interface CheckoutUrl {
  checkoutUrl: string
}

/** POST /api/v1/billing/portal response — the provider's customer-portal URL
 * (card changes, invoices, cancellation live there, never on this site). */
export interface PortalUrl {
  portalUrl: string
}

/** The plans the backend reports (add-billing; matches the heartbeat reply). */
export type BillingPlan = 'free' | 'solo' | 'pilot'

/** The server-feature entitlements behind a plan. */
export interface BillingEntitlements {
  emailNotices: boolean
  backup: boolean
  attachments: boolean
  watchEmails: boolean
  hostedAi: boolean
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }

  /** Builds the error from a non-2xx response body (any shape). */
  static fromResponse(status: number, body: unknown): ApiError {
    const code =
      typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `http-${status}`
    const details = typeof body === 'object' && body !== null ? (body as { details?: unknown }).details : undefined
    return new ApiError(`${code} (HTTP ${status})`, status, code, details)
  }
}

/** True for 401 ApiErrors — the caller's cue to send the user to sign-in. */
export function isAuthError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401
}

/* ------------------------------------------------------------------ */
/* Defensive field readers                                             */
/* ------------------------------------------------------------------ */

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/**
 * Parses the ingest `checks` jsonb (`[{name, passed, expected?}]`) — entries
 * without a string `name` + boolean `passed` are dropped, `expected` only
 * when a string. Content-free by design; nothing here is page content.
 */
export function parseChecks(value: unknown): StepCheck[] {
  if (!Array.isArray(value)) return []
  const checks: StepCheck[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (record === null) continue
    const name = asString(record.name)
    const passed = asBool(record.passed)
    if (name === null || passed === null) continue
    const expected = asString(record.expected)
    checks.push(expected === null ? { name, passed } : { name, passed, expected })
  }
  return checks
}

function parseLastRun(value: unknown): LastRunSummary | null {
  if (value === null) return null
  const record = asRecord(value)
  if (record === null) return null
  const id = asString(record.id)
  const status = asString(record.status)
  const startedAt = asString(record.startedAt)
  if (id === null || status === null || startedAt === null) return null
  return { id, status, startedAt, finishedAt: asString(record.finishedAt) }
}

/** Tolerant autonomy parse: `{ level: <finite number> }` or null — never a guess. */
export function parseAutonomy(value: unknown): WorkflowAutonomy | null {
  const record = asRecord(value)
  if (record === null) return null
  const level = asNumberOrNull(record.level)
  return level !== null ? { level } : null
}

/** Parses a step-log row; null when the required fields are unusable. */
function parseStepLog(value: unknown): StepLog | null {
  const record = asRecord(value)
  if (record === null) return null
  const seq = asNumberOrNull(record.seq)
  const stepId = asString(record.stepId)
  const type = asString(record.type)
  const status = asString(record.status)
  const startedAt = asString(record.startedAt)
  if (seq === null || stepId === null || type === null || status === null || startedAt === null) return null
  return {
    seq,
    stepId,
    type,
    status,
    startedAt,
    finishedAt: asString(record.finishedAt),
    locatorMatched: asString(record.locatorMatched),
    checks: parseChecks(record.checks),
    error: asString(record.error),
  }
}

function parseRunWithLogs(value: unknown): RunWithLogs | null {
  const record = asRecord(value)
  if (record === null) return null
  const id = asString(record.id)
  const clientRunId = asString(record.clientRunId)
  const deviceId = asString(record.deviceId)
  const status = asString(record.status)
  const triggerKind = asString(record.triggerKind)
  const startedAt = asString(record.startedAt)
  if (id === null || clientRunId === null || deviceId === null || status === null || triggerKind === null || startedAt === null) {
    return null
  }
  const logs = Array.isArray(record.logs)
    ? record.logs.map(parseStepLog).filter((log): log is StepLog => log !== null)
    : []
  return {
    id,
    clientRunId,
    deviceId,
    status,
    triggerKind,
    scheduledDueTime: asString(record.scheduledDueTime),
    startedAt,
    finishedAt: asString(record.finishedAt),
    supersededBy: parseSupersededBy(record.supersededBy),
    logs,
  }
}

/** Tolerant supersededBy parse: { id, dueTimeIso } or null — never a guess. */
function parseSupersededBy(value: unknown): SupersededByRef | null {
  const record = asRecord(value)
  if (record === null) return null
  const id = asString(record.id)
  const dueTimeIso = asString(record.dueTimeIso)
  return id !== null && dueTimeIso !== null ? { id, dueTimeIso } : null
}

/** The `{ offlineAlertAfterDays, plan, entitlements }` settings body; null when unusable. */
export function parseSettings(data: unknown): AccountSettings | null {
  const record = asRecord(data)
  if (record === null) return null
  const days = asNumberOrNull(record.offlineAlertAfterDays)
  const plan = parsePlan(record.plan)
  const entitlements = parseEntitlements(record.entitlements)
  if (days === null || plan === null || entitlements === null) return null
  return { offlineAlertAfterDays: days, plan, entitlements }
}

/* ------------------------------------------------------------------ */
/* Envelope parsers (exported for tests)                               */
/* ------------------------------------------------------------------ */

/** `{ workflows: [...] }` → rows; null when the envelope is unrecognisable. */
export function parseWorkflows(data: unknown): WorkflowSummary[] | null {
  const envelope = asRecord(data)
  if (envelope === null || !Array.isArray(envelope.workflows)) return null
  const workflows: WorkflowSummary[] = []
  for (const entry of envelope.workflows) {
    const record = asRecord(entry)
    if (record === null) return null
    const id = asString(record.id)
    const clientId = asString(record.clientId)
    const name = asString(record.name)
    if (id === null || clientId === null || name === null) return null
    workflows.push({
      id,
      clientId,
      name,
      activeVersion: asNumberOrNull(record.activeVersion),
      lastRun: parseLastRun(record.lastRun),
      autonomy: parseAutonomy(record.autonomy),
    })
  }
  return workflows
}

/** `{ runs: [...] }` → rows; null when the envelope is unrecognisable. */
export function parseRuns(data: unknown): RunWithLogs[] | null {
  const envelope = asRecord(data)
  if (envelope === null || !Array.isArray(envelope.runs)) return null
  const runs: RunWithLogs[] = []
  for (const entry of envelope.runs) {
    const run = parseRunWithLogs(entry)
    if (run === null) return null
    runs.push(run)
  }
  return runs
}

/** One RunWithLogs body; null when unrecognisable. */
export function parseRun(data: unknown): RunWithLogs | null {
  return parseRunWithLogs(data)
}

/** `{ devices: [...] }` → rows; null when the envelope is unrecognisable. */
export function parseDevices(data: unknown): DeviceSummary[] | null {
  const envelope = asRecord(data)
  if (envelope === null || !Array.isArray(envelope.devices)) return null
  const devices: DeviceSummary[] = []
  for (const entry of envelope.devices) {
    const record = asRecord(entry)
    if (record === null) return null
    const id = asString(record.id)
    const name = asString(record.name)
    const createdAt = asString(record.createdAt)
    const lastSeenAt = asString(record.lastSeenAt)
    const status = asString(record.status)
    if (id === null || name === null || createdAt === null || lastSeenAt === null || status === null) return null
    devices.push({ id, name, createdAt, lastSeenAt, status })
  }
  return devices
}

/** `{ code, expiresAt }` → the pairing code; null when unrecognisable. */
export function parsePairingCode(data: unknown): PairingCode | null {
  const record = asRecord(data)
  if (record === null) return null
  const code = asString(record.code)
  const expiresAt = asString(record.expiresAt)
  if (code === null || expiresAt === null) return null
  return { code, expiresAt }
}

/** `{ apps: [...] }` (connector grants) → rows; null when the envelope is unrecognisable. */
export function parseConnectorApps(data: unknown): ConnectorAppSummary[] | null {
  const envelope = asRecord(data)
  if (envelope === null || !Array.isArray(envelope.apps)) return null
  const apps: ConnectorAppSummary[] = []
  for (const entry of envelope.apps) {
    const record = asRecord(entry)
    if (record === null) return null
    const clientId = asString(record.clientId)
    const clientName = asString(record.clientName)
    const createdAt = asString(record.createdAt)
    if (clientId === null || clientName === null || createdAt === null) return null
    // vendor: 'claude' | 'chatgpt' | null — anything else (missing, junk)
    // reads as null, the honest "no vendor named by this callback".
    const vendor = record.vendor === 'claude' || record.vendor === 'chatgpt' ? record.vendor : null
    apps.push({ clientId, clientName, vendor, createdAt, lastUsedAt: asString(record.lastUsedAt) })
  }
  return apps
}

/** `{ vendor }` (the consent page's vendor lookup) → the id or null. */
function parseConsentVendor(data: unknown): ConnectorVendor | null {
  const record = asRecord(data)
  if (record === null) return null
  return record.vendor === 'claude' || record.vendor === 'chatgpt' ? record.vendor : null
}

/** `{ redirect: true, url }` (the consent answer); null when unrecognisable. */
export function parseConsentRedirect(data: unknown): ConsentRedirect | null {
  const record = asRecord(data)
  if (record === null || record.redirect !== true) return null
  const url = asString(record.url)
  return url !== null && url !== '' ? { redirect: true, url } : null
}

/** `{ ok: true }` — the DELETE /devices/:id body; null otherwise. */
export function parseOk(data: unknown): boolean | null {
  const record = asRecord(data)
  if (record === null) return null
  return asBool(record.ok)
}

/** `{ ok: true, deletedRuns, deletedStepLogs }` — null when unrecognisable. */
export function parseDeleteRuns(data: unknown): DeleteRunsResult | null {
  const record = asRecord(data)
  if (record === null || record.ok !== true) return null
  const deletedRuns = asNumberOrNull(record.deletedRuns)
  const deletedStepLogs = asNumberOrNull(record.deletedStepLogs)
  return deletedRuns !== null && deletedStepLogs !== null ? { ok: true, deletedRuns, deletedStepLogs } : null
}

/** One POST /runs/:id/flag body; null when unrecognisable. */
export function parseRunFlag(data: unknown): RunFlag | null {
  const record = asRecord(data)
  if (record === null) return null
  const id = asString(record.id)
  const runId = asString(record.runId)
  const workflowClientId = asString(record.workflowClientId)
  const createdAt = asString(record.createdAt)
  if (id === null || runId === null || workflowClientId === null || createdAt === null) return null
  return { id, runId, workflowClientId, reason: asString(record.reason), createdAt }
}

/** `{ audit: [...] }` → rows; null when the envelope is unrecognisable. */
export function parseWorkflowAudit(data: unknown): WorkflowAuditEntry[] | null {
  const envelope = asRecord(data)
  if (envelope === null || !Array.isArray(envelope.audit)) return null
  const audit: WorkflowAuditEntry[] = []
  for (const entry of envelope.audit) {
    const record = asRecord(entry)
    if (record === null) return null
    const id = asString(record.id)
    const event = asString(record.event)
    const actorKind = asString(record.actorKind)
    const actorId = asString(record.actorId)
    const actorName = asString(record.actorName)
    const at = asString(record.at)
    if (id === null || event === null || actorKind === null || actorId === null || actorName === null || at === null) {
      return null
    }
    const detailRecord = asRecord(record.detail)
    const fromDeviceId = detailRecord === null ? null : asString(detailRecord.fromDeviceId)
    const toDeviceId = detailRecord === null ? null : asString(detailRecord.toDeviceId)
    audit.push({
      id,
      event,
      version: asNumberOrNull(record.version),
      actorKind,
      actorId,
      actorName,
      detail:
        detailRecord === null || (fromDeviceId === null && toDeviceId === null)
          ? null
          : {
              ...(fromDeviceId !== null ? { fromDeviceId } : {}),
              ...(toDeviceId !== null ? { toDeviceId } : {}),
            },
      at,
    })
  }
  return audit
}

/** `{ checkoutUrl }`; null when unrecognisable. */
export function parseCheckoutUrl(data: unknown): CheckoutUrl | null {
  const record = asRecord(data)
  if (record === null) return null
  const checkoutUrl = asString(record.checkoutUrl)
  return checkoutUrl !== null ? { checkoutUrl } : null
}

/** `{ portalUrl }`; null when unrecognisable. */
export function parsePortalUrl(data: unknown): PortalUrl | null {
  const record = asRecord(data)
  if (record === null) return null
  const portalUrl = asString(record.portalUrl)
  return portalUrl !== null ? { portalUrl } : null
}

/** A plan name; null when it is not one of the three. */
export function parsePlan(data: unknown): BillingPlan | null {
  return data === 'free' || data === 'solo' || data === 'pilot' ? data : null
}

/** The entitlements object; null unless all five booleans are present. */
export function parseEntitlements(data: unknown): BillingEntitlements | null {
  const record = asRecord(data)
  if (record === null) return null
  const emailNotices = asBool(record.emailNotices)
  const backup = asBool(record.backup)
  const attachments = asBool(record.attachments)
  const watchEmails = asBool(record.watchEmails)
  const hostedAi = asBool(record.hostedAi)
  if (
    emailNotices === null ||
    backup === null ||
    attachments === null ||
    watchEmails === null ||
    hostedAi === null
  ) {
    return null
  }
  return { emailNotices, backup, attachments, watchEmails, hostedAi }
}

/* ------------------------------------------------------------------ */
/* Client                                                              */
/* ------------------------------------------------------------------ */

export interface ApiClientDeps {
  /** Defaults to `globalThis.fetch`; tests inject a fake. */
  fetchImpl?: typeof fetch
  /** Defaults to the same-origin `/api/v1` (vite proxy in dev, API host in deploy). */
  base?: string
}

export interface ListRunsQuery {
  limit?: number
  /** Keyset cursor: the previous page's last `startedAt` (exclusive). */
  before?: string
}

export interface ApiClient {
  listWorkflows(): Promise<WorkflowSummary[]>
  listWorkflowRuns(workflowId: string, query?: ListRunsQuery): Promise<RunWithLogs[]>
  getWorkflowAudit(workflowId: string): Promise<WorkflowAuditEntry[]>
  getRun(runId: string): Promise<RunWithLogs>
  flagRun(runId: string, input?: FlagRunInput): Promise<RunFlag>
  listDevices(): Promise<DeviceSummary[]>
  issuePairingCode(): Promise<PairingCode>
  removeDevice(deviceId: string): Promise<void>
  getSettings(): Promise<AccountSettings>
  /** Only the threshold is editable; the reply carries the reported plan too. */
  putSettings(settings: Pick<AccountSettings, 'offlineAlertAfterDays'>): Promise<AccountSettings>
  exportMyData(input: ExportMyDataInput): Promise<ExportMyDataResult>
  deleteRunHistory(): Promise<DeleteRunsResult>
  deleteAccount(input: DeleteAccountInput): Promise<void>
  /* add-billing: provider checkout + portal (session auth). Pinned errors
   * surface as ApiError codes: 'billing-not-configured' (503),
   * 'billing-provider-error' (502, details.message), 'no-billing-profile'
   * (409, portal only). */
  startCheckout(priceGroup?: BillingPriceGroup): Promise<CheckoutUrl>
  openPortal(): Promise<PortalUrl>
  /* add-chat-connector task 3.1: the Settings "Connected chat apps" list and
   * revoke (session auth). Revoke answers 404 'connector-app-not-found' for
   * unknown, foreign or already-revoked clients — the caller treats that as
   * "already disconnected", not an error (privacy spec: revoked → next call
   * refused). */
  listConnectorApps(): Promise<ConnectorAppSummary[]>
  revokeConnectorApp(clientId: string): Promise<void>
}

function buildQuery(query: ListRunsQuery | undefined): string {
  if (query === undefined) return ''
  const params = new URLSearchParams()
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.before !== undefined) params.set('before', query.before)
  const text = params.toString()
  return text === '' ? '' : `?${text}`
}

export const DEFAULT_API_BASE = '/api/v1'

/** Reads a response body as JSON when possible; null for empty/unparseable bodies. */
async function responseJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/**
 * The one HTTP client the pages use. Same-origin only: the session cookie is
 * a host-only cookie on this origin (vite proxies `/api` in dev; deploy
 * serves the API under the same origin), so no CORS and no token handling.
 */
export function createApiClient(deps: ApiClientDeps = {}): ApiClient {
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  const base = deps.base ?? DEFAULT_API_BASE

  async function request(path: string, init: RequestInit, parse: (data: unknown) => unknown | null): Promise<unknown> {
    let response: Response
    try {
      response = await fetchImpl(base + path, { credentials: 'same-origin', ...init })
    } catch (cause) {
      throw new ApiError(`Network request failed: ${cause instanceof Error ? cause.message : 'unknown error'}`, 0, 'network-error')
    }
    let body: unknown = null
    const text = await response.text()
    if (text !== '') {
      try {
        body = JSON.parse(text) as unknown
      } catch {
        body = null
      }
    }
    if (!response.ok) throw ApiError.fromResponse(response.status, body)
    if (parse(body) === null) throw new ApiError('The server sent an unexpected response shape.', response.status, 'invalid-response')
    return body
  }

  return {
    async listWorkflows(): Promise<WorkflowSummary[]> {
      const body = await request('/workflows', { method: 'GET' }, parseWorkflows)
      return parseWorkflows(body)!
    },
    async listWorkflowRuns(workflowId: string, query?: ListRunsQuery): Promise<RunWithLogs[]> {
      const body = await request(`/workflows/${encodeURIComponent(workflowId)}/runs${buildQuery(query)}`, { method: 'GET' }, parseRuns)
      return parseRuns(body)!
    },
    async getWorkflowAudit(workflowId: string): Promise<WorkflowAuditEntry[]> {
      const body = await request(`/workflows/${encodeURIComponent(workflowId)}/audit`, { method: 'GET' }, parseWorkflowAudit)
      return parseWorkflowAudit(body)!
    },
    async getRun(runId: string): Promise<RunWithLogs> {
      const body = await request(`/runs/${encodeURIComponent(runId)}`, { method: 'GET' }, parseRun)
      return parseRun(body)!
    },
    async flagRun(runId: string, input?: FlagRunInput): Promise<RunFlag> {
      const body = input?.reason === undefined ? {} : { reason: input.reason }
      const response = await request(
        `/runs/${encodeURIComponent(runId)}/flag`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        parseRunFlag,
      )
      return parseRunFlag(response)!
    },
    async listDevices(): Promise<DeviceSummary[]> {
      const body = await request('/devices', { method: 'GET' }, parseDevices)
      return parseDevices(body)!
    },
    async issuePairingCode(): Promise<PairingCode> {
      const body = await request('/devices/pairing-code', { method: 'POST' }, parsePairingCode)
      return parsePairingCode(body)!
    },
    async removeDevice(deviceId: string): Promise<void> {
      await request(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }, parseOk)
    },
    async getSettings(): Promise<AccountSettings> {
      const body = await request('/settings', { method: 'GET' }, parseSettings)
      return parseSettings(body)!
    },
    async putSettings(settings: AccountSettings): Promise<AccountSettings> {
      const body = await request('/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) }, parseSettings)
      return parseSettings(body)!
    },
    async exportMyData(input: ExportMyDataInput): Promise<ExportMyDataResult> {
      let response: Response
      try {
        response = await fetchImpl(base + '/account/export', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: input.password, totpCode: input.totpCode }),
        })
      } catch (cause) {
        throw new ApiError(`Network request failed: ${cause instanceof Error ? cause.message : 'unknown error'}`, 0, 'network-error')
      }
      // A file download, not a JSON envelope: the bytes go to the caller
      // untouched (this deliberately bypasses the JSON-parsing request()).
      if (!response.ok) throw ApiError.fromResponse(response.status, await responseJson(response))
      const filename =
        parseAttachmentFilename(response.headers.get('content-disposition')) ?? exportFallbackFilename(new Date())
      return { blob: await response.blob(), filename }
    },
    async deleteRunHistory(): Promise<DeleteRunsResult> {
      const body = await request('/account/delete-runs', { method: 'POST' }, parseDeleteRuns)
      return parseDeleteRuns(body)!
    },
    async deleteAccount(input: DeleteAccountInput): Promise<void> {
      await request('/account/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }, parseOk)
    },
    async startCheckout(priceGroup?: BillingPriceGroup): Promise<CheckoutUrl> {
      // `{}` without a group (the backend defaults to solo); a pilot's group
      // is forced server-side, so the page never has to know pilot status.
      const body = priceGroup === undefined ? {} : { priceGroup }
      const response = await request(
        '/billing/checkout',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        parseCheckoutUrl,
      )
      return parseCheckoutUrl(response)!
    },
    async openPortal(): Promise<PortalUrl> {
      const response = await request('/billing/portal', { method: 'POST' }, parsePortalUrl)
      return parsePortalUrl(response)!
    },
    async listConnectorApps(): Promise<ConnectorAppSummary[]> {
      const body = await request('/connector/apps', { method: 'GET' }, parseConnectorApps)
      return parseConnectorApps(body)!
    },
    async revokeConnectorApp(clientId: string): Promise<void> {
      // A 404 here is the contract's "unknown / foreign / already revoked"
      // and surfaces as a normal ApiError — the Settings section decides how
      // honestly to phrase it (see lib/connectorConsent.ts).
      await request(`/connector/apps/${encodeURIComponent(clientId)}`, { method: 'DELETE' }, parseOk)
    },
  }
}

/** The app's singleton client (thin pages call this; tests build their own). */
export const api = createApiClient()

/**
 * The better-auth base path — the OAuth consent endpoint lives under
 * /api/auth (the @better-auth/mcp plugin mounts it there), NOT under the
 * /api/v1 base the ApiClient uses.
 */
export const DEFAULT_AUTH_BASE = '/api/auth'

/**
 * POST /api/auth/oauth2/consent (add-chat-connector task 3.1, backend
 * contract 2): carries the decision plus the consent URL's query string
 * VERBATIM, authenticated by the session cookie. lib/authClient has no typed
 * method for the provider's endpoint (the web client installs only the
 * two-factor plugin), so this is the same shape of call as createApiClient's
 * request(): same-origin credentials — the session cookie is a host-only
 * cookie on this origin (see createApiClient), which for a same-origin
 * request sends exactly what credentials:'include' would — network failures
 * map to ApiError 'network-error', non-2xx bodies to their codes, and a body
 * that is not `{ redirect: true, url }` is an honest 'invalid-response'.
 * The returned url is the chat vendor's callback; the page follows it with
 * window.location.assign.
 */
export async function postConsentDecision(
  input: { accept: boolean; oauthQuery: string },
  deps: { fetchImpl?: typeof fetch; base?: string } = {},
): Promise<ConsentRedirect> {
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  const base = deps.base ?? DEFAULT_AUTH_BASE
  let response: Response
  try {
    response = await fetchImpl(base + '/oauth2/consent', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accept: input.accept, oauth_query: input.oauthQuery }),
    })
  } catch (cause) {
    throw new ApiError(`Network request failed: ${cause instanceof Error ? cause.message : 'unknown error'}`, 0, 'network-error')
  }
  const body = await responseJson(response)
  if (!response.ok) throw ApiError.fromResponse(response.status, body)
  const redirect = parseConsentRedirect(body)
  if (redirect === null) throw new ApiError('The server sent an unexpected response shape.', response.status, 'invalid-response')
  return redirect
}

/**
 * GET /api/v1/connector/vendor?redirect_uri=… (add-chatgpt-connector
 * tasks 2.4/3.1, design decision 3): which chat vendor does this callback
 * belong to? The consent page asks the BACKEND (the allowlist lives there;
 * the page cannot be trusted to parse it itself) and leads with the answer.
 * NEVER throws: a failed or unrecognisable lookup resolves to null and the
 * page falls back to its registered-name copy — a broken lookup must not
 * block an honest consent, only degrade it.
 */
export async function fetchConsentVendor(
  redirectUri: string,
  deps: { fetchImpl?: typeof fetch; base?: string } = {},
): Promise<ConnectorVendor | null> {
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
  const base = deps.base ?? DEFAULT_API_BASE
  try {
    const response = await fetchImpl(`${base}/connector/vendor?redirect_uri=${encodeURIComponent(redirectUri)}`, {
      method: 'GET',
      credentials: 'same-origin',
    })
    if (!response.ok) return null
    return parseConsentVendor(await responseJson(response))
  } catch {
    return null
  }
}
