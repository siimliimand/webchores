/**
 * The storage driver seam (task 4.2, design.md decision 4).
 *
 * Store logic in `stores.ts` depends ONLY on the injected `StorageDriver`
 * interface — never on `chrome.*` directly. Two drivers:
 *
 * - `chromeStorageDriver` — chrome.storage.local, thin. Touches `chrome`
 *   lazily inside its methods so importing this module in Node is safe.
 * - `MemoryDriver` — in-memory, used EXCLUSIVELY by unit tests. It serialises
 *   every value through JSON on write and read, emulating chrome.storage's
 *   serialisation: numeric record keys (e.g. `versions[3]`) come back as
 *   strings, and anything not JSON-serialisable fails the store loudly in
 *   tests instead of silently in the service worker.
 *
 * Choice vs `storage.defineItem` (WXT storage module): WXT's `defineItem`
 * talks to `browser.storage` through its own driver layer and cannot plug
 * into an injected seam without reimplementing it, and its runtime needs a
 * browser context. Hand-rolled typed wrappers over `StorageDriver` keep the
 * store logic runtime-free and testable in pure Node, so that is what ships.
 */

/** The only storage API store logic is allowed to see. */
export interface StorageDriver {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  /**
   * Write SEVERAL keys in ONE storage call (add-watch-workflows design
   * decision 2): the seen-items commit rides the run's terminal record in
   * the same update, so a crash cannot land one without the other.
   * chrome.storage.local.set applies a multi-key write as a single update.
   */
  setMany(items: Record<string, unknown>): Promise<void>
  remove(key: string): Promise<void>
}

/** Narrow local shim of the chrome.storage.local slice the driver uses. */
interface BrowserStorageArea {
  get(keys: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove(keys: string): Promise<void>
}

/**
 * Ambient `chrome` global, typed locally — lib/ must not pull in WXT's
 * generated types or @types/chrome so unit tests stay runtime-free. The only
 * `any`-adjacent escape in the extension lives in this one cast below.
 */
declare const chrome: { storage: { local: BrowserStorageArea } }

export const chromeStorageDriver: StorageDriver = {
  async get<T>(key: string): Promise<T | undefined> {
    const result = await chrome.storage.local.get(key)
    return result[key] as T | undefined
  },
  async set(key: string, value: unknown): Promise<void> {
    await chrome.storage.local.set({ [key]: value })
  },
  async setMany(items: Record<string, unknown>): Promise<void> {
    await chrome.storage.local.set(items)
  },
  async remove(key: string): Promise<void> {
    await chrome.storage.local.remove(key)
  },
}

/** In-memory driver for unit tests. JSON round-trips every value (see above). */
export class MemoryDriver implements StorageDriver {
  readonly #map = new Map<string, unknown>()
  /** Every setMany call's keys, in order (the atomic-write assertion, watch commit tests). */
  readonly setManyCalls: string[][] = []

  async get<T>(key: string): Promise<T | undefined> {
    const raw = this.#map.get(key)
    return raw === undefined ? undefined : (JSON.parse(JSON.stringify(raw)) as T)
  }

  async set(key: string, value: unknown): Promise<void> {
    // Throws (and therefore fails the test) on non-JSON-serialisable values.
    this.#map.set(key, JSON.parse(JSON.stringify(value)) as unknown)
  }

  async setMany(items: Record<string, unknown>): Promise<void> {
    // One call, several keys — the shape the multi-key atomic commit uses.
    this.setManyCalls.push(Object.keys(items))
    for (const [key, value] of Object.entries(items)) await this.set(key, value)
  }

  async remove(key: string): Promise<void> {
    this.#map.delete(key)
  }

  /** Test helper: raw contents (without JSON round-trip). */
  dump(): Record<string, unknown> {
    return Object.fromEntries(this.#map)
  }
}

/*
 * Driver seam. The extension is a single-writer system: every mutation runs
 * in the MV3 service worker (the side panel only sends messages, the content
 * scripts only reply), so one module-level driver is safe. Tests swap it for
 * a MemoryDriver in beforeEach; the background never needs to.
 */
let activeDriver: StorageDriver = chromeStorageDriver

export function setStorageDriver(driver: StorageDriver): void {
  activeDriver = driver
}

export function getStorageDriver(): StorageDriver {
  return activeDriver
}
