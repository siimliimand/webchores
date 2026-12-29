/**
 * The Account/Pairing state machine's unit tests (task 8.3): unpaired →
 * pairing → paired/error over pure `reduceAccount` transitions, plus the
 * view mapping (relative "Last synced", pending counts, honest inline
 * errors). No react, no messaging.
 */

import { describe, expect, test } from 'vitest'
import type { DeliveryStatus } from '../../lib/protocol'
import { DEFAULT_BACKEND_URL } from '../../lib/config'
import {
  ACCOUNT_DELETED_NOTICE,
  PAIRING_CODE_HINT,
  backendPermissionRefusedText,
  effectiveBackendOrigin,
  initialAccountState,
  pairingNotes,
  reduceAccount,
  toAccountView,
  type AccountEvent,
  type AccountState,
} from './account-logic'

const NOW = new Date('2026-11-25T08:10:00.000Z')

function pairedStatus(overrides: Partial<DeliveryStatus> = {}): DeliveryStatus {
  return {
    paired: true,
    deviceId: 'dev-42',
    lastSyncAt: '2026-11-25T08:09:30.000Z',
    lastSyncError: null,
    pendingCount: 0,
    schedulesSyncError: null,
    backupSyncError: null,
    accountDeleted: false,
    accountDeletedNoticeSeen: false,
    ...overrides,
  }
}

function unpairedStatus(overrides: Partial<DeliveryStatus> = {}): DeliveryStatus {
  return { paired: false, lastSyncAt: null, lastSyncError: null, pendingCount: 0, schedulesSyncError: null, backupSyncError: null, accountDeleted: false, accountDeletedNoticeSeen: false, ...overrides }
}

function drive(events: AccountEvent[]): AccountState {
  return events.reduce(reduceAccount, initialAccountState())
}

function pairedState(overrides: Partial<Extract<AccountState, { phase: 'paired' }>> = {}): AccountState {
  return {
    phase: 'paired',
    deviceId: 'dev-42',
    lastSyncAt: null,
    lastSyncError: null,
    pendingCount: 0,
    syncing: false,
    schedulesSyncError: null,
    backupSyncError: null,
    restoring: false,
    restoreSummary: null,
    ...overrides,
  }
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
    expect(state).toEqual({
      phase: 'paired',
      deviceId: null,
      lastSyncAt: null,
      lastSyncError: null,
      pendingCount: 0,
      syncing: true,
      schedulesSyncError: null,
      backupSyncError: null,
      restoring: false,
      restoreSummary: null,
    })

    const settled = reduceAccount(state, { type: 'status', status: pairedStatus({ pendingCount: 3 }) })
    expect(settled).toEqual({
      phase: 'paired',
      deviceId: 'dev-42',
      lastSyncAt: '2026-11-25T08:09:30.000Z',
      lastSyncError: null,
      pendingCount: 3,
      syncing: true,
      schedulesSyncError: null,
      backupSyncError: null,
      restoring: false,
      restoreSummary: null,
    })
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

describe('the task-9.13 sync-error + restore states', () => {
  test('a status reply carries the schedule/backup sync errors into the paired state', () => {
    const state = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-succeeded' },
      {
        type: 'status',
        status: pairedStatus({
          schedulesSyncError: 'The backend could not be reached. It will retry automatically.',
          backupSyncError: 'The backend rejected the request as malformed.',
        }),
      },
    ])
    expect(state).toMatchObject({
      phase: 'paired',
      schedulesSyncError: 'The backend could not be reached. It will retry automatically.',
      backupSyncError: 'The backend rejected the request as malformed.',
    })
  })

  test('a cleared error on the next poll clears the state (success clears the flag)', () => {
    const errored = pairedState({ schedulesSyncError: 'The backend could not be reached.' })
    const cleared = reduceAccount(errored, { type: 'status', status: pairedStatus() })
    expect(cleared.phase === 'paired' && cleared.schedulesSyncError).toBeNull()
  })

  test('restore-started flips the in-flight flag (and clears a stale summary); polls keep it', () => {
    const restoring = reduceAccount(pairedState(), { type: 'restore-started' })
    expect(restoring.phase === 'paired' && restoring.restoring).toBe(true)
    expect(restoring.phase === 'paired' && restoring.restoreSummary).toBeNull()

    const polled = reduceAccount(restoring, { type: 'status', status: pairedStatus() })
    expect(polled.phase === 'paired' && polled.restoring).toBe(true) // a poll never cancels a restore
  })

  test('restore-finished ok shows the honest summary; another poll keeps it', () => {
    const restoring = reduceAccount(pairedState(), { type: 'restore-started' })
    const done = reduceAccount(restoring, {
      type: 'restore-finished',
      ok: true,
      summary: 'Restored 2 workflows (3 versions) as unapproved drafts — approve to schedule.',
    })
    expect(done.phase === 'paired' && done.restoring).toBe(false)
    expect(done.phase === 'paired' && done.restoreSummary).toBe('Restored 2 workflows (3 versions) as unapproved drafts — approve to schedule.')

    const polled = reduceAccount(done, { type: 'status', status: pairedStatus() })
    expect(polled.phase === 'paired' && polled.restoreSummary).toBe('Restored 2 workflows (3 versions) as unapproved drafts — approve to schedule.')
  })

  test('a restore failure surfaces the error inline (lastSyncError) and resets the flag', () => {
    const restoring = reduceAccount(pairedState(), { type: 'restore-started' })
    const failed = reduceAccount(restoring, { type: 'restore-finished', ok: false, error: 'The backend could not be reached.' })
    expect(failed.phase === 'paired' && failed.restoring).toBe(false)
    expect(failed.phase === 'paired' && failed.lastSyncError).toBe('The backend could not be reached.')
    expect(failed.phase === 'paired' && failed.restoreSummary).toBeNull()
  })

  test('restore events outside the paired phase are ignored', () => {
    expect(reduceAccount(initialAccountState(), { type: 'restore-started' })).toEqual(initialAccountState())
  })

  test('the view exposes the sync errors, the restoring flag and the summary', () => {
    const view = toAccountView(
      pairedState({
        schedulesSyncError: 'Too many requests — the backend is rate-limiting (429).',
        backupSyncError: null,
        restoring: true,
        restoreSummary: null,
      }),
      NOW,
    )
    expect(view.schedulesSyncError).toBe('Too many requests — the backend is rate-limiting (429).')
    expect(view.backupSyncError).toBeNull()
    expect(view.restoring).toBe(true)
  })

  test('the view renders the restore summary line', () => {
    const view = toAccountView(pairedState({ restoreSummary: 'The backup is empty — nothing to restore.' }), NOW)
    expect(view.restoreSummary).toBe('The backup is empty — nothing to restore.')
  })
})

describe('the account-deleted notice (add-account-data-rights)', () => {
  /** The deletion status the background replies with after a loop cleared the pairing on 410. */
  function deletedStatus(seen: boolean): DeliveryStatus {
    return unpairedStatus({ accountDeleted: true, accountDeletedNoticeSeen: seen, lastSyncError: ACCOUNT_DELETED_NOTICE })
  }

  test('a status naming the deletion flips paired → unpaired with the pinned notice', () => {
    const paired = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-succeeded' },
      { type: 'status', status: pairedStatus() },
    ])
    const deleted = reduceAccount(paired, { type: 'status', status: deletedStatus(false) })
    expect(deleted).toEqual({ phase: 'unpaired', error: ACCOUNT_DELETED_NOTICE })
    // The message survives the 2 s polls (seen still false — the panel has
    // not persisted it within the same ticks).
    expect(reduceAccount(deleted, { type: 'status', status: deletedStatus(false) })).toEqual(deleted)
  })

  test('once the panel persisted the seen flag, the notice never re-shows — the unpaired state persists', () => {
    const paired = drive([
      { type: 'pair-submitted', code: 'ABCD-1234' },
      { type: 'pair-succeeded' },
      { type: 'status', status: pairedStatus() },
    ])
    const seen = reduceAccount(paired, { type: 'status', status: deletedStatus(true) })
    expect(seen).toEqual({ phase: 'unpaired', error: null })
    // Later polls keep it that way.
    expect(reduceAccount(seen, { type: 'status', status: deletedStatus(true) })).toEqual(seen)
  })

  test('a panel opened AFTER the deletion still owes the notice — exactly once', () => {
    // Fresh mount (unpaired, no error yet): the first deletion status shows it.
    const noticed = reduceAccount(initialAccountState(), { type: 'status', status: deletedStatus(false) })
    expect(noticed).toEqual({ phase: 'unpaired', error: ACCOUNT_DELETED_NOTICE })
    // The panel persisted seen=true meanwhile; further polls keep the state.
    expect(reduceAccount(noticed, { type: 'status', status: deletedStatus(true) })).toEqual(noticed)
  })

  test('a pairing in flight is never downgraded by a deletion status', () => {
    const pairing = drive([{ type: 'pair-submitted', code: 'ABCD-1234' }])
    expect(reduceAccount(pairing, { type: 'status', status: deletedStatus(false) })).toEqual(pairing)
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
    const view = toAccountView(pairedState({ deviceId: 'dev-42', lastSyncAt: '2026-11-25T08:09:30.000Z', pendingCount: 2 }), NOW)
    expect(view).toMatchObject({ phase: 'paired', deviceId: 'dev-42', lastSyncLabel: 'just now', pendingLabel: '2 results waiting to sync', syncing: false })
  })

  test('never-synced and empty pending render honestly', () => {
    const view = toAccountView(pairedState({ deviceId: 'dev-42', lastSyncAt: null, pendingCount: 0 }), NOW)
    expect(view.lastSyncLabel).toBeNull()
    expect(view.pendingLabel).toBeNull()
  })
})

describe('effectiveBackendOrigin (task 9.12, decision 16)', () => {
  test('falls back to the build-time default when settings name no backend', () => {
    // Vitest runs without the wxt define, so the default IS the placeholder
    // (src/lib/config.ts's typeof seam) — the origin cut feeds `<origin>/*`.
    expect(effectiveBackendOrigin({})).toBe(new URL(DEFAULT_BACKEND_URL).origin)
    expect(effectiveBackendOrigin({ backendUrl: undefined })).toBe(effectiveBackendOrigin({}))
  })

  test('the settings override wins and is cut to its origin (the background resolves the same way)', () => {
    expect(effectiveBackendOrigin({ backendUrl: 'https://bwa.example.com/api/v1' })).toBe('https://bwa.example.com')
    expect(effectiveBackendOrigin({ backendUrl: 'https://bwa.example.com/' })).toBe('https://bwa.example.com')
    expect(effectiveBackendOrigin({ backendUrl: 'http://127.0.0.1:8787' })).toBe('http://127.0.0.1:8787')
  })

  test('an unusable or non-http(s) backend URL yields null (the panel skips the ask)', () => {
    expect(effectiveBackendOrigin({ backendUrl: 'not a url' })).toBeNull()
    expect(effectiveBackendOrigin({ backendUrl: 'chrome-extension://abc/def' })).toBeNull()
  })
})

describe('backendPermissionRefusedText (task 9.12)', () => {
  test('names the action and the origin honestly', () => {
    expect(backendPermissionRefusedText('https://backend.example.invalid', 'pairing')).toBe(
      'The backend site permission was refused — pairing cannot reach https://backend.example.invalid.',
    )
    expect(backendPermissionRefusedText('https://bwa.example.com', 'sync')).toBe(
      'The backend site permission was refused — sync cannot reach https://bwa.example.com.',
    )
    expect(backendPermissionRefusedText('https://bwa.example.com', 'restore')).toBe(
      'The backend site permission was refused — restore cannot reach https://bwa.example.com.',
    )
  })
})

describe('the unpaired notes', () => {
  test('the store build, which has no AI, does not mention it', () => {
    expect(Object.values(pairingNotes(true)).join(' ')).not.toMatch(/\bAI\b/)
    expect(pairingNotes(false).optional).toMatch(/\bAI\b/)
  })
})
