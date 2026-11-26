/**
 * The typed backend client (task 8.3) — the extension-side half of the
 * ingest + pairing API contract (the backend wave implements the server):
 *
 * - `POST /api/v1/ingest` — body `{ entries }`; each entry mirrors the
 *   outbox union serialized (see `toIngestEntry` below for the exact field
 *   names). Replies `200 { accepted: n }`, idempotent PER ENTRY ID, so a
 *   re-delivery after a lost response is safe. `401` = the device token was
 *   revoked.
 * - `POST /api/v1/devices/pair` — NO auth; body `{ code }`; replies
 *   `200 { deviceToken, deviceId }`; `401` = invalid/expired/used code;
 *   `429` = rate limited.
 *
 * Everything else — network error, 5xx, non-JSON body — is a RETRYABLE
 * failure: the delivery loop keeps the entries and tries again on its next
 * alarm. Errors are typed (`BackendError.kind`) so callers can distinguish
 * the honest, non-retryable 401/429 paths from the retryable ones.
 *
 * The wire status vocabulary here is the CONTRACT, not the device's: the
 * device says a trigger is `scheduled`, the contract says `schedule` — the
 * mapping lives in `toIngestEntry`. The ingest contract is LAST-WRITE-WINS
 * server-side per (device, runId): a waiting entry followed by the run's
 * terminal entry both arrive, the terminal state wins. That is why the
 * waiting entry carries no `endedAt` and the terminal one does.
 *
 * No stores imports beyond types: pure module, fake-fetch testable in
 * plain Node.
 */

import type { StepLogEntry } from '@bwa/interpreter'
import { DEFAULT_BACKEND_URL } from './config'
import { isRunResultOutboxEntry, type OutboxEntry, type RunResultOutboxEntry } from './stores'

/* ------------------------------------------------------------------ */
/* Wire types — the pinned API contract (exact field names)             */
/* ------------------------------------------------------------------ */

/** Terminal + waiting statuses over the wire; never `queued`/`running`. */
export type IngestRunStatus =
  | 'succeeded'
  | 'failed-and-notified'
  | 'expired-missed'
  | 'skipped-duplicate'
  | 'stopped-by-user'
  | 'sign-in-requested'
  | 'ask-human'

/** One run result as the ingest endpoint receives it. */
export interface RunResultWireEntry {
  id: string
  /** Optional: an absent `kind` reads as `run-result` (legacy-safe). */
  kind?: 'run-result'
  runId: string
  /** The workflow's CLIENT-side id (the device's workflow store key). */
  workflowClientId: string
  /** The human name the default run notice quotes (task 8.4). */
  workflowName: string
  status: IngestRunStatus
  /** When the run started executing (first step's start; pre-start failures use the recording moment). */
  startedAt: string
  /** null while the run is only WAITING (last-write-wins: the terminal entry follows). */
  finishedAt: string | null
  /** The scheduled occurrence's due time; null for on-demand runs. */
  scheduledDueTime: string | null
  /** Contract vocabulary: the device's `scheduled` maps to `schedule`. */
  triggerKind: 'schedule' | 'on-demand'
  /** Terminal entries carry true — the backend emails the default notice from it (task 8.4). */
  noticeWanted: boolean
  /** The per-step log. NEVER page content (task 8.1, pinned by tests). */
  log: StepLogEntry[]
}

/** One "these sites need you to sign in" email request (the sign-in flow's entry). */
export interface SignInEmailWireEntry {
  id: string
  kind: 'sign-in-email'
  payload: {
    sites: string[]
    reason: 'run' | 'early-check'
    raisedAt: string
    extId?: string
  }
}

export type IngestEntry = RunResultWireEntry | SignInEmailWireEntry

/* ------------------------------------------------------------------ */
/* Stored → wire mapping                                                */
/* ------------------------------------------------------------------ */

/** Runs before the entry-schema extension read JSON without the new fields; each read falls back honestly. */
function legacyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

function legacyLog(value: unknown): StepLogEntry[] {
  return Array.isArray(value) ? (value as StepLogEntry[]) : []
}

/**
 * One stored run-result entry → the wire shape. Returns null for entries
 * carrying an INTERNAL status (`queued`/`running`) — the device never
 * records those into the outbox, so hitting this is a bug: the delivery
 * loop logs loudly and drops the entry rather than fail-flushing forever.
 *
 * Legacy entries (written before the task-8.2 fields existed, never
 * delivered since nothing sent them) get honest defaults: the name falls
 * back to the client id, `startedAt` to the queue moment, `log` to empty —
 * the backend holds the terminal state either way.
 */
export function toRunResultWireEntry(entry: RunResultOutboxEntry): RunResultWireEntry | null {
  const status = entry.summary.status
  if (status === 'queued' || status === 'running') return null
  return {
    id: entry.id,
    runId: entry.runId,
    workflowClientId: entry.workflowId,
    workflowName: legacyString(entry.workflowName, entry.workflowId),
    status,
    startedAt: legacyString(entry.startedAt, entry.queuedAt),
    // A legacy terminal entry carried its end in summary.endedAt; waiting
    // legacy entries had none → null.
    finishedAt: typeof entry.finishedAt === 'string' ? entry.finishedAt : (entry.summary.endedAt ?? null),
    // Legacy entries carried no due time; the occurrence id alone cannot
    // reconstruct one, so null is the honest fallback.
    scheduledDueTime: typeof entry.scheduledDueTime === 'string' ? entry.scheduledDueTime : null,
    triggerKind: entry.triggerKind === 'scheduled' ? 'schedule' : 'on-demand',
    noticeWanted: entry.noticeWanted !== false, // default true (task 8.4)
    log: legacyLog(entry.log),
  }
}

/** One stored outbox entry (either kind) → the wire shape; null for undeliverable run-results. */
export function toIngestEntry(entry: OutboxEntry): IngestEntry | null {
  if (isRunResultOutboxEntry(entry)) return toRunResultWireEntry(entry)
  return { id: entry.id, kind: 'sign-in-email', payload: entry.payload }
}

/* ------------------------------------------------------------------ */
/* Errors                                                               */
/* ------------------------------------------------------------------ */

export type BackendErrorKind =
  /** fetch rejected (DNS, offline, refused) — retry later. */
  | 'network'
  /** 401: revoked token (ingest) or invalid/expired/used code (pair). */
  | 'unauthorized'
  /** 429: rate limited — retry with patience. */
  | 'rate-limited'
  /** 5xx — retry later. */
  | 'server'
  /** Other 4xx — our request was malformed; retrying unchanged is futile, but entries stay queued. */
  | 'bad-request'

/** Typed failure of one backend call; `status` is null for network errors. */
export class BackendError extends Error {
  readonly kind: BackendErrorKind
  readonly status: number | null

  constructor(kind: BackendErrorKind, status: number | null, message: string) {
    super(message)
    this.name = 'BackendError'
    this.kind = kind
    this.status = status
  }
}

export function isUnauthorizedError(error: unknown): error is BackendError {
  return error instanceof BackendError && error.kind === 'unauthorized'
}

export function isRateLimitedError(error: unknown): error is BackendError {
  return error instanceof BackendError && error.kind === 'rate-limited'
}

/** Honest, user-facing text for a pairing/flush failure (the panel renders it inline). */
export function backendErrorText(error: unknown): string {
  if (error instanceof BackendError) {
    switch (error.kind) {
      case 'unauthorized':
        return 'The backend rejected the request (401): for a pairing code that means it is invalid, expired, or already used; for a device token it means access was revoked.'
      case 'rate-limited':
        return 'Too many requests — the backend is rate-limiting (429). Wait a minute and try again.'
      case 'server':
        return 'The backend could not process the request (server error). It will retry automatically.'
      case 'bad-request':
        return 'The backend rejected the request as malformed. Check the input (a pairing code looks like XXXX-XXXX) and try again.'
      case 'network':
        return 'The backend could not be reached. Entries stay queued and delivery retries automatically.'
    }
  }
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------ */
/* Client                                                               */
/* ------------------------------------------------------------------ */

/** Injectable for tests; the service worker passes nothing (ambient fetch). */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface BackendClientDeps {
  /** Base URL; defaults to `DEFAULT_BACKEND_URL` (settings override per device). */
  backendUrl?: string
  /** The device token provider — ingest authenticates with it, pair does not. */
  token?: () => Promise<string | null>
  fetch?: FetchLike
}

export interface BackendClient {
  /** `POST /api/v1/ingest`. Throws WITHOUT calling when no token is available. */
  ingest(entries: IngestEntry[]): Promise<{ accepted: number }>
  /** `POST /api/v1/devices/pair` (no auth). */
  pair(code: string): Promise<{ deviceToken: string; deviceId: string }>
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown
  } catch {
    return undefined
  }
}

function errorForStatus(status: number, body: unknown): BackendError {
  const kind: BackendErrorKind =
    status === 401 ? 'unauthorized' : status === 429 ? 'rate-limited' : status >= 500 ? 'server' : 'bad-request'
  const detail =
    body !== undefined && typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
      ? `: ${(body as { error: string }).error}`
      : ''
  return new BackendError(kind, status, `Backend responded ${status}${detail}`)
}

export function createBackendClient(deps: BackendClientDeps): BackendClient {
  const base = deps.backendUrl ?? DEFAULT_BACKEND_URL
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))

  async function request(path: string, init: RequestInit): Promise<unknown> {
    let response: Response
    try {
      response = await doFetch(joinUrl(base, path), init)
    } catch (error) {
      throw new BackendError('network', null, `The backend could not be reached: ${error instanceof Error ? error.message : String(error)}`)
    }
    const body = await readBody(response)
    if (!response.ok) throw errorForStatus(response.status, body)
    return body
  }

  return {
    async ingest(entries: IngestEntry[]): Promise<{ accepted: number }> {
      const token = deps.token ? await deps.token() : null
      if (token === null || token === '') {
        // The delivery loop skips flushes while unpaired; this guard keeps a
        // mis-wired caller from ever sending unauthenticated traffic.
        throw new BackendError('unauthorized', null, 'No device token is stored — pair the device first.')
      }
      const body = await request('/api/v1/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ entries }),
      })
      const accepted = typeof body === 'object' && body !== null ? (body as { accepted?: unknown }).accepted : undefined
      if (typeof accepted !== 'number') {
        throw new BackendError('server', 200, 'The ingest reply did not carry an `accepted` count.')
      }
      return { accepted }
    },

    async pair(code: string): Promise<{ deviceToken: string; deviceId: string }> {
      const body = await request('/api/v1/devices/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      const tokens = typeof body === 'object' && body !== null ? (body as { deviceToken?: unknown; deviceId?: unknown }) : undefined
      if (tokens === undefined || typeof tokens.deviceToken !== 'string' || typeof tokens.deviceId !== 'string') {
        throw new BackendError('server', 200, 'The pairing reply did not carry `deviceToken` and `deviceId`.')
      }
      return { deviceToken: tokens.deviceToken, deviceId: tokens.deviceId }
    },
  }
}
