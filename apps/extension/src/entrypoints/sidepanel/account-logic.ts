/**
 * Pure Account/Pairing logic (task 8.3): the state machine behind the side
 * panel's Account section — `unpaired → pairing → paired`, with honest
 * inline errors, driven by the background's replies and the delivery-status
 * poll. Like approval-logic.ts, every transition is a pure function of
 * (state, event) so vitest can pin the machine in plain Node. No react, no
 * messaging, no `chrome.*`.
 */

import type { DeliveryStatus } from '../../lib/protocol'
import { ACCOUNT_DELETED_NOTICE } from '../../lib/backend'
import { resolveBackendUrl } from '../../lib/config'
import { formatRelativeTime } from './view-model'

/** Re-exported for the panel component and its tests — the pinned one-time notice (add-account-data-rights). */
export { ACCOUNT_DELETED_NOTICE }

/** The pairing code's shape, quoted in hints and honest errors. */
export const PAIRING_CODE_HINT = 'XXXX-XXXX'

/* ------------------------------------------------------------------ */
/* Local-only mode (task 1.4 of add-store-thin-build, decision 5)        */
/* ------------------------------------------------------------------ */

/**
 * Pairing is OFFERED, never required for running workflows (design decision 5
 * of add-store-thin-build: the device is the source of truth; pairing adds
 * backup and email notices). Building with our AI does need an account, so the
 * text says so (add-ai-led-building 2.5).
 * These strings frame the unpaired state that way and carry the explicit
 * skip action; the collapsed expander keeps pairing discoverable without
 * nagging. The store build has no AI, so its two notes do not speak of it.
 */
export const PAIRING_OPTIONAL_NOTE =
  'Running your workflows works without an account. Building one with our AI needs a free account; pairing also adds backup and email notices.'
export const PAIRING_SKIP_LABEL = 'Skip — keep this device local-only'
export const PAIRING_DISMISSED_HEADLINE = 'This device stays local-only'
export const PAIRING_DISMISSED_NOTE =
  'Runs and schedules stay on this device. Building with our AI needs a free account; backup and email notices do too.'
export const PAIRING_REOPEN_LABEL = 'Pairing options'
export const STORE_PAIRING_OPTIONAL_NOTE =
  'Running your workflows works without an account. Pairing adds backup and email notices.'
export const STORE_PAIRING_DISMISSED_NOTE =
  'Runs and schedules stay on this device. Backup and email notices need an account.'

/** The two notes of the unpaired state, for the build that is running. */
export function pairingNotes(storeBuild: boolean): { optional: string; dismissed: string } {
  return storeBuild
    ? { optional: STORE_PAIRING_OPTIONAL_NOTE, dismissed: STORE_PAIRING_DISMISSED_NOTE }
    : { optional: PAIRING_OPTIONAL_NOTE, dismissed: PAIRING_DISMISSED_NOTE }
}

/**
 * Whether the unpaired state's pairing form is collapsed to the expander:
 * only when the stored preference says dismissed AND the user has not
 * re-opened it in this panel session. An inline error (a failed pair
 * attempt, a revocation notice) always forces the form open — an honest
 * error must never hide behind a collapsed form.
 */
export function isPairingFormCollapsed(input: {
  /** The persisted `settings.pairingDismissed` preference. */
  dismissed: boolean
  /** The user re-opened pairing in this panel session (local, not persisted). */
  reopened: boolean
  /** The honest inline error, when present. */
  error: string | null
}): boolean {
  return input.dismissed && !input.reopened && input.error === null
}

/* ------------------------------------------------------------------ */
/* The backend-origin permission ask (task 9.12, decision 16)           */
/* ------------------------------------------------------------------ */

/**
 * The origin the backend actually sits at (task 9.12, decision 16's pairing
 * user path): the same `settings.backendUrl ?? DEFAULT_BACKEND_URL`
 * resolution the background's fetch paths use (`resolveBackendUrl`), cut to
 * its origin — `permissions.request` grants `<origin>/*`, not bare URLs,
 * and the manifest deliberately carries zero install-time host permissions.
 * Null when the URL cannot be parsed or is not an http(s) origin: the panel
 * then skips the ask entirely and the background stays the validator of
 * last resort (its fetch surfaces the honest network error).
 */
export function effectiveBackendOrigin(settings: { backendUrl?: string }): string | null {
  let url: URL
  try {
    url = new URL(resolveBackendUrl(settings.backendUrl))
  } catch {
    return null
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
}

/**
 * The honest inline text when the origin grant is refused in the click —
 * the pair/sync/restore message is NOT sent (the service worker could not
 * fetch the origin anyway) and the refusal names the action and the origin.
 */
export function backendPermissionRefusedText(origin: string, action: 'pairing' | 'sync' | 'restore'): string {
  return `The backend site permission was refused — ${action} cannot reach ${origin}.`
}

/* ------------------------------------------------------------------ */
/* State                                                                */
/* ------------------------------------------------------------------ */

export type AccountState =
  /** No device token: the code input shows; `error` is the honest inline error (pairing failure or revocation). */
  | { phase: 'unpaired'; error: string | null }
  /** A pair request is in flight; the input is disabled and the button says so. */
  | { phase: 'pairing'; code: string }
  /** Paired: device id, last sync, pending count, the sync loops' errors and the restore state; `syncing`/`restoring` are the optimistic in-flight flags. */
  | {
      phase: 'paired'
      /** null until a delivery-status reply names it (the optimistic pair-success moment). */
      deviceId: string | null
      lastSyncAt: string | null
      lastSyncError: string | null
      pendingCount: number
      syncing: boolean
      /** The schedule-registration sync's last failure (task 9.13); null when fine. */
      schedulesSyncError: string | null
      /** The account-backup push's last failure (task 9.13); null when fine. */
      backupSyncError: string | null
      /** A restore-from-backup request is in flight. */
      restoring: boolean
      /** The last restore's honest summary line ("restored N workflows as drafts — approve to schedule"). */
      restoreSummary: string | null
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
  /** A restore-from-backup request went out (task 9.13). */
  | { type: 'restore-started' }
  /** The restore reply arrived: `summary` is the honest result line (`error` when not ok). */
  | { type: 'restore-finished'; ok: boolean; summary?: string; error?: string }

/** The backend's truth: paired with a device id, or not. */
function isStatusPaired(status: DeliveryStatus): boolean {
  return status.paired && typeof status.deviceId === 'string' && status.deviceId !== ''
}

/** Local restore state survives the 2 s polls (a poll never cancels a restore). */
function pairedFromStatus(status: DeliveryStatus, previous: AccountState | { phase: 'pairing'; code: string } | { phase: 'unpaired'; error: string | null }) {
  const wasPaired = previous.phase === 'paired'
  return {
    phase: 'paired' as const,
    deviceId: status.deviceId ?? null,
    lastSyncAt: status.lastSyncAt,
    lastSyncError: status.lastSyncError,
    pendingCount: status.pendingCount,
    // The in-flight flags are local: a poll never cancels a visible sync/restore.
    syncing: wasPaired ? previous.syncing : false,
    schedulesSyncError: status.schedulesSyncError,
    backupSyncError: status.backupSyncError,
    restoring: wasPaired ? previous.restoring : false,
    restoreSummary: wasPaired ? previous.restoreSummary : null,
  }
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
        return pairedFromStatus(status, state)
      }
      // Unpaired per the backend. A pairing in flight decides its own fate;
      // an unpaired phase STAYS (its inline error — a failed pair attempt or
      // the revocation notice — must survive the 2 s status polls).
      if (state.phase === 'pairing') return state
      // The account-DELETED notice (add-account-data-rights): the pinned
      // message replaces the generic revocation text while the backend flags
      // the deletion AND the panel has not yet persisted that the notice was
      // seen (the seen flag arrives on the same status). Once shown, the
      // panel writes `accountDeletedNoticeSeen: true`; later polls/re-opens
      // keep the unpaired state but never repeat the notice — including via
      // `lastSyncError`, which the 410 loops also set to the pinned text.
      const deletionNoticeDue = status.accountDeleted && !status.accountDeletedNoticeSeen
      const unpairedError = deletionNoticeDue
        ? ACCOUNT_DELETED_NOTICE
        : status.lastSyncError === ACCOUNT_DELETED_NOTICE
          ? null
          : status.lastSyncError
      if (state.phase === 'paired') {
        // A revoke (401) flips the device back to unpaired — show why.
        return { phase: 'unpaired', error: unpairedError }
      }
      if (deletionNoticeDue && state.error !== ACCOUNT_DELETED_NOTICE) {
        // A panel opened AFTER the deletion (the 410 landed while it was
        // closed) still owes the user the notice — exactly once.
        return { phase: 'unpaired', error: ACCOUNT_DELETED_NOTICE }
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
      return {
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
      }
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
    case 'restore-started':
      if (state.phase !== 'paired') return state
      return { ...state, restoring: true, restoreSummary: null }
    case 'restore-finished': {
      if (state.phase !== 'paired') return state
      if (event.ok) {
        return { ...state, restoring: false, ...(event.summary !== undefined ? { restoreSummary: event.summary } : {}) }
      }
      return {
        ...state,
        restoring: false,
        // The honest inline error rides the same field the sync failures use.
        ...(event.error !== undefined ? { lastSyncError: event.error } : {}),
      }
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
  /** The honest inline error (pairing failure, revocation, failed sync or restore). */
  error: string | null
  /** A sync-now request is in flight. */
  syncing: boolean
  /** The schedule-registration sync's last failure (task 9.13); null when fine. */
  schedulesSyncError: string | null
  /** The account-backup push's last failure (task 9.13); null when fine. */
  backupSyncError: string | null
  /** A restore-from-backup request is in flight. */
  restoring: boolean
  /** The last restore's honest summary line; null before the first restore. */
  restoreSummary: string | null
}

export function toAccountView(state: AccountState, now: Date): AccountView {
  if (state.phase === 'unpaired') {
    return { phase: 'unpaired', pairing: false, inputDisabled: false, deviceId: null, lastSyncLabel: null, pendingLabel: null, error: state.error, syncing: false, schedulesSyncError: null, backupSyncError: null, restoring: false, restoreSummary: null }
  }
  if (state.phase === 'pairing') {
    return { phase: 'pairing', pairing: true, inputDisabled: true, deviceId: null, lastSyncLabel: null, pendingLabel: null, error: null, syncing: false, schedulesSyncError: null, backupSyncError: null, restoring: false, restoreSummary: null }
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
    schedulesSyncError: state.schedulesSyncError,
    backupSyncError: state.backupSyncError,
    restoring: state.restoring,
    restoreSummary: state.restoreSummary,
  }
}
