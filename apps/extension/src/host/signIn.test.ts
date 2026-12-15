/**
 * Sign-in request lifecycle tests (task 6.2) — the delta scenarios BY NAME:
 * one open request per site, join-instead-of-email, resolve, and the badge
 * flipping through `recomputeBadge` (a fake applier, exactly like the
 * runner's badge seam).
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { loadResultOutbox, loadSignInRequests } from '../lib/stores'
import { runtimeId } from '../lib/runtime'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { FakeBadge } from './fakes'
import { deriveBadge, applyBadge } from '../lib/badge'
import { createSignInManager, siteKeyFor } from './signIn'
import { checkUrlAllowed } from '@bwa/interpreter'

const SITE = 'portal.example.com'
const OTHER = 'other.example.com'

let now: Date
let badge: FakeBadge
let openRequests: number

/** The badge the manager's `onChanged` would apply (deriveBadge over the stores). */
async function recomputeBadge(): Promise<void> {
  const requests = await loadSignInRequests()
  openRequests = requests.length
  await applyBadge(badge, deriveBadge({ held: false, activeRun: null, waitingRuns: [], openSignInRequests: requests.length, awayUnseen: false }).state)
}

let signIn: ReturnType<typeof createSignInManager>

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  now = new Date('2026-11-26T08:00:00.000Z')
  badge = new FakeBadge()
  openRequests = 0
  signIn = createSignInManager({ now: () => now, onChanged: recomputeBadge })
})

describe('siteKeyFor', () => {
  test('maps a URL onto the declared domain it belongs to (the cap site keys)', () => {
    expect(siteKeyFor(`https://app.${SITE}/list`, [SITE, OTHER])).toBe(SITE)
    expect(siteKeyFor(`https://${SITE}/`, [SITE, OTHER])).toBe(SITE)
    expect(siteKeyFor('https://login.provider.example/signin', [SITE])).toBeNull() // off-site
  })

  test('reuses the boundary module\'s host matching (no subdomain spoofing)', () => {
    // `endsWith('.' + domain)` — evilexample.com does not pass for example.com.
    expect(checkUrlAllowed('https://evilexample.com/x', ['example.com']).allowed).toBe(false)
    expect(siteKeyFor('https://evilexample.com/x', ['example.com'])).toBeNull()
  })
})

describe('raiseOrJoin (one open request per site)', () => {
  test('a run raising a NEW request creates it and appends ONE sign-in-email outbox entry', async () => {
    const result = await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-1' })

    expect(result).toEqual({ joined: false })
    const requests = await loadSignInRequests()
    expect(requests).toEqual([
      { site: SITE, openedAt: now.toISOString(), source: 'run', joinedRunIds: ['run-1'] },
    ])
    const outbox = await loadResultOutbox()
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toMatchObject({
      kind: 'sign-in-email',
      payload: { sites: [SITE], reason: 'run', raisedAt: now.toISOString() },
    })
    // The badge flipped through the injected recomputeBadge (fake applier).
    expect(openRequests).toBe(1)
    expect(badge.current.text).toBe('!')
    expect(badge.current.title).toBe('A site needs you to sign in')
  })

  test('the email entry carries this installation extId when the dep provides it (bring-forward deep link)', async () => {
    const withExt = createSignInManager({ now: () => now, onChanged: recomputeBadge, extId: 'abcdefgehijklmnop' })
    await withExt.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-ext' })
    const outbox = await loadResultOutbox()
    expect(outbox[0]).toMatchObject({
      kind: 'sign-in-email',
      payload: { sites: [SITE], reason: 'run', extId: 'abcdefgehijklmnop' },
    })
  })

  test('a SECOND run on the same site JOINS: no new request, no second email, source kept', async () => {
    await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-1' })
    // The early check lands after the run: it joins, and the ORIGINAL
    // source is never rewritten.
    const result = await signIn.raiseOrJoin({ site: SITE, source: 'early-check', runId: 'run-2' })

    expect(result).toEqual({ joined: true })
    const requests = await loadSignInRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.source).toBe('run') // the original source stands
    expect(requests[0]?.joinedRunIds).toEqual(['run-1', 'run-2'])
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toHaveLength(1)
  })

  test('joining never emails (the "early check followed by the run" delta scenario)', async () => {
    // The morning check raised the request (no per-raise email)…
    await signIn.raiseOrJoin({ site: SITE, source: 'early-check' })
    expect(await loadResultOutbox()).toHaveLength(0)
    // …the scheduled run starts signed-out and joins: no second email.
    const joined = await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-9' })
    expect(joined).toEqual({ joined: true })
    expect((await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')).toHaveLength(0)
  })
})

describe('resolve + detach', () => {
  test('resolveSignIn removes the request and recomputes the badge back to idle', async () => {
    await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-1' })
    expect(badge.current.text).toBe('!')

    const removed = await signIn.resolveForSite(SITE)
    expect(removed).toBe(true)
    expect(await loadSignInRequests()).toEqual([])
    expect(openRequests).toBe(0)
    expect(badge.current.text).toBeNull()
    expect(badge.current.title).toBe('WebChores: Browser Workflow Automation')

    expect(await signIn.resolveForSite(SITE)).toBe(false) // idempotent
  })

  test('detaching the last run of a run-sourced request closes it', async () => {
    await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-1' })
    await signIn.detachRun('run-1')
    expect(await loadSignInRequests()).toEqual([])
  })

  test('detaching one of two joined runs keeps the request with the other', async () => {
    await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-1' })
    await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-2' })
    await signIn.detachRun('run-1')
    const requests = await loadSignInRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.joinedRunIds).toEqual(['run-2'])
  })

  test('an early-check request STAYS OPEN when its joined runs detach (the morning email still covers it)', async () => {
    await signIn.raiseOrJoin({ site: SITE, source: 'early-check' })
    await signIn.raiseOrJoin({ site: SITE, source: 'run', runId: 'run-1' })
    await signIn.detachRun('run-1')
    const requests = await loadSignInRequests()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.source).toBe('early-check')
    expect(requests[0]?.joinedRunIds).toEqual([])
  })
})

describe('the grouped morning email (task 6.5)', () => {
  test('ONE entry covers every open early-check request not emailed today', async () => {
    now = new Date('2026-11-26T08:01:00.000Z')
    await signIn.raiseOrJoin({ site: SITE, source: 'early-check' })
    await signIn.raiseOrJoin({ site: OTHER, source: 'early-check' })
    await signIn.raiseOrJoin({ site: 'third.example.com', source: 'run', runId: 'run-1' }) // run requests are NOT grouped

    const covered = await signIn.sendGroupedEarlyCheckEmail()

    expect(covered.sort()).toEqual([OTHER, SITE].sort())
    const emails = (await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')
    expect(emails).toHaveLength(2) // the run's own + the ONE grouped entry
    const grouped = emails.find((entry) => entry.kind === 'sign-in-email' && entry.payload.reason === 'early-check')
    expect(grouped && grouped.kind === 'sign-in-email' ? grouped.payload.sites.sort() : []).toEqual([OTHER, SITE].sort())
    // The requests remember the coverage.
    const requests = await loadSignInRequests()
    for (const request of requests.filter((candidate) => candidate.source === 'early-check')) {
      expect(request.lastGroupedEmailDate).toBe('2026-11-26')
    }
  })

  test('re-firing the same day does not duplicate the email; a NEW day emails again', async () => {
    await signIn.raiseOrJoin({ site: SITE, source: 'early-check' })
    expect(await signIn.sendGroupedEarlyCheckEmail()).toEqual([SITE])
    expect(await signIn.sendGroupedEarlyCheckEmail()).toEqual([]) // covered today already

    now = new Date('2026-11-27T08:01:00.000Z')
    expect(await signIn.sendGroupedEarlyCheckEmail()).toEqual([SITE]) // the next morning
    const emails = (await loadResultOutbox()).filter((entry) => entry.kind === 'sign-in-email')
    expect(emails).toHaveLength(2)
  })
})

describe('runtimeId (chrome-safe)', () => {
  test('is undefined outside the extension runtime', () => {
    expect(runtimeId()).toBeUndefined()
  })
})
