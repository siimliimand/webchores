/**
 * The state-exclusion proofs (task 1.1 of add-onboarding, design.md decision
 * 1: onboarding state "is per device"): one test per payload builder proving
 * that NO onboarding state can leave the device through it even with the
 * state stored —
 *
 * - BACKUP: `buildBackupPayload` is built ONLY from the workflow store
 *   (host/backup-sync.ts); the onboarding keys are different storage keys
 *   the builder never reads.
 * - EXPORT: the export path replies with the stored VERSION DOC verbatim
 *   (`resolveExportVersion`); documents cannot contain onboarding state —
 *   it lives only under `onboardingSeenAt` / `singleSessionNoteShown`.
 * - UNINSTALL: `buildUninstallUrl` / `computeUninstallUrl` carry the pairing
 *   token only (lib/uninstall.ts).
 *
 * Each test drives the REAL builder over the MemoryDriver with the onboarding
 * state seeded (markOnboardingSeen + markSingleSessionNoteShown), and asserts
 * the serialized output lacks the state (plus a sanity assertion that the
 * fixture flowed through). The leak probes are the KEY names and the note
 * fixture's workflow id — a payload cannot mention either without having
 * copied them from the onboarding keys. (The stored ISO values are not used
 * as probes: the workflow records carry their own ISO timestamps, so a raw
 * string match could collide by coincidence; the keys and the unique id are
 * the airtight signals.)
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, getStorageDriver, setStorageDriver } from '../lib/storage'
import { importWorkflow, loadWorkflowRecord, loadWorkflows, resolveExportVersion } from '../lib/stores'
import { buildBackupPayload } from '../host/backup-sync'
import { makeDoc } from '../host/fakes'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { buildUninstallUrl, computeUninstallUrl } from '../lib/uninstall'
import {
  ONBOARDING_STORAGE_KEYS,
  isSingleSessionNoteShown,
  loadOnboardingSeen,
  loadSingleSessionNoteShown,
  markOnboardingSeen,
  markSingleSessionNoteShown,
} from './state'

const NOTE_WORKFLOW_ID = 'wf_single_session_note_fixture'
const TOKEN = 'a'.repeat(43) // the device-token shape

const DOC = {
  id: 'wf_portal',
  schema: '1.0',
  version: 1,
  name: 'Fetch statements',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [
    { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' } },
  ],
}

/** Every object key reachable in a parsed payload (the deep leak probe). */
function collectKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into)
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      into.add(key)
      collectKeys(child, into)
    }
  }
  return into
}

let driver: MemoryDriver

beforeEach(async () => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  // The fixture: the guide has been seen AND the note shown for one workflow.
  await markOnboardingSeen()
  await markSingleSessionNoteShown(NOTE_WORKFLOW_ID)
})

describe('backup builder excludes onboarding state', () => {
  test('buildBackupPayload with a workflow + onboarding state present contains none of it', async () => {
    await importWorkflow(makeDoc(DOC))
    // The builder is PURE over (workflows, autonomy data) — empty maps, as
    // a device with no ratings/cases would pass.
    const payload = buildBackupPayload(await loadWorkflows(), { ratings: {}, testCases: {}, autonomyStates: {} })

    const serialized = JSON.stringify(payload)
    expect(serialized).toContain('Fetch statements') // sanity: the fixture flowed through
    expect(await loadOnboardingSeen()).toBeDefined() // sanity: the state IS stored
    expect(await isSingleSessionNoteShown(NOTE_WORKFLOW_ID)).toBe(true)

    // No onboarding KEY can appear anywhere in the payload: the builder
    // reads only the workflows store (plus the empty autonomy maps).
    const keys = collectKeys(payload)
    expect(keys.has('onboardingSeenAt')).toBe(false)
    expect(keys.has('singleSessionNoteShown')).toBe(false)

    // Value level: the note map's only home is its own storage key, so the
    // fixture workflow id can only reach the payload if the map leaked.
    expect(serialized).not.toContain(NOTE_WORKFLOW_ID)

    // The storage dump's workflow store carries none of it either: the
    // state lives under its own top-level keys only.
    expect(JSON.stringify(driver.dump()['workflows'])).not.toContain('onboardingSeenAt')
    expect(JSON.stringify(driver.dump()['workflows'])).not.toContain('singleSessionNoteShown')
    expect(JSON.stringify(driver.dump()['workflows'])).not.toContain(NOTE_WORKFLOW_ID)
  })
})

describe('export path excludes onboarding state', () => {
  test('the exported version document cannot contain onboarding state', async () => {
    await importWorkflow(makeDoc(DOC))

    // The background's export-workflow path, verbatim (task 1.3 of
    // add-store-thin-build): resolve the version, take the STORED doc.
    const record = await loadWorkflowRecord(DOC.id)
    expect(record).toBeDefined()
    const version = resolveExportVersion(record!, undefined)
    const doc = record !== undefined && version !== undefined ? record.versions[version]?.doc : undefined
    expect(doc).toBeDefined()

    const serialized = JSON.stringify(doc)
    expect(serialized).toContain('portal.supplier.example') // sanity: a real doc came back
    expect(serialized).not.toContain('onboardingSeenAt')
    expect(serialized).not.toContain('singleSessionNoteShown')
    expect(serialized).not.toContain(NOTE_WORKFLOW_ID)

    // The whole storage dump's workflow store carries none of it either: the
    // doc is the ONLY thing the export path reads.
    expect(JSON.stringify(driver.dump()['workflows'])).not.toContain('singleSessionNoteShown')
    expect(JSON.stringify(driver.dump()['workflows'])).not.toContain(NOTE_WORKFLOW_ID)
  })
})

describe('uninstall URL excludes onboarding state', () => {
  test('buildUninstallUrl/computeUninstallUrl carry the pairing token only', () => {
    const url = buildUninstallUrl(DEFAULT_BACKEND_URL, TOKEN)
    expect(url).toBe(`${DEFAULT_BACKEND_URL}/api/v1/devices/uninstall?token=${TOKEN}`)
    expect(url).not.toContain('onboardingSeenAt')
    expect(url).not.toContain('singleSessionNoteShown')
    expect(url).not.toContain(NOTE_WORKFLOW_ID)

    const computed = computeUninstallUrl({ backendUrl: DEFAULT_BACKEND_URL, deviceToken: TOKEN })
    expect(computed).toBe(url)
    expect(computed).not.toContain(NOTE_WORKFLOW_ID)
  })

  test('the URL builder never reads storage at all (pure inputs → no onboarding state can enter)', () => {
    // Onboarding state is present in the driver (beforeEach); the pure
    // builder takes only its arguments, so its output cannot depend on it.
    expect(buildUninstallUrl('https://backend.example.invalid', TOKEN)).not.toContain(NOTE_WORKFLOW_ID)
  })
})

describe('once-per-workflow semantics (decision 4)', () => {
  test('markSingleSessionNoteShown writes only the first time', async () => {
    // A sentinel ISO the module would never generate, seeded under the SAME
    // id: if the absent-check failed, the overwrite would be visible as a
    // changed value (an ISO-vs-ISO comparison could collide by coincidence).
    await getStorageDriver().set(ONBOARDING_STORAGE_KEYS.singleSessionNoteShown, {
      [NOTE_WORKFLOW_ID]: '2000-01-01T00:00:00.000Z',
    })
    await markSingleSessionNoteShown(NOTE_WORKFLOW_ID)
    expect((await loadSingleSessionNoteShown())[NOTE_WORKFLOW_ID]).toBe('2000-01-01T00:00:00.000Z')
    expect(await isSingleSessionNoteShown(NOTE_WORKFLOW_ID)).toBe(true)
    expect(await isSingleSessionNoteShown('wf_other')).toBe(false)
  })
})
