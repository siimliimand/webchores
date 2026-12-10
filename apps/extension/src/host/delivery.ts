/**
 * The delivery flush loop (task 8.3): the outbox → backend pipeline.
 *
 * ALARMS (all one-shot, MV3-friendly — they are rebuilt on worker start):
 * - `outbox-flush` every 15 MINUTES (re-armed after EVERY attempt — the
 *   fixed cadence IS the v1 backoff; no exponential machinery: a persistent
 *   failure re-tries every 15 min, which the soak data can revisit);
 * - `outbox-flush-soon` 30 SECONDS after any enqueue (a DEBOUNCE that
 *   batches bursts; armed IF-ABSENT so a burst cannot postpone it forever);
 * - a flush attempt on every SERVICE-WORKER START (catch-up — entries that
 *   piled up while the worker was dead deliver on revival).
 *
 * BATCHING: each attempt sends ALL pending entries in batches of up to
 * `OUTBOX_FLUSH_BATCH_SIZE`, looping until the outbox is empty or the FIRST
 * failure. On success the delivered entries are cleared by id (the backend
 * is idempotent per entry id, so a re-delivery after a lost response is
 * safe); on failure the entries stay and the next alarm retries them.
 *
 * PAIRING: an unpaired device (no stored token) SKIPS ingest — there is
 * nothing to authenticate with; the pair-then-flush path (the panel's Pair
 * button triggers a flush) delivers everything accumulated. On a 401 the
 * stored token is cleared and the `paired: false` status set (the panel
 * reflects it); entries stay queued for the next pairing.
 *
 * ATTACHMENTS (add-email-file-attachments task 3.2): `attachment-upload`
 * entries ride the SAME queue and cadence, delivered strictly in order —
 * a run's result entry goes first, then its file. Each attachment entry is
 * one endpoint call (get bytes from the offscreen store → POST
 * /runs/attachments → delete the local copy on 2xx); the entry is the
 * upload's once-token and is removed only on a 2xx (or a permanent 413, or
 * a 402 plan-required — add-billing), so a network failure keeps it for the
 * next alarm.
 *
 * ISOLATION: delivery is a pure background concern. Runs are NEVER blocked
 * by it — the only coupling to the run flow is the fire-and-forget enqueue
 * hook (`setOutboxEnqueuedListener`), and nothing here touches run state.
 *
 * BADGE (documented v1 decision): a flush is user-visible ONLY through the
 * panel's Account section (`lastSyncAt`/`lastSyncError`). The toolbar badge
 * stays a run-state signal — nothing is applied after a flush unless a
 * later task asks for a repeated-failure indicator.
 */

import { ACCOUNT_DELETED_NOTICE, BackendError, backendErrorText, createBackendClient, isAccountDeletedError, isPlanRequiredError, isUnauthorizedError, retryableFailureReason, toIngestEntry, type BackendClient, type IngestEntry } from '../lib/backend'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { isOffscreenToBackground } from '../lib/protocol'
import {
  clearPlanCache,
  isPairedSettings,
  isRunResultOutboxEntry,
  loadPlan,
  loadResultOutbox,
  loadSettings,
  markOutboxAttempts,
  patchPlanEntitlement,
  recordPlanUpgradeNotice,
  removeOutboxEntries,
  updateSettings,
  type AttachmentUploadOutboxEntry,
  type OutboxEntry,
} from '../lib/stores'
import type { AlarmsDep } from './types'

/* ------------------------------------------------------------------ */
/* Alarm names + tuning constants                                       */
/* ------------------------------------------------------------------ */

/** The 15-minute flush cadence (`outbox-flush`), re-armed after each attempt. */
export const OUTBOX_FLUSH_ALARM = 'outbox-flush'
/** The 30-second post-enqueue debounce (`outbox-flush-soon`). */
export const OUTBOX_FLUSH_DEBOUNCE_ALARM = 'outbox-flush-soon'

export const OUTBOX_FLUSH_INTERVAL_MS = 15 * 60 * 1000
export const OUTBOX_FLUSH_DEBOUNCE_MS = 30 * 1000
/** Entries per ingest call; the loop keeps going until the outbox is empty. */
export const OUTBOX_FLUSH_BATCH_SIZE = 50

/* ------------------------------------------------------------------ */
/* Watch change lines vs the plan (add-billing task 4.2)                */
/* ------------------------------------------------------------------ */

/** True when a wire entry carries Watch change lines (only run results can). */
function hasChangeLines(entry: IngestEntry): boolean {
  return entry.kind !== 'sign-in-email' && entry.changeLines !== undefined
}

/**
 * One wire entry WITHOUT its `changeLines` (add-billing): the changed-item
 * LINES are the gated feature (entitlement `watchEmails`) — the run result
 * itself and its counts are not, and ingest is never refused for the plan.
 * The STORED outbox entries keep their lines: a batch stripped before a send
 * (the cache said no) can deliver its lines after an upgrade without
 * re-recording anything; the lines die only with the entries.
 */
function stripWireChangeLines(entry: IngestEntry): IngestEntry {
  if (entry.kind === 'sign-in-email' || entry.changeLines === undefined) return entry
  const rest: IngestEntry = { ...entry }
  delete rest.changeLines
  return rest
}

/* ------------------------------------------------------------------ */
/* Outcomes                                                             */
/* ------------------------------------------------------------------ */

export type FlushOutcome =
  | { outcome: 'empty' }
  | { outcome: 'unpaired' }
  | { outcome: 'delivered'; accepted: number; remaining: number; clearedIds: string[] }
  | { outcome: 'unauthorized' }
  | { outcome: 'account-deleted' }
  | { outcome: 'failed'; reason: 'network' | 'server' | 'rate-limited' | 'bad-request'; message: string }

/* ------------------------------------------------------------------ */
/* The delivery module                                                  */
/* ------------------------------------------------------------------ */

export interface DeliveryDeps {
  /** Injected clock. */
  now(): Date
  alarms: AlarmsDep
  /** Injectable fetch (tests). Default: the ambient fetch (the service worker). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Test seam for the base URL; default: the settings' backendUrl ?? DEFAULT_BACKEND_URL. */
  backendUrl?: string
  /**
   * Background → offscreen runtime.sendMessage (add-email-file-attachments
   * task 3.2): the attachment uploads fetch their bytes from the offscreen
   * store through it and delete the copy after the 2xx. The background's
   * wiring ensures the offscreen document exists first (MV3 may have closed
   * it since the capture); tests inject fakes. Absent → attachment entries
   * cannot fetch their bytes and stay queued (logged loudly).
   */
  sendMessage?: (message: unknown) => Promise<unknown>
}

export interface Delivery {
  /**
   * The flush attempt: send every pending entry in batches until empty or
   * first failure. No alarms touched — callers arm.
   */
  flushNow(): Promise<FlushOutcome>
  /**
   * `chrome.alarms.onAlarm` handler for both delivery alarms: flush, then
   * re-arm the 15-minute cadence. Returns null for alarms this module does
   * not own.
   */
  handleFlushAlarm(name: string): Promise<FlushOutcome | null>
  /**
   * Service-worker start path (task 8.3 catch-up): make sure the 15-minute
   * alarm is pending, then attempt one flush of whatever piled up.
   */
  onWorkerStart(): Promise<FlushOutcome>
  /** The outbox enqueue hook's arm: schedule the 30 s debounce, if not pending. */
  onEnqueued(): void
}

export function createDelivery(deps: DeliveryDeps): Delivery {
  /** Arm the next 15-minute flush (one-shot; re-armed after every attempt). */
  function armNextFlush(): void {
    deps.alarms.create(OUTBOX_FLUSH_ALARM, { when: deps.now().getTime() + OUTBOX_FLUSH_INTERVAL_MS })
  }

  /** Arm the debounce alarm only when none is pending (a burst must not postpone a flush forever). */
  async function armDebounceIfAbsent(): Promise<void> {
    if (deps.alarms.get !== undefined) {
      const pending = await deps.alarms.get(OUTBOX_FLUSH_DEBOUNCE_ALARM)
      if (pending !== undefined) return
    }
    deps.alarms.create(OUTBOX_FLUSH_DEBOUNCE_ALARM, { when: deps.now().getTime() + OUTBOX_FLUSH_DEBOUNCE_MS })
  }

  function flushNow(): Promise<FlushOutcome> {
    return (async () => {
      const settings = await loadSettings()
      if (!isPairedSettings(settings)) {
        // Unpaired: nothing to authenticate with. Entries stay queued; the
        // pair-then-flush path delivers everything accumulated.
        return { outcome: 'unpaired' }
      }
      const backendUrl = deps.backendUrl ?? settings.backendUrl ?? DEFAULT_BACKEND_URL
      const backend = createBackendClient({ backendUrl, fetch: deps.fetch, token: async () => settings.deviceToken ?? null })
      // add-billing ("limits hold offline"): the cached entitlements gate the
      // WATCH CHANGE LINES before the first send — a batch whose lines the
      // plan does not cover is stripped LOCALLY (no refused round trip; the
      // offline cache IS the answer, billing spec "Limits hold offline").
      // Ingest itself is never gated, so nothing else here consults the plan.
      const plan = await loadPlan()
      // Unknown plan (no contact yet) → send the lines; the backend gates.
      const linesAllowed = !plan.paired || !plan.known || plan.entitlements.watchEmails

      const clearedIds: string[] = []
      let acceptedTotal = 0
      for (;;) {
        const outbox = await loadResultOutbox()
        if (outbox.length === 0) break
        // add-email-file-attachments (task 3.2): an attachment-upload entry
        // at the HEAD of the queue is delivered on its own — its order
        // behind the run-result entry is the contract (the notice's run
        // arrives before its file), and it is not an ingest entry at all
        // but its own endpoint call.
        const head = outbox[0]
        if (head !== undefined && !isRunResultOutboxEntry(head) && head.kind === 'attachment-upload') {
          const handled = await deliverAttachmentEntry(backend, head)
          if (handled.removed) {
            acceptedTotal += 1
            clearedIds.push(head.id)
          } else {
            return handled.stop // unauthorized / account-deleted / failed: same semantics as the ingest path
          }
          continue
        }
        // The ingest batch collects IN-ORDER run entries and STOPS at the
        // first attachment entry (that one's turn comes when it reaches the
        // head) — a batch that skipped past it would deliver later results
        // before an earlier attachment.
        const batch: OutboxEntry[] = []
        for (const entry of outbox) {
          if (batch.length >= OUTBOX_FLUSH_BATCH_SIZE) break
          if (!isRunResultOutboxEntry(entry) && entry.kind === 'attachment-upload') break
          batch.push(entry)
        }
        const wire: IngestEntry[] = []
        const undeliverable: string[] = []
        for (const entry of batch) {
          const mapped = toIngestEntry(entry)
          if (mapped === null) undeliverable.push(entry.id)
          else wire.push(mapped)
        }
        if (undeliverable.length > 0) {
          // Internal statuses are never recorded into the outbox; hitting
          // this is a writer bug. Loudly drop — keeping them would stall the
          // loop forever, and they carry nothing the backend may hold.
          console.error('[bwa] dropping outbox entries with non-reportable statuses', undeliverable)
          await removeOutboxEntries(undeliverable)
          continue
        }
        if (wire.length === 0) break // defensive: an all-empty batch cannot advance otherwise
        // add-billing: strip the change lines up front when the plan does
        // not cover them (the offline gate), recording the upgrade prompt
        // once. The batch still delivers — only the lines stay home.
        const batchHasLines = wire.some(hasChangeLines)
        let sendWire = linesAllowed || !batchHasLines ? wire : wire.map(stripWireChangeLines)
        if (sendWire !== wire) await recordPlanUpgradeNotice('watchEmails', deps.now().toISOString())
        for (;;) {
          try {
            const { accepted } = await backend.ingest(sendWire)
            acceptedTotal += accepted
            const ids = wire.map((entry) => entry.id)
            clearedIds.push(...ids)
            await removeOutboxEntries(ids)
            break
          } catch (error) {
            // add-billing, the RUNTIME answer: the cache was stale (or
            // absent) and the backend answered 402 plan-required/watchEmails
            // for a batch that still carried lines. The lines learn `false`
            // in the cache, the upgrade prompt is recorded once, and the
            // SAME batch re-delivers WITHOUT the lines — the run results
            // must always land (ingest is never gated; entries are
            // idempotent per id, so the re-delivery is safe).
            if (isPlanRequiredError(error, 'watchEmails') && sendWire.some(hasChangeLines)) {
              await patchPlanEntitlement('watchEmails', false)
              await recordPlanUpgradeNotice('watchEmails', deps.now().toISOString())
              sendWire = sendWire.map(stripWireChangeLines)
              continue
            }
            if (isAccountDeletedError(error)) {
              // The account itself was DELETED (410 account-deleted,
              // add-account-data-rights): clear the pairing exactly like the
              // 401 path below, plus flag the deletion for the panel's
              // one-time notice. The unpaired no-op IS the stop-calling
              // mechanism — the local schedules, alarms and run stores are
              // deliberately untouched, so this computer keeps running its
              // workflows with zero backend contact.
              // `accountDeletedNoticeSeen: false` re-arms the panel notice
              // for a fresh deletion. The plan cache dies with the pairing
              // (add-billing).
              await clearPlanCache()
              await updateSettings({
                deviceToken: undefined,
                paired: false,
                accountDeleted: true,
                accountDeletedNoticeSeen: false,
                lastSyncError: ACCOUNT_DELETED_NOTICE,
              })
              return { outcome: 'account-deleted' }
            }
            if (isUnauthorizedError(error)) {
              // Token revoked: clear it and reflect `paired: false` in the
              // panel; entries stay queued for the next pairing. The plan
              // cache dies with the pairing (add-billing). A 402
              // plan-required NEVER lands here — it is answered above (and
              // a 402 for another entitlement on ingest would be a backend
              // contract bug: it falls to the honest retryable failure
              // below and never unpairs).
              await clearPlanCache()
              await updateSettings({
                deviceToken: undefined,
                paired: false,
                lastSyncError: 'Device access was revoked by the backend — pair this device again.',
              })
              return { outcome: 'unauthorized' }
            }
            // `kind` cannot be 'unauthorized' or 'account-deleted' here (both
            // handled above); the mapping keeps the outcome type honest regardless.
            // ('too-large' cannot occur on ingest — attachments POST elsewhere —
            // but the widened BackendErrorKind union must still narrow.)
            const reason = retryableFailureReason(error)
            const message = backendErrorText(error)
            await markOutboxAttempts(batch.map((entry) => entry.id))
            await updateSettings({ lastSyncError: message })
            return { outcome: 'failed', reason, message }
          }
        }
      }

      if (clearedIds.length > 0) {
        await updateSettings({ lastSyncAt: deps.now().toISOString(), lastSyncError: undefined })
        return { outcome: 'delivered', accepted: acceptedTotal, remaining: (await loadResultOutbox()).length, clearedIds }
      }
      return { outcome: 'empty' }
    })()
  }

  /**
   * Delivers ONE attachment-upload entry (add-email-file-attachments task
   * 3.2): get-attachment from the offscreen store → uploadAttachment → on a
   * 2xx remove the entry AND delete the local IndexedDB copy (the copy dies
   * only after the backend confirms — the offline spec scenario). The entry
   * is the once-token: it is removed ONLY on success or a permanent refusal,
   * so a network failure keeps it (markOutboxAttempts) and the existing
   * 15-minute cadence + 30-second debounce retries it — no spin-retrying
   * inside one flush. A 413 (defensive: the extension pre-caps at 10 MB) is
   * permanent: the entry is dropped and the local copy deleted.
   */
  async function deliverAttachmentEntry(backend: BackendClient, entry: AttachmentUploadOutboxEntry): Promise<{ removed: true } | { removed: false; stop: FlushOutcome }> {
    // 1. The bytes from the offscreen store.
    if (deps.sendMessage === undefined) {
      console.error('[bwa] no offscreen bridge configured — the attachment upload stays queued')
      await markOutboxAttempts([entry.id])
      return { removed: false, stop: { outcome: 'failed', reason: 'network', message: 'The attachment bytes could not be read (no offscreen bridge).' } }
    }
    let bytesBase64: string | null = null
    try {
      const reply = await deps.sendMessage({ type: 'get-attachment', runId: entry.runId, stepId: entry.stepId })
      if (isOffscreenToBackground(reply) && reply.type === 'get-attachment-result' && reply.found === true && typeof reply.base64 === 'string') {
        bytesBase64 = reply.base64
      }
    } catch (error) {
      // The offscreen page could not be reached/ensured: retryable, like a
      // network failure — the entry stays and the next alarm tries again.
      const message = `The attachment bytes could not be read: ${error instanceof Error ? error.message : String(error)}`
      await markOutboxAttempts([entry.id])
      await updateSettings({ lastSyncError: message })
      return { removed: false, stop: { outcome: 'failed', reason: 'network', message } }
    }
    if (bytesBase64 === null) {
      // The store lost the bytes: either the offscreen store refused a
      // capture after the ref was written (ref-first ordering closes the
      // report race — see the hooks' keepAttachment) or the store itself
      // was wiped. The entry could never succeed, so keeping it would
      // stall the queue forever: drop it and log loudly; the notice's
      // explanation is the backend's concern.
      console.error(`[bwa] attachment bytes for ${entry.runId}:${entry.stepId} are gone — dropping the upload entry`)
      await removeOutboxEntries([entry.id])
      return { removed: true }
    }

    // 2. The upload (idempotent per run+step server-side).
    try {
      await backend.uploadAttachment({
        runId: entry.runId,
        stepId: entry.stepId,
        filename: entry.filename,
        mime: entry.mime,
        bytesBase64,
      })
    } catch (error) {
      if (isAccountDeletedError(error)) {
        // Mirror the ingest path's 410 handling (add-account-data-rights):
        // clear the pairing, flag the deletion; the entry stays queued.
        // The plan cache dies with the pairing (add-billing).
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          accountDeleted: true,
          accountDeletedNoticeSeen: false,
          lastSyncError: ACCOUNT_DELETED_NOTICE,
        })
        return { removed: false, stop: { outcome: 'account-deleted' } }
      }
      if (isUnauthorizedError(error)) {
        // Token revoked: the existing unpair handling applies — the entry
        // stays queued for the next pairing. The plan cache dies with the
        // pairing (add-billing); a 402 plan-required NEVER lands here (it
        // is the permanent feature answer just below).
        await clearPlanCache()
        await updateSettings({
          deviceToken: undefined,
          paired: false,
          lastSyncError: 'Device access was revoked by the backend — pair this device again.',
        })
        return { removed: false, stop: { outcome: 'unauthorized' } }
      }
      if (error instanceof BackendError && error.kind === 'too-large') {
        // Defensive (the hook pre-caps at 10 MB): a 413 is permanent for
        // this upload — drop the entry, delete the local copy, log.
        console.error(`[bwa] backend refused the attachment for ${entry.runId}:${entry.stepId} as too large — dropping entry and local copy`)
        await removeOutboxEntries([entry.id])
        void deps.sendMessage({ type: 'delete-attachment', runId: entry.runId, stepId: entry.stepId }).catch(() => {})
        return { removed: true }
      }
      if (isPlanRequiredError(error)) {
        // add-billing: a 402 plan-required is a PERMANENT feature answer,
        // handled exactly like the 413 above — the entry is dropped (never
        // retried) and the local copy deleted, because the notice itself
        // already went out (the run result lands first) and the file can
        // only follow once the plan does. The pairing and the local stores
        // are untouched, and the upgrade prompt is recorded once for the
        // panel (the choice point — the attach disclosure — may be long
        // gone). ANY entitlement name matches here: attachments is the only
        // gated feature the endpoint guards, and an unexpected name is
        // still a permanent answer for this upload.
        await patchPlanEntitlement('attachments', false)
        await recordPlanUpgradeNotice('attachments', deps.now().toISOString())
        await removeOutboxEntries([entry.id])
        void deps.sendMessage({ type: 'delete-attachment', runId: entry.runId, stepId: entry.stepId }).catch(() => {})
        return { removed: true }
      }
      // Network/server/4xx: retryable — the entry stays, next alarm retries.
      const reason = retryableFailureReason(error)
      const message = backendErrorText(error)
      await markOutboxAttempts([entry.id])
      await updateSettings({ lastSyncError: message })
      return { removed: false, stop: { outcome: 'failed', reason, message } }
    }

    // 3. 2xx: the outbox entry is removed AND the local copy deleted — in
    // that order, so a crash between them re-POSTs (deduped server-side)
    // rather than orphans bytes that would never upload.
    await removeOutboxEntries([entry.id])
    try {
      await deps.sendMessage({ type: 'delete-attachment', runId: entry.runId, stepId: entry.stepId })
    } catch (error) {
      // Best-effort: the upload succeeded; a leaked local copy is bounded
      // (≤10 MB, one per run) and the next upload of the same key overwrites.
      console.error('[bwa] deleting the delivered attachment copy failed', error)
    }
    return { removed: true }
  }

  return {
    flushNow,

    async handleFlushAlarm(name: string): Promise<FlushOutcome | null> {
      if (name !== OUTBOX_FLUSH_ALARM && name !== OUTBOX_FLUSH_DEBOUNCE_ALARM) return null
      const outcome = await flushNow()
      // Re-arm AFTER the attempt (success or failure): the 15-minute
      // cadence restarts from now, which is exactly the v1 backoff.
      armNextFlush()
      return outcome
    },

    async onWorkerStart(): Promise<FlushOutcome> {
      // Catch-up arming: alarms are wiped on extension updates, so the
      // cadence is rebuilt from persisted state on every start path (an
      // already-pending alarm is replaced — one-shot idempotent).
      armNextFlush()
      return flushNow()
    },

    onEnqueued(): void {
      void armDebounceIfAbsent().catch((error: unknown) => {
        console.error('[bwa] arming the flush debounce failed', error)
      })
    },
  }
}
