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
