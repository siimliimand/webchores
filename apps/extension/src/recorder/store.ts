/**
 * The recorder's on-device stores (tasks 2.1, 2.2, 2.7, 2.10 of add-recorder;
 * design decisions 6 and 12).
 *
 * Three keys in chrome.storage.local, all behind the injected `StorageDriver`
 * seam (lib/storage.ts) — never `chrome.*` directly, unit-tested in plain
 * Node against `MemoryDriver`, same pattern as lib/stores.ts:
 *
 * - `recordings` — workflowId → RecordingDocument (design decision 12: ONE
 *   recording per workflow lineage; a re-record REPLACES it, so the store
 *   upserts by `doc.workflowId` and `doc.id === doc.workflowId` always).
 * - `recorderMappings` — workflowId → (placeholder name → captured value).
 *   DEVICE-ONLY (design decision 6): no export, sync or backup path may ever
 *   read this key — the account backup builds its payload from the WORKFLOWS
 *   store (host/backup-sync.ts) and can never see it. The store-level test
 *   pins that a mapping write leaves every other key untouched.
 * - `recorderSession` — the live session (recorder/session.ts), persisted
 *   write-through per step so a service-worker death loses at most the step
 *   currently being assembled (crash-tolerant capture).
 *
 * QUOTA GUARD (design decision 12): before a recording is persisted its JSON
 * size is checked against ~4 MB; larger recordings are REFUSED with
 * `recording-too-large` and a clear message instead of dying inside
 * chrome.storage. Recordings stay small (accessibility context is trimmed
 * per element, task 2.4); the guard is the honest backstop.
 *
 * ATOMICITY: same assumption as lib/stores.ts — the MV3 service worker is
 * the single writer. The per-key promise-chain mutex below serialises
 * read-modify-write pairs; it is a LOCAL reimplementation (stores.ts's
 * `withStoreLock` is private there and must stay so).
 */

import type { InputType, RecordingDocument, RecordingStep } from '@bwa/workflow-schema'
import { getStorageDriver } from '../lib/storage'

/** Storage keys owned by the recorder (chrome.storage.local). */
export const RECORDER_STORAGE_KEYS = {
  /** workflowId → RecordingDocument. One recording per workflow lineage (design 12). */
  recordings: 'recordings',
  /** workflowId → (placeholder name → captured value). DEVICE-ONLY (design 6). */
  recorderMappings: 'recorderMappings',
  /** The live recording session (recorder/session.ts); null when idle. */
  recorderSession: 'recorderSession',
} as const

/** One captured value behind a `{{name}}` placeholder (design decision 6). */
export interface MappingEntry {
  /** The captured (real) value — what the user actually typed. */
  value: string
  /** The masked value's type, from the capture-time classification (task 2.7). */
  type: InputType
}

/** workflowId → (placeholder name → entry). */
export type RecorderMappingStore = Record<string, Record<string, MappingEntry>>

/**
 * The live recording session, persisted write-through (session.ts owns the
 * state machine; this is the persisted shape). `suspendedAt` is set when a
 * sign-in suspension happened and is KEPT after resume — it doubles as the
 * "capture ever suspended" marker the saved recording's `signInSuspended`
 * derives from.
 */
export interface RecorderSessionState {
  /** The workflow lineage; the recording's id equals it (one per lineage). */
  workflowId: string
  name: string
  /** The granted hostname capture runs on (no scheme, no path). */
  origin: string
  /** ISO moment the session started. */
  startedAt: string
  status: 'recording' | 'suspended-sign-in'
  /** The site tab capture is attached to. */
  tabId: number
  /** ISO moment capture was suspended for a sign-in; kept after resume. */
  suspendedAt?: string
  /** First resumed page (task 2.10) — the draft's post-sign-in check. */
  postSignInUrl?: string
  postSignInTitle?: string
  /** Recorded steps so far, written through per step. */
  steps: RecordingStep[]
  /** Placeholder names minted so far (keeps the namer collision-free). */
  placeholders: string[]
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export type RecorderStoreErrorCode = 'recording-too-large'

/** Recorder store invariant violations; `code` is the machine-readable reason. */
export class RecorderStoreError extends Error {
  readonly code: RecorderStoreErrorCode

  constructor(code: RecorderStoreErrorCode, message: string) {
    super(message)
    this.name = 'RecorderStoreError'
    this.code = code
  }
}

/**
 * The recording size budget (~4 MB of JSON, design decision 12). JSON string
 * length (UTF-16 code units) approximates chrome.storage's UTF-8 byte cost —
 * deliberately conservative in the direction of refusing a little early.
 */
export const MAX_RECORDING_JSON_CHARS = 4 * 1024 * 1024

/* ------------------------------------------------------------------ */
/* Mutex (local to this module — stores.ts's lock is private there)    */
/* ------------------------------------------------------------------ */

const locks = new Map<string, Promise<unknown>>()

/**
 * Serialise mutations of one storage key: each closure runs only after the
 * previous one settled (resolved OR rejected). The stored tail swallows
 * rejections so the chain never stalls or raises unhandled rejections.
 */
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
/* Recordings                                                          */
/* ------------------------------------------------------------------ */

/** workflowId → RecordingDocument. */
export type RecordingStore = Record<string, RecordingDocument>

export async function loadRecordings(): Promise<RecordingStore> {
  return (await getStorageDriver().get<RecordingStore>(RECORDER_STORAGE_KEYS.recordings)) ?? {}
}

export async function loadRecording(workflowId: string): Promise<RecordingDocument | undefined> {
  return (await loadRecordings())[workflowId]
}

/**
 * Internal persist path: the quota guard runs here so BOTH the direct save
 * and the locked read-modify-write helper refuse oversized recordings.
 */
async function persistRecording(store: RecordingStore, doc: RecordingDocument): Promise<void> {
  const size = JSON.stringify(doc).length
  if (size > MAX_RECORDING_JSON_CHARS) {
    const mb = (size / (1024 * 1024)).toFixed(1)
    throw new RecorderStoreError(
      'recording-too-large',
      `Recording "${doc.name}" is ~${mb} MB of JSON, above the ~4 MB storage budget. ` +
        'Re-record a shorter flow — page context is trimmed per element, so only very long recordings hit this.',
    )
  }
  store[doc.workflowId] = doc
  await getStorageDriver().set(RECORDER_STORAGE_KEYS.recordings, store)
}

/** Upsert one recording, keyed by `doc.workflowId` (re-record replaces, design 12). */
export async function saveRecording(doc: RecordingDocument): Promise<void> {
  await withStoreLock(RECORDER_STORAGE_KEYS.recordings, async () => {
    const store = await loadRecordings()
    await persistRecording(store, doc)
  })
}

export async function deleteRecording(workflowId: string): Promise<void> {
  await withStoreLock(RECORDER_STORAGE_KEYS.recordings, async () => {
    const store = await loadRecordings()
    if (!(workflowId in store)) return
    delete store[workflowId]
    await getStorageDriver().set(RECORDER_STORAGE_KEYS.recordings, store)
  })
}

/**
 * Locked read-modify-write over ONE recording: the mutator receives the
 * current document (undefined = absent) and returns its outcome plus the
 * next document to persist — `undefined` leaves the store untouched (the
 * refusal/no-change case; the write is skipped), `null` REMOVES the entry
 * (the deliberate delete), a document upserts. The whole pair runs inside
 * the recordings-key lock, so two panel requests can never interleave
 * between read and write.
 */
export async function mutateRecording<R>(
  workflowId: string,
  mutate: (recording: RecordingDocument | undefined) => Promise<{ next: RecordingDocument | undefined | null; result: R }>,
): Promise<R> {
  return withStoreLock(RECORDER_STORAGE_KEYS.recordings, async () => {
    const store = await loadRecordings()
    const outcome = await mutate(store[workflowId])
    if (outcome.next === null) {
      if (workflowId in store) delete store[workflowId]
      await getStorageDriver().set(RECORDER_STORAGE_KEYS.recordings, store)
    } else if (outcome.next !== undefined) {
      await persistRecording(store, outcome.next)
    }
    return outcome.result
  })
}

/* ------------------------------------------------------------------ */
/* Placeholder→value mappings (DEVICE-ONLY, design decision 6)         */
/* ------------------------------------------------------------------ */

export async function loadRecorderMappings(): Promise<RecorderMappingStore> {
  return (await getStorageDriver().get<RecorderMappingStore>(RECORDER_STORAGE_KEYS.recorderMappings)) ?? {}
}

/** The mapping record for ONE workflow (name → entry; absent names read undefined). */
export async function loadMappingEntries(workflowId: string): Promise<Record<string, MappingEntry | undefined>> {
  return (await loadRecorderMappings())[workflowId] ?? {}
}

/** Upsert one placeholder→value entry (locked; the whole record is rewritten). */
export async function saveMappingEntry(workflowId: string, name: string, entry: MappingEntry): Promise<void> {
  await withStoreLock(RECORDER_STORAGE_KEYS.recorderMappings, async () => {
    const store = await loadRecorderMappings()
    const record = store[workflowId] ?? {}
    record[name] = entry
    store[workflowId] = record
    await getStorageDriver().set(RECORDER_STORAGE_KEYS.recorderMappings, store)
  })
}

/** Remove a workflow's whole mapping record (cancel / delete-with-workflow). */
export async function deleteMapping(workflowId: string): Promise<void> {
  await withStoreLock(RECORDER_STORAGE_KEYS.recorderMappings, async () => {
    const store = await loadRecorderMappings()
    if (!(workflowId in store)) return
    delete store[workflowId]
    await getStorageDriver().set(RECORDER_STORAGE_KEYS.recorderMappings, store)
  })
}

/* ------------------------------------------------------------------ */
/* Live session                                                        */
/* ------------------------------------------------------------------ */

export async function loadRecorderSession(): Promise<RecorderSessionState | null> {
  return (await getStorageDriver().get<RecorderSessionState | null>(RECORDER_STORAGE_KEYS.recorderSession)) ?? null
}

export async function saveRecorderSession(session: RecorderSessionState): Promise<void> {
  await withStoreLock(RECORDER_STORAGE_KEYS.recorderSession, () =>
    getStorageDriver().set(RECORDER_STORAGE_KEYS.recorderSession, session),
  )
}

export async function clearRecorderSession(): Promise<void> {
  await withStoreLock(RECORDER_STORAGE_KEYS.recorderSession, () =>
    getStorageDriver().remove(RECORDER_STORAGE_KEYS.recorderSession),
  )
}

/**
 * Locked read-modify-write over the live session: the mutator receives the
 * current state (null = idle) and returns the next one (`null` clears) plus
 * its result. Frame messages (captures, suspend/resume) and panel requests
 * all funnel through here, so two near-simultaneous messages can never lose
 * an update between the read and the write-through.
 */
export async function mutateRecorderSession<R>(
  mutate: (current: RecorderSessionState | null) => Promise<{ next: RecorderSessionState | null; result: R }>,
): Promise<R> {
  return withStoreLock(RECORDER_STORAGE_KEYS.recorderSession, async () => {
    const current = await loadRecorderSession()
    const outcome = await mutate(current)
    if (outcome.next === null) await getStorageDriver().remove(RECORDER_STORAGE_KEYS.recorderSession)
    else await getStorageDriver().set(RECORDER_STORAGE_KEYS.recorderSession, outcome.next)
    return outcome.result
  })
}
