/**
 * Tests for the shared-recording ref store (add-chat-connector task 4.1,
 * wire contract 4): the small `workflowClientId → recordingId` map the
 * workflow-deletion path reads so it knows what to DELETE on the server.
 * Run against the MemoryDriver exclusively, like stores.test.ts.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from './storage'
import { forgetConnectorRecording, loadConnectorRecordings, rememberConnectorRecording } from './stores'

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('the connector recording refs', () => {
  test('remember + load: one entry per workflow, keyed by the client id', async () => {
    await rememberConnectorRecording('wf_a', { recordingId: 'rec_1', workflowName: 'Monthly report', sharedAt: '2026-12-10T08:00:00.000Z' })
    expect(await loadConnectorRecordings()).toEqual({
      wf_a: { recordingId: 'rec_1', workflowName: 'Monthly report', sharedAt: '2026-12-10T08:00:00.000Z' },
    })
  })

  test('a re-share replaces the entry (sharing twice is idempotent from the user\'s view)', async () => {
    await rememberConnectorRecording('wf_a', { recordingId: 'rec_1', workflowName: 'Monthly report', sharedAt: '2026-12-10T08:00:00.000Z' })
    await rememberConnectorRecording('wf_a', { recordingId: 'rec_2', workflowName: 'Monthly report', sharedAt: '2026-12-10T09:00:00.000Z' })
    const refs = await loadConnectorRecordings()
    expect(Object.keys(refs)).toEqual(['wf_a'])
    expect(refs['wf_a']?.recordingId).toBe('rec_2')
  })

  test('forget returns the ref and removes it: a failed delete can never re-fire later', async () => {
    await rememberConnectorRecording('wf_a', { recordingId: 'rec_1', workflowName: 'Monthly report', sharedAt: '2026-12-10T08:00:00.000Z' })
    expect(await forgetConnectorRecording('wf_a')).toMatchObject({ recordingId: 'rec_1' })
    expect(await loadConnectorRecordings()).toEqual({})
    expect(await forgetConnectorRecording('wf_a')).toBeNull()
    expect(await forgetConnectorRecording('wf_never_shared')).toBeNull()
  })

  test('other workflows\' entries survive one deletion', async () => {
    await rememberConnectorRecording('wf_a', { recordingId: 'rec_1', workflowName: 'A', sharedAt: '2026-12-10T08:00:00.000Z' })
    await rememberConnectorRecording('wf_b', { recordingId: 'rec_2', workflowName: 'B', sharedAt: '2026-12-10T08:01:00.000Z' })
    await forgetConnectorRecording('wf_a')
    expect(await loadConnectorRecordings()).toEqual({
      wf_b: { recordingId: 'rec_2', workflowName: 'B', sharedAt: '2026-12-10T08:01:00.000Z' },
    })
  })
})
