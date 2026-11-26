/**
 * Pure Account/Pairing logic (task 8.3): the state machine behind the side
 * panel's Account section — `unpaired → pairing → paired`, with honest
 * inline errors, driven by the background's replies and the delivery-status
 * poll. Like approval-logic.ts, every transition is a pure function of
 * (state, event) so vitest can pin the machine in plain Node. No react, no
 * messaging, no `chrome.*`.
 */

import type { DeliveryStatus } from '../../lib/protocol'
import { formatRelativeTime } from './view-model'

/** The pairing code's shape, quoted in hints and honest errors. */
export const PAIRING_CODE_HINT = 'XXXX-XXXX'

/* ------------------------------------------------------------------ */
/* State                                                                */
/* ------------------------------------------------------------------ */

export type AccountState =
  /** No device token: the code input shows; `error` is the honest inline error (pairing failure or revocation). */
  | { phase: 'unpaired'; error: string | null }
  /** A pair request is in flight; the input is disabled and the button says so. */
  | { phase: 'pairing'; code: string }
  /** Paired: device id, last sync, pending count; `syncing` is the optimistic in-flight flag. */
  | {
      phase: 'paired'
      /** null until a delivery-status reply names it (the optimistic pair-success moment). */
      deviceId: string | null
      lastSyncAt: string | null
      lastSyncError: string | null
      pendingCount: number
      syncing: boolean
    }

export function initialAccountState(): AccountState {
  return { phase: 'unpaired', error: null }
}

/* ------------------------------------------------------------------ */
/* Events                                                               */
/* ------------------------------------------------------------------ */

export type AccountEvent =
  /** The poll/delivery-status reply arrived (null: the background did not answer). */
  | { type: 'status'; status: DeliveryStatus | null }
  /** The user submitted the code input. */
  | { type: 'pair-submitted'; code: string }
  /** The background paired the device (token stored). */
  | { type: 'pair-succeeded' }
  /** The background refused or failed: `message` is the honest error text. */
  | { type: 'pair-failed'; message: string }
  /** A sync-now request went out. */
  | { type: 'sync-started' }
  /** The sync reply arrived (`error` when not ok). */
  | { type: 'sync-finished'; ok: boolean; error?: string }

/** The backend's truth: paired with a device id, or not. */
function isStatusPaired(status: DeliveryStatus): boolean {
  return status.paired && typeof status.deviceId === 'string' && status.deviceId !== ''
}

/**
 * The machine. The backend's STATUS is authoritative for which phase the
 * section sits in — except while a pair request is in flight (an in-flight
 * request outranks a stale poll), and a status arriving mid-pairing that
 * already says paired jumps ahead of the slow reply.
 */
export function reduceAccount(state: AccountState, event: AccountEvent): AccountState {
  switch (event.type) {
    case 'status': {
      if (event.status === null) return state // no answer: keep whatever the local state says
      const status = event.status
      if (isStatusPaired(status)) {
        return {
          phase: 'paired',
          deviceId: status.deviceId ?? null,
          lastSyncAt: status.lastSyncAt,
          lastSyncError: status.lastSyncError,
          pendingCount: status.pendingCount,
          // The in-flight flag is local: a poll never cancels a visible sync.
          syncing: state.phase === 'paired' ? state.syncing : false,
        }
      }
      // Unpaired per the backend. A pairing in flight decides its own fate;
      // an unpaired phase STAYS (its inline error — a failed pair attempt or
      // the revocation notice — must survive the 2 s status polls).
      if (state.phase === 'pairing') return state
      if (state.phase === 'paired') {
        // A revoke (401) flips the device back to unpaired — show why.
        return { phase: 'unpaired', error: status.lastSyncError }
      }
      return state
    }
    case 'pair-submitted': {
      const code = event.code.trim()
      if (code === '') {
        return { phase: 'unpaired', error: `Enter the pairing code shown in the web app (format ${PAIRING_CODE_HINT}).` }
      }
      return { phase: 'pairing', code }
    }
    case 'pair-succeeded':
      if (state.phase !== 'pairing') return state
      // Optimistic: the next status poll fills id/sync fields in seconds.
      return { phase: 'paired', deviceId: null, lastSyncAt: null, lastSyncError: null, pendingCount: 0, syncing: true }
    case 'pair-failed':
      if (state.phase !== 'pairing') return state
      return { phase: 'unpaired', error: event.message }
    case 'sync-started':
      if (state.phase !== 'paired') return state
      return { ...state, syncing: true }
    case 'sync-finished': {
      if (state.phase !== 'paired') return state
      if (event.ok) return { ...state, syncing: false, lastSyncError: null }
      return { ...state, syncing: false, ...(event.error !== undefined ? { lastSyncError: event.error } : {}) }
    }
  }
}

/* ------------------------------------------------------------------ */
/* View                                                                 */
/* ------------------------------------------------------------------ */

export interface AccountView {
  phase: AccountState['phase']
  /** Pairing request in flight (the Pair button is disabled and says so). */
  pairing: boolean
  /** The code input's disabled state (pairing in flight). */
  inputDisabled: boolean
  /** The backend-assigned device id, or null before the first status names it. */
  deviceId: string | null
  /** "Last synced 5 min ago" — null when nothing was ever delivered. */
  lastSyncLabel: string | null
  /** "2 results waiting to sync" — null when the outbox is empty. */
  pendingLabel: string | null
  /** The honest inline error (pairing failure, revocation, failed sync). */
  error: string | null
  /** A sync-now request is in flight. */
  syncing: boolean
}

export function toAccountView(state: AccountState, now: Date): AccountView {
  if (state.phase === 'unpaired') {
    return { phase: 'unpaired', pairing: false, inputDisabled: false, deviceId: null, lastSyncLabel: null, pendingLabel: null, error: state.error, syncing: false }
  }
  if (state.phase === 'pairing') {
    return { phase: 'pairing', pairing: true, inputDisabled: true, deviceId: null, lastSyncLabel: null, pendingLabel: null, error: null, syncing: false }
  }
  return {
    phase: 'paired',
    pairing: false,
    inputDisabled: false,
    deviceId: state.deviceId,
    lastSyncLabel: state.lastSyncAt === null ? null : formatRelativeTime(state.lastSyncAt, now),
    pendingLabel: state.pendingCount === 0 ? null : `${state.pendingCount} ${state.pendingCount === 1 ? 'result' : 'results'} waiting to sync`,
    error: state.lastSyncError,
    syncing: state.syncing,
  }
}
