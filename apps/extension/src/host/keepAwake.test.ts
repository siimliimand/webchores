/**
 * Keep-awake tests (task 5.3, baseline: "The computer is kept awake only
 * during a run") — the acquire/release call sequences against a fake power
 * dep:
 *
 * - start → succeed: one request, one release on the terminal transition;
 * - start → wait → resume → succeed: waiting releases the slot (waiting
 *   runs do not keep the machine awake), the resumed run re-acquires;
 * - start → kill switch: the engage releases (idempotently with the
 *   stop path's own release);
 * - the wrapper itself is idempotent: request twice does not leak a
 *   release mismatch.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { loadActiveRun, loadWaitingRuns } from '../lib/stores'
import { createKeepAwake, type KeepAwake } from './keepAwake'
import { FakePower, makeDoc, makeHarness, makeFetchDoc, portalDomain, type HostHarness } from './fakes'

describe('createKeepAwake (the wrapper)', () => {
  let power: FakePower
  let keepAwake: KeepAwake

  beforeEach(() => {
    power = new FakePower()
    keepAwake = createKeepAwake(power.dep)
  })

  test('acquire forwards the first request; a second acquire is a no-op', () => {
    keepAwake.acquire()
    keepAwake.acquire()
    expect(power.sequence).toEqual(['request'])
    expect(keepAwake.isHeld()).toBe(true)
  })

  test('release forwards exactly one release per held request; a stray release is dropped', () => {
    keepAwake.release() // not held → nothing
    expect(power.sequence).toEqual([])
    keepAwake.acquire()
    keepAwake.release()
    keepAwake.release() // already released → nothing
    expect(power.sequence).toEqual(['request', 'release'])
    expect(keepAwake.isHeld()).toBe(false)
  })

  test('re-acquire after a release requests again (request → release → request)', () => {
    keepAwake.acquire()
    keepAwake.release()
    keepAwake.acquire()
    expect(power.sequence).toEqual(['request', 'release', 'request'])
  })

  test('a missing power dep degrades to a no-op (no throw)', () => {
    const noop = createKeepAwake(undefined)
    expect(() => {
      noop.acquire()
      noop.release()
    }).not.toThrow()
    expect(noop.isHeld()).toBe(false)
  })
})

describe('keep-awake across the run lifecycle (the host wiring)', () => {
  let h: HostHarness

  beforeEach(async () => {
    h = await makeHarness({ power: true })
  })

  test('start → succeed: request on ACTIVE, release when the slot frees', async () => {
    const doc = makeFetchDoc('wf_ka', [{ id: 's2', type: 'assert', expect: { textVisible: 'Statements' } }])
    await h.activate(doc)

    const result = await h.host.runOnDemand('wf_ka')
    expect(result.ok).toBe(true)
    expect(h.power.sequence).toEqual(['request']) // the run is ACTIVE

    await h.host.advanceActive({ type: 'step-completed' }) // → succeeded, slot freed
    expect(h.power.sequence).toEqual(['request', 'release'])
    expect(await loadActiveRun()).toBeNull()
  })

  test('start → wait → resume → succeed: waiting releases, the resumed run re-acquires', async () => {
    // Step 1 passes (run ACTIVE), step 2 hits a locked page and waits; the
    // test unlocks the page before resuming.
    const portal = portalDomain()
    const wh = await makeHarness({
      power: true,
      pages: [
        { urlPrefix: `https://${portal}/statements`, elements: [{ text: 'Statements' }] },
        // The locked page shows a sign-in form: the request_sign_in step
        // raises a sign-in request (task 6.1's signal gate is satisfied).
        { urlPrefix: `https://${portal}/locked`, elements: [], signInSignal: true as const },
      ],
    })
    const doc = makeDoc({
      id: 'wf_wait',
      schema: '1.0',
      version: 1,
      name: 'Wait wf_wait',
      kind: 'fetch',
      permissions: { domains: [portal], writes: false },
      inputs: {},
      steps: [
        { id: 's1', type: 'navigate', url: `https://${portal}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
        { id: 's2', type: 'navigate', url: `https://${portal}/locked`, expect: { textVisible: 'Unlocked' }, onFail: 'request_sign_in' },
      ],
    })
    await wh.activate(doc)

    const result = await wh.host.runOnDemand('wf_wait')
    expect(result.ok).toBe(true)
    const runId = result.ok ? result.runId : ''
    expect(wh.power.sequence).toEqual(['request']) // ACTIVE during step 1

    // Step 2 waits → the slot frees AND the keep-awake releases.
    await wh.host.advanceActive({ type: 'step-completed' })
    expect((await loadWaitingRuns()).map((run) => run.runId)).toEqual([runId])
    expect(wh.power.sequence).toEqual(['request', 'release'])

    // The page is unlocked now; the resumed run re-acquires and succeeds.
    const locked = wh.pages[1]
    if (locked !== undefined) locked.elements = [...(locked.elements ?? []), { text: 'Unlocked' }]
    const resumed = await wh.host.resumeWaiting(runId)
    expect(resumed).toBe(true)
    expect(wh.power.sequence).toEqual(['request', 'release', 'request', 'release'])
    expect(await loadActiveRun()).toBeNull()
  })

  test('start → kill switch: the engage releases the keep-awake', async () => {
    const doc = makeFetchDoc('wf_hold', [{ id: 's2', type: 'assert', expect: { textVisible: 'Statements' } }])
    await h.activate(doc)

    await h.host.runOnDemand('wf_hold')
    expect(h.power.sequence).toEqual(['request'])

    await h.host.engageKillSwitch() // stop-request → stopped-by-user → slot freed
    expect(h.power.sequence).toEqual(['request', 'release'])
    // Double protection: the stop path released through finalizeTerminal and
    // the engage released again — the wrapper keeps the pair balanced.

    // Held runs do not start while released: releasing the switch starts
    // nothing (the queue is empty) and holds no stale keep-awake.
    await h.host.releaseKillSwitch()
    expect(h.power.sequence).toEqual(['request', 'release'])
  })
})
