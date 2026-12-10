/**
 * add-repair-flow (task 1.3) — the failure-time repair snapshot store:
 *
 * - masking: the recorder's mapping (the device-only placeholder→value
 *   store `saveMappingEntry` fills) is applied to page text — a recorded
 *   secret value NEVER survives into the stored snapshot; there is no
 *   second masker;
 * - the 60 KB UTF-8 cap: an oversized capture is truncated (code-point
 *   safe) with a truncation note, and the total never exceeds the cap;
 * - the store: save/load/remove round-trip over MemoryDriver, per run id,
 *   removal a no-op for an unknown run.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver, getStorageDriver } from '../lib/storage'
import { STORAGE_KEYS } from '../lib/stores'
import {
  capSnapshot,
  loadRepairSnapshot,
  maskPageText,
  MAX_SNAPSHOT_BYTES,
  removeRepairSnapshot,
  saveRepairSnapshot,
} from './snapshots'

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
})

describe("maskPageText (the recorder's masking applied to page text)", () => {
  test('a recorded secret value is replaced by its placeholder — it never survives', () => {
    const masked = maskPageText('Statement for March\nAccount saldo SECRET-TOKEN-1234 visible', {
      v1: { value: 'SECRET-TOKEN-1234', type: 'text' },
    })
    expect(masked).toBe('Statement for March\nAccount saldo {{v1}} visible')
    expect(masked).not.toContain('SECRET-TOKEN-1234')
  })

  test('longest values match first, so a value containing another is fully masked', () => {
    const masked = maskPageText('user secret-password-2026 and secret', {
      v1: { value: 'secret', type: 'text' },
      v2: { value: 'secret-password-2026', type: 'text' },
    })
    expect(masked).toBe('user {{v2}} and {{v1}}')
  })

  test('values the recorder never saw stay in the snapshot (device-side data)', () => {
    const masked = maskPageText('page content nobody typed', {
      v1: { value: 'unrelated', type: 'text' },
    })
    expect(masked).toBe('page content nobody typed')
  })
})

describe('capSnapshot (the 60 KB UTF-8 cap)', () => {
  test('a capture under the cap passes through unchanged', () => {
    const text = 'x'.repeat(1000)
    expect(capSnapshot(text)).toBe(text)
  })

  test('an oversized capture is truncated to the cap, with the note inside it', () => {
    const text = 'y'.repeat(MAX_SNAPSHOT_BYTES + 5000)
    const capped = capSnapshot(text)
    expect(new TextEncoder().encode(capped).length).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES)
    expect(capped.endsWith('[snapshot truncated at the 60 KB repair cap]')).toBe(true)
    expect(capped).not.toContain('zzzz') // the overflow bytes are gone
  })

  test('multi-byte characters are never split at the cut', () => {
    // 'é' is 2 UTF-8 bytes; an odd budget must not decode half a character
    // into garbage that would sneak past the byte count.
    const text = 'é'.repeat(MAX_SNAPSHOT_BYTES) // 2 bytes each → way over
    const capped = capSnapshot(text)
    expect(new TextEncoder().encode(capped).length).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES)
    expect(capped.startsWith('é')).toBe(true)
    // Every multi-byte sequence survived whole: without the (ASCII) note the
    // prefix's byte count stays even (whole 2-byte characters only).
    const prefix = capped.replace('\n[snapshot truncated at the 60 KB repair cap]', '')
    expect(new TextEncoder().encode(prefix).length % 2).toBe(0)
  })
})

describe('the snapshot store (MemoryDriver-compatible)', () => {
  test('save + load + remove round-trip per run id', async () => {
    await saveRepairSnapshot('run-1', {
      workflowId: 'wf_repair',
      stepId: 's2',
      kind: 'not-found',
      url: 'https://portal.example/statements',
      snapshot: 'Statements\nAccount saldo {{v1}}',
      capturedAt: '2026-12-10T08:00:00.000Z',
    })
    expect(await loadRepairSnapshot('run-1')).toEqual({
      workflowId: 'wf_repair',
      stepId: 's2',
      kind: 'not-found',
      url: 'https://portal.example/statements',
      snapshot: 'Statements\nAccount saldo {{v1}}',
      capturedAt: '2026-12-10T08:00:00.000Z',
    })
    expect(await loadRepairSnapshot('run-other')).toBeNull()

    await removeRepairSnapshot('run-1')
    expect(await loadRepairSnapshot('run-1')).toBeNull()
    // Removing an unknown run is a no-op (no spurious write).
    await removeRepairSnapshot('run-unknown')
    expect((await getStorageDriver().get<Record<string, unknown>>(STORAGE_KEYS.repairSnapshots)) ?? {}).toEqual({})
  })

  test('a second save for the same run replaces the entry (a re-wait re-captures)', async () => {
    await saveRepairSnapshot('run-1', {
      workflowId: 'wf',
      stepId: 's1',
      kind: 'not-found',
      url: 'u',
      snapshot: 'old',
      capturedAt: 't0',
    })
    await saveRepairSnapshot('run-1', {
      workflowId: 'wf',
      stepId: 's1',
      kind: 'not-found',
      url: 'u2',
      snapshot: 'new',
      capturedAt: 't1',
    })
    expect(await loadRepairSnapshot('run-1')).toMatchObject({ snapshot: 'new', capturedAt: 't1' })
  })
})
