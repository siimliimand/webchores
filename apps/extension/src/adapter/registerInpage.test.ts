/**
 * Dynamic in-page registration tests (task 4.7): patterns persisted, the
 * approved origins land in registerContentScripts, the update path runs when
 * the set changes, no calls when unchanged, unregister on empty, and the
 * startup re-assert path repairs a lost registration.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  addApprovedInpageOrigins,
  ensureInpageRegistration,
  BLOB_CATCH_SCRIPT_ID,
  BLOB_CATCH_SCRIPT_PATH,
  INPAGE_SCRIPT_ID,
  INPAGE_SCRIPT_PATH,
  reensureInpageRegistration,
  type PersistedInpageRegistration,
  type RegisteredInpageScript,
  type ScriptingRegistrator,
} from './registerInpage'

class FakeScripting implements ScriptingRegistrator {
  readonly registered: RegisteredInpageScript[] = []
  readonly updated: RegisteredInpageScript[] = []
  readonly unregistered: Array<{ ids?: string[] } | undefined> = []

  async register(scripts: RegisteredInpageScript[]): Promise<void> {
    for (const script of scripts) this.registered.push({ ...script })
  }

  async update(scripts: RegisteredInpageScript[]): Promise<void> {
    for (const script of scripts) {
      this.updated.push({ ...script })
      const existing = this.registered.find((entry) => entry.id === script.id)
      if (existing !== undefined) Object.assign(existing, script)
    }
  }

  async unregister(filter?: { ids?: string[] }): Promise<void> {
    this.unregistered.push(filter)
    for (const id of filter?.ids ?? []) {
      const index = this.registered.findIndex((script) => script.id === id)
      if (index >= 0) this.registered.splice(index, 1)
    }
  }

  async getRegistered(): Promise<Array<{ id: string; matches?: string[] }>> {
    return this.registered.map((script) => ({ id: script.id, matches: [...script.matches] }))
  }
}

const ORIGINS_A = ['*://*.portal.supplier.example/*']
const ORIGINS_B = ['*://*.other.site.example/*', '*://*.portal.supplier.example/*']
const ORIGINS_C = ['*://*.third.site.example/*']

describe('ensureInpageRegistration', () => {
  let scripting: FakeScripting
  let driver: MemoryDriver

  beforeEach(() => {
    scripting = new FakeScripting()
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('registers BOTH scripts (ISOLATED adapter + MAIN-world blob catcher) with the approved patterns', async () => {
    await ensureInpageRegistration(ORIGINS_A, { scripting })
    expect(scripting.registered).toHaveLength(2)
    const [inpage, blobCatch] = scripting.registered
    expect(inpage?.id).toBe(INPAGE_SCRIPT_ID)
    expect(inpage?.matches).toEqual(ORIGINS_A)
    expect(inpage?.js).toEqual([INPAGE_SCRIPT_PATH])
    expect(inpage?.allFrames).toBe(true)
    expect(inpage?.runAt).toBe('document_idle')
    expect(inpage?.world).toBeUndefined() // Chrome's default ISOLATED world
    expect(inpage?.persistAcrossSessions).toBe(true)
    expect(blobCatch?.id).toBe(BLOB_CATCH_SCRIPT_ID)
    expect(blobCatch?.js).toEqual([BLOB_CATCH_SCRIPT_PATH])
    expect(blobCatch?.runAt).toBe('document_start') // must hook createObjectURL before page scripts run
    expect(blobCatch?.world).toBe('MAIN')
    expect(blobCatch?.matches).toEqual(ORIGINS_A)
    expect((await driver.get<PersistedInpageRegistration>('inpageRegistration'))?.matches).toEqual(ORIGINS_A)
  })

  test('the set accumulating across approvals lands as one update', async () => {
    await ensureInpageRegistration(ORIGINS_A, { scripting })
    await ensureInpageRegistration(ORIGINS_B, { scripting })
    expect(scripting.registered).toHaveLength(2) // registered once
    expect(scripting.updated).toHaveLength(2) // both scripts updated together
    expect(scripting.updated[0]?.matches).toEqual(ORIGINS_B.sort())
    expect((await driver.get<PersistedInpageRegistration>('inpageRegistration'))?.matches).toEqual(ORIGINS_B.sort())
  })

  test('an unchanged set makes no scripting calls (idempotent re-ensure)', async () => {
    await ensureInpageRegistration(ORIGINS_A, { scripting })
    const before = scripting.registered.length
    await ensureInpageRegistration(ORIGINS_A, { scripting })
    expect(scripting.registered).toHaveLength(before)
    expect(scripting.updated).toHaveLength(0)
  })

  test('an empty set unregisters and clears the persisted patterns', async () => {
    await ensureInpageRegistration(ORIGINS_A, { scripting })
    await ensureInpageRegistration([], { scripting })
    expect(scripting.unregistered).toEqual([{ ids: [INPAGE_SCRIPT_ID, BLOB_CATCH_SCRIPT_ID] }])
    expect(await driver.get('inpageRegistration')).toBeUndefined()
  })

  test('an empty set with nothing registered is a no-op without an unregister call', async () => {
    await ensureInpageRegistration([], { scripting })
    expect(scripting.unregistered).toHaveLength(0)
  })

  test('duplicate origins are deduplicated', async () => {
    await ensureInpageRegistration([...ORIGINS_A, ...ORIGINS_A], { scripting })
    expect(scripting.registered[0]?.matches).toEqual(ORIGINS_A)
    expect(scripting.registered[1]?.matches).toEqual(ORIGINS_A)
  })

  test('concurrent calls register only once (the duplicate-ID startup race)', async () => {
    // The background fires this from three lifecycle paths at once (SW top
    // level + onStartup + onInstalled); without the queue each call reads
    // "missing" and registers → Chrome throws Duplicate script ID.
    await Promise.all([
      ensureInpageRegistration(ORIGINS_A, { scripting }),
      ensureInpageRegistration(ORIGINS_A, { scripting }),
      ensureInpageRegistration(ORIGINS_A, { scripting }),
    ])
    expect(scripting.registered).toHaveLength(2) // the adapter + the blob catcher, once
  })

  test('a duplicate-id race that slips past the queue degrades to update, not failure', async () => {
    // Chrome-like fake: register() throws when the id already exists, and the
    // first getRegistered() lies (state changed between read and register).
    class RacyScripting extends FakeScripting {
      private firstRead = true
      override async getRegistered(): Promise<Array<{ id: string; matches?: string[] }>> {
        if (this.firstRead) {
          this.firstRead = false
          return []
        }
        return super.getRegistered()
      }

      override async register(scripts: RegisteredInpageScript[]): Promise<void> {
        for (const script of scripts) {
          if (this.registered.some((entry) => entry.id === script.id)) {
            throw new Error(`Duplicate script ID '${script.id}'`)
          }
        }
        await super.register(scripts)
      }
    }
    const scripting = new RacyScripting()
    // Both scripts registered with the OLD patterns (survived a reload).
    for (const script of [
      { id: INPAGE_SCRIPT_ID, js: [INPAGE_SCRIPT_PATH], runAt: 'document_idle' as const },
      { id: BLOB_CATCH_SCRIPT_ID, js: [BLOB_CATCH_SCRIPT_PATH], runAt: 'document_start' as const, world: 'MAIN' as const },
    ]) {
      scripting.registered.push({ ...script, matches: [...ORIGINS_A], allFrames: true, persistAcrossSessions: true })
    }

    // The lying first read makes this call believe they are missing; the
    // duplicate throw must fall back to update with the full desired shape.
    await expect(ensureInpageRegistration(ORIGINS_C, { scripting })).resolves.toBeUndefined()
    expect(scripting.updated).toHaveLength(2)
    expect(scripting.registered.map((script) => script.matches)).toEqual([ORIGINS_C, ORIGINS_C])
    expect(
      (await driver.get<PersistedInpageRegistration>('inpageRegistration'))?.matches,
    ).toEqual(ORIGINS_C)
  })
})

describe('addApprovedInpageOrigins (the approve handler)', () => {
  let scripting: FakeScripting
  let driver: MemoryDriver

  beforeEach(() => {
    scripting = new FakeScripting()
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('accumulates a UNION with the previously registered set (declines never shrink it)', async () => {
    await addApprovedInpageOrigins(ORIGINS_A, { scripting })
    await addApprovedInpageOrigins(ORIGINS_B, { scripting })
    const persisted = await driver.get<PersistedInpageRegistration>('inpageRegistration')
    // ORIGINS_B already contains the portal origin: the union dedupes.
    expect(persisted?.matches).toEqual(ORIGINS_B.sort())
  })

  test('overlapping approvals accumulate instead of overwriting each other', async () => {
    // Both reads of the persisted set happen inside the registration queue,
    // so the second approval unions with the first's result instead of
    // racing it and dropping the first's origins.
    await Promise.all([
      addApprovedInpageOrigins(ORIGINS_A, { scripting }),
      addApprovedInpageOrigins(ORIGINS_C, { scripting }),
    ])
    const persisted = await driver.get<PersistedInpageRegistration>('inpageRegistration')
    expect(persisted?.matches).toEqual([...ORIGINS_A, ...ORIGINS_C].sort())
    expect(scripting.registered.map((script) => script.matches)).toEqual([
      [...ORIGINS_A, ...ORIGINS_C].sort(),
      [...ORIGINS_A, ...ORIGINS_C].sort(),
    ])
  })
})

describe('reensureInpageRegistration (the startup path)', () => {
  let scripting: FakeScripting
  let driver: MemoryDriver

  beforeEach(() => {
    scripting = new FakeScripting()
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('a lost registration is repaired from the persisted patterns', async () => {
    await addApprovedInpageOrigins(ORIGINS_A, { scripting })
    scripting.registered.length = 0 // simulate a browser that lost the registration

    await reensureInpageRegistration({ scripting })
    expect(scripting.registered).toHaveLength(2)
    expect(scripting.registered[0]?.matches).toEqual(ORIGINS_A)
    expect(scripting.registered[1]?.matches).toEqual(ORIGINS_A)
  })

  test('nothing persisted and nothing registered → no calls', async () => {
    await reensureInpageRegistration({ scripting })
    expect(scripting.registered).toHaveLength(0)
    expect(scripting.unregistered).toHaveLength(0)
  })
})
