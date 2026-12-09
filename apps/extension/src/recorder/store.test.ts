/**
 * Unit tests for the recorder stores (tasks 2.1/2.2/2.7/2.10 of
 * add-recorder; design decisions 6 and 12). Run against the MemoryDriver
 * exclusively — no WXT or browser runtime involved. The driver JSON
 * round-trips every write, so these tests also pin the JSON-serialisability
 * of everything the recorder persists.
 */

import { validateRecording, type RecordingDocument, type RecordingStep } from '@bwa/workflow-schema'
import { beforeEach, describe, expect, test } from 'vitest'
import { importWorkflow } from '../lib/stores'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  MAX_RECORDING_JSON_CHARS,
  RECORDER_STORAGE_KEYS,
  RecorderStoreError,
  clearRecorderSession,
  deleteMapping,
  deleteRecording,
  loadMappingEntries,
  loadRecording,
  loadRecordings,
  loadRecorderMappings,
  loadRecorderSession,
  mutateRecording,
  mutateRecorderSession,
  saveMappingEntry,
  saveRecorderSession,
  saveRecording,
} from './store'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** One valid click capture step (the smallest recording step that validates). */
function clickStep(id: string, url = 'https://portal.supplier.example/statements'): RecordingStep {
  return {
    id,
    type: 'click',
    target: { locators: ['css=#pay'] },
    capture: {
      url,
      locators: [{ locator: 'css=#pay', matches: 1 }],
      dataSent: false,
    },
  }
}

/** A recording built through the one validator, so fixtures stay honest. */
function makeRecording(id = 'wf_rec1', steps: RecordingStep[] = []): RecordingDocument {
  const candidate = {
    kind: 'recording' as const,
    schema: '1.0' as const,
    id,
    workflowId: id,
    name: `Record ${id}`,
    capturedAt: '2026-12-09T10:00:00.000Z',
    domains: ['portal.supplier.example'],
    inputs: {},
    steps,
  }
  const result = validateRecording(candidate)
  if (!result.ok) throw new Error(`fixture recording must validate: ${JSON.stringify(result.errors)}`)
  return result.doc
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('recordings store', () => {
  test('round-trips a recording; loadRecording reads one; absent reads undefined', async () => {
    const doc = makeRecording('wf_rt', [clickStep('s1')])
    await saveRecording(doc)
    expect(await loadRecording('wf_rt')).toEqual(doc)
    expect(await loadRecording('wf_missing')).toBeUndefined()
    const store = await loadRecordings()
    expect(Object.keys(store)).toEqual(['wf_rt'])
  })

  test('upserts by workflowId — a re-record replaces the lineage recording (design 12)', async () => {
    await saveRecording(makeRecording('wf_up', [clickStep('s1')]))
    const replacement = makeRecording('wf_up', [clickStep('s1'), clickStep('s2')])
    await saveRecording(replacement)
    const store = await loadRecordings()
    expect(Object.keys(store)).toEqual(['wf_up'])
    expect(store['wf_up']?.steps).toHaveLength(2)
    expect(await loadRecording('wf_up')).toEqual(replacement)
  })

  test('deleteRecording removes only that lineage', async () => {
    await saveRecording(makeRecording('wf_a'))
    await saveRecording(makeRecording('wf_b'))
    await deleteRecording('wf_a')
    expect(await loadRecording('wf_a')).toBeUndefined()
    expect(await loadRecording('wf_b')).toBeDefined()
    // Deleting an absent recording is a no-op, not an error.
    await deleteRecording('wf_a')
  })

  test('quota guard: a recording above ~4 MB JSON is refused with recording-too-large (design 12)', async () => {
    const huge = { ...makeRecording('wf_big'), name: 'x'.repeat(MAX_RECORDING_JSON_CHARS + 1024) }
    await expect(saveRecording(huge as RecordingDocument)).rejects.toMatchObject({
      name: 'RecorderStoreError',
      code: 'recording-too-large',
    })
    // The refused recording was never persisted.
    expect(await loadRecording('wf_big')).toBeUndefined()
    // A recording inside the budget still saves.
    await saveRecording(makeRecording('wf_ok'))
    expect(await loadRecording('wf_ok')).toBeDefined()
  })

  test('mutateRecording: locked read-modify-write persists the next doc; null removes it', async () => {
    await saveRecording(makeRecording('wf_m', [clickStep('s1')]))
    const edited = await mutateRecording('wf_m', async (recording) => {
      if (recording === undefined) throw new Error('expected the recording to exist')
      return {
        next: { ...recording, name: 'Renamed' },
        result: recording.steps.length,
      }
    })
    expect(edited).toBe(1)
    expect((await loadRecording('wf_m'))?.name).toBe('Renamed')

    const removed = await mutateRecording('wf_m', async () => ({ next: null, result: 'gone' }))
    expect(removed).toBe('gone')
    expect(await loadRecording('wf_m')).toBeUndefined()
  })
})

describe('recorderMappings store (device-only, design 6)', () => {
  test('saves, loads per-workflow and deletes mapping entries', async () => {
    await saveMappingEntry('wf_m1', 'v1', { value: '2026-03', type: 'month' })
    await saveMappingEntry('wf_m1', 'v2', { value: 'user@example.com', type: 'email' })
    await saveMappingEntry('wf_m2', 'v1', { value: 'other', type: 'text' })

    expect(await loadMappingEntries('wf_m1')).toEqual({
      v1: { value: '2026-03', type: 'month' },
      v2: { value: 'user@example.com', type: 'email' },
    })
    // Workflows are isolated records.
    expect(await loadMappingEntries('wf_m2')).toEqual({ v1: { value: 'other', type: 'text' } })
    expect(await loadMappingEntries('wf_none')).toEqual({})

    await deleteMapping('wf_m1')
    expect(await loadMappingEntries('wf_m1')).toEqual({})
    expect(await loadMappingEntries('wf_m2')).toEqual({ v1: { value: 'other', type: 'text' } })
    // Deleting an absent record is a no-op.
    await deleteMapping('wf_m1')
  })

  test('a mapping write NEVER appears under the workflows/backup key — device-only (design 6)', async () => {
    // The account backup builds its payload from the WORKFLOWS store; a
    // mapping write must leave that key (and every other key) untouched.
    const { validateWorkflow } = await import('@bwa/workflow-schema')
    const doc = validateWorkflow({
      id: 'wf_backup',
      schema: '1.0',
      version: 1,
      name: 'Fetch statement',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {}, onFail: 'stop' },
      ],
    })
    if (!doc.ok) throw new Error('fixture workflow must validate')
    await importWorkflow(doc.doc)
    expect(driver.dump()['workflows']).toBeDefined()
    const workflowsBefore = JSON.stringify(driver.dump()['workflows'])

    const secret = 'Hunter2SecretValue'
    await saveMappingEntry('wf_backup', 'v1', { value: secret, type: 'text' })

    // The workflows key is byte-identical: the backup path can never see the secret.
    expect(JSON.stringify(driver.dump()['workflows'])).toBe(workflowsBefore)
    // The secret lives ONLY under the recorderMappings key.
    expect(await loadRecorderMappings()).toEqual({ wf_backup: { v1: { value: secret, type: 'text' } } })
    const dump = JSON.stringify(driver.dump())
    expect(dump).toContain(secret) // present…
    const keyWithSecret = Object.keys(driver.dump()).filter((key) => JSON.stringify(driver.dump()[key]).includes(secret))
    expect(keyWithSecret).toEqual([RECORDER_STORAGE_KEYS.recorderMappings]) // …in exactly one key
  })
})

describe('recorderSession store', () => {
  test('saves, loads and clears the live session', async () => {
    expect(await loadRecorderSession()).toBeNull()
    const session = {
      workflowId: 'wf_s1',
      name: 'Fetch statement',
      origin: 'portal.supplier.example',
      startedAt: '2026-12-09T10:00:00.000Z',
      status: 'recording' as const,
      tabId: 7,
      steps: [clickStep('s1')],
      placeholders: ['v1'],
    }
    await saveRecorderSession(session)
    expect(await loadRecorderSession()).toEqual(session)
    await clearRecorderSession()
    expect(await loadRecorderSession()).toBeNull()
    // Clearing when already idle is a no-op.
    await clearRecorderSession()
  })

  test('mutateRecorderSession: null → create → clear, all inside the lock', async () => {
    const created = await mutateRecorderSession(async (current) => {
      expect(current).toBeNull()
      return {
        next: {
          workflowId: 'wf_s2',
          name: 'Second',
          origin: 'portal.supplier.example',
          startedAt: '2026-12-09T10:01:00.000Z',
          status: 'recording' as const,
          tabId: 3,
          steps: [],
          placeholders: [],
        },
        result: 'created',
      }
    })
    expect(created).toBe('created')
    expect((await loadRecorderSession())?.workflowId).toBe('wf_s2')

    const appended = await mutateRecorderSession(async (current) => {
      if (current === null) throw new Error('expected a live session')
      return { next: { ...current, steps: [...current.steps, clickStep('s1')] }, result: current.steps.length }
    })
    expect(appended).toBe(0)
    expect((await loadRecorderSession())?.steps).toHaveLength(1)

    const cleared = await mutateRecorderSession(async (current) => {
      if (current === null) throw new Error('expected a live session')
      return { next: null, result: true }
    })
    expect(cleared).toBe(true)
    expect(await loadRecorderSession()).toBeNull()
  })
})
