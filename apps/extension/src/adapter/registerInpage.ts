/**
 * Dynamic in-page script registration (task 4.7, design.md decision 9).
 *
 * Site access is optional and per-origin: NOTHING is injected into pages the
 * user did not approve. The background calls `ensureInpageRegistration` with
 * the approved origin patterns — from the `approve-version` handler (after
 * the grant is recorded) and from the startup path (re-asserting the last
 * persisted set; `persistAcrossSessions` registrations survive browser
 * restarts, so the common case is a cheap no-op).
 *
 * The last registered pattern set is persisted in chrome.storage.local (the
 * driver seam) so the startup path knows what SHOULD be registered even if
 * `getRegisteredContentScripts` ever disagrees, and so the approve handler
 * can accumulate a UNION across workflows: approvals add origins; declines
 * do not shrink the set (Chrome still refuses to inject where the permission
 * was revoked, so a stale pattern is inert, not dangerous).
 */

import { getStorageDriver, type StorageDriver } from '../lib/storage'

export const INPAGE_SCRIPT_ID = 'bwa-inpage'

/** The unlisted script WXT builds from `entrypoints/inpage.ts` (output root). */
export const INPAGE_SCRIPT_PATH = 'inpage.js'

const REGISTRATION_KEY = 'inpageRegistration'

/** Persisted record of the last registered match patterns. */
export interface PersistedInpageRegistration {
  matches: string[]
}

/** The registration shape both register and update take (Chrome re-validates js on update). */
export interface RegisteredInpageScript {
  id: string
  matches: string[]
  js: string[]
  allFrames: boolean
  runAt: 'document_idle'
  persistAcrossSessions: boolean
}

/** The `chrome.scripting` slice registration needs (injected for tests). */
export interface ScriptingRegistrator {
  register(scripts: RegisteredInpageScript[]): Promise<void>
  update(scripts: RegisteredInpageScript[]): Promise<void>
  unregister(filter?: { ids?: string[] }): Promise<void>
  getRegistered(): Promise<Array<{ id: string; matches?: string[] }>>
}

export interface InpageRegistrationDeps {
  scripting: ScriptingRegistrator
  driver?: StorageDriver
  scriptPath?: string
}

function sameMatches(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index])
}

/**
 * Registers / updates / unregisters the `bwa-inpage` content script so its
 * match patterns equal EXACTLY `origins` (deduplicated, sorted). Empty input
 * unregisters. Idempotent: an unchanged set makes no scripting calls.
 */
export async function ensureInpageRegistration(origins: readonly string[], deps: InpageRegistrationDeps): Promise<void> {
  const driver = deps.driver ?? getStorageDriver()
  const desired = [...new Set(origins)].sort()
  const persisted = await driver.get<PersistedInpageRegistration>(REGISTRATION_KEY)

  if (desired.length === 0) {
    const registered = await deps.scripting.getRegistered()
    if (registered.some((script) => script.id === INPAGE_SCRIPT_ID) || persisted !== undefined) {
      await deps.scripting.unregister({ ids: [INPAGE_SCRIPT_ID] })
    }
    await driver.remove(REGISTRATION_KEY)
    return
  }

  const registered = await deps.scripting.getRegistered()
  const existing = registered.find((script) => script.id === INPAGE_SCRIPT_ID)
  const script: RegisteredInpageScript = {
    id: INPAGE_SCRIPT_ID,
    matches: desired,
    js: [deps.scriptPath ?? INPAGE_SCRIPT_PATH],
    allFrames: true,
    runAt: 'document_idle',
    persistAcrossSessions: true,
  }
  if (existing === undefined) {
    await deps.scripting.register([script])
  } else if (!sameMatches(existing.matches ?? [], desired)) {
    // Chrome re-validates the script on update: pass the full shape.
    await deps.scripting.update([script])
  } else {
    return // already exact
  }
  await driver.set(REGISTRATION_KEY, { matches: desired } satisfies PersistedInpageRegistration)
}

/**
 * The approve-handler call: the accumulated set (what is already registered)
 * plus the newly approved origins. Declines intentionally do not shrink it.
 */
export async function addApprovedInpageOrigins(newOrigins: readonly string[], deps: InpageRegistrationDeps): Promise<void> {
  const driver = deps.driver ?? getStorageDriver()
  const persisted = await driver.get<PersistedInpageRegistration>(REGISTRATION_KEY)
  await ensureInpageRegistration([...(persisted?.matches ?? []), ...newOrigins], deps)
}

/**
 * The startup/recovery call: re-assert the last persisted set (no-op when
 * registration survived; repairs a lost registration).
 */
export async function reensureInpageRegistration(deps: InpageRegistrationDeps): Promise<void> {
  const driver = deps.driver ?? getStorageDriver()
  const persisted = await driver.get<PersistedInpageRegistration>(REGISTRATION_KEY)
  await ensureInpageRegistration(persisted?.matches ?? [], deps)
}
