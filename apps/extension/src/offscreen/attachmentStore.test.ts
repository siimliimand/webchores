/**
 * The offscreen attachment store's unit tests (add-email-file-attachments
 * task 3.5): the store/get/delete round-trip over a minimal in-memory
 * IndexedDB fake (no fake-indexeddb dependency — the store's idb use is
 * three operations), plus the message listener's three request/reply
 * shapes following the offscreen protocol.
 */

import { describe, expect, test } from 'vitest'
import {
  ATTACHMENT_DB_NAME,
  ATTACHMENT_STORE_NAME,
  attachmentKey,
  deleteAttachment,
  getAttachment,
  startAttachmentStore,
  storeAttachment,
  type StoredAttachment,
} from './attachmentStore'

/* ------------------------------------------------------------------ */
/* A minimal in-memory IndexedDB fake                                   */
/* ------------------------------------------------------------------ */

/** A request that resolves on a macrotask boundary, like the real idb. */
class FakeRequest<T> {
  result: T
  error: unknown = null
  onsuccess: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(result: T) {
    this.result = result
    queueMicrotask(() => this.onsuccess?.())
  }
}

class FakeObjectStore {
  readonly rows = new Map<string, StoredAttachment>()

  get(key: string): FakeRequest<StoredAttachment | undefined> {
    return new FakeRequest(this.rows.get(key))
  }

  put(value: StoredAttachment, key: string): FakeRequest<IDBValidKey> {
    this.rows.set(key, value)
    return new FakeRequest(key)
  }

  delete(key: string): FakeRequest<undefined> {
    this.rows.delete(key)
    return new FakeRequest(undefined)
  }
}

class FakeDb {
  readonly store = new FakeObjectStore()
  readonly objectStoreNames = { contains: (name: string): boolean => name === ATTACHMENT_STORE_NAME }
  transaction(name: string, mode: IDBTransactionMode): { objectStore(name2: string): FakeObjectStore } {
    void name // the fake holds a single store; the real db would branch on these
    void mode
    return { objectStore: () => this.store }
  }
  close(): void {}
}

class FakeIdbFactory {
  readonly db = new FakeDb()
  open(name: string, version: number): FakeRequest<IDBDatabase> {
    void name // one database in the fake; the pinned names are asserted below
    void version
    // The fake hands out its db directly; the upgrade handler is a no-op for it.
    return new FakeRequest(this.db as unknown as IDBDatabase)
  }
}

/** The runtime fake the listener tests record replies through. */
class FakeRuntime {
  readonly replies: unknown[] = []
  handler: ((raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void) | null = null
  readonly listener = (message: unknown): void => {
    // Mirrors how the real onMessage passes sendResponse.
    this.handler?.(message, undefined, (reply?: unknown) => {
      this.replies.push(reply)
    })
  }

  readonly onMessage = {
    addListener: (listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void): void => {
      this.handler = listener
    },
  }
}

/** A fixed record for the round-trips. */
function makeRecord(overrides: Partial<StoredAttachment> = {}): StoredAttachment {
  return { filename: 'statement.pdf', mime: 'application/pdf', base64: 'JVBERi0=', createdAt: '2026-12-09T08:00:00.000Z', ...overrides }
}

/* ------------------------------------------------------------------ */
/* Round-trip                                                           */
/* ------------------------------------------------------------------ */

describe('attachment store round-trip (add-email-file-attachments task 3.5)', () => {
  test('store → get returns the record; delete makes it absent (keyed runId:stepId)', async () => {
    const idb = new FakeIdbFactory()
    const deps = { idbFactory: idb as unknown as IDBFactory }
    await storeAttachment(makeRecord(), 'run-1', 's2', deps)

    expect(idb.db.store.rows.has(attachmentKey('run-1', 's2'))).toBe(true)
    expect(await getAttachment('run-1', 's2', deps)).toEqual(makeRecord())

    await deleteAttachment('run-1', 's2', deps)
    expect(await getAttachment('run-1', 's2', deps)).toBeNull()
  })

  test('keys are per (run, step): another run or step reads null', async () => {
    const idb = new FakeIdbFactory()
    const deps = { idbFactory: idb as unknown as IDBFactory }
    await storeAttachment(makeRecord(), 'run-1', 's2', deps)

    expect(await getAttachment('run-1', 's9', deps)).toBeNull()
    expect(await getAttachment('run-2', 's2', deps)).toBeNull()
  })

  test('a re-store of the same key overwrites (the freshest capture wins)', async () => {
    const idb = new FakeIdbFactory()
    const deps = { idbFactory: idb as unknown as IDBFactory }
    await storeAttachment(makeRecord({ base64: 'first' }), 'run-1', 's2', deps)
    await storeAttachment(makeRecord({ base64: 'second' }), 'run-1', 's2', deps)

    expect(await getAttachment('run-1', 's2', deps)).toEqual(makeRecord({ base64: 'second' }))
  })

  test('delete of a missing key is idempotent', async () => {
    const idb = new FakeIdbFactory()
    const deps = { idbFactory: idb as unknown as IDBFactory }
    await expect(deleteAttachment('ghost', 's1', deps)).resolves.toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* The message listener                                                 */
/* ------------------------------------------------------------------ */

describe('startAttachmentStore replies (add-email-file-attachments task 3.5)', () => {
  test('store-attachment stores and answers ok', async () => {
    const idb = new FakeIdbFactory()
    const runtime = new FakeRuntime()
    startAttachmentStore(runtime, { idbFactory: idb as unknown as IDBFactory })

    const done = new Promise<void>((resolve) => {
      const original = runtime.handler
      runtime.handler = (raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => {
        ;(original as (raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void)(raw, sender, (reply?: unknown) => {
          sendResponse(reply)
          resolve()
        })
      }
    })
    runtime.listener({ type: 'store-attachment', runId: 'run-9', stepId: 's3', filename: 'a.csv', mime: 'text/csv', base64: 'Y3N2' })
    await done

    expect(await getAttachment('run-9', 's3', { idbFactory: idb as unknown as IDBFactory })).toMatchObject({ filename: 'a.csv', mime: 'text/csv', base64: 'Y3N2' })
    expect(runtime.replies[0]).toMatchObject({ type: 'store-attachment-result', runId: 'run-9', stepId: 's3', ok: true })
  })

  test('get-attachment answers found with the record, or found:false when absent', async () => {
    const idb = new FakeIdbFactory()
    const runtime = new FakeRuntime()
    startAttachmentStore(runtime, { idbFactory: idb as unknown as IDBFactory, now: () => new Date('2026-12-09T08:00:00.000Z') })
    await storeAttachment(makeRecord(), 'run-1', 's2', { idbFactory: idb as unknown as IDBFactory })

    const ask = (message: unknown): Promise<unknown> =>
      new Promise((resolve) => {
        const original = runtime.handler
        runtime.handler = (raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => {
          ;(original as (raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void)(raw, sender, (reply?: unknown) => {
            sendResponse(reply)
            resolve(reply)
          })
        }
        runtime.listener(message)
      })

    const found = await ask({ type: 'get-attachment', runId: 'run-1', stepId: 's2' })
    expect(found).toMatchObject({ type: 'get-attachment-result', found: true, filename: 'statement.pdf', mime: 'application/pdf', base64: 'JVBERi0=' })

    const missing = await ask({ type: 'get-attachment', runId: 'run-1', stepId: 'ghost' })
    expect(missing).toMatchObject({ type: 'get-attachment-result', found: false })
  })

  test('delete-attachment removes the record and answers ok; non-attachment messages are ignored', async () => {
    const idb = new FakeIdbFactory()
    const runtime = new FakeRuntime()
    startAttachmentStore(runtime, { idbFactory: idb as unknown as IDBFactory })
    await storeAttachment(makeRecord(), 'run-1', 's2', { idbFactory: idb as unknown as IDBFactory })

    const reply = await new Promise<unknown>((resolve) => {
      const original = runtime.handler
      runtime.handler = (raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => {
        ;(original as (raw: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void)(raw, sender, (r?: unknown) => {
          sendResponse(r)
          resolve(r)
        })
      }
      runtime.listener({ type: 'delete-attachment', runId: 'run-1', stepId: 's2' })
    })
    expect(reply).toMatchObject({ type: 'delete-attachment-result', ok: true })
    expect(await getAttachment('run-1', 's2', { idbFactory: idb as unknown as IDBFactory })).toBeNull()

    // The saver's/masker's messages are not ours — no reply, no touch.
    runtime.replies.length = 0
    runtime.listener({ type: 'create-blob-url', id: 'x', bytes: '', mime: 'text/plain' })
    expect(runtime.replies).toEqual([])
  })

  test('the db name + store name are the pinned ones', () => {
    expect(ATTACHMENT_DB_NAME).toBe('bwa-offscreen')
    expect(ATTACHMENT_STORE_NAME).toBe('attachments')
  })
})
