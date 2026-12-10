/**
 * The key-exclusion proofs (task 2.3, design.md decision 5; privacy-compliance
 * spec "Own API keys never leave the device"): one test per payload builder
 * proving that NO API-key material can leave the device through it even with
 * keys stored —
 *
 * - BACKUP: `buildBackupPayload` is built ONLY from the workflow store
 *   (host/backup-sync.ts); the drafting key store is a different storage key
 *   the builder never reads.
 * - EXPORT: the export path replies with the stored VERSION DOC verbatim
 *   (`resolveExportVersion`); documents cannot contain keys — a key lives
 *   only under `draftingKeys`.
 * - UNINSTALL: `buildUninstallUrl` / `computeUninstallUrl` carry the pairing
 *   token only (lib/uninstall.ts).
 *
 * Each test drives the REAL builder over the MemoryDriver with a key fixture
 * stored in the drafting key store, and asserts the serialized output lacks
 * the key string (plus a sanity assertion that the fixture is non-empty).
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { importWorkflow, loadWorkflowRecord, loadWorkflows, resolveExportVersion } from '../lib/stores'
import { buildBackupPayload } from '../host/backup-sync'
import { makeDoc } from '../host/fakes'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { buildUninstallUrl, computeUninstallUrl } from '../lib/uninstall'
import { saveDraftingKey } from './keys'

const API_KEY = 'sk-ant-api03-exclusion-proof-key'
const GOOGLE_KEY = 'goog-exclusion-proof-key'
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

let driver: MemoryDriver

beforeEach(async () => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  // The fixture: keys for BOTH providers are present on the device.
  await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
  await saveDraftingKey('google', { apiKey: GOOGLE_KEY, model: 'gemini-3.5-flash' })
})

describe('backup builder excludes key material', () => {
  test('buildBackupPayload with a workflow + keys present contains no key', async () => {
    await importWorkflow(makeDoc(DOC))
    // The builder is PURE over (workflows, autonomy data) — empty maps, as
    // a device with no ratings/cases would pass.
    const payload = buildBackupPayload(await loadWorkflows(), { ratings: {}, testCases: {}, autonomyStates: {} })

    const serialized = JSON.stringify(payload)
    expect(serialized).toContain('Fetch statements') // sanity: the fixture flowed through
    expect(serialized).not.toContain(API_KEY)
    expect(serialized).not.toContain(GOOGLE_KEY)
    expect(serialized).not.toContain('draftingKeys')
  })
})

describe('export path excludes key material', () => {
  test('the exported version document cannot contain key material', async () => {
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
    expect(serialized).not.toContain(API_KEY)
    expect(serialized).not.toContain(GOOGLE_KEY)
    // The whole storage dump's workflow store carries no key either: the doc
    // is the ONLY thing the export path reads.
    expect(JSON.stringify(driver.dump()['workflows'])).not.toContain(API_KEY)
  })
})

describe('uninstall URL excludes key material', () => {
  test('buildUninstallUrl/computeUninstallUrl carry the pairing token only', () => {
    const url = buildUninstallUrl(DEFAULT_BACKEND_URL, TOKEN)
    expect(url).toBe(`${DEFAULT_BACKEND_URL}/api/v1/devices/uninstall?token=${TOKEN}`)
    expect(url).not.toContain(API_KEY)
    expect(url).not.toContain(GOOGLE_KEY)

    const computed = computeUninstallUrl({ backendUrl: DEFAULT_BACKEND_URL, deviceToken: TOKEN })
    expect(computed).toBe(url)
    expect(computed).not.toContain(API_KEY)
    expect(computed).not.toContain(GOOGLE_KEY)
  })

  test('the URL builder never reads storage at all (pure inputs → no key can enter)', () => {
    // Keys are present in the driver (beforeEach); the pure builder takes
    // only its arguments, so its output cannot depend on them.
    expect(buildUninstallUrl('https://backend.example.invalid', TOKEN)).not.toContain(API_KEY)
  })
})
