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

  namespace alarms {
    /** Only the fields the e2e specs read (chrome.alarms.Alarm). */
    interface Alarm {
      name: string
      scheduledTime: number
    }
    function getAll(): Promise<Alarm[]>
  }

  namespace action {
    /**
     * WXT aliases the global `chrome` to a webextension-polyfill-style shim
     * in built bundles: the promise resolves to the UNWRAPPED value (the
     * raw string), not the `{text}` / `{title}` results object of the native
     * API. Callers accept both shapes.
     */
    function getBadgeText(details: { tabId?: number }): Promise<string | { text: string }>
    function getTitle(details: { tabId?: number }): Promise<string | { title: string }>
  }

  namespace sidePanel {
    function getPanelBehavior(): Promise<{ openPanelOnActionClick?: boolean }>
  }

  namespace tabs {
    function query(query: { url?: string }): Promise<Array<{ id?: number; url?: string }>>
  }

  namespace scripting {
    function executeScript(injection: { target: { tabId: number }; files: string[]; world?: 'MAIN' | 'ISOLATED' }): Promise<unknown>
  }

  namespace downloads {
    /** Only the fields the download specs read (chrome.downloads.DownloadItem). */
    interface DownloadItem {
      id: number
      filename?: string
      mimeType?: string
      state?: string
      totalBytes?: number
      error?: string
    }
    function search(query: Record<string, unknown>): Promise<DownloadItem[]>
  }
}
