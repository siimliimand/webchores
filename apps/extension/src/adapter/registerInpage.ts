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
 *
 * TWO scripts share the pattern set (task group 7): the ISOLATED-world
 * in-page adapter (`bwa-inpage`, document_idle) and the MAIN-world blob
 * catcher (`bwa-blob-catch`, document_start — it must hook
 * `URL.createObjectURL` before the page's own scripts run, task 7.2). Main
 * world = the page's own JS realm: it sees the page's Blob URLs and cannot
 * call chrome.runtime, which is exactly the split the catcher needs.
 */

import { getStorageDriver, type StorageDriver } from '../lib/storage'

export const INPAGE_SCRIPT_ID = 'bwa-inpage'

/** The unlisted script WXT builds from `entrypoints/inpage.ts` (output root). */
export const INPAGE_SCRIPT_PATH = 'inpage.js'

/** The MAIN-world blob catcher (task 7.2): entrypoints/blob-catch.ts. */
export const BLOB_CATCH_SCRIPT_ID = 'bwa-blob-catch'
export const BLOB_CATCH_SCRIPT_PATH = 'blob-catch.js'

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
  runAt: 'document_idle' | 'document_start'
  /** Absent → Chrome's default 'ISOLATED'; 'MAIN' runs in the page's own realm (task 7.2). */
  world?: 'ISOLATED' | 'MAIN'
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
  blobCatchScriptPath?: string
}

function sameMatches(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index])
}

/** Both registered scripts for one pattern set: the ISOLATED adapter + the MAIN-world catcher. */
function desiredScripts(origins: readonly string[], deps: InpageRegistrationDeps): RegisteredInpageScript[] {
  const matches = [...new Set(origins)].sort()
  return [
    {
      id: INPAGE_SCRIPT_ID,
      matches,
      js: [deps.scriptPath ?? INPAGE_SCRIPT_PATH],
      allFrames: true,
      runAt: 'document_idle',
      persistAcrossSessions: true,
    },
    {
      id: BLOB_CATCH_SCRIPT_ID,
      matches,
      js: [deps.blobCatchScriptPath ?? BLOB_CATCH_SCRIPT_PATH],
      allFrames: true,
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true,
    },
  ]
}

/**
 * Registers / updates / unregisters the content-script pair so their match
 * patterns equal EXACTLY `origins` (deduplicated, sorted). Empty input
 * unregisters both. Idempotent: an unchanged set makes no scripting calls.
 */
export async function ensureInpageRegistration(origins: readonly string[], deps: InpageRegistrationDeps): Promise<void> {
  const driver = deps.driver ?? getStorageDriver()
  const desired = [...new Set(origins)].sort()
  const persisted = await driver.get<PersistedInpageRegistration>(REGISTRATION_KEY)

  if (desired.length === 0) {
    const registered = await deps.scripting.getRegistered()
    const ours = registered.filter((script) => script.id === INPAGE_SCRIPT_ID || script.id === BLOB_CATCH_SCRIPT_ID)
    if (ours.length > 0 || persisted !== undefined) {
      await deps.scripting.unregister({ ids: [INPAGE_SCRIPT_ID, BLOB_CATCH_SCRIPT_ID] })
    }
    await driver.remove(REGISTRATION_KEY)
    return
  }

  const registered = await deps.scripting.getRegistered()
  const wanted = desiredScripts(desired, deps)
  const stale = wanted.some(
    (script) => {
      const existing = registered.find((candidate) => candidate.id === script.id)
      return existing === undefined || !sameMatches(existing.matches ?? [], desired)
    },
  )
  if (!stale) return // already exact

  // Missing OR drifted: update with the FULL desired shape (Chrome
  // re-validates the scripts on update; register would throw on an existing
  // id, update would throw on a missing one — try update first, fall back to
  // register for the ids that are missing).
  const missing = wanted.filter((script) => registered.find((candidate) => candidate.id === script.id) === undefined)
  const drifted = wanted.filter((script) => registered.find((candidate) => candidate.id === script.id) !== undefined)
  if (drifted.length > 0) await deps.scripting.update(drifted)
  if (missing.length > 0) await deps.scripting.register(missing)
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
