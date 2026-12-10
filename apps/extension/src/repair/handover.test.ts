/**
 * The hand-over capture's pure pieces (add-repair-flow task 3.3): the
 * draft builder's locator ordering, the role/name extraction (accessibility
 * context first, else a leading `role=…[name="…"]` candidate), the masked
 * evidence serialization and the one-shot capture state machine (an
 * injectable timer drives timeout/cancel).
 */

import { describe, expect, test } from 'vitest'
import type { CapturedAction } from '../recorder/captureTypes'
import { makeDoc, portalDomain } from '../host/fakes'
import { buildHandoverDraft, createHandoverCapture, roleNameOfAction, serializeHandoverEvidence } from './handover'

const PORTAL = portalDomain()
const ISO = '2026-12-10T12:00:00.000Z'

/** The active doc: navigate, then the failed click. */
function activeDoc(): ReturnType<typeof makeDoc> {
  return makeDoc({
    id: 'wf_hand',
    schema: '1.0',
    version: 3,
    name: 'Fetch hand',
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: `https://${PORTAL}/statements`, expect: { textVisible: 'Statements' } },
      { id: 's2', type: 'click', effect: 'read', target: { locators: ['css=.old-btn'] }, expect: { textVisible: 'Exported' } },
    ],
  })
}

function action(partial: Partial<CapturedAction>): CapturedAction {
  return {
    kind: 'click',
    url: `https://${PORTAL}/statements`,
    mainFrame: true,
    locators: [{ locator: 'css=#btn', matches: 1 }],
    sensitive: false,
    dataSent: false,
    at: ISO,
    ...partial,
  }
}

describe('roleNameOfAction', () => {
  test('the accessibility context wins', () => {
    expect(roleNameOfAction(action({ a11y: { role: 'button', name: 'Export' } }))).toEqual({ role: 'button', name: 'Export' })
  })

  test('a leading role=…[name="…"] candidate substitutes when the context is empty', () => {
    expect(
      roleNameOfAction(action({ locators: [{ locator: 'role=link[name="Download"]', matches: 1 }, { locator: 'css=#x', matches: 1 }] })),
    ).toEqual({ role: 'link', name: 'Download' })
  })

  test('neither source means no pair (an unnamed role cannot pin one element)', () => {
    expect(roleNameOfAction(action({ a11y: { role: 'button' }, locators: [{ locator: 'css=#btn', matches: 1 }] }))).toBeNull()
    expect(roleNameOfAction(action({}))).toBeNull()
  })
})

describe('buildHandoverDraft', () => {
  test('ONLY the failed step changes: the role locator leads, pos candidates drop, css stays as fallback', () => {
    const old = activeDoc()
    const draft = buildHandoverDraft({
      oldDoc: old,
      stepId: 's2',
      action: action({
        locators: [
          { locator: 'css=#btn', matches: 1 },
          { locator: 'pos=12,34', matches: 1 },
          { locator: 'css=.row .btn', matches: 1 },
        ],
        a11y: { role: 'button', name: 'Export' },
      }),
      nextVersion: 4,
    })
    expect(draft.ok).toBe(true)
    if (!draft.ok) return
    expect(draft.doc.version).toBe(4)
    expect(draft.doc.changeNote).toBe('Repair by hand: step "s2" re-recorded on the page.')
    const step = draft.doc.steps.find((candidate) => candidate.id === 's2')
    expect(step === undefined ? undefined : (step as { target: { locators: string[] } }).target.locators).toEqual([
      'role=button[name="Export"]',
      'css=#btn',
      'css=.row .btn',
    ])
    // Every OTHER step is byte-identical, and the untouched metadata rides.
    expect(draft.doc.steps.filter((candidate) => candidate.id !== 's2')).toEqual(old.steps.filter((candidate) => candidate.id !== 's2'))
    expect(draft.doc.permissions).toEqual(old.permissions)
  })

  test('a missing role/name (or a step the doc does not declare) refuses honestly', () => {
    expect(buildHandoverDraft({ oldDoc: activeDoc(), stepId: 's2', action: action({}), nextVersion: 4 }).ok).toBe(false)
    expect(buildHandoverDraft({ oldDoc: activeDoc(), stepId: 'nope', action: action({ a11y: { role: 'button', name: 'x' } }), nextVersion: 4 }).ok).toBe(false)
  })
})

describe('serializeHandoverEvidence', () => {
  test('the candidates and nearby text serialize (the caller masks page text)', () => {
    const evidence = serializeHandoverEvidence(
      action({ locators: [{ locator: 'css=div.row', matches: 3 }], a11y: { nearbyText: ['row text'] } }),
      '{{v1}}',
    )
    expect(evidence).toContain('Captured action: click on')
    expect(evidence).toContain('- css=div.row (matches 3)')
    expect(evidence).toContain('- row text')
    expect(evidence).toContain('Entered value (masked): {{v1}}')
  })
})

describe('createHandoverCapture (the one-shot state machine)', () => {
  /** A manual timer so the tests fire the window deterministically. */
  function manualTimer() {
    const pending = new Map<unknown, () => void>()
    let next = 1
    return {
      pending,
      setTimeout(fn: () => void, _ms?: number) {
        void _ms
        const handle = next++
        pending.set(handle, fn)
        return handle
      },
      clearTimeout(handle: unknown) {
        pending.delete(handle)
      },
      fireAll() {
        for (const fn of [...pending.values()]) fn()
        pending.clear()
      },
    }
  }

  test('the first action resolves the promise and disarms; later actions are ignored', async () => {
    const timer = manualTimer()
    const capture = createHandoverCapture({ armTimer: timer })
    const armed = capture.arm()
    expect(capture.deliver(action({ a11y: { role: 'button', name: 'Export' } }))).toBe(true)
    await expect(armed).resolves.toMatchObject({ kind: 'action' })
    expect(capture.isArmed()).toBe(false)
    expect(capture.deliver(action({}))).toBe(false) // disarmed: not consumed
    // The window never fired.
    expect(timer.pending.size).toBe(0)
  })

  test('the window firing resolves timeout; cancel resolves cancelled', async () => {
    const timer = manualTimer()
    const capture = createHandoverCapture({ armTimer: timer })
    const armed = capture.arm()
    timer.fireAll()
    await expect(armed).resolves.toMatchObject({ kind: 'timeout' })

    const second = capture.arm()
    capture.cancel()
    await expect(second).resolves.toMatchObject({ kind: 'cancelled' })
    // Cancelled is final: the pending window was cleared.
    expect(timer.pending.size).toBe(0)
  })

  test('a second arm while armed is refused (the first capture owns the window)', async () => {
    const timer = manualTimer()
    const capture = createHandoverCapture({ armTimer: timer })
    void capture.arm()
    expect(capture.isArmed()).toBe(true)
    const refused = capture.arm()
    await expect(refused).resolves.toMatchObject({ kind: 'cancelled' })
    expect(capture.isArmed()).toBe(true) // the first capture stays armed
  })
})
