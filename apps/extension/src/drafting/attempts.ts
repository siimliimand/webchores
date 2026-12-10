/**
 * The persisted drafting session + attempt stores (tasks 2.2 and the 4.2
 * half, design.md decision 6). Two dedicated chrome.storage.local keys
 * behind the `StorageDriver` seam (recorder/store.ts pattern, unit-tested
 * against `MemoryDriver` in plain Node):
 *
 * - `draftingSessions` — workflowId → DraftingSessionState. One drafting
 *   conversation per workflow lineage (the recorder's one-recording-per-
 *   lineage rule mirrored): a new `drafting-start` REPLACES it. `status`
 *   marks active / self_testing (task 4.1's replay loop) / complete (the
 *   self-test passed and the draft awaits approval) / limit_reached (the
 *   budget ran out — the last draft and failure report are KEPT, never
 *   discarded). DEVICE-ONLY conversational state; never read by the
 *   backup/export/uninstall builders (pinned in keys-exclusion.test.ts).
 * - `draftingAttempts` — workflowId → rolling-day attempt timestamps
 *   (epoch ms). The day limit (10 per workflow per 24h) must survive panel
 *   restarts AND a `drafting-cancel`, so it persists independently of the
 *   session; timestamps older than 24h are pruned on every write.
 *
 * The session budget (3 per session) rides the persisted
 * `sessionAttempts` counter; the pure combinator is the core's
 * `createAttemptBudget` (packages/drafting, design decision 6).
 */

import { DAY_MS, createAttemptBudget, type DraftingTurn, type SelfTestFailureReport, type StandingAnswers } from '@bwa/drafting'
import type { DraftingProviderId } from './keys'
import { getStorageDriver } from '../lib/storage'

/** Storage keys owned by the attempt/session stores (chrome.storage.local). */
export const ATTEMPT_STORAGE_KEYS = {
  /** workflowId → DraftingSessionState (one live conversation per lineage). */
  draftingSessions: 'draftingSessions',
  /** workflowId → rolling-day attempt timestamps (epoch ms, pruned on write). */
  draftingAttempts: 'draftingAttempts',
} as const

/** Attempts allowed per drafting session (design.md decision 6). */
export const DRAFTING_SESSION_MAX_ATTEMPTS = 3
/** Attempts allowed per workflow per rolling day (design.md decision 6). */
export const DRAFTING_DAY_MAX_ATTEMPTS = 10

/**
 * The drafting route: copy-and-paste (route D, 'manual'), the user's own
 * provider key (route B, a provider id), or the HOSTED relay (route A,
 * add-hosted-ai-drafting task 3.1 — the request goes to our backend).
 */
export type DraftingRoute = 'manual' | 'hosted' | DraftingProviderId

/** The persisted session state (drafting/attempts.ts owns the shape; service.ts drives it). */
export interface DraftingSessionState {
  workflowId: string
  /** 'manual' = route D (the user is the transport); a provider id = route B. */
  provider: DraftingRoute
  /** The conversation so far — user/assistant turns in order (route B re-sends the whole list). */
  turns: DraftingTurn[]
  /** ISO moment the session started. */
  startedAt: string
  /** Attempts consumed within THIS session (1-based; recorded before every send/process). */
  sessionAttempts: number
  /**
   * 'active' = a turn is open; 'self_testing' = a valid draft was stored and
   * the readiness self-test replay is running for it (task 4.1 — persisted
   * BEFORE the slow replay so the panel's poll shows it); 'complete' = the
   * self-test passed (or no replay seam is wired) and the draft awaits
   * approval; 'limit_reached' (the budget ran out — the last draft and
   * failure report are KEPT, never discarded).
   */
  status: 'active' | 'self_testing' | 'complete' | 'limit_reached'
  /**
   * The next user turn waiting to leave the device: route D's pending COPY
   * text (exactly what the user copies — decision 7), route B's unsent turn
   * (null while the loop is mid-flight or waiting for answers). Built from
   * the masked recording, feedback turns, or the model's questions — never
   * from the mapping store.
   */
  pendingTurn: DraftingTurn | null
  /** The model's questions (≤3) awaiting the user's answers (route B relay / route D display). */
  pendingQuestions: string[] | null
  questionsTruncated?: boolean
  /** The last VALID draft document — kept at the limit, never discarded. */
  lastDraft?: unknown
  /** The version the last valid draft was stored as (the approval hand-off). */
  lastVersion?: number
  /** The last failed self-test report (the 4.2 half: kept with the draft at the limit). */
  lastReport?: SelfTestFailureReport
  /**
   * The product's standing answers captured at `start` (design decision 4):
   * injected into EVERY draft_valid document before storage, so the model
   * cannot drop or rewrite them. Absent on sessions seeded by older tests.
   */
  standingAnswers?: StandingAnswers
  /**
   * The session's uuid (add-hosted-ai-drafting task 3.1): minted at `start`
   * and carried with EVERY hosted relay call so the backend's cost ledger
   * attributes the session's turns (`ai_usage.session_id`). Absent on
   * sessions seeded by older tests; a hosted send mints one on demand.
   */
  sessionId?: string
  /**
   * Why the session calls the relay (add-hosted-ai-drafting): 'draft' on
   * the drafting flow; 'repair' arrives through add-repair-flow's sessions.
   */
  purpose?: 'draft' | 'repair'
}

/** workflowId → session. */
export type DraftingSessionMap = Record<string, DraftingSessionState>

/** workflowId → attempt timestamps (epoch ms). */
export type DraftingAttemptMap = Record<string, number[]>

/* ------------------------------------------------------------------ */
/* Mutex (local — stores.ts's lock is private there; recorder pattern) */
/* ------------------------------------------------------------------ */

const locks = new Map<string, Promise<unknown>>()

function withStoreLock<T>(key: string, mutate: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(mutate, mutate)
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

/* ------------------------------------------------------------------ */
/* Rolling-day attempt timestamps                                      */
/* ------------------------------------------------------------------ */

async function loadAttemptMap(): Promise<DraftingAttemptMap> {
  return (await getStorageDriver().get<DraftingAttemptMap>(ATTEMPT_STORAGE_KEYS.draftingAttempts)) ?? {}
}

/** One workflow's attempt timestamps, pruned to the rolling 24h window. */
export async function loadAttemptTimestamps(workflowId: string, now: number = Date.now()): Promise<number[]> {
  const all = (await loadAttemptMap())[workflowId] ?? []
  return all.filter((timestamp) => timestamp > now - DAY_MS)
}

/**
 * Records one attempt and prunes timestamps older than 24h in the same
 * write (locked read-modify-write, so two near-simultaneous submissions can
 * never lose a timestamp between read and write).
 */
export async function recordAttempt(workflowId: string, now: number): Promise<void> {
  await withStoreLock(ATTEMPT_STORAGE_KEYS.draftingAttempts, async () => {
    const map = await loadAttemptMap()
    const kept = (map[workflowId] ?? []).filter((timestamp) => timestamp > now - DAY_MS)
    kept.push(now)
    map[workflowId] = kept
    await getStorageDriver().set(ATTEMPT_STORAGE_KEYS.draftingAttempts, map)
  })
}

/**
 * Whether ANOTHER attempt is allowed for this workflow right now: the core
 * budget's rolling-day check over the PERSISTED timestamps, combined with
 * the session's persisted counter (the budget instance is fresh, so its own
 * session half always passes — the persisted `sessionAttempts` is compared
 * directly, keeping design decision 6's two limits in one place).
 */
export async function canAttempt(workflowId: string, sessionAttempts: number, now: number = Date.now()): Promise<boolean> {
  const budget = createAttemptBudget({
    sessionMax: DRAFTING_SESSION_MAX_ATTEMPTS,
    dayMax: DRAFTING_DAY_MAX_ATTEMPTS,
    dayTimestamps: await loadAttemptTimestamps(workflowId, now),
  })
  return sessionAttempts < DRAFTING_SESSION_MAX_ATTEMPTS && budget.canAttempt(now)
}

/** Attempts left in the session (persisted counter) and the rolling day. */
export async function attemptsRemaining(
  workflowId: string,
  sessionAttempts: number,
  now: number = Date.now(),
): Promise<{ session: number; day: number }> {
  const budget = createAttemptBudget({
    sessionMax: DRAFTING_SESSION_MAX_ATTEMPTS,
    dayMax: DRAFTING_DAY_MAX_ATTEMPTS,
    dayTimestamps: await loadAttemptTimestamps(workflowId, now),
  })
  const day = budget.remaining(now).day
  return { session: Math.max(0, DRAFTING_SESSION_MAX_ATTEMPTS - sessionAttempts), day }
}

/* ------------------------------------------------------------------ */
/* The session store                                                   */
/* ------------------------------------------------------------------ */

/**
 * The persisted-session surface the service uses. Module-level functions
 * (recorder/store.ts convention) assembled into one object so callers —
 * and the background wiring — depend on the same named surface.
 */
export interface DraftingSessionStore {
  /** Creates (or REPLACES) the workflow's session — a fresh start supersedes. */
  create(state: DraftingSessionState): Promise<void>
  get(workflowId: string): Promise<DraftingSessionState | undefined>
  /** Locked read-modify-write over ONE session; `null` drops it. */
  update<R>(workflowId: string, mutate: (current: DraftingSessionState | undefined) => Promise<{ next: DraftingSessionState | null; result: R }>): Promise<R>
  /** Drops the session (the rolling-day timestamps stay — cancelling must not dodge the day cap). */
  cancel(workflowId: string): Promise<void>
  /** Every stored session (the panel's drafts overview / future sweeps). */
  list(): Promise<DraftingSessionState[]>
}

async function loadSessionMap(): Promise<DraftingSessionMap> {
  return (await getStorageDriver().get<DraftingSessionMap>(ATTEMPT_STORAGE_KEYS.draftingSessions)) ?? {}
}

export const draftingSessionStore: DraftingSessionStore = {
  async create(state: DraftingSessionState): Promise<void> {
    await withStoreLock(ATTEMPT_STORAGE_KEYS.draftingSessions, async () => {
      const map = await loadSessionMap()
      map[state.workflowId] = state
      await getStorageDriver().set(ATTEMPT_STORAGE_KEYS.draftingSessions, map)
    })
  },

  async get(workflowId: string): Promise<DraftingSessionState | undefined> {
    return (await loadSessionMap())[workflowId]
  },

  async update<R>(
    workflowId: string,
    mutate: (current: DraftingSessionState | undefined) => Promise<{ next: DraftingSessionState | null; result: R }>,
  ): Promise<R> {
    return withStoreLock(ATTEMPT_STORAGE_KEYS.draftingSessions, async () => {
      const map = await loadSessionMap()
      const outcome = await mutate(map[workflowId])
      if (outcome.next === null) delete map[workflowId]
      else map[workflowId] = outcome.next
      await getStorageDriver().set(ATTEMPT_STORAGE_KEYS.draftingSessions, map)
      return outcome.result
    })
  },

  async cancel(workflowId: string): Promise<void> {
    await withStoreLock(ATTEMPT_STORAGE_KEYS.draftingSessions, async () => {
      const map = await loadSessionMap()
      if (!(workflowId in map)) return
      delete map[workflowId]
      await getStorageDriver().set(ATTEMPT_STORAGE_KEYS.draftingSessions, map)
    })
  },

  async list(): Promise<DraftingSessionState[]> {
    return Object.values(await loadSessionMap())
  },
}
