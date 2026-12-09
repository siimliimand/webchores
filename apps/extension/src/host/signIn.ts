/**
 * The sign-in request lifecycle, keyed by site (task 6.2) and its resume /
 * expiry plumbing (task 6.4) — the host half of the sign-in flow.
 *
 * AT MOST ONE OPEN REQUEST PER SITE (delta spec): a run or early check that
 * finds a site signed out while a request is already open JOINS it (pushes
 * its run id, keeps the ORIGINAL source) instead of emailing again; a run
 * whose source raises a NEW request appends one `sign-in-email` outbox
 * entry (group 8 delivers; nothing sends here). Early checks never email
 * per raise — ONE grouped email per morning covers them all (the debounce
 * alarm coalesces same-morning checks; `lastGroupedEmailDate` guards the
 * daily uniqueness).
 *
 * RESUME (task 6.4): when a sign-in is observed (a waiting run's tab
 * reported a page inside the workflow's sites), the request resolves and
 * the site is appended to the persisted `signInResolvedSites` tail. The
 * queue drain (`maybeStartNext`) tries THAT tail FIRST — waiting work is
 * older than anything queued behind it — resuming the oldest waiting run of
 * the oldest resolved site; the chain continues each time a resumed run
 * frees the slot. A run that resumes and finds itself STILL signed out
 * re-raises/joins (never a second email — `resumedOnce`) and waits again;
 * the per-wave guard (`waveTouched`) keeps that self-correction bounded.
 *
 * EXPIRY: an OCCURRENCE-BEARING sign-in wait arms `signin-expire:<runId>`
 * at its occurrence's late-window end (decision 002: `lateRunDays` XOR
 * `lateRunHours`; with neither declared, the window is the gap to the NEXT
 * occurrence, capped — `lateWindowEnd`). An on-demand run has no occurrence
 * and no window, so it arms NOTHING: it waits until the user responds or
 * stops it (run-observability). The transition to `expired-missed` happens
 * OUTSIDE the machine slot exactly like the scheduler's catch-up expired
 * states.
 *
 * Like the other host modules this file never touches `chrome.*`: storage
 * through the stores (locked with the windowManager-style per-key mutex),
 * alarms through `AlarmsDep`, the badge through the injected callback.
 */

import {
  addSignInResolvedSites,
  enqueueOutboxEntry,
  loadSignInRequests,
  saveSignInRequests,
} from '../lib/stores'
import type { OutboxEntry, SignInRequestRecord } from '../lib/stores'
import { checkUrlAllowed } from '@bwa/interpreter'
import type { AlarmsDep } from './types'

/* ------------------------------------------------------------------ */
/* Expiry arming (task 6.4)                                             */
/* ------------------------------------------------------------------ */

/** Arm a waiting run's late-window expiry at `whenMs` (replaces any prior). */
export function armSignInExpiry(alarms: AlarmsDep, runId: string, whenMs: number): void {
  alarms.create(signInExpireAlarmName(runId), { when: whenMs })
}

/** Clear a waiting run's expiry alarm (resume / terminal / defensive). */
export function clearSignInExpiry(alarms: AlarmsDep, runId: string): Promise<boolean> | boolean {
  return alarms.clear(signInExpireAlarmName(runId))
}

/* ------------------------------------------------------------------ */
/* Alarm namespaces                                                     */
/* ------------------------------------------------------------------ */

/** The sign-in late-window expiry, one waiting run each (`signin-expire:<runId>`). */
const SIGNIN_EXPIRE_PREFIX = 'signin-expire:'

export function signInExpireAlarmName(runId: string): string {
  return `${SIGNIN_EXPIRE_PREFIX}${runId}`
}

/** Inverse of `signInExpireAlarmName`; null for every alarm this module does not own. */
export function parseSignInExpireAlarmName(name: string): string | null {
  if (!name.startsWith(SIGNIN_EXPIRE_PREFIX)) return null
  return name.slice(SIGNIN_EXPIRE_PREFIX.length) || null
}

/** The morning session check, one scheduled workflow each (`early-check:<workflowId>`). */
export const EARLY_CHECK_ALARM_PREFIX = 'early-check:'

export function earlyCheckAlarmName(workflowId: string): string {
  return `${EARLY_CHECK_ALARM_PREFIX}${workflowId}`
}

/** Inverse of `earlyCheckAlarmName`; null for every alarm this module does not own. */
export function parseEarlyCheckAlarmName(name: string): string | null {
  if (!name.startsWith(EARLY_CHECK_ALARM_PREFIX)) return null
  return name.slice(EARLY_CHECK_ALARM_PREFIX.length) || null
}

/**
 * The grouped-email debounce alarm (task 6.5): armed after an early check
 * found a signed-out site; when it fires, ONE outbox entry covers every
 * early-check request not yet emailed TODAY. The delay coalesces several
 * workflows whose checks fire the same morning into one email. Soak-tunable.
 */
export const GROUPED_EMAIL_ALARM = 'signin-group-email'
export const EARLY_CHECK_EMAIL_DEBOUNCE_MS = 60_000

export function scheduleGroupedEmailSoon(alarms: AlarmsDep, now: Date): void {
  alarms.create(GROUPED_EMAIL_ALARM, { when: now.getTime() + EARLY_CHECK_EMAIL_DEBOUNCE_MS })
}

/* ------------------------------------------------------------------ */
/* Site keys                                                            */
/* ------------------------------------------------------------------ */

/**
 * The SITE a page URL belongs to, as one of the workflow's declared domains
 * (the registrable-domain keys the site cap already counts — requests are
 * keyed by the same keys). Reuses the boundary module's host matching;
 * null when the URL is outside every declared domain.
 */
export function siteKeyFor(url: string, domains: readonly string[]): string | null {
  for (const domain of domains) {
    if (checkUrlAllowed(url, [domain]).allowed) return domain.toLowerCase()
  }
  return null
}

/* ------------------------------------------------------------------ */
/* Manager                                                              */
/* ------------------------------------------------------------------ */

export interface SignInManagerDeps {
  /** Injected clock. */
  now(): Date
  /** Called after every lifecycle mutation — the host passes `recomputeBadge`. */
  onChanged(): Promise<void>
  /**
   * This installation's extension id, stamped into sign-in-email entries so
   * the backend's email can deep-link the web-app bring-forward page
   * (task 6.3's `?ext=` contract). Optional in tests.
   */
  extId?: string
}

export interface RaiseOrJoinParams {
  /** The site key (the workflow's declared domain — the cap's keys). */
  site: string
  source: 'run' | 'early-check'
  /** The waiting run joining the request; omitted for early checks. */
  runId?: string
  /**
   * Append the `sign-in-email` outbox entry when a NEW request is created.
   * Default true for `run`; a resumed run that waits again passes false
   * (delta: the re-raise must never email twice). Early checks never
   * per-raise email — the grouped morning email covers them.
   */
  notify?: boolean
}

export interface SignInManager {
  /**
   * Raise the site's sign-in request or join the open one. Joining pushes
   * the run id and keeps the ORIGINAL source; a create appends one
   * `sign-in-email` outbox entry when `notify` allows it.
   */
  raiseOrJoin(params: RaiseOrJoinParams): Promise<{ joined: boolean }>
  /**
   * The sign-in for `site` was observed (task 6.4): remove the request (if
   * one is open) and record the site for the resume chain.
   */
  observeSignIn(site: string): Promise<void>
  /** Remove the request for a site outright (badge recomputes either way). */
  resolveForSite(site: string): Promise<boolean>
  /**
   * A waiting run left the sign-in flow (expired / terminal): drop its run
   * id from every request; a source-`run` request with no joined runs left
   * closes, an early-check request STAYS OPEN (the morning email still
   * covers it).
   */
  detachRun(runId: string): Promise<void>
  /**
   * The grouped morning email (task 6.5): ONE `sign-in-email` entry for
   * every open early-check request not covered TODAY (local device date).
   * @returns the sites the email covers (empty when none were pending).
   */
  sendGroupedEarlyCheckEmail(): Promise<string[]>
}

export function createSignInManager(deps: SignInManagerDeps): SignInManager {
  /** windowManager-style per-key mutex: request mutations never interleave. */
  let chain: Promise<unknown> = Promise.resolve()
  function withLock<T>(mutate: () => Promise<T>): Promise<T> {
    const next = chain.then(mutate, mutate)
    chain = next.catch(() => undefined)
    return next
  }

  /** The user's local calendar day — the granularity "once per morning" speaks of. */
  function localDateKey(date: Date): string {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  function signInEmailEntry(sites: string[], reason: 'run' | 'early-check'): OutboxEntry {
    const now = deps.now()
    const raisedAt = now.toISOString()
    return {
      kind: 'sign-in-email',
      id: `sign-in-email:${reason}:${raisedAt}`,
      attempts: 0,
      queuedAt: raisedAt,
      payload: { sites: [...sites], reason, raisedAt, ...(deps.extId ? { extId: deps.extId } : {}) },
    }
  }

  return {
    async raiseOrJoin(params: RaiseOrJoinParams): Promise<{ joined: boolean }> {
      const notify = params.notify ?? true
      let appended: OutboxEntry | undefined
      const joined = await withLock(async () => {
        const requests = await loadSignInRequests()
        const existing = requests.find((request) => request.site === params.site)
        if (existing !== undefined) {
          // JOIN: push the run id, never rewrite the original source, no email.
          if (params.runId !== undefined && !existing.joinedRunIds.includes(params.runId)) {
            existing.joinedRunIds.push(params.runId)
            await saveSignInRequests(requests)
          }
          return true
        }
        const request: SignInRequestRecord = {
          site: params.site,
          openedAt: deps.now().toISOString(),
          source: params.source,
          joinedRunIds: params.runId !== undefined ? [params.runId] : [],
        }
        requests.push(request)
        await saveSignInRequests(requests)
        // Only a run-sourced CREATE emails (per-raise); early checks are
        // grouped into ONE morning email by `sendGroupedEarlyCheckEmail`.
        if (params.source === 'run' && notify) appended = signInEmailEntry([params.site], 'run')
        return false
      })
      if (appended !== undefined) await enqueueOutboxEntry(appended)
      await deps.onChanged()
      return { joined }
    },

    async observeSignIn(site: string): Promise<void> {
      await withLock(async () => {
        const requests = await loadSignInRequests()
        const rest = requests.filter((request) => request.site !== site)
        if (rest.length !== requests.length) await saveSignInRequests(rest)
      })
      // A duplicate site is NOT a new wave (the dedupe keeps the current
      // wave's guard intact); the caller triggers the drain.
      await addSignInResolvedSites([site])
      await deps.onChanged()
    },

    async resolveForSite(site: string): Promise<boolean> {
      const removed = await withLock(async () => {
        const requests = await loadSignInRequests()
        const rest = requests.filter((request) => request.site !== site)
        if (rest.length !== requests.length) await saveSignInRequests(rest)
        return rest.length !== requests.length
      })
      await deps.onChanged()
      return removed
    },

    async detachRun(runId: string): Promise<void> {
      await withLock(async () => {
        const requests = await loadSignInRequests()
        let changed = false
        const rest: SignInRequestRecord[] = []
        for (const request of requests) {
          if (!request.joinedRunIds.includes(runId)) {
            rest.push(request)
            continue
          }
          changed = true
          const joinedRunIds = request.joinedRunIds.filter((id) => id !== runId)
          // An early-check request stays open without runs (the morning
          // email still covers it); a run request closes when empty.
          if (request.source === 'early-check' || joinedRunIds.length > 0) {
            rest.push({ ...request, joinedRunIds })
          }
        }
        if (changed) await saveSignInRequests(rest)
      })
      await deps.onChanged()
    },

    async sendGroupedEarlyCheckEmail(): Promise<string[]> {
      const covered = await withLock(async () => {
        const today = localDateKey(deps.now())
        const requests = await loadSignInRequests()
        const pending = requests.filter(
          (request) => request.source === 'early-check' && request.lastGroupedEmailDate !== today,
        )
        if (pending.length === 0) return [] as string[]
        const sites = pending.map((request) => request.site)
        for (const request of pending) request.lastGroupedEmailDate = today
        await saveSignInRequests(requests)
        await enqueueOutboxEntry(signInEmailEntry(sites, 'early-check'))
        return sites
      })
      if (covered.length > 0) await deps.onChanged()
      return covered
    },
  }
}
