/**
 * The offscreen attachment store (add-email-file-attachments tasks 3.1/3.2,
 * design decision 2: "bytes are kept on the device until delivered").
 *
 * The download hooks keep an attach-source step's captured bytes here — an
 * IndexedDB object store owned by the offscreen document (the service worker
 * has no DOM and no IndexedDB) — until the backend CONFIRMS the upload, at
 * which point the flush loop deletes the copy. Keys are
 * `${runId}:${stepId}` (the run's CLIENT id); one attachment per run+step,
 * duplicates overwrite (the backend dedupes per run+step anyway; the outbox
 * entry is the upload's once-token, this store is just its bytes).
 *
 * Structure (pinned by the change brief): db `bwa-offscreen`, object store
 * `attachments`, value `{ filename, mime, base64, createdAt }`.
 *
 * Hand-rolled idb wrapper — no new dependencies — following saver.ts's
 * shape: a `start…Store(runtime)` message listener for the page plus pure
 * functions over an INJECTABLE `IDBFactory`, so plain-Node tests can run the
 * round-trip against a minimal in-memory fake.
 */

/** One stored attachment: exactly what the upload needs, nothing more. */
export interface StoredAttachment {
  filename: string
  mime: string
  base64: string
  createdAt: string
}

/** The object store's record key: one attachment per (run, step). */
export function attachmentKey(runId: string, stepId: string): string {
  return `${runId}:${stepId}`
}

export const ATTACHMENT_DB_NAME = 'bwa-offscreen'
export const ATTACHMENT_STORE_NAME = 'attachments'

/** The `chrome.runtime` slice the store listens on (injected for tests). */
export interface AttachmentRuntime {
  onMessage: {
    addListener(
      listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void,
    ): void
  }
}

export interface AttachmentStoreDeps {
  /** Default: `globalThis.indexedDB` (the offscreen page). Tests inject a fake. */
  idbFactory?: IDBFactory
  /** Default: `Date` (the page's clock). Injected for deterministic records. */
  now?: () => Date
}

function factoryOf(deps: AttachmentStoreDeps | undefined): IDBFactory {
  const factory = deps?.idbFactory ?? globalThis.indexedDB
  if (factory === undefined) throw new Error('IndexedDB is unavailable in this context')
  return factory
}

/** Opens (and migrates) the attachments database. */
function openAttachmentsDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(ATTACHMENT_DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(ATTACHMENT_STORE_NAME)) db.createObjectStore(ATTACHMENT_STORE_NAME)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('opening the attachment store failed'))
  })
}

/** One request → promise (the tiny idb glue every wrapper needs). */
function awaitRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('the attachment store request failed'))
  })
}

async function withStore<T>(deps: AttachmentStoreDeps | undefined, mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openAttachmentsDb(factoryOf(deps))
  try {
    const transaction = db.transaction(ATTACHMENT_STORE_NAME, mode)
    return await awaitRequest(body(transaction.objectStore(ATTACHMENT_STORE_NAME)))
  } finally {
    db.close()
  }
}

/** Keeps (or overwrites) one run+step's attachment. */
export async function storeAttachment(record: StoredAttachment, runId: string, stepId: string, deps?: AttachmentStoreDeps): Promise<void> {
  await withStore(deps, 'readwrite', (store) => store.put(record, attachmentKey(runId, stepId)))
}

/** Reads one run+step's attachment, or null when absent. */
export async function getAttachment(runId: string, stepId: string, deps?: AttachmentStoreDeps): Promise<StoredAttachment | null> {
  const found = await withStore<StoredAttachment | undefined>(deps, 'readonly', (store) => store.get(attachmentKey(runId, stepId)) as IDBRequest<StoredAttachment | undefined>)
  return found ?? null
}

/** Drops one run+step's attachment (idempotent — a missing key is fine). */
export async function deleteAttachment(runId: string, stepId: string, deps?: AttachmentStoreDeps): Promise<void> {
  await withStore(deps, 'readwrite', (store) => store.delete(attachmentKey(runId, stepId)))
}

/**
 * Answers the background's `BackgroundToOffscreen` attachment requests —
 * the same async-listener pattern as the screenshot masker (`return true`
 * keeps the message channel open for the async reply).
 */
export function startAttachmentStore(runtime: AttachmentRuntime, deps?: AttachmentStoreDeps): () => void {
  const now = deps?.now ?? (() => new Date())
  const listener = (raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    if (!isAttachmentRequest(raw)) return false
    if (raw.type === 'store-attachment') {
      void storeAttachment({ filename: raw.filename, mime: raw.mime, base64: raw.base64, createdAt: now().toISOString() }, raw.runId, raw.stepId, deps).then(
        () => sendResponse({ type: 'store-attachment-result', runId: raw.runId, stepId: raw.stepId, ok: true }),
        (error: unknown) => {
          sendResponse({
            type: 'store-attachment-result',
            runId: raw.runId,
            stepId: raw.stepId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
        },
      )
      return true
    }
    if (raw.type === 'get-attachment') {
      void getAttachment(raw.runId, raw.stepId, deps).then(
        (record) =>
          sendResponse({
            type: 'get-attachment-result',
            runId: raw.runId,
            stepId: raw.stepId,
            found: record !== null,
            ...(record !== null ? { filename: record.filename, mime: record.mime, base64: record.base64 } : {}),
          }),
        (error: unknown) => {
          sendResponse({
            type: 'get-attachment-result',
            runId: raw.runId,
            stepId: raw.stepId,
            found: false,
            error: error instanceof Error ? error.message : String(error),
          })
        },
      )
      return true
    }
    // delete-attachment (explicit narrow — the union also carries the saver's
    // and masker's requests, which are not ours).
    void deleteAttachment(raw.runId, raw.stepId, deps).then(
      () => sendResponse({ type: 'delete-attachment-result', runId: raw.runId, stepId: raw.stepId, ok: true }),
      (error: unknown) => {
        sendResponse({
          type: 'delete-attachment-result',
          runId: raw.runId,
          stepId: raw.stepId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
    return true
  }
  runtime.onMessage.addListener(listener)
  return () => {
    const removable = runtime.onMessage as { removeListener?: (listener: unknown) => void }
    removable.removeListener?.(listener)
  }
}

/** Narrow guard for exactly the three attachment requests. */
function isAttachmentRequest(raw: unknown): raw is Extract<import('../lib/protocol').BackgroundToOffscreen, { type: 'store-attachment' | 'get-attachment' | 'delete-attachment' }> {
  if (typeof raw !== 'object' || raw === null) return false
  const type = (raw as { type?: unknown }).type
  return type === 'store-attachment' || type === 'get-attachment' || type === 'delete-attachment'
}
