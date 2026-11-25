/**
 * Minimal ambient typings for the tiny slice of the MV3 `chrome.*` API the
 * e2e tests touch from inside the extension contexts. A full `@types/chrome`
 * dependency is not worth it for these few calls.
 */

declare namespace chrome {
  namespace storage {
    interface StorageArea {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>
      set(items: Record<string, unknown>): Promise<void>
    }
    const local: StorageArea
  }

  namespace runtime {
    const id: string
    function sendMessage(message: unknown): Promise<unknown>
  }
}
