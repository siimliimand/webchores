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
  /** The blank tab the window was created with; closed with the last run tab, so the window goes too. */
  blankTabId?: number
}

/** One tab the runner opened for a run, persisted for restart recovery. */
export interface RegisteredTab {
  runId: string
  tabId: number
  /** The tab's name in the run; absent means `main` (older saved registries stay valid). */
  name?: string
}

/** The most tabs one run holds (matches `MAX_TABS` of the workflow schema). */
const MAX_RUN_TABS = 5
const MAIN = 'main'

export interface AutomationWindowManager {
  /** Create the singleton window (or rediscover the persisted one); returns its id. */
  ensureAutomationWindow(): Promise<number>
  /** Open a tab in the automation window and register it for the run; returns the tab id. */
  openTab(url: string, runId: string, name?: string): Promise<number>
  /** True when the run's registered tab still exists AND its window does. */
  tabAlive(runId: string): Promise<boolean>
  /** Makes a run's named tab the active one INSIDE the automation window; the window itself is never focused. */
  activateTab(runId: string, name: string): Promise<boolean>
  /** Drop every registry entry for a terminal run. */
  forgetRun(runId: string): Promise<void>
  /** A tab closed: drop it from the registry and return its run (or null). */
  removeTab(tabId: number): Promise<string | null>
  /** Like `removeTab`, but returns the whole entry, so the host knows WHICH tab of the run was closed. */
  removeTabEntry(tabId: number): Promise<RegisteredTab | null>
  /** Focus + restore the automation window; false when it does not exist. */
  raiseWindow(): Promise<boolean>
  /** The run ids whose registered tab is this one (sign-in observation, task 6.4). */
  runIdsForTab(tabId: number): Promise<string[]>
  /**
   * The registered tab's id for a run, or null when unregistered/dead
   * (add-repair-flow task 3.3: the hand-over capture arms + focuses THE
   * run's tab — the reverse of `runIdsForTab`).
   */
  tabIdForRun(runId: string, name?: string): Promise<number | null>
  /** Every named tab the run has registered. */
  tabsOfRun(runId: string): Promise<RegisteredTab[]>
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
  let blankTabId: number | undefined

  async function persistedWindowId(): Promise<number | undefined> {
    const stored = await getStorageDriver().get<PersistedWindow>(WINDOW_KEY)
    blankTabId = stored?.blankTabId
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
    const created = await createWindow()
    cachedWindowId = created.id
    blankTabId = created.tabId
    await getStorageDriver().set(WINDOW_KEY, { windowId: created.id, ...(created.tabId !== undefined ? { blankTabId: created.tabId } : {}) } satisfies PersistedWindow)
    return created.id
  }

  /**
   * The run's window is as large as the one the user is in, and lies over it: a site shows a run the page it
   * showed the user, and nothing is cut off in a small window.
   */
  async function createWindow(): Promise<{ id: number; tabId?: number }> {
    const plain = { focused: false, type: 'normal' as const, url: 'about:blank' }
    const used = await deps.windows.getLastFocused?.().catch(() => undefined)
    const { left, top, width, height } = used ?? {}
    if (width === undefined || height === undefined) return deps.windows.create(plain)
    try {
      return await deps.windows.create({ ...plain, width, height, ...(left !== undefined && top !== undefined ? { left, top } : {}) })
    } catch {
      // Chrome refuses a place that is mostly off the screen.
      return deps.windows.create(plain)
    }
  }

  /**
   * No run holds a tab any more: close the window's blank tab, so Chrome closes
   * the window with it once nothing else is open there. The next run opens a new window.
   */
  async function closeWindowWhenIdle(): Promise<void> {
    if (!discovered) {
      cachedWindowId = await persistedWindowId()
      discovered = true
    }
    if ((await loadRegistry()).length > 0 || cachedWindowId === undefined || deps.tabs.remove === undefined) return
    const blank = blankTabId
    cachedWindowId = undefined
    blankTabId = undefined
    await getStorageDriver().remove(WINDOW_KEY)
    if (blank === undefined) return
    try {
      await deps.tabs.remove(blank)
    } catch {
      // Already closed.
    }
  }

  async function openTab(url: string, runId: string, name: string = MAIN): Promise<number> {
    const windowId = await ensureAutomationWindow()
    const existing = (await loadRegistry()).filter((entry) => entry.runId === runId)
    if (name !== MAIN && existing.length >= MAX_RUN_TABS) {
      throw new Error(`A run holds at most ${MAX_RUN_TABS} tabs; "${name}" would be one too many.`)
    }
    const created = await deps.tabs.create({ windowId, url, active: false })
    await withRegistryLock(async () => {
      const registry = await loadRegistry()
      registry.push({ runId, tabId: created.id, ...(name !== MAIN ? { name } : {}) })
      await saveRegistry(registry)
    })
    return created.id
  }

  async function activateTab(runId: string, name: string): Promise<boolean> {
    const tabId = await tabIdForRun(runId, name)
    if (tabId === null || deps.tabs.update === undefined) return false
    try {
      // Active inside its window (hidden tabs are slowed down and may not draw); the window is not focused.
      await deps.tabs.update(tabId, { active: true })
      return true
    } catch {
      return false
    }
  }

  async function tabsOfRun(runId: string): Promise<RegisteredTab[]> {
    return (await loadRegistry()).filter((entry) => entry.runId === runId)
  }

  async function tabAlive(runId: string): Promise<boolean> {
    const registry = await loadRegistry()
    const entries = registry.filter((candidate) => candidate.runId === runId)
    if (entries.length === 0) return false
    // Every tab of the run counts: a lost second tab interrupts the run like a lost first one.
    for (const entry of entries) {
      try {
        const tab = await deps.tabs.get(entry.tabId)
        // The tab may outlive its window (a closed window keeps no tabs, but a
        // crashed window list can briefly answer): the window must exist too.
        await deps.windows.get(tab.windowId)
      } catch {
        return false
      }
    }
    return true
  }

  async function forgetRun(runId: string): Promise<void> {
    await withRegistryLock(async () => {
      const registry = await loadRegistry()
      const rest = registry.filter((entry) => entry.runId !== runId)
      if (rest.length !== registry.length) await saveRegistry(rest)
    })
  }

  async function removeTabEntry(tabId: number): Promise<RegisteredTab | null> {
    return withRegistryLock(async () => {
      const registry = await loadRegistry()
      const entry = registry.find((candidate) => candidate.tabId === tabId)
      if (entry === undefined) return null
      await saveRegistry(registry.filter((candidate) => candidate.tabId !== tabId))
      return entry
    })
  }

  async function removeTab(tabId: number): Promise<string | null> {
    return (await removeTabEntry(tabId))?.runId ?? null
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
  async function tabIdForRun(runId: string, name: string = MAIN): Promise<number | null> {
    const registry = await loadRegistry()
    const entry = registry.find((candidate) => candidate.runId === runId && (candidate.name ?? MAIN) === name)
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
    await closeWindowWhenIdle()
    return true
  }

  return { ensureAutomationWindow, openTab, tabAlive, activateTab, tabsOfRun, forgetRun, removeTab, removeTabEntry, raiseWindow, runIdsForTab, tabIdForRun, closeRunTab }
}
