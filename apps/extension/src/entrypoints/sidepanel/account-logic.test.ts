/**
 * The Account/Pairing state machine's unit tests (task 8.3): unpaired →
 * pairing → paired/error over pure `reduceAccount` transitions, plus the
 * view mapping (relative "Last synced", pending counts, honest inline
 * errors). No react, no messaging.
 */

import { describe, expect, test } from 'vitest'
import type { DeliveryStatus } from '../../lib/protocol'
import {
  PAIRING_CODE_HINT,
  initialAccountState,
  reduceAccount,
  toAccountView,
  type AccountEvent,
  type AccountState,
} from './account-logic'

const NOW = new Date('2026-11-25T08:10:00.000Z')

function pairedStatus(overrides: Partial<DeliveryStatus> = {}): DeliveryStatus {
  return { paired: true, deviceId: 'dev-42', lastSyncAt: '2026-11-25T08:09:30.000Z', lastSyncError: null, pendingCount: 0, ...overrides }
}

function unpairedStatus(overrides: Partial<DeliveryStatus> = {}): DeliveryStatus {
  return { paired: false, lastSyncAt: null, lastSyncError: null, pendingCount: 0, ...overrides }
}

function drive(events: AccountEvent[]): AccountState {
  return events.reduce(reduceAccount, initialAccountState())
}

describe('the unpaired → pairing → paired machine', () => {
  test('an empty code is refused with the format hint; a real code enters pairing', () => {
    const empty = drive([{ type: 'pair-submitted', code: '   ' }])
    expect(empty).toEqual({ phase: 'unpaired', error: expect.stringContaining(PAIRING_CODE_HINT) })

    const pairing = drive([{ type: 'pair-submitted', code: ' abcd-1234 ' }])
    expect(pairing).toEqual({ phase: 'pairing', code: 'abcd-1234' })
  })

  test('pairing completes optimistically (paired, device id pending), then the poll fills the fields', () => {
    const state = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-succeeded' },
    ])
    expect(state).toEqual({ phase: 'paired', deviceId: null, lastSyncAt: null, lastSyncError: null, pendingCount: 0, syncing: true })

    const settled = reduceAccount(state, { type: 'status', status: pairedStatus({ pendingCount: 3 }) })
    expect(settled).toEqual({ phase: 'paired', deviceId: 'dev-42', lastSyncAt: '2026-11-25T08:09:30.000Z', lastSyncError: null, pendingCount: 3, syncing: true })
  })

  test('a pair failure returns to unpaired with the honest error text', () => {
    const state = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-failed', message: 'That code is invalid, expired, or already used.' },
    ])
    expect(state).toEqual({ phase: 'unpaired', error: 'That code is invalid, expired, or already used.' })
  })

  test('an in-flight pairing is never downgraded by a stale unpaired poll — but a paired one wins', () => {
    const pairing = drive([{ type: 'pair-submitted', code: 'ABCD-1234' }])
    expect(reduceAccount(pairing, { type: 'status', status: unpairedStatus() })).toEqual(pairing)
    // The poll's paired truth outranks the slow reply.
    expect(reduceAccount(pairing, { type: 'status', status: pairedStatus() }).phase).toBe('paired')
  })

  test('a revocation (401) flips paired → unpaired and shows why', () => {
    const paired = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-succeeded' },
      { type: 'status', status: pairedStatus() },
    ])
    const revoked = reduceAccount(paired, {
      type: 'status',
      status: unpairedStatus({ lastSyncError: 'Device access was revoked by the backend — pair this device again.' }),
    })
    expect(revoked).toEqual({ phase: 'unpaired', error: 'Device access was revoked by the backend — pair this device again.' })
    // And the message survives the next 2 s polls.
    expect(reduceAccount(revoked, { type: 'status', status: unpairedStatus() })).toEqual(revoked)
  })

  test('no answer from the background changes nothing', () => {
    const state = drive([{ type: 'pair-submitted', code: 'ABCD-1234' }, { type: 'status', status: null }])
    expect(state.phase).toBe('pairing')
    expect(reduceAccount(initialAccountState(), { type: 'status', status: null })).toEqual(initialAccountState())
  })

  test('sync events toggle the in-flight flag and surface failures immediately', () => {
    const paired = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-succeeded' },
      { type: 'status', status: pairedStatus() },
    ])
    const syncing = reduceAccount(paired, { type: 'sync-started' })
    expect(syncing.phase === 'paired' && syncing.syncing).toBe(true)

    const failed = reduceAccount(syncing, { type: 'sync-finished', ok: false, error: 'The backend could not be reached.' })
    expect(failed.phase === 'paired' && failed.syncing).toBe(false)
    expect(failed.phase === 'paired' && failed.lastSyncError).toBe('The backend could not be reached.')

    const ok = reduceAccount(failed, { type: 'sync-finished', ok: true })
    expect(ok.phase === 'paired' && ok.lastSyncError).toBeNull()
  })

  test('sync events outside the paired phase are ignored', () => {
    expect(reduceAccount(initialAccountState(), { type: 'sync-started' })).toEqual(initialAccountState())
  })
})

describe('toAccountView', () => {
  test('unpaired renders the input with the honest error', () => {
    const view = toAccountView({ phase: 'unpaired', error: 'Too many requests — wait a minute and try again.' }, NOW)
    expect(view).toMatchObject({ phase: 'unpaired', pairing: false, inputDisabled: false, error: 'Too many requests — wait a minute and try again.' })
  })

  test('pairing disables the input', () => {
    const view = toAccountView({ phase: 'pairing', code: 'ABCD-1234' }, NOW)
    expect(view).toMatchObject({ phase: 'pairing', pairing: true, inputDisabled: true })
  })

  test('paired renders the device id, the relative last sync and the pending count', () => {
    const view = toAccountView(
      { phase: 'paired', deviceId: 'dev-42', lastSyncAt: '2026-11-25T08:09:30.000Z', lastSyncError: null, pendingCount: 2, syncing: false },
      NOW,
    )
    expect(view).toMatchObject({ phase: 'paired', deviceId: 'dev-42', lastSyncLabel: 'just now', pendingLabel: '2 results waiting to sync', syncing: false })
  })

  test('never-synced and empty pending render honestly', () => {
    const view = toAccountView(
      { phase: 'paired', deviceId: 'dev-42', lastSyncAt: null, lastSyncError: null, pendingCount: 0, syncing: false },
      NOW,
    )
    expect(view.lastSyncLabel).toBeNull()
    expect(view.pendingLabel).toBeNull()
  })
})
