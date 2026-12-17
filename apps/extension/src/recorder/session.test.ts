/**
 * Unit tests for the recording session (tasks 2.1/2.2/2.7/2.8/2.9/2.10 of
 * add-recorder; design decisions 2, 6, 10, 11, 12). Pure Node: MemoryDriver
 * + hand-rolled fakes for permissions, tabs, scripting, tab messaging,
 * badge and the offscreen masker — the session module itself never touches
 * `chrome.*`.
 */

import { validateRecording } from '@bwa/workflow-schema'
import { beforeEach, describe, expect, test } from 'vitest'
import type { BadgeApplier } from '../lib/badge'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { CapturedAction } from './captureTypes'
import {
  clearRecorderSession,
  deleteMapping,
  deleteRecording,
  loadMappingEntries,
  loadRecording,
  loadRecordings,
  loadRecorderSession,
  mutateRecording,
  mutateRecorderSession,
  saveMappingEntry,
  saveRecorderSession,
  saveRecording,
} from './store'
import { createRecorderSession, isRecorderFrameMessage, RECORDER_CAPTURE_SCRIPT_ID, RECORDER_OBSERVE_SCRIPT_ID, type RecorderScriptRegistration, type RecorderSessionDeps } from './session'

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

const ORIGIN = 'portal.supplier.example'
const PATTERNS = [`http://*.${ORIGIN}/*`, `https://*.${ORIGIN}/*`]
const NOW = new Date('2026-12-09T10:00:00.000Z')

class FakeScripting {
  readonly registerCalls: RecorderScriptRegistration[][] = []
  readonly unregisterCalls: Array<{ ids: string[] }> = []
  registered: RecorderScriptRegistration[] = []

  async registerContentScripts(scripts: RecorderScriptRegistration[]): Promise<void> {
    this.registerCalls.push(scripts)
    this.registered.push(...scripts)
  }

  async unregisterContentScripts(filter: { ids: string[] }): Promise<void> {
    this.unregisterCalls.push(filter)
    this.registered = this.registered.filter((script) => !filter.ids.includes(script.id))
  }
}

interface FakeTab {
  id?: number
  url?: string
  title?: string
  windowId?: number
  active?: boolean
}

class FakeTabs {
  tabs: FakeTab[] = []

  async query(queryInfo: { active: true; lastFocusedWindow: true }): Promise<FakeTab[]> {
    void queryInfo
    return this.tabs.filter((tab) => tab.active === true)
  }

  async get(tabId: number): Promise<FakeTab> {
    const found = this.tabs.find((tab) => tab.id === tabId)
    if (found === undefined) throw new Error(`No tab with id ${tabId}`)
    return found
  }
}

class FakeBadge implements BadgeApplier {
  current: { text: string; color: string | null; title: string | null } = { text: '', color: null, title: null }

  async setBadgeText(details: { text: string }): Promise<void> {
    this.current = { ...this.current, text: details.text }
  }

  async setBadgeBackgroundColor(details: { color: string }): Promise<void> {
    this.current = { ...this.current, color: details.color }
  }

  async setTitle(details: { title: string }): Promise<void> {
    this.current = { ...this.current, title: details.title }
  }
}

/** The fake offscreen masker: paints nothing, but answers with a recognisable data URL. */
function fakeMasker(reply: { ok: true; dataUrl: string } | { ok: false; error: string }): (message: unknown) => Promise<unknown> {
  return async (message) => {
    const raw = message as { type?: string }
    if (raw.type !== 'mask-screenshot') throw new Error(`unexpected offscreen message: ${raw.type}`)
    return { type: 'mask-screenshot-result', ...reply }
  }
}

interface Harness {
  driver: MemoryDriver
  scripting: FakeScripting
  tabs: FakeTabs
  badge: FakeBadge
  sentToTab: Array<{ tabId: number; message: unknown }>
  restoreBadgeCalls: number
  capturedWindowId: number | null
  offscreen: { ok: true; dataUrl: string } | { ok: false; error: string }
  session: ReturnType<typeof createRecorderSession>
}

function makeHarness(opts: {
  granted?: boolean
  tabs?: FakeTab[]
  offscreen?: { ok: true; dataUrl: string } | { ok: false; error: string }
  /** Reuse the SAME storage (simulated worker restart over persisted state). */
  storage?: MemoryDriver
} = {}): Harness {
  const driver = opts.storage ?? new MemoryDriver()
  setStorageDriver(driver)
  const scripting = new FakeScripting()
  const tabs = new FakeTabs()
  tabs.tabs = opts.tabs ?? [{ id: 11, url: `https://${ORIGIN}/statements`, title: 'Statements', windowId: 4, active: true }]
  const badge = new FakeBadge()
  const harness: Harness = {
    driver,
    scripting,
    tabs,
    badge,
    sentToTab: [],
    restoreBadgeCalls: 0,
    capturedWindowId: null,
    offscreen: opts.offscreen ?? { ok: true, dataUrl: 'data:image/jpeg;base64,MASKED' },
    session: null as unknown as ReturnType<typeof createRecorderSession>,
  }
  const deps: RecorderSessionDeps = {
    store: {
      loadRecorderSession,
      saveRecorderSession,
      clearRecorderSession,
      mutateRecorderSession,
      loadRecordings,
      loadRecording,
      saveRecording,
      deleteRecording,
      mutateRecording,
      saveMappingEntry,
      loadMappingEntries,
      deleteMapping,
    },
    now: () => NOW,
    permissions: {
      contains: async ({ origins }) => (opts.granted === false ? false : origins.every((origin) => PATTERNS.includes(origin))),
    },
    tabs,
    scripting,
    sendMessageToTab: async (tabId, message) => {
      harness.sentToTab.push({ tabId, message })
      return { type: 'recorder-stop-capture-result', stopped: true }
    },
    badge,
    restoreBadge: async () => {
      harness.restoreBadgeCalls += 1
    },
    workflowHasVersions: async (workflowId) => workflowId === 'wf_withdraft',
    captureVisibleTab: async (windowId) => {
      harness.capturedWindowId = windowId
      return 'data:image/jpeg;base64,RAW'
    },
    sendToOffscreen: (message) => fakeMasker(harness.offscreen)(message),
  }
  harness.session = createRecorderSession(deps)
  return harness
}

/* ------------------------------------------------------------------ */
/* CapturedAction fixtures                                             */
/* ------------------------------------------------------------------ */

function capturedAction(overrides: Partial<CapturedAction> = {}): CapturedAction {
  return {
    kind: 'click',
    url: `https://${ORIGIN}/statements`,
    title: 'Statements',
    mainFrame: true,
    locators: [
      { locator: 'role=button[name="Pay now"]', matches: 1 },
      { locator: 'css=#pay', matches: 1 },
      { locator: 'pos=120,300', matches: 1 },
    ],
    a11y: { role: 'button', name: 'Pay now' },
    sensitive: false,
    dataSent: false,
    at: '2026-12-09T10:00:01.000Z',
    ...overrides,
  }
}

async function started(harness: Harness, workflowId?: string): Promise<string> {
  const result = await harness.session.start({ workflowId, name: 'Fetch statement', origin: ORIGIN })
  if (!result.ok) throw new Error(`fixture start failed: ${result.error}`)
  return result.workflowId
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

let harness: Harness

beforeEach(() => {
  harness = makeHarness()
})

describe('start', () => {
  test('happy path: granted origin + matching tab → scripts registered, badge REC, session persisted', async () => {
    const workflowId = await started(harness, 'wf_lineage')

    expect(workflowId).toBe('wf_lineage')
    // Both unlisted scripts registered programmatically, scoped to the
    // per-scheme pattern pair, capture in ISOLATED + observe in MAIN.
    expect(harness.scripting.registered).toHaveLength(2)
    const capture = harness.scripting.registered.find((script) => script.id === RECORDER_CAPTURE_SCRIPT_ID)
    const observe = harness.scripting.registered.find((script) => script.id === RECORDER_OBSERVE_SCRIPT_ID)
    expect(capture).toMatchObject({ matches: PATTERNS, js: ['recorder-capture.js'], allFrames: true, runAt: 'document_idle', persistAcrossSessions: false })
    expect(observe).toMatchObject({ matches: PATTERNS, js: ['recorder-observe.js'], allFrames: true, runAt: 'document_start', world: 'MAIN', persistAcrossSessions: false })

    // Badge REC in red.
    expect(harness.badge.current).toEqual({ text: 'REC', color: '#d93025', title: 'Recording "Fetch statement"' })
    // Session persisted write-through.
    const stored = await loadRecorderSession()
    expect(stored).toMatchObject({
      workflowId: 'wf_lineage',
      name: 'Fetch statement',
      origin: ORIGIN,
      status: 'recording',
      tabId: 11,
      steps: [],
      placeholders: [],
    })
    expect(stored?.startedAt).toBe('2026-12-09T10:00:00.000Z')
  })

  test('generates a fresh lineage id when none is pinned', async () => {
    const result = await harness.session.start({ name: 'Fetch statement', origin: ORIGIN })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.workflowId).toMatch(/^run-/)
  })

  test('refuses when the origin is not granted', async () => {
    const refusing = makeHarness({ granted: false })
    const result = await refusing.session.start({ name: 'Fetch statement', origin: ORIGIN })
    expect(result).toMatchObject({ ok: false, code: 'origin-not-granted' })
    expect(refusing.scripting.registered).toHaveLength(0)
    expect(await loadRecorderSession()).toBeNull()
  })

  test('refuses when no active tab matches the origin', async () => {
    const elsewhere = makeHarness({ tabs: [{ id: 5, url: 'https://other.example/page', active: true }] })
    const result = await elsewhere.session.start({ name: 'Fetch statement', origin: ORIGIN })
    expect(result).toMatchObject({ ok: false, code: 'no-active-tab' })
    expect(await loadRecorderSession()).toBeNull()
  })

  test('refuses a second start while a recording is in progress', async () => {
    await started(harness, 'wf_first')
    const result = await harness.session.start({ name: 'Another', origin: ORIGIN })
    expect(result).toMatchObject({ ok: false, code: 'already-recording' })
  })

  test('refuses an origin that is not a bare hostname', async () => {
    const result = await harness.session.start({ name: 'Fetch statement', origin: 'https://portal.example/path' })
    expect(result).toMatchObject({ ok: false, code: 'invalid-origin' })
  })
})

describe('recordAction', () => {
  test('a click becomes a step with locator candidates + a11y passthrough, after a synthesized navigate', async () => {
    await started(harness, 'wf_click')
    const result = await harness.session.recordAction(capturedAction(), 11)
    expect(result).toEqual({ ok: true })

    const session = await loadRecorderSession()
    expect(session?.steps).toHaveLength(2)
    const [navigate, click] = session?.steps ?? []
    // The synthesized navigate: first step, no target — `css=body` stand-in.
    expect(navigate).toMatchObject({ id: 's1', type: 'navigate', url: `https://${ORIGIN}/statements` })
    expect(navigate?.capture).toMatchObject({ url: `https://${ORIGIN}/statements`, mainFrame: true, dataSent: false })
    expect(navigate?.capture.locators).toEqual([{ locator: 'css=body', matches: 1 }])
    // The click step: candidates ranked, a11y passed through, no value.
    expect(click).toMatchObject({
      id: 's2',
      type: 'click',
      target: { locators: ['role=button[name="Pay now"]', 'css=#pay', 'pos=120,300'] },
    })
    expect(click?.capture.locators).toEqual([
      { locator: 'role=button[name="Pay now"]', matches: 1 },
      { locator: 'css=#pay', matches: 1 },
      { locator: 'pos=120,300', matches: 1 },
    ])
    expect(click?.capture.a11y).toEqual({ role: 'button', name: 'Pay now' })
    expect(click?.capture.valueInput).toBeUndefined()
  })

  test('a type action is masked into {{v1}} + a mapping entry; capture.valueInput stays unset', async () => {
    await started(harness, 'wf_mask')
    const action = capturedAction({
      kind: 'type',
      url: `https://${ORIGIN}/filter`,
      a11y: { role: 'textbox', name: 'Month' },
      value: '2026-03',
    })
    await harness.session.recordAction(action, 11)

    const session = await loadRecorderSession()
    const typeStep = session?.steps.at(-1)
    expect(typeStep).toMatchObject({ type: 'type', value: '{{v1}}' })
    expect(typeStep?.capture.valueInput).toBeUndefined()
    expect(session?.placeholders).toEqual(['v1'])
    expect(await loadMappingEntries('wf_mask')).toEqual({ v1: { value: '2026-03', type: 'month' } })
  })

  async function recordedClick(workflowId: string, overrides: Partial<CapturedAction>) {
    await started(harness, workflowId)
    await harness.session.recordAction(capturedAction(overrides), 11)
    return (await loadRecorderSession())?.steps.at(-1)
  }

  test.each(['Pay now', 'Submit payment', 'Place order'])('a button named "%s" locks the effect to write', async (name) => {
    const click = await recordedClick('wf_money', { a11y: { role: 'button', name } })
    expect(click?.capture.effect).toBe('write')
    expect(click?.capture.moneyLocked).toBe(true)
  })

  test('the page side decides for what only it can see: a link that runs code, a link to an address', async () => {
    const code = await recordedClick('wf_code', { a11y: { role: 'link', name: 'Buy now' }, paymentButton: true })
    expect(code?.capture.moneyLocked).toBe(true)
    // What decided the lock is not stored: the recording format is unchanged.
    expect(JSON.stringify(code)).not.toContain('paymentButton')
  })

  test.each([
    ['another money word', { a11y: { role: 'button', name: 'Payment history' } }],
    ['payment text near the button', { a11y: { role: 'button', name: 'Download PDF', nearbyText: ['Payment due'] } }],
    ['a link to an address', { a11y: { role: 'link', name: 'Buy now' }, paymentButton: false }],
    ['typing into a field', { kind: 'type', value: '12', a11y: { role: 'textbox', name: 'Payment' } }],
  ] as Array<[string, Partial<CapturedAction>]>)('%s does not lock', async (_what, overrides) => {
    const step = await recordedClick('wf_free', overrides)
    expect(step?.capture.moneyLocked).toBeUndefined()
    expect(step?.capture.effect).toBeUndefined()
  })

  test('a sensitive action is dropped ENTIRELY — the secret reaches NO storage key (design 6)', async () => {
    await started(harness, 'wf_secret')
    // Hostile fixture: `sensitive: true` AND a raw value present — the
    // capture omits it, but the drop must hold even if it did not.
    const secret = 'Hunter2SuperSecret'
    const result = await harness.session.recordAction(
      capturedAction({ kind: 'type', sensitive: true, value: secret, a11y: { role: 'textbox', name: 'Password' } }),
      11,
    )
    expect(result).toEqual({ ok: true, ignored: 'sensitive' })

    const session = await loadRecorderSession()
    expect(session?.steps).toHaveLength(0)
    expect(session?.placeholders).toEqual([])
    expect(await loadMappingEntries('wf_secret')).toEqual({})
    // Whole-driver dump: the secret appears in NO storage key.
    expect(JSON.stringify(harness.driver.dump())).not.toContain(secret)
  })

  test('synthesizes a navigate when the page URL changes; not when it stays', async () => {
    await started(harness, 'wf_nav')
    await harness.session.recordAction(capturedAction(), 11) // navigate + click
    await harness.session.recordAction(capturedAction(), 11) // same URL: no extra navigate
    let session = await loadRecorderSession()
    expect(session?.steps.map((step) => step.type)).toEqual(['navigate', 'click', 'click'])

    await harness.session.recordAction(
      capturedAction({ url: `https://${ORIGIN}/settings`, title: 'Settings' }),
      11,
    )
    session = await loadRecorderSession()
    const types = session?.steps.map((step) => step.type) ?? []
    expect(types).toEqual(['navigate', 'click', 'click', 'navigate', 'click'])
    const secondNavigate = session?.steps[3]
    expect(secondNavigate).toMatchObject({ type: 'navigate', url: `https://${ORIGIN}/settings` })
    expect(secondNavigate?.capture.title).toBe('Settings')
  })

  test('ignores actions without a session, from other tabs, and without locator candidates', async () => {
    const none = await harness.session.recordAction(capturedAction(), 11)
    expect(none).toEqual({ ok: true, ignored: 'no-session' })

    await started(harness, 'wf_ignore')
    const wrongTab = await harness.session.recordAction(capturedAction(), 99)
    expect(wrongTab).toEqual({ ok: true, ignored: 'wrong-tab' })
    expect((await loadRecorderSession())?.steps).toHaveLength(0)

    const noLocators = await harness.session.recordAction(capturedAction({ locators: [] }), 11)
    expect(noLocators).toEqual({ ok: true, ignored: 'no-locators' })
    expect((await loadRecorderSession())?.steps).toHaveLength(0)
  })
})

describe('sign-in suspension (task 2.10, design 10)', () => {
  test('suspended flips the status and greys the badge', async () => {
    await started(harness, 'wf_signin')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: `https://${ORIGIN}/login`, reason: 'sign-in' }, { tab: { id: 11 } })
    const session = await loadRecorderSession()
    expect(session?.status).toBe('suspended-sign-in')
    expect(session?.suspendedAt).toBe('2026-12-09T10:00:00.000Z')
    expect(harness.badge.current).toMatchObject({ text: 'REC', color: '#5f6368' })
  })

  test('resume captures the first post-sign-in page and restores the red badge', async () => {
    await started(harness, 'wf_signin2')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: `https://${ORIGIN}/login`, reason: 'sign-in' }, { tab: { id: 11 } })
    await harness.session.handleFrameMessage(
      { type: 'recorder-resumed', url: `https://${ORIGIN}/dashboard`, title: 'Dashboard' },
      { tab: { id: 11 } },
    )
    const session = await loadRecorderSession()
    expect(session?.status).toBe('recording')
    expect(session?.postSignInUrl).toBe(`https://${ORIGIN}/dashboard`)
    expect(session?.postSignInTitle).toBe('Dashboard')
    // suspendedAt KEPT: it marks that a suspension happened.
    expect(session?.suspendedAt).toBe('2026-12-09T10:00:00.000Z')
    expect(harness.badge.current.color).toBe('#d93025')
  })

  test('a late capture while suspended is an implicit resume (the frame may have died)', async () => {
    await started(harness, 'wf_late')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: `https://${ORIGIN}/login`, reason: 'sign-in' }, { tab: { id: 11 } })

    const action = capturedAction({ url: `https://${ORIGIN}/dashboard`, title: 'Dashboard' })
    await harness.session.recordAction(action, 11)

    const session = await loadRecorderSession()
    expect(session?.status).toBe('recording')
    expect(session?.postSignInUrl).toBe(`https://${ORIGIN}/dashboard`)
    expect(session?.postSignInTitle).toBe('Dashboard')
    // AND the action itself was recorded (navigate synthesis for the new page).
    expect(session?.steps.map((step) => step.type)).toEqual(['navigate', 'click'])
    expect(harness.badge.current.color).toBe('#d93025')
  })

  test('frame messages from other tabs are ignored', async () => {
    await started(harness, 'wf_tabs')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: 'https://elsewhere.example/', reason: 'sign-in' }, { tab: { id: 42 } })
    expect((await loadRecorderSession())?.status).toBe('recording')
  })
})

describe('stop', () => {
  test('saves a validated recording, clears the session, unregisters, restores the badge', async () => {
    await started(harness, 'wf_stop')
    await harness.session.recordAction(capturedAction(), 11)

    const result = await harness.session.stop()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.empty).toBe(false)

    // The doc validates through the one validator and is in the store.
    const saved = await loadRecording('wf_stop')
    expect(saved).toEqual(result.doc)
    expect(validateRecording(result.doc).ok).toBe(true)
    expect(result.doc).toMatchObject({
      kind: 'recording',
      schema: '1.0',
      id: 'wf_stop',
      workflowId: 'wf_stop',
      name: 'Fetch statement',
      domains: [ORIGIN],
      inputs: {},
    })
    expect(result.doc.capturedAt).toBe('2026-12-09T10:00:00.000Z')

    // The stop command went to the session tab; scripts are unregistered.
    expect(harness.sentToTab).toEqual([{ tabId: 11, message: { type: 'recorder-stop-capture' } }])
    expect(harness.scripting.registered).toHaveLength(0)
    expect(harness.scripting.unregisterCalls.at(-1)?.ids).toEqual([RECORDER_CAPTURE_SCRIPT_ID, RECORDER_OBSERVE_SCRIPT_ID])
    // The session is gone and the badge was handed back to the host.
    expect(await loadRecorderSession()).toBeNull()
    expect(harness.restoreBadgeCalls).toBe(1)
  })

  test('a suspension marks signInSuspended + the post-sign-in page on the saved doc', async () => {
    await started(harness, 'wf_suspend_stop')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: `https://${ORIGIN}/login`, reason: 'sign-in' }, { tab: { id: 11 } })
    await harness.session.handleFrameMessage(
      { type: 'recorder-resumed', url: `https://${ORIGIN}/dashboard`, title: 'Dashboard' },
      { tab: { id: 11 } },
    )
    const result = await harness.session.stop()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.doc.signInSuspended).toBe(true)
    expect(result.doc.postSignInUrl).toBe(`https://${ORIGIN}/dashboard`)
    expect(result.doc.postSignInTitle).toBe('Dashboard')
    expect(validateRecording(result.doc).ok).toBe(true)
  })

  test('an EMPTY recording is valid and saved (the review screen handles zero steps)', async () => {
    await started(harness, 'wf_empty')
    const result = await harness.session.stop()
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.empty).toBe(true)
    expect(result.doc.steps).toEqual([])
    expect(validateRecording(result.doc).ok).toBe(true)
    expect(await loadRecording('wf_empty')).toBeDefined()
  })

  test('refuses when no recording is in progress', async () => {
    const result = await harness.session.stop()
    expect(result.ok).toBe(false)
  })
})

describe('cancel', () => {
  test('drops the recording, the mappings and the session; restores the badge', async () => {
    await started(harness, 'wf_cancel')
    await harness.session.recordAction(capturedAction({ kind: 'type', value: '2026-03', a11y: undefined }), 11)
    expect(await loadMappingEntries('wf_cancel')).not.toEqual({})

    const result = await harness.session.cancel()
    expect(result.ok).toBe(true)
    expect(await loadRecording('wf_cancel')).toBeUndefined()
    expect(await loadMappingEntries('wf_cancel')).toEqual({})
    expect(await loadRecorderSession()).toBeNull()
    expect(harness.scripting.registered).toHaveLength(0)
    expect(harness.restoreBadgeCalls).toBe(1)
  })

  test('refuses when no recording is in progress', async () => {
    expect(await harness.session.cancel()).toMatchObject({ ok: false })
  })
})

describe('updateStep (tasks 2.6, 3.1, 2.8)', () => {
  async function recordingWithSteps(workflowId: string): Promise<void> {
    await started(harness, workflowId)
    await harness.session.recordAction(capturedAction(), 11) // s1 nav, s2 click "Pay now" (money-locked)
    await harness.session.recordAction(
      capturedAction({ kind: 'type', url: `https://${ORIGIN}/filter`, a11y: { role: 'textbox', name: 'Month' }, value: '2026-03' }),
      11,
    ) // s3 nav, s4 type {{v1}}
    const stop = await harness.session.stop()
    if (!stop.ok) throw new Error(`fixture stop failed: ${stop.error}`)
  }

  test('sets and clears a note (task 2.6)', async () => {
    await recordingWithSteps('wf_note')
    expect(await harness.session.updateStep('wf_note', 's2', { note: 'Opens the statement PDF' })).toEqual({ ok: true })
    let saved = await loadRecording('wf_note')
    expect(saved?.steps.find((step) => step.id === 's2')?.capture.note).toBe('Opens the statement PDF')
    await harness.session.updateStep('wf_note', 's2', { note: '' })
    saved = await loadRecording('wf_note')
    expect(saved?.steps.find((step) => step.id === 's2')?.capture.note).toBeUndefined()
  })

  test('the effect answer sets effectAnswer + effect (show-only → read)', async () => {
    await recordingWithSteps('wf_effect')
    const stepId = (await loadRecording('wf_effect'))?.steps.find((step) => step.type === 'type')?.id
    expect(await harness.session.updateStep('wf_effect', stepId ?? '', { effectAnswer: 'show-only' })).toEqual({ ok: true })
    const saved = await loadRecording('wf_effect')
    const step = saved?.steps.find((candidate) => candidate.type === 'type')
    expect(step?.capture.effectAnswer).toBe('show-only')
    expect(step?.capture.effect).toBe('read')
  })

  test('refuses the effect answer for a money-locked step with the honest message', async () => {
    await recordingWithSteps('wf_money_eff')
    const result = await harness.session.updateStep('wf_money_eff', 's2', { effectAnswer: 'show-only' })
    expect(result).toEqual({ ok: false, error: 'the read-only answer is not available for money-moving actions' })
  })

  test('markInput declares the typed input and puts {{name}} as valueInput (task 2.8)', async () => {
    await recordingWithSteps('wf_mark')
    const saved = await loadRecording('wf_mark')
    const typeStep = saved?.steps.find((step) => step.type === 'type')
    expect(typeStep?.value).toBe('{{v1}}')

    const result = await harness.session.updateStep('wf_mark', typeStep?.id ?? '', { markInput: { name: 'statement_month', type: 'month' } })
    expect(result).toEqual({ ok: true })
    const after = await loadRecording('wf_mark')
    const marked = after?.steps.find((step) => step.type === 'type')
    expect(marked?.capture.valueInput).toBe('statement_month')
    expect(after?.inputs).toEqual({ statement_month: { type: 'month' } })
    // The step's value stays the placeholder; the mapping value is untouched.
    expect(marked?.value).toBe('{{v1}}')
    expect((await loadMappingEntries('wf_mark'))['v1']).toEqual({ value: '2026-03', type: 'month' })
  })

  test('markInput: null clears the declaration', async () => {
    await recordingWithSteps('wf_unmark')
    const typeStep = (await loadRecording('wf_unmark'))?.steps.find((step) => step.type === 'type')
    await harness.session.updateStep('wf_unmark', typeStep?.id ?? '', { markInput: { name: 'month', type: 'month' } })
    expect(await harness.session.updateStep('wf_unmark', typeStep?.id ?? '', { markInput: null })).toEqual({ ok: true })
    const saved = await loadRecording('wf_unmark')
    expect(saved?.inputs).toEqual({})
    expect(saved?.steps.find((step) => step.type === 'type')?.capture.valueInput).toBeUndefined()
  })

  test('markInput refusals: money-locked, no masked value, bad identifier, collisions', async () => {
    await recordingWithSteps('wf_refuse')
    // Money-locked click step (no masked value AND money-locked).
    expect(await harness.session.updateStep('wf_refuse', 's2', { markInput: { name: 'pay', type: 'text' } })).toEqual({
      ok: false,
      error: 'a money-moving step cannot be marked as a changing input',
    })
    // A navigate step has no masked value.
    expect(await harness.session.updateStep('wf_refuse', 's1', { markInput: { name: 'page', type: 'text' } })).toEqual({
      ok: false,
      error: 'this step has no masked value to mark as a changing input',
    })
    const typeStep = (await loadRecording('wf_refuse'))?.steps.find((step) => step.type === 'type')
    // Bad identifier.
    expect(await harness.session.updateStep('wf_refuse', typeStep?.id ?? '', { markInput: { name: '9month', type: 'month' } })).toMatchObject({ ok: false })
    expect(await harness.session.updateStep('wf_refuse', typeStep?.id ?? '', { markInput: { name: 'has space', type: 'month' } })).toMatchObject({ ok: false })
    // Declare once, then a collision with the recording's inputs…
    await harness.session.updateStep('wf_refuse', typeStep?.id ?? '', { markInput: { name: 'month', type: 'month' } })
    expect(await harness.session.updateStep('wf_refuse', typeStep?.id ?? '', { markInput: { name: 'month', type: 'text' } })).toMatchObject({ ok: false })
    // …and a second marking on the same step keeps only one declaration.
    const saved = await loadRecording('wf_refuse')
    expect(saved?.inputs).toEqual({ month: { type: 'month' } })
  })

  test('refuses unknown recordings and unknown steps', async () => {
    expect(await harness.session.updateStep('wf_missing', 's1', { note: 'x' })).toMatchObject({ ok: false })
    await recordingWithSteps('wf_known')
    expect(await harness.session.updateStep('wf_known', 's999', { note: 'x' })).toMatchObject({ ok: false })
  })
})

describe('requestScreenshot (task 2.9)', () => {
  async function ambiguousRecording(workflowId: string, withPos: boolean): Promise<string> {
    await started(harness, workflowId)
    await harness.session.recordAction(
      capturedAction({
        // Ranked order (validator-enforced): text, then CSS, then pos.
        locators: [
          { locator: 'text=Details', matches: 2 },
          { locator: 'css=.row > button', matches: 3 },
          ...(withPos ? [{ locator: 'pos=200,400', matches: 1 }] : []),
        ],
      }),
      11,
    )
    const stop = await harness.session.stop()
    if (!stop.ok) throw new Error(`fixture stop failed: ${stop.error}`)
    const saved = await loadRecording(workflowId)
    return saved?.steps.find((step) => step.type === 'click')?.id ?? ''
  }

  test('refuses an unambiguous step — nothing to disambiguate', async () => {
    await started(harness, 'wf_clear')
    await harness.session.recordAction(capturedAction(), 11) // all matches === 1
    await harness.session.stop()
    const clickId = (await loadRecording('wf_clear'))?.steps.find((step) => step.type === 'click')?.id ?? ''
    const result = await harness.session.requestScreenshot('wf_clear', clickId)
    expect(result).toMatchObject({ ok: false })
    expect(result.ok === false && result.error).toContain('not ambiguous')
  })

  test('refuses when the step recorded no pos candidate', async () => {
    const clickId = await ambiguousRecording('wf_nopos', false)
    const result = await harness.session.requestScreenshot('wf_nopos', clickId)
    expect(result.ok === false && result.error).toContain('no position candidate')
  })

  test('happy path: captures the visible tab, masks via offscreen, stores the masked URL', async () => {
    const clickId = await ambiguousRecording('wf_shot', true)
    const result = await harness.session.requestScreenshot('wf_shot', clickId)
    expect(result).toEqual({ ok: true })
    const saved = await loadRecording('wf_shot')
    const click = saved?.steps.find((step) => step.id === clickId)
    expect(click?.capture.screenshot).toBe('data:image/jpeg;base64,MASKED')
    // The raw capture never persisted — only the masked URL.
    expect(JSON.stringify(harness.driver.dump())).not.toContain('data:image/jpeg;base64,RAW')
  })

  test('refuses a second screenshot for the same step (one only)', async () => {
    const clickId = await ambiguousRecording('wf_once', true)
    expect(await harness.session.requestScreenshot('wf_once', clickId)).toEqual({ ok: true })
    const result = await harness.session.requestScreenshot('wf_once', clickId)
    expect(result.ok === false && result.error).toContain('already has its one masked screenshot')
  })

  test('reports the masker failure honestly', async () => {
    const failing = makeHarness({ offscreen: { ok: false, error: 'canvas unavailable' } })
    await started(failing, 'wf_fail')
    await failing.session.recordAction(
      capturedAction({
        locators: [
          { locator: 'text=Details', matches: 2 },
          { locator: 'css=.row > button', matches: 3 },
          { locator: 'pos=10,10', matches: 1 },
        ],
      }),
      11,
    )
    await failing.session.stop()
    const clickId = (await loadRecording('wf_fail'))?.steps.find((step) => step.type === 'click')?.id ?? ''
    const result = await failing.session.requestScreenshot('wf_fail', clickId)
    expect(result).toEqual({ ok: false, error: 'canvas unavailable' })
  })
})

describe('listSummaries + deleteRecording', () => {
  test('rows carry stepCount, signInSuspended and hasDraft', async () => {
    await started(harness, 'wf_withdraft')
    await harness.session.recordAction(capturedAction(), 11)
    await harness.session.stop()

    await started(harness, 'wf_suspend_list')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: `https://${ORIGIN}/login`, reason: 'sign-in' }, { tab: { id: 11 } })
    await harness.session.stop()

    const rows = await harness.session.listSummaries()
    expect(rows).toHaveLength(2)
    const withDraft = rows.find((row) => row.workflowId === 'wf_withdraft')
    expect(withDraft).toMatchObject({
      name: 'Fetch statement',
      domains: [ORIGIN],
      stepCount: 2,
      signInSuspended: false,
      hasDraft: true, // the fake declares a draft for this lineage
      guided: false,
    })
    const suspended = rows.find((row) => row.workflowId === 'wf_suspend_list')
    expect(suspended).toMatchObject({ stepCount: 0, signInSuspended: true, hasDraft: false, guided: false })
  })

  test('deleteRecording removes the recording and its mappings', async () => {
    await started(harness, 'wf_del')
    await harness.session.recordAction(capturedAction({ kind: 'type', value: '2026-03', a11y: undefined }), 11)
    await harness.session.stop()
    expect(await loadRecording('wf_del')).toBeDefined()

    expect(await harness.session.deleteRecording('wf_del')).toEqual({ ok: true })
    expect(await loadRecording('wf_del')).toBeUndefined()
    expect(await loadMappingEntries('wf_del')).toEqual({})
    expect(await harness.session.deleteRecording('wf_del')).toMatchObject({ ok: false })
  })
})

describe('reattach (worker restart)', () => {
  test('re-asserts the registrations and the badge from the persisted session', async () => {
    await started(harness, 'wf_re')
    await harness.session.handleFrameMessage({ type: 'recorder-suspended', url: `https://${ORIGIN}/login`, reason: 'sign-in' }, { tab: { id: 11 } })

    // Simulate a worker restart: a NEW session instance over the SAME storage.
    const restarted = makeHarness({ storage: harness.driver })
    await restarted.session.reattach()
    expect(restarted.scripting.registered).toHaveLength(2)
    expect(restarted.scripting.registered.map((script) => script.id)).toEqual([RECORDER_CAPTURE_SCRIPT_ID, RECORDER_OBSERVE_SCRIPT_ID])
    // The badge reflects the PERSISTED (suspended) state, in grey.
    expect(restarted.badge.current).toMatchObject({ text: 'REC', color: '#5f6368' })
  })

  test('is a no-op when no session is persisted', async () => {
    await harness.session.reattach()
    expect(harness.scripting.registered).toHaveLength(0)
    expect(harness.badge.current.text).toBe('')
  })
})

describe('isRecorderFrameMessage', () => {
  test('accepts the three frame types and rejects everything else', () => {
    expect(isRecorderFrameMessage({ type: 'recorder-capture', action: capturedAction() })).toBe(true)
    expect(isRecorderFrameMessage({ type: 'recorder-suspended', url: 'https://x/', reason: 'sign-in' })).toBe(true)
    expect(isRecorderFrameMessage({ type: 'recorder-resumed', url: 'https://x/' })).toBe(true)
    expect(isRecorderFrameMessage({ type: 'page-ready-notify', url: 'https://x/' })).toBe(false)
    expect(isRecorderFrameMessage({ type: 'ping' })).toBe(false)
    expect(isRecorderFrameMessage(null)).toBe(false)
    expect(isRecorderFrameMessage('recorder-capture')).toBe(false)
  })
})
