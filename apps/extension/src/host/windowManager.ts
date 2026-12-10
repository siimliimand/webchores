/**
 * The automation window manager (task 4.5).
 *
 * ONE unfocused normal-profile window holds every tab the runner opens; the
 * window id is persisted so a restarted service worker can rediscover it
 * (chrome gives no handle back). Tabs are created inside that window and
 * registered per run, so:
 *
 * - liveness checks (`tabAlive`) and interruption handling
 *   (`removeTab` → host interrupts the active run) only ever touch tabs the
 *   runner itself opened;
 * - a waiting run keeps its tab: the registry entry stays until the run
 *   terminates (`forgetRun`);
 * - `raiseWindow` (bring-forward, design.md decision 10) exists for the
 *   recorded window-state fallback and the sign-in bring-forward — exposed,
 *   never called from the run flow.
 *
 * Liveness deliberately uses only `tabs.get`/`windows.get` errors: reading
 * tab URLs or titles needs the `tabs` permission, which this build does not
 * request. Page URLs reach the host through the adapter's content-script
 * messages instead.
 */

import { getStorageDriver } from '../lib/storage'

const WINDOW_KEY = 'automationWindow'
const TABS_KEY = 'automationTabs'

/** Persisted singleton-window bookkeeping. */
export interface PersistedWindow {
  windowId: number
}

/** One tab the runner opened for a run, persisted for restart recovery. */
export interface RegisteredTab {
  runId: string
  tabId: number
}

export interface AutomationWindowManager {
  /** Create the singleton window (or rediscover the persisted one); returns its id. */
  ensureAutomationWindow(): Promise<number>
  /** Open a tab in the automation window and register it for the run; returns the tab id. */
  openTab(url: string, runId: string): Promise<number>
  /** True when the run's registered tab still exists AND its window does. */
  tabAlive(runId: string): Promise<boolean>
  /** Drop every registry entry for a terminal run. */
  forgetRun(runId: string): Promise<void>
  /** A tab closed: drop it from the registry and return its run (or null). */
  removeTab(tabId: number): Promise<string | null>
  /** Focus + restore the automation window; false when it does not exist. */
  raiseWindow(): Promise<boolean>
  /** The run ids whose registered tab is this one (sign-in observation, task 6.4). */
  runIdsForTab(tabId: number): Promise<string[]>
  /**
   * The registered tab's id for a run, or null when unregistered/dead
   * (add-repair-flow task 3.3: the hand-over capture arms + focuses THE
   * run's tab — the reverse of `runIdsForTab`).
   */
  tabIdForRun(runId: string): Promise<number | null>
  /**
   * Close a run's registered tab and forget the entry (task 6.4: a waiting
   * run whose late window expired). Needs `deps.tabs.remove`; without it the
   * entry is forgotten but the tab stays open (the host reports that).
   */
  closeRunTab(runId: string): Promise<boolean>
}

export interface WindowManagerDeps {
  windows: import('./types').WindowsDep
  tabs: import('./types').TabsDep
}

/* ------------------------------------------------------------------ */
/* Registry persistence (tiny per-key mutex, same pattern as stores)   */
/* ------------------------------------------------------------------ */

const locks = new Map<string, Promise<unknown>>()

function withRegistryLock<T>(mutate: () => Promise<T>): Promise<T> {
  const previous = locks.get(TABS_KEY) ?? Promise.resolve()
  const next = previous.then(mutate, mutate)
  locks.set(
    TABS_KEY,
    next.catch(() => undefined),
  )
  return next
}

async function loadRegistry(): Promise<RegisteredTab[]> {
  return (await getStorageDriver().get<RegisteredTab[]>(TABS_KEY)) ?? []
}

async function saveRegistry(registry: RegisteredTab[]): Promise<void> {
  await getStorageDriver().set(TABS_KEY, registry)
}

/* ------------------------------------------------------------------ */
/* Manager                                                             */
/* ------------------------------------------------------------------ */

export function createWindowManager(deps: WindowManagerDeps): AutomationWindowManager {
  let discovered = false
  let cachedWindowId: number | undefined

  async function persistedWindowId(): Promise<number | undefined> {
    const stored = await getStorageDriver().get<PersistedWindow>(WINDOW_KEY)
    return stored?.windowId
  }

  async function ensureAutomationWindow(): Promise<number> {
    if (!discovered) {
      cachedWindowId = await persistedWindowId()
      discovered = true
    }
    if (cachedWindowId !== undefined) {
      // Rediscover: the persisted id is only useful while the window exists.
      try {
        await deps.windows.get(cachedWindowId)
        return cachedWindowId
      } catch {
        cachedWindowId = undefined
      }
    }
    const created = await deps.windows.create({ focused: false, type: 'normal', url: 'about:blank' })
    cachedWindowId = created.id
    await getStorageDriver().set(WINDOW_KEY, { windowId: created.id } satisfies PersistedWindow)
    return created.id
  }

  async function openTab(url: string, runId: string): Promise<number> {
    const windowId = await ensureAutomationWindow()
    const created = await deps.tabs.create({ windowId, url, active: false })
    await withRegistryLock(async () => {
      const registry = await loadRegistry()
      registry.push({ runId, tabId: created.id })
      await saveRegistry(registry)
    })
    return created.id
  }

  async function tabAlive(runId: string): Promise<boolean> {
    const registry = await loadRegistry()
    const entry = registry.find((candidate) => candidate.runId === runId)
    if (entry === undefined) return false
    try {
      const tab = await deps.tabs.get(entry.tabId)
      // The tab may outlive its window (a closed window keeps no tabs, but a
      // crashed window list can briefly answer): the window must exist too.
      await deps.windows.get(tab.windowId)
      return true
    } catch {
      return false
    }
  }

  async function forgetRun(runId: string): Promise<void> {
    await withRegistryLock(async () => {
      const registry = await loadRegistry()
      const rest = registry.filter((entry) => entry.runId !== runId)
      if (rest.length !== registry.length) await saveRegistry(rest)
    })
  }

  async function removeTab(tabId: number): Promise<string | null> {
    return withRegistryLock(async () => {
      const registry = await loadRegistry()
      const entry = registry.find((candidate) => candidate.tabId === tabId)
      if (entry === undefined) return null
      await saveRegistry(registry.filter((candidate) => candidate.tabId !== tabId))
      return entry.runId
    })
  }

  async function raiseWindow(): Promise<boolean> {
    if (!discovered) {
      cachedWindowId = await persistedWindowId()
      discovered = true
    }
    if (cachedWindowId === undefined) return false
    try {
      await deps.windows.update(cachedWindowId, { focused: true, state: 'normal' })
      return true
    } catch {
      return false
    }
  }

  async function runIdsForTab(tabId: number): Promise<string[]> {
    const registry = await loadRegistry()
    const ids: string[] = []
    for (const entry of registry) {
      if (entry.tabId === tabId && !ids.includes(entry.runId)) ids.push(entry.runId)
    }
    return ids
  }

  /** add-repair-flow (task 3.3): the run's registered tab, verified alive (null when not). */
  async function tabIdForRun(runId: string): Promise<number | null> {
    const registry = await loadRegistry()
    const entry = registry.find((candidate) => candidate.runId === runId)
    if (entry === undefined) return null
    try {
      const tab = await deps.tabs.get(entry.tabId)
      await deps.windows.get(tab.windowId)
      return entry.tabId
    } catch {
      return null // the tab or its window is gone
    }
  }

  async function closeRunTab(runId: string): Promise<boolean> {
    const registry = await loadRegistry()
    const entries = registry.filter((entry) => entry.runId === runId)
    if (entries.length === 0) return false
    await withRegistryLock(async () => {
      const current = await loadRegistry()
      await saveRegistry(current.filter((entry) => entry.runId !== runId))
    })
    // Forgotten FIRST, so the tabs.onRemoved interrupt path finds no registry
    // entry: closing a waiting run's tab must not fire a tab-gone restart.
    if (deps.tabs.remove !== undefined) {
      for (const entry of entries) {
        try {
          await deps.tabs.remove(entry.tabId)
        } catch {
          // Already gone — the registry cleanup above is what matters.
        }
      }
    }
    return true
  }

  return { ensureAutomationWindow, openTab, tabAlive, forgetRun, removeTab, raiseWindow, runIdsForTab, tabIdForRun, closeRunTab }
}
