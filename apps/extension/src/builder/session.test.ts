/*
 * The guided-builder session service's tests (tasks 3.1–3.6), plain Node
 * over MemoryDriver + scripted providers + a scripted frame — the drafting
 * service.test.ts pattern. Covered:
 *
 * - the loop's shape: outline turn → proposal → auto-run → checks →
 *   confirm → the step-result turn → the next model turn (decision 1 + 3);
 * - approval-first for form-control targets (decision 2) and the
 *   pre-run rejection that never runs anything;
 * - the money block (nothing runs, the notice rides the status);
 * - the unknown-id refusal feeding buildUnknownIdTurn back;
 * - the data-sent hold (decision 2): the effect question, show-only keeps
 *   the step, changes withdraws it;
 * - rejected steps NEVER enter the log (decision 6);
 * - the ≤3-questions hold and the answers turn;
 * - the value hold (a bare input name asks the user; the typed value lands
 *   in the device-only mapping store only);
 * - the done gate (task 3.5): refused when no goal evidence; accepted →
 *   the standing questions → the draft (buildMode guided, origin ai) → the
 *   cold replay pass; the failure report kept and fed back (decision 7);
 * - privacy: the masking mapping never reaches the persisted session.
 */

import { describe, expect, test, vi } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { STORAGE_KEYS, type VersionProvenance } from '../lib/stores'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { validateWorkflow } from '@bwa/workflow-schema'
import type { DraftingTurn } from '@bwa/drafting'
import type { BuilderToContent } from '../lib/protocol'
import { loadDraftChoice, saveDraftChoice } from '../google/choice'
import { loadMappingEntries, saveMappingEntry, saveRecording, loadRecording } from '../recorder/store'
import { DraftingApiError } from '../drafting/errors'
import { BUILDER_SESSION_MAX_TURNS, LATE_TAB_WAIT_MS, createBuilderSession, type BuilderRunRequest, type BuilderSessionDeps, type BuilderRunOutcome } from './session'
import { loadBuilderSession, requestBuilderStop, saveBuilderSession, type BuilderSessionState } from './store'
import { updateSettings } from '../lib/stores'
import { loadBuilderUsage } from './usage'

const NOW = 1_800_000_000_000

/* ------------------------------------------------------------------ */
/* The scripted frame + world                                          */
/* ------------------------------------------------------------------ */

const START_URL = 'https://portal.example/home'

function outlineEntries() {
  return [
    { id: 'e1', role: 'link', name: 'Reports', nearby: '' },
    { id: 'e2', role: 'button', name: 'Search', nearby: 'Invoices | {{v1}}' },
    { id: 'e3', role: 'link', name: 'Payment history', nearby: '' },
    { id: 'e4', role: 'textbox', name: 'Query', nearby: '{{v1}}' },
    { id: 'e5', role: 'button', name: 'Pay now', nearby: '' },
  ]
}

/** Elements the page has but the (short) scripted outline does not list: a pick of one is found like any other. */
const FURTHER_ENTRIES = [
  { id: 'e7', role: 'generic', name: 'Tartu', nearby: '' },
  { id: 'e8', role: 'generic', name: 'note', nearby: '' },
]
const entryOf = (id: string) => [...outlineEntries(), ...FURTHER_ENTRIES].find((entry) => entry.id === id)

/** What the scripted frame answers, per command type. */
interface FrameScript {
  runOutcomes: BuilderRunOutcome[]
  dataSent: boolean[]
  highlightMissing: string[]
  hrefs: Record<string, string | undefined>
}

function proposalAnswer(target: string, kind: string, say = 'Proposing', extra = ''): string {
  // Every click and download carries the AI's judgement about money.
  if ((kind === 'click' || kind === 'download') && !extra.includes('"money"')) extra = `${extra}, "money": { "moves": false, "why": "It only shows a page" }`
  return ['```json', `{ "say": "${say}", "action": { "kind": "${kind}", "target": "${target}"${extra}} }`, '```'].join('\n')
}

const QUESTIONS_ANSWER = ['```json', '{ "say": "Let me ask", "questions": ["Which month?"] }', '```'].join('\n')
const DONE_ANSWER = ['```json', '{ "say": "All done", "done": true }', '```'].join('\n')

/* ------------------------------------------------------------------ */
/* The harness                                                         */
/* ------------------------------------------------------------------ */

interface Harness {
  service: ReturnType<typeof createBuilderSession>
  /** Builds ANOTHER service over the SAME storage (the worker-restart shape: fresh module state). */
  rebuild(depsOverrides?: Partial<BuilderSessionDeps>): ReturnType<typeof createBuilderSession>
  sent: BuilderToContent[]
  answers: string[]
  sentTurnLists: DraftingTurn[][]
  imports: Array<{ doc: WorkflowDocument; provenance: VersionProvenance }>
  replays: Array<{ workflowId: string; version: number }>
  statuses: unknown[]
  frame: FrameScript
  runCalls: Array<{ kind: string; locators: string[]; value?: string; url?: string }>
  driver: MemoryDriver
  /** The edit session's scripted baseline (design decision 8); null = nothing approved. */
  editBaseline: import('../lib/stores').LatestApprovedDoc | null
  /** The address the scripted page stands on: steps that report one move it. */
  page: { url: string }
  /** The deps the service was built over (wrap a seam via `rebuild`). */
  deps: BuilderSessionDeps
}

function harness(overrides: Partial<BuilderSessionDeps> = {}, frame: FrameScript = { runOutcomes: [], dataSent: [], highlightMissing: [], hrefs: {} }): Harness {
  const driver = new MemoryDriver()
  setStorageDriver(driver)
  const sent: BuilderToContent[] = []
  const sentTurnLists: DraftingTurn[][] = []
  const imports: Harness['imports'] = []
  const replays: Harness['replays'] = []
  const statuses: unknown[] = []
  const runCalls: Harness['runCalls'] = []

  const h: Harness = {
    sent,
    answers: [],
    sentTurnLists,
    imports,
    replays,
    statuses,
    frame,
    runCalls,
    driver,
    editBaseline: null,
    page: { url: START_URL },
    deps: null as unknown as BuilderSessionDeps,
    service: null as unknown as ReturnType<typeof createBuilderSession>,
    rebuild: (depsOverrides: Partial<BuilderSessionDeps> = {}) => createBuilderSession(following({ ...deps, ...depsOverrides })),
  }

  // The page stands where the last step left it, also when a test scripts its own steps.
  const following = (inner: BuilderSessionDeps): BuilderSessionDeps => ({
    ...inner,
    runStep: async (tab, request) => {
      const outcome = await inner.runStep(tab, request)
      if (outcome.ok && typeof outcome.url === 'string') h.page.url = request.kind === 'navigate' && request.url !== undefined ? request.url : outcome.url
      return outcome
    },
  })

  const deps: BuilderSessionDeps = {
    now: () => new Date(NOW),
    tabs: {
      query: async () => [{ id: 7, url: START_URL, windowId: 3 }],
      get: async (tabId) => ({ id: tabId, url: START_URL, windowId: 3 }),
      update: async () => ({}),
      create: async () => ({ id: 42 }),
    },
    permissions: { contains: async () => true },
    scripting: {
      registerContentScripts: async () => {},
      unregisterContentScripts: async () => {},
    },
    sendToTab: async (_tab, message) => {
      sent.push(message)
      switch (message.type) {
        case 'builder-outline':
          return {
            type: 'builder-outline-result',
            outline: { entries: outlineEntries(), truncated: false },
            masking: [{ placeholderName: 'v1', type: 'text', value: 'Acme Ltd' }],
            url: START_URL,
            // The frame keeps the picked element in the new outline.
            ...(message.keep !== undefined ? { kept: entryOf(message.keep) ?? null } : {}),
          }
        case 'builder-outline-more':
        case 'builder-outline-region':
          return { type: `${message.type}-result`, outline: { entries: outlineEntries(), truncated: false } }
        case 'builder-highlight-proposal': {
          if (frame.highlightMissing.includes(message.id)) return { type: 'builder-highlight-proposal-result', ok: false, reason: 'unknown-id' }
          const entries = outlineEntries()
          const entry = entryOf(message.id) ?? entries[0]
          return {
            type: 'builder-highlight-proposal-result',
            ok: true,
            entry,
            // As the frame answers: the links of this page lead to addresses.
            webLink: entry?.role === 'link',
            locators: [{ locator: `css=#${message.id}`, matches: 1 }],
            ...(frame.hrefs[message.id] !== undefined ? { href: frame.hrefs[message.id] } : message.id === 'e1' ? { href: 'https://portal.example/reports' } : {}),
          }
        }
        case 'builder-highlight-locator':
          return { type: 'builder-highlight-locator-result', matched: true, matches: 2 }
        case 'builder-clear-highlight':
          return { type: 'builder-clear-highlight-result' }
        case 'builder-pick-start':
          return { type: 'builder-pick-start-result', ok: true }
        case 'builder-pick-stop':
          return { type: 'builder-pick-stop-result' }
        case 'builder-run-step':
          return frame.runOutcomes.length > 0
            ? { type: 'builder-run-step-result', url: 'https://portal.example/reports', ...(frame.runOutcomes.shift() as object) }
            : { type: 'builder-run-step-result', ok: true, matchCount: 1, url: 'https://portal.example/reports', checks: [{ check: 'elementPresent', passed: true }] }
        case 'builder-check-expect':
          return { type: 'builder-check-expect-result', checks: [{ check: 'elementPresent', passed: true }], url: 'https://portal.example/reports' }
        case 'builder-data-sent-since':
          return { type: 'builder-data-sent-since-result', sent: frame.dataSent.shift() ?? false }
        case 'builder-field-rects':
          return { type: 'builder-field-rects-result', rects: [{ x: 1, y: 2, width: 3, height: 4 }] }
        case 'builder-page-status':
          return { type: 'builder-page-status-result', url: h.page.url, ready: true, picking: false }
        default:
          return null
      }
    },
    runStep: async (_tab, request) => {
      runCalls.push({ kind: request.kind, locators: request.locators, ...(request.value !== undefined ? { value: request.value } : {}), ...(request.url !== undefined ? { url: request.url } : {}) })
      return { ok: true, matchCount: 1, url: 'https://portal.example/reports', checks: [{ check: 'textVisible', passed: true, expected: 'Monthly reports' }] }
    },
    dataSentSince: async () => frame.dataSent.shift() ?? false,
    emit: (status) => statuses.push(status),
    createProvider: async () => ({
      send: async (turns) => {
        sentTurnLists.push(turns.map((turn) => ({ ...turn })))
        return h.answers.length > 0 ? (h.answers.shift() as string) : QUESTIONS_ANSWER
      },
    }),
    saveMappingEntry: (workflowId, name, entry) => saveMappingEntry(workflowId, name, entry),
    loadMappingEntries: (workflowId) => loadMappingEntries(workflowId),
    saveRecording: (recording) => saveRecording(recording),
    // The edit seam (design decision 8): scripted per test via `h.editBaseline`.
    loadWorkflowDoc: async () => h.editBaseline,
    importDraft: async (doc, provenance) => {
      imports.push({ doc, provenance })
      return { version: doc.version }
    },
    runColdReplay: async (workflowId, version) => {
      replays.push({ workflowId, version })
      return { ok: true, report: { ranAt: new Date(NOW).toISOString(), version, passed: true, runStatus: 'succeeded', steps: [] } }
    },
    ...overrides,
  }
  h.deps = deps
  h.service = createBuilderSession(following(deps))
  return h
}

/** The session-start input the panel sends. */
function startInput() {
  return { goal: 'download last month’s invoice PDF', name: 'Fetch invoices', provider: 'hosted' as const }
}

/** Waits until the persisted session reaches the predicate (the drive loop is async). */
async function waitForState(predicate: (state: BuilderSessionState | null) => boolean, what: string): Promise<BuilderSessionState> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const state = await loadBuilderSession()
    if (predicate(state)) return state as BuilderSessionState
    if (Date.now() > deadline) throw new Error(`the session never reached "${what}" (status: ${state?.status ?? 'none'})`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** The user clicks an element while pointing (the frame's report). */
async function point(h: Harness, id = 'e1', service = h.service): Promise<BuilderSessionState> {
  const state = await waitForState((s) => s?.status === 'pick', 'pointing')
  const entry = outlineEntries().find((candidate) => candidate.id === id) ?? null
  await service.handlePickedReport(entry, state.sessionId)
  return (await loadBuilderSession()) as BuilderSessionState
}

/** Points at an element and says what should happen with it: the only way to ask the AI for a step. */
async function describeStep(h: Harness, text: string, id = 'e1', service = h.service) {
  await point(h, id, service)
  return service.pickChoice(text)
}

/** What a step does, as the AI's scripted answer says it. */
interface Described {
  action: 'open' | 'download' | 'read' | 'read-rows' | 'condition' | 'next-pages'
  name?: string
  is?: string
  text?: string
  as?: 'number'
  decimal?: '.' | ','
  more?: boolean
}

/** Describes the picked element; the AI (scripted) answers with the step. Ends when the session waits again. */
async function doStep(h: Harness, input: Described, service = h.service) {
  const before = (await loadBuilderSession()) as BuilderSessionState
  const target = before.picked?.id ?? 'e1'
  const each = before.pickedGroup?.chosen === true || input.action === 'read-rows' ? ', "each": true' : ''
  const compare = [`"target": "${target}"`, `"is": "${input.is ?? 'contains'}"`, ...(input.text !== undefined ? [`"text": "${input.text}"`] : []), ...(input.as !== undefined ? ['"as": "number"'] : []), ...(input.decimal !== undefined ? [`"decimal": "${input.decimal}"`] : []), ...(input.more === true ? ['"further": true'] : [])].join(', ')
  const answer =
    input.action === 'open'
      ? proposalAnswer(target, 'click', 'Open', each)
      : input.action === 'download'
        ? proposalAnswer(target, 'download', 'Download', each)
        : input.action === 'condition'
          ? ['```json', `{ "say": "Checking", "condition": { ${compare} } }`, '```'].join('\n')
          : input.action === 'next-pages'
            ? ['```json', `{ "say": "All pages", "nextPages": { "target": "${target}" } }`, '```'].join('\n')
            : proposalAnswer(target, 'extract', 'Read', `, "value": "${input.name ?? 'value'}"${each}`)
  if (input.action === 'read-rows' && before.pickedGroup?.chosen !== true) await service.pickGroup('all')
  h.answers.unshift(answer)
  let outcome = await service.pickChoice(`${input.action} ${input.text ?? ''}`)
  if ((await loadBuilderSession())?.status === 'first-request') outcome = await service.sendRequest()
  if (outcome.ok) await settled()
  return outcome
}

async function startSession(h: Harness, text = 'open the reports page', id = 'e1'): Promise<void> {
  const result = await h.service.start(startInput())
  expect(result.ok).toBe(true)
  expect((await describeStep(h, text, id)).ok).toBe(true)
}

/** "That's everything": waits for the session to rest in 'next-step', then the user ends it (goal checks, no AI). */
async function finishBuilding(h: Harness): Promise<void> {
  await waitForState((s) => s?.status === 'pick', 'the wait for the next element')
  let outcome = await h.service.finish()
  // Loose ends are named once; these tests are about what follows, so the user continues anyway.
  if (((await loadBuilderSession()) as BuilderSessionState | null)?.looseEnds != null) outcome = await h.service.finish(true)
  expect(outcome.ok).toBe(true)
}

/**
 * Waits until the drive loop has STOPPED (every scripted sequence ends at an
 * external wait — confirm/approval/questions/…), so a test never hands a
 * live loop to the next test's storage driver.
 */
async function settled(): Promise<void> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const state = await loadBuilderSession()
    const status = state?.status
    if (status !== undefined && status !== 'proposing' && status !== 'running') return
    if (Date.now() > deadline) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * AI-led: the AI acts by itself until its scripted answers run out; its next answer is then a question, which
 * waits for the user. So a session in 'questions' has done everything it was told to.
 */
async function rests(): Promise<BuilderSessionState> {
  return waitForState((s) => s?.status === 'questions', 'the AI resting')
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

describe('start (the start-page session, teaching-loop spec)', () => {
  test('starts on the active tab, registers the scripts and waits for the first element: nothing is sent', async () => {
    const h = harness()
    expect((await h.service.start(startInput())).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state).toMatchObject({ status: 'pick', startUrl: START_URL, origin: 'portal.example', tabId: 7, restUrl: START_URL, instruction: null })
    expect(state.turns).toEqual([])
    expect(state.pendingRequest).toBeNull()
    expect(h.sent.some((command) => command.type === 'builder-pick-start')).toBe(true)
    expect(h.sentTurnLists).toHaveLength(0)
    expect((await h.service.state())?.stepList).toEqual([])
  })

  test('the first description composes turn 1 with the goal, the element and the masked outline', async () => {
    const h = harness()
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    const state = await waitForState((s) => s?.status === 'first-request', 'the first request')
    expect(state.outline?.entries.map((entry) => entry.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5'])
    expect(state.turns[0]?.content).toContain('download last month’s invoice PDF')
    expect(state.turns[0]?.content).toContain('open the reports page')
    expect(state.turns[0]?.content).toContain('PICKED ELEMENT DATA')
    expect(state.turns[0]?.content).toContain('{{v1}}')
    // The masking mapping went to the DEVICE-ONLY mapping store.
    const mapping = await loadMappingEntries(state.workflowId)
    expect(mapping.v1).toEqual({ value: 'Acme Ltd', type: 'text' })
    // PRIVACY: the persisted session never carries the mapping value.
    expect(JSON.stringify(await h.driver.get<unknown>(STORAGE_KEYS.builderSession))).not.toContain('Acme Ltd')
  })

  test('a page that cannot be pointed at yet still starts; its frame arms pointing as soon as it is there', async () => {
    const h = harness()
    let live = false
    h.service = h.rebuild({ sendToTab: async (tab, message) => (live ? h.deps.sendToTab(tab, message) : null) })
    expect((await h.service.start(startInput())).ok).toBe(true)
    const paused = (await loadBuilderSession()) as BuilderSessionState
    expect(paused.status).toBe('next-step')
    expect(paused.notice).toContain('Pointing could not start')
    live = true
    await h.service.handleFrameReady(99) // another tab: not this session's page
    expect((await loadBuilderSession())?.status).toBe('next-step')
    await h.service.handleFrameReady(7)
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', notice: null })
  })

  test('injects the frame into the open start page when it does not answer (registrations reach only later loads)', async () => {
    const h = harness()
    const injected: number[] = []
    let frameLive = false
    const service = h.rebuild({
      injectFrame: async (tabId) => {
        injected.push(tabId)
        frameLive = true
      },
      sendToTab: async (tab, message) => (frameLive ? h.deps.sendToTab(tab, message) : null),
    })
    const result = await service.start(startInput())
    expect(result.ok).toBe(true)
    expect(injected).toEqual([7])
    const state = await loadBuilderSession()
    expect(state?.status).toBe('pick')
  })

  test('does not inject when the frame already answers', async () => {
    const h = harness()
    const injected: number[] = []
    const service = h.rebuild({ injectFrame: async (tabId) => void injected.push(tabId) })
    expect((await service.start(startInput())).ok).toBe(true)
    expect(injected).toEqual([])
  })

  test('refuses an ungranted origin honestly', async () => {
    const h = harness({ permissions: { contains: async () => false } })
    const result = await h.service.start(startInput())
    if (result.ok) throw new Error('start must refuse an ungranted origin')
    expect(result.error).toContain('Site access')
    expect(await loadBuilderSession()).toBeNull()
  await settled()
  })

  test('refuses a second session while one is live', async () => {
    const h = harness()
    await h.service.start(startInput())
    const again = await h.service.start(startInput())
    if (again.ok) throw new Error('a second start must be refused')
    expect(again.error).toContain('already running')
    await h.service.cancel()
    expect(await loadBuilderSession()).toBeNull()
  await settled()
  })

  test('validates the standing answers against the schema enums', async () => {
    const h = harness()
    const result = await h.service.start({ ...startInput(), standingAnswers: { nothingFound: 'maybe', several: 'ask' } })
    if (result.ok) throw new Error('start must refuse non-enum standing answers')
    expect(result.error).toContain('schema values')
  await settled()
  })
})

describe('the loop — proposal → auto-run → checks → confirm (decisions 1 + 3)', () => {
  test('an auto proposal on a navigation link runs, checks, and holds for confirm', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click', 'Click Reports'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'confirm', 'confirm')
    // Decision 2: a link click ran WITHOUT approval (runStep called directly).
    expect(h.runCalls.map((call) => call.kind)).toEqual(['click'])
    // Decision 3: the checks + the one-line result ride the status.
    expect(state.ranStep?.checks.expectedMet).toBe(true)
    expect(state.ranStep?.checks.locatorUnique).toBe(true)
    expect(state.ranStep?.resultLine).toContain('Clicked')
    // The step is NOT yet in the log (confirmation first).
    expect(state.log).toHaveLength(0)
    // The highlight + clear frames happened.
    expect(h.sent.map((command) => command.type)).toContain('builder-highlight-proposal')
    expect(h.sent.map((command) => command.type)).toContain('builder-clear-highlight')

    const outcome = await h.service.confirmStep()
    expect(outcome.ok).toBe(true)
    const confirmed = await waitForState((s) => s?.log.length === 1, 'the confirmed step')
    expect(confirmed.log[0]?.type).toBe('click')
    // One element, one step: the session waits for the next element, and the
    // result is held for the next request.
    expect(confirmed.status).toBe('pick')
    expect(confirmed.instruction).toBeNull()
    expect(h.sentTurnLists).toHaveLength(1)
    expect(confirmed.heldTurn).toContain('Expected result met: yes')
    expect(confirmed.heldTurn).toContain('The user CONFIRMED')
  await settled()
  })

  test('a step that ACTED but missed its expected result reaches confirm; keep-anyway keeps it and tells the model', async () => {
    const h = harness({
      runStep: async () => ({
        ok: false,
        error: 'the expected result was not met (textVisible)',
        matchCount: 1,
        url: 'https://portal.example/reports',
        checks: [{ check: 'textVisible', passed: false, expected: 'Monthly reports' }],
      }),
    })
    h.answers = [proposalAnswer('e1', 'click', 'Click Reports'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(state.ranStep?.checks.expectedMet).toBe(false)
    // A plain confirm is still refused…
    expect((await h.service.confirmStep()).ok).toBe(false)
    // …keep-anyway is the user's override for the expected result only.
    expect((await h.service.confirmStep(true)).ok).toBe(true)
    const kept = await waitForState((s) => s?.log.length === 1, 'the kept step')
    expect(kept.heldTurn).toContain('KEPT the step although the expected-result check failed')
  await settled()
  })

  test('keep-anyway cannot override a target that is not found uniquely', async () => {
    const h = harness({
      runStep: async () => ({ ok: false, error: 'x', matchCount: 1, url: 'https://portal.example/reports', checks: [{ check: 'textVisible', passed: false }] }),
    })
    const base = h.deps.sendToTab
    h.service = h.rebuild({
      sendToTab: async (tab, message) =>
        message.type === 'builder-highlight-proposal'
          ? {
              type: 'builder-highlight-proposal-result',
              webLink: true,
              ok: true,
              entry: { id: 'e1', role: 'link', name: 'Reports', nearby: '' },
              locators: [{ locator: 'css=a', matches: 3 }],
              href: 'https://portal.example/reports',
            }
          : base(tab, message),
    })
    h.answers = [proposalAnswer('e1', 'click', 'Click Reports'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(state.ranStep?.checks.locatorUnique).toBe(false)
    expect((await h.service.confirmStep(true)).ok).toBe(false)
  await settled()
  })

  test('a step that never acted (no check results) is fed back as unrunnable, not confirmed', async () => {
    const h = harness({ runStep: async () => ({ ok: false, error: 'not-found' }) })
    h.answers = [proposalAnswer('e1', 'click', 'Click Reports'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(state.ranStep).toBeNull()
    expect(state.turns.some((turn) => turn.content.includes('not-found'))).toBe(true)
  await settled()
  })

  test('a form-control click holds for approval first (decision 2, spec: search button)', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e2', 'click'), QUESTIONS_ANSWER]
    await startSession(h, 'press the button', 'e2')
    await waitForState((s) => s?.status === 'approval', 'approval')
    // Nothing ran yet.
    expect(h.runCalls).toHaveLength(0)
    const outcome = await h.service.approveStep()
    expect(outcome.ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(h.runCalls.map((call) => call.kind)).toEqual(['click'])
  await settled()
  })

  test('a pre-run rejection never runs the step and answers the model', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e2', 'click'), QUESTIONS_ANSWER]
    await startSession(h, 'press the button', 'e2')
    await waitForState((s) => s?.status === 'approval', 'approval')
    const outcome = await h.service.rejectStep('that is the wrong button')
    expect(outcome.ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(h.runCalls).toHaveLength(0)
    expect(state.log).toHaveLength(0)
    const rejectedTurn = state.turns.find((turn) => turn.content.includes('REJECTED'))
    expect(rejectedTurn?.content).toContain('that is the wrong button')
  await settled()
  })

  test('a post-run rejection DROPS the step from the log (decision 6)', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.rejectStep('not this link')
    const state = await waitForState((s) => s?.status === 'next-step', 'the question about the moved page')
    expect(state.log).toHaveLength(0)
    // The page may have changed: the user points again, and the AI hears of it then.
    expect(state.heldTurn).toContain('The user REJECTED')
    expect(state.heldTurn).toContain('not this link')
    expect(h.sentTurnLists).toHaveLength(1)
  await settled()
  })

  test('a step on another element than the picked one is refused, and nothing runs', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e2', 'click'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(h.runCalls).toHaveLength(0)
    expect(state.turns.some((turn) => turn.content.includes('"e2" is not the element the user pointed at'))).toBe(true)
    await settled()
  })

  test('the second answer that cannot be used ends the instruction: two requests, then the user points again', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e2', 'click'), proposalAnswer('e3', 'click'), proposalAnswer('e1', 'click')]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'pick', 'pointing again')
    expect(h.sentTurnLists).toHaveLength(2)
    expect(h.runCalls).toHaveLength(0)
    expect(state.notice).toContain('could not')
    expect(state.instruction).toBeNull()
    await settled()
  })

  test('a picked element that is gone from the page asks to point again', async () => {
    const h = harness()
    h.frame.highlightMissing = ['e1']
    h.answers = [proposalAnswer('e1', 'click')]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'pick', 'pointing again')
    expect(h.runCalls).toHaveLength(0)
    expect(state.notice).not.toBeNull()
    expect(h.sentTurnLists).toHaveLength(1)
    await settled()
  })

  test('a button that became a payment button after it was approved is refused with the same words', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click')]
    h.service = h.rebuild({ runStep: async () => ({ ok: false, error: 'refused', paymentButton: 'Pay now' }) })
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'pick' && typeof s.moneyBlocked === 'string', 'the refusal')
    expect(state.moneyBlocked).toContain('“Pay now”')
    expect(state.log).toEqual([])
    expect(h.sentTurnLists).toHaveLength(1)
    await settled()
  })

  test('a clear payment button is blocked outright (decision 2)', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e5', 'click'), QUESTIONS_ANSWER]
    await startSession(h, 'open it', 'e5')
    const state = await waitForState((s) => s?.status === 'pick' && typeof s.moneyBlocked === 'string', 'the money block')
    expect(h.runCalls).toHaveLength(0)
    expect(state.moneyBlocked).toContain('does not press payment buttons')
    // The AI is not asked for a way around it; it hears of it with the next instruction.
    expect(h.sentTurnLists).toHaveLength(1)
    expect(state.heldTurn).toContain('REFUSED before it ran')
  await settled()
  })
})

describe('the data-sent hold (decision 2)', () => {
  test('an auto step that sent data holds for the effect question', async () => {
    const h = harness()
    h.frame.dataSent = [true]
    h.answers = [proposalAnswer('e1', 'click'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'effect-question', 'the effect question')
    expect(h.runCalls).toHaveLength(1)

    // show-only: the step proceeds to the checks.
    const outcome = await h.service.answerEffect('show-only')
    expect(outcome.ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(state.ranStep?.dataSent).toBe(true)
    expect(state.ranStep?.checks.noOpenEffectQuestion).toBe(true)

    // The ANSWER reaches the log: without it the finished draft is refused.
    expect((await h.service.confirmStep()).ok).toBe(true)
    const kept = await waitForState((s) => s?.status === 'pick', 'the next element')
    expect(kept.log[0]?.capture).toMatchObject({ dataSent: true, effectAnswer: 'show-only', effect: 'read' })
  await settled()
  })

  test('answering "changes" withdraws the step entirely (version 1 cannot repeat it)', async () => {
    const h = harness()
    h.frame.dataSent = [true]
    h.answers = [proposalAnswer('e1', 'click'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'effect-question', 'the effect question')
    await h.service.answerEffect('changes')
    const state = await waitForState((s) => s?.status === 'next-step', 'the question about the moved page')
    expect(state.log).toHaveLength(0)
    expect(state.heldTurn).toContain('read-only')
    expect(state.notice).toContain('only look and read')
  await settled()
  })
})

describe('questions and values', () => {
  test('the model’s ≤3 questions hold; the answers become the next turn', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER, QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(state.pendingQuestions).toEqual([{ id: 'q1', question: 'Which month?' }])
    const outcome = await h.service.answerQuestions([{ id: 'q1', question: 'Which month?', answer: 'December' }])
    expect(outcome.ok).toBe(true)
    const answered = await waitForState((s) => s?.status === 'questions' && s.turns.some((turn) => turn.content.includes('December')), 'the answers turn')
    expect(answered.turns.some((turn) => turn.content.includes('[q1] "Which month?" — answer: "December"'))).toBe(true)
  await settled()
  })

  test('a stray value on a click is dropped — never asked for', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click', 'Open the invoice', ', "value": "view_invoice_action"'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(state.pendingValueName).toBeNull()
    expect(h.runCalls[0]?.value).toBeUndefined()
  await settled()
  })

  test('a link to ANOTHER site holds for approval naming the site; approve without access is refused, with access it runs and joins the draft domains', async () => {
    let granted = false
    const h = harness(
      {
        permissions: { contains: async (request) => (request.origins.some((origin) => origin.includes('pay.example')) ? granted : true) },
      },
      { runOutcomes: [], dataSent: [], highlightMissing: [], hrefs: { e1: 'https://invoice.pay.example/i/42' } },
    )
    h.answers = [proposalAnswer('e1', 'click', 'View the invoice'), QUESTIONS_ANSWER]
    await startSession(h)
    const held = await waitForState((s) => s?.status === 'approval', 'approval')
    expect(held.pendingProposal?.leavesTo).toBe('invoice.pay.example')
    expect((await h.service.state())?.proposal?.leavesTo).toBe('invoice.pay.example')
    const refused = await h.service.approveStep()
    expect(refused.ok).toBe(false)
    expect(h.runCalls).toHaveLength(0)
    granted = true
    expect((await h.service.approveStep()).ok).toBe(true)
    const ran = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(ran.extraOrigins).toEqual(['invoice.pay.example'])
    expect(h.runCalls.map((call) => call.kind)).toEqual(['click'])
  await settled()
  })

  test('a click that opens a NEW TAB on another site asks for access, then the session moves into that tab', async () => {
    let granted = false
    let clicks = 0
    const updates: Array<{ tabId: number; update: unknown }> = []
    const h = harness({
      permissions: { contains: async (request) => (request.origins.some((origin) => origin.includes('stripe.example')) ? granted : true) },
      runStep: async () => {
        clicks += 1
        return { ok: true, url: 'https://invoice.stripe.example/i/1', checks: [], matchCount: 1, openedTab: { tabId: 99, url: 'https://invoice.stripe.example/i/1#abc' } }
      },
      tabs: {
        query: async () => [{ id: 7, url: 'https://portal.example/start', windowId: 3 }],
        get: async (tabId) => ({ id: tabId, url: 'https://portal.example/start', windowId: 3 }),
        update: async (tabId, update) => {
          updates.push({ tabId, update })
          return {}
        },
      },
    })
    h.answers = [proposalAnswer('e1', 'click', 'View invoice'), QUESTIONS_ANSWER]
    await startSession(h)
    const held = await waitForState((s) => s?.status === 'approval', 'approval for the new tab')
    expect(held.pendingNewTab?.tabId).toBe(99)
    const view = await h.service.state()
    expect(view?.proposal?.leavesTo).toBe('invoice.stripe.example')
    expect(view?.proposal?.inNewTab).toBe(true)
    expect((await h.service.approveStep()).ok).toBe(false) // no access yet
    granted = true
    expect((await h.service.approveStep()).ok).toBe(true)
    const moved = await waitForState((s) => s?.status === 'confirm', 'confirm in the new tab')
    expect(moved.tabId).toBe(99)
    expect(moved.extraOrigins).toEqual(['invoice.stripe.example'])
    expect(updates).toContainEqual({ tabId: 99, update: { active: true } })
    expect(clicks).toBe(1) // the click ran ONCE — allowing does not repeat it
  await settled()
  })

  test('a new tab on the SAME site is followed at once', async () => {
    const h = harness({
      runStep: async () => ({ ok: true, url: 'https://portal.example/x', checks: [], matchCount: 1, openedTab: { tabId: 55, url: 'https://billing.portal.example/x' } }),
    })
    h.answers = [proposalAnswer('e1', 'click', 'Open billing'), QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(state.tabId).toBe(55)
    expect(state.pendingNewTab).toBeUndefined()
  await settled()
  })

  test('declining the new tab\'s site is a post-run rejection; the session stays in its tab', async () => {
    const h = harness({
      permissions: { contains: async (request) => !request.origins.some((origin) => origin.includes('stripe.example')) },
      runStep: async () => ({ ok: true, url: 'https://x', checks: [], matchCount: 1, openedTab: { tabId: 99, url: 'https://invoice.stripe.example/i/1' } }),
    })
    h.answers = [proposalAnswer('e1', 'click', 'View invoice'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'approval', 'approval')
    expect((await h.service.rejectStep('no')).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'next-step', 'the question about the moved page')
    expect(state.tabId).toBe(7)
    expect(state.pendingNewTab).toBeUndefined()
    expect(state.heldTurn).toContain('The user REJECTED the step')
  await settled()
  })

  test('a click that missed its result waits for a LATE new tab (the page fetched its address first) and offers its site', async () => {
    const waits: number[] = []
    const h = harness({
      permissions: { contains: async (request) => !request.origins.some((origin) => origin.includes('stripe.example')) },
      runStep: async () => ({ ok: false, url: 'https://portal.example/start', checks: [{ check: 'urlIncludes', passed: false, expected: 'stripe' }], matchCount: 1 }),
      openedTabSince: async (_opener, _since, waitMs) => {
        waits.push(waitMs)
        return { tabId: 99, url: 'https://invoice.stripe.example/i/1#abc' }
      },
    })
    h.answers = [proposalAnswer('e1', 'click', 'View invoice'), QUESTIONS_ANSWER]
    await startSession(h)
    const held = await waitForState((s) => s?.status === 'approval', 'approval for the late tab')
    expect(waits).toEqual([LATE_TAB_WAIT_MS])
    expect(held.pendingNewTab?.tabId).toBe(99)
    expect((await h.service.state())?.proposal?.leavesTo).toBe('invoice.stripe.example')
  await settled()
  })

  test('a tab that opens while the user looks at the result is followed on confirm, once', async () => {
    let lateTab: { tabId: number; url: string } | null = null
    const h = harness({
      openedTabSince: async () => lateTab,
    })
    h.answers = [proposalAnswer('e1', 'click', 'Open billing'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    lateTab = { tabId: 55, url: 'https://billing.portal.example/x' }
    expect((await h.service.confirmStep()).ok).toBe(true)
    const moved = await waitForState((s) => s?.status === 'confirm' && s.tabId === 55, 'confirm in the late tab')
    expect(moved.log).toHaveLength(0)
    expect((await h.service.confirmStep()).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'pick', 'the next element')
    expect(state.log).toHaveLength(1)
    expect(state.tabId).toBe(55)
  await settled()
  })

  test('after a confirmed step the next turn carries the CURRENT page outline', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click', 'Click Reports'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    const outlinesBefore = h.sent.filter((command) => command.type === 'builder-outline').length
    expect((await h.service.confirmStep()).ok).toBe(true)
    await describeStep(h, 'go on')
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(h.sent.filter((command) => command.type === 'builder-outline').length).toBe(outlinesBefore + 1)
    const resultTurn = state.turns.find((turn) => turn.content.includes('The user CONFIRMED'))
    expect(resultTurn?.content).toContain('--- OUTLINE DATA BEGIN ---')
  await settled()
  })

  test('a type step with a bare input name holds for the value; the typed value lands in the mapping store', async () => {
    const h = harness()
    h.answers = [
      proposalAnswer('e4', 'type', 'Typing the query', ', "value": "month_1"'),
      QUESTIONS_ANSWER,
    ]
    await startSession(h, 'type the month', 'e4')
    await waitForState((s) => s?.status === 'value', 'the value hold')
    expect(h.runCalls).toHaveLength(0)
    const outcome = await h.service.setValue('March 2026')
    expect(outcome.ok).toBe(true)
    // type = a form control → approval after the value.
    await waitForState((s) => s?.status === 'approval', 'approval')
    const state = await loadBuilderSession()
    expect(state).not.toBeNull()
    const mapping = await loadMappingEntries((state as BuilderSessionState).workflowId)
    expect(mapping.month_1).toEqual({ value: 'March 2026', type: 'text' })
  await settled()
  })
})

describe('the done gate + draft + cold replay (tasks 3.4/3.5, decisions 6 + 7)', () => {
  async function sessionWithDownload(): Promise<Harness> {
    const h = harness()
    // A confirmed click, then a confirmed download: one description each.
    h.answers = [
      proposalAnswer('e1', 'click'),
      proposalAnswer('e1', 'download'),
    ]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm 1')
    await h.service.confirmStep()
    await describeStep(h, 'download the file')
    await waitForState((s) => s?.status === 'confirm', 'confirm 2')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait after done')
    return h
  }

  test('without given answers a new workflow gets ask for both, and nothing is asked', async () => {
    const h = await sessionWithDownload()
    await finishBuilding(h)
    expect((await h.service.setStandingAnswers()).ok).toBe(true)
    expect(h.imports.at(-1)?.doc.cases).toMatchObject({ nothingFound: 'ask', several: 'ask' })
    await settled()
  })

  test('a confirmed step waits for the user; "That\'s everything" leads to the standing questions, then the draft + replay', async () => {
    const h = await sessionWithDownload()
    const waiting = await loadBuilderSession()
    expect(waiting?.status).toBe('pick')
    expect(waiting?.instruction).toBeNull()
    expect((await h.service.finish()).ok).toBe(true)
    const state = await loadBuilderSession()
    expect(state?.status).toBe('standing-questions')
    const outcome = await h.service.setStandingAnswers('succeed_empty', 'stop')
    expect(outcome.ok).toBe(true)
    const finished = await waitForState((s) => s?.status === 'draft-ready', 'draft-ready')
    // The draft: stored via importDraft with the ai/hosted provenance and
    // buildMode guided; the recording saved for the replay.
    expect(h.imports).toHaveLength(1)
    expect(h.imports[0]?.provenance).toEqual({ source: 'ai', route: 'hosted' })
    expect(h.imports[0]?.doc.buildMode).toBe('guided')
    expect(validateWorkflow(h.imports[0]?.doc).ok).toBe(true)
    const storedRecording = await loadRecording((state as BuilderSessionState).workflowId)
    expect(storedRecording?.steps.map((step) => step.type)).toEqual(['navigate', 'click', 'download'])
    expect(finished.draft).toEqual({ version: 1, replayPassed: true })
    expect(h.replays).toHaveLength(1)
    // The standing answers ride the document (decision 7).
    expect(h.imports[0]?.doc.cases).toMatchObject({ nothingFound: 'succeed_empty', several: 'stop' })
  await settled()
  })

  test('the slot of the session\'s choice is emptied when the draft is stored (simplify-saving-data 3.1)', async () => {
    const h = await sessionWithDownload()
    const workflowId = ((await loadBuilderSession()) as BuilderSessionState).workflowId
    await saveDraftChoice(workflowId, { kind: 'google_sheet', fileId: 'f1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await h.service.finish()
    await h.service.setStandingAnswers('succeed_empty', 'stop')
    await waitForState((s) => s?.status === 'draft-ready', 'draft-ready')
    expect(await loadDraftChoice(workflowId)).toBeUndefined()
    await settled()
  })

  test('stopping the session removes the slot (simplify-saving-data 3.1)', async () => {
    const h = await sessionWithDownload()
    const workflowId = ((await loadBuilderSession()) as BuilderSessionState).workflowId
    await saveDraftChoice(workflowId, { kind: 'google_sheet', fileId: 'f1', name: 'Ads' })
    await h.service.cancel()
    expect(await loadDraftChoice(workflowId)).toBeUndefined()
    await settled()
  })

  test('"That\'s everything" without goal evidence is refused to the user, with no AI request', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait after done')
    const sentBefore = h.sentTurnLists.length
    const outcome = await h.service.finish()
    expect(outcome.ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.status).toBe('pick')
    expect(state.notice).toContain('does not save or read anything yet')
    expect(outcome.ok && outcome.session.notice).toContain('does not save or read anything yet')
    expect(h.sentTurnLists).toHaveLength(sentBefore)
    expect(h.imports).toHaveLength(0)
    await settled()
  })

  test('a failed cold replay keeps the draft, keeps the report and holds it for the AI', async () => {
    const h = harness({
      runColdReplay: async () => ({
        ok: true as const,
        report: {
          ranAt: new Date(NOW).toISOString(),
          version: 1,
          passed: false,
          runStatus: 'failed-and-notified' as const,
          firstFailure: { stepId: 's1', stepLabel: 'click "Reports"', check: 'page', detail: 'the replay reached another host' },
          steps: [],
        },
      } satisfies import('../drafting/service').DraftingSelfTestRun),
    })
    h.answers = [proposalAnswer('e1', 'click'), proposalAnswer('e1', 'download')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm 1')
    await h.service.confirmStep()
    await describeStep(h, 'download the file')
    await waitForState((s) => s?.status === 'confirm', 'confirm 2')
    await h.service.confirmStep()
    await finishBuilding(h)
    await h.service.setStandingAnswers('ask', 'ask')
    const held = await waitForState((s) => s?.status === 'replay-failed', 'the failed test run')
    expect(held.draft?.replayError).toContain('the replay reached another host')
    expect(held.log).toHaveLength(2)
    expect(h.sentTurnLists).toHaveLength(2) // nothing goes to the AI by itself
    const runsBefore = h.runCalls.length
    expect((await h.service.fixReplay()).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'pick', 'pointing again')
    // Back to before the failing FIRST step: a fix replaces it, in a fresh tab.
    expect(state.log).toHaveLength(0)
    expect(state.tabId).toBe(42)
    expect(h.runCalls).toHaveLength(runsBefore)
    expect(h.imports).toHaveLength(1) // the draft was kept
    expect(state.lastReport?.message).toBe('the replay reached another host')
    // No request: the AI hears of the failure with the next description.
    expect(h.sentTurnLists).toHaveLength(2)
    expect(state.heldTurn).toContain('FAILED its test run')
    expect(state.heldTurn).toContain('the replay reached another host')
  await settled()
  })
})

describe('after a failed test run (decision 030)', () => {
  const failedAt = (stepId: string) => ({
    ok: true as const,
    report: { ranAt: new Date(NOW).toISOString(), version: 1, passed: false, runStatus: 'failed-and-notified' as const, firstFailure: { stepId, stepLabel: 'a step', check: 'expects', detail: 'not there' }, steps: [] },
  })
  async function failedSession(h: Harness): Promise<void> {
    h.answers = [proposalAnswer('e1', 'click'), proposalAnswer('e1', 'download')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'confirm 1')
    await h.service.confirmStep()
    await describeStep(h, 'download the file')
    await waitForState((s) => s?.status === 'confirm', 'confirm 2')
    await h.service.confirmStep()
    await finishBuilding(h)
    await h.service.setStandingAnswers('ask', 'ask')
    await waitForState((s) => s?.status === 'replay-failed', 'replay-failed')
  }

  test('"Test again" runs the same draft without the AI and can pass', async () => {
    let runs = 0
    const h = harness({
      runColdReplay: async () => ((runs += 1) === 1 ? failedAt('s1') : { ok: true, report: { ranAt: new Date(NOW).toISOString(), version: 1, passed: true, runStatus: 'succeeded', steps: [] } }),
    })
    await failedSession(h)
    expect((await h.service.retryReplay()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
    expect(state.log).toHaveLength(2)
    expect(h.sentTurnLists).toHaveLength(2)
    expect((await h.service.retryReplay()).ok).toBe(false)
  })

  test('an approved draft ends its session; one still waiting for approval stays', async () => {
    let runs = 0
    const h = harness({
      runColdReplay: async () => ((runs += 1) === 1 ? failedAt('s1') : { ok: true, report: { ranAt: new Date(NOW).toISOString(), version: 1, passed: true, runStatus: 'succeeded', steps: [] } }),
    })
    await failedSession(h)
    expect((await h.service.retryReplay()).ok).toBe(true)
    const { workflowId } = (await loadBuilderSession()) as BuilderSessionState
    expect((await h.service.state())?.status).toBe('draft-ready')
    h.editBaseline = { doc: { ...editBaselineDoc(), id: workflowId, version: 1 }, nextVersion: 2 }
    expect(await h.service.state()).toBeNull()
    expect(await loadBuilderSession()).toBeNull()
    await settled()
  })

  test('a fix keeps the steps before the failing one and runs them again', async () => {
    const h = harness({ runColdReplay: async () => failedAt('s2') })
    await failedSession(h)
    const runsBefore = h.runCalls.length
    expect((await h.service.state())?.replayRemoves).toHaveLength(1)
    expect((await h.service.fixReplay()).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'pick', 'pointing again')
    expect(state.log.map((step) => step.id)).toEqual(['s1'])
    expect(h.runCalls.slice(runsBefore).map((call) => call.kind)).toEqual(['click'])
    expect(h.sentTurnLists).toHaveLength(2)
    h.answers = [QUESTIONS_ANSWER]
    await describeStep(h, 'download this')
    await waitForState((s) => s?.status === 'questions', 'questions')
    const turn = h.sentTurnLists.at(-1)?.at(-1)?.content
    expect(turn).toContain('FAILED its test run')
    expect(turn).toContain('went BACK')
    expect(turn).toContain('--- OUTLINE DATA BEGIN ---')
  })

  test('answering after the session tab was closed asks to point again, and pointing continues in a fresh tab', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    // Tab 7 is gone; only the new one answers.
    const service = h.rebuild({ sendToTab: async (tab, message) => (tab.tabId === 42 ? h.deps.sendToTab(tab, message) : null) })
    expect((await service.answerQuestions([{ id: 'q1', question: 'Which month?', answer: 'March' }])).ok).toBe(true)
    const waiting = (await loadBuilderSession()) as BuilderSessionState
    expect(waiting.status).toBe('next-step')
    expect(waiting.notice).not.toBeNull()
    expect(h.sentTurnLists).toHaveLength(1)
    expect((await service.pickStart(true)).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state).toMatchObject({ status: 'pick', tabId: 42 })
    expect(state.heldTurn).toContain('CONTINUES IN ANOTHER TAB')
  })
})

describe('the turn cap (decision-log 027)', () => {
  test('the session turn cap stops the loop with limit-reached, the session kept', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    const held = (await loadBuilderSession()) as BuilderSessionState
    await saveBuilderSession({ ...held, turnsUsed: BUILDER_SESSION_MAX_TURNS })
    expect((await h.service.sendRequest()).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'limit-reached', 'limit-reached')
    expect(state.error).toContain(`${BUILDER_SESSION_MAX_TURNS} AI turns`)
    expect(h.sentTurnLists).toHaveLength(0)
    expect(state.turns.length).toBeGreaterThanOrEqual(1)
  await settled()
  })

  test('every provider send counts a turn; pointing and buttons count none', async () => {
    const h = harness()
    await h.service.start(startInput())
    await point(h)
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.confirmStep()
    expect(((await loadBuilderSession()) as BuilderSessionState).turnsUsed).toBe(1)
    h.answers = [QUESTIONS_ANSWER]
    await describeStep(h, 'go on')
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(state.turnsUsed).toBe(2)
    await settled()
  })
})

describe('provider failures and refusals', () => {
  test('a malformed model answer appends its feedbackTurn and re-sends (a turn)', async () => {
    const h = harness()
    h.answers = ['this is not json at all', QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(state.turnsUsed).toBe(2)
    const feedback = state.turns.find((turn) => turn.content.includes('could not be read as the guided answer format'))
    expect(feedback).toBeDefined()
  await settled()
  })

  test('a provider error holds the session with the honest message', async () => {
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          throw new Error('The hosted AI daily limit for this workflow is reached.')
        },
      }),
    })
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'error', 'error')
    expect(state.error).toContain('daily limit')
    expect(state.awaitingReply).toBe(false)
  await settled()
  })

  test('after a failed request, retryTurn sends it again and the session goes on', async () => {
    let calls = 0
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          calls += 1
          if (calls === 1) throw new Error('The hosted AI request failed (504)')
          return ['```json', '{ "say": "Let me ask", "questions": ["Which month?"] }', '```'].join('\n')
        },
      }),
    })
    await startSession(h)
    await waitForState((s) => s?.status === 'error', 'error')
    expect((await h.service.retryTurn()).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions', 'the retry went through')
    expect(calls).toBe(2)
    // Nothing failed any more: a second retry is refused.
    expect((await h.service.retryTurn()).ok).toBe(false)
    await settled()
  })

  test('an outline follow-up request rebuilds and sends buildOutlineTurn', async () => {
    const h = harness()
    h.answers = [
      ['```json', '{ "say": "More please", "outline": "more", "near": "e2" }', '```'].join('\n'),
      QUESTIONS_ANSWER,
    ]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(h.sent.some((command) => command.type === 'builder-outline-more')).toBe(true)
    const outlineTurn = state.turns.find((turn) => turn.content.includes('REFRESHED PAGE OUTLINE'))
    expect(outlineTurn).toBeDefined()
  await settled()
  })

  test('a screenshot request is refused: the AI is told to ask the user to point, and the session does not wait', async () => {
    const h = harness()
    h.answers = [
      ['```json', '{ "say": "Need pixels", "screenshot": { "reason": "icon-only controls" } }', '```'].join('\n'),
      QUESTIONS_ANSWER,
    ]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(state.turns.some((turn) => turn.content.includes('ask the user to point at the element'))).toBe(true)
    expect(h.sent.some((command) => command.type === 'builder-field-rects')).toBe(false)
  await settled()
  })
})

describe('pick mode (the user can point)', () => {
  test('pick mode arms in the frame; the choice sends the picked element as context', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER, QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    const armed = await h.service.pickStart()
    expect(armed.ok).toBe(true)
    await waitForState((s) => s?.status === 'pick', 'pick')
    expect(h.sent.some((command) => command.type === 'builder-pick-start')).toBe(true)

    // The frame reports the pick (an element WITH an outline entry).
    const state = await loadBuilderSession()
    await h.service.handlePickedReport({ id: 'e2', role: 'button', name: 'Search', nearby: '' }, (state as BuilderSessionState).sessionId)
    await waitForState((s) => s?.picked?.id === 'e2', 'the picked entry')
    h.answers = [QUESTIONS_ANSWER]
    const choice = await h.service.pickChoice('this is the box I meant')
    expect(choice.ok).toBe(true)
    const afterChoice = await waitForState((s) => s?.status === 'questions' && s.turns.some((turn) => turn.content.includes('this is the box I meant')), 'the picked turn')
    expect(afterChoice.turns.some((turn) => turn.content.includes('PICKED ELEMENT DATA'))).toBe(true)
    expect(afterChoice.turns.some((turn) => turn.content.includes('"id": "e2"'))).toBe(true)
  await settled()
  })

  test('a pick OUTSIDE the outline is reported as null and the choice is refused honestly', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    await h.service.pickStart()
    const state = await loadBuilderSession()
    await h.service.handlePickedReport(null, (state as BuilderSessionState).sessionId)
    const status = await h.service.state()
    expect(status?.picked).toBeNull()
    const refused = await h.service.pickChoice('open it')
    if (refused.ok) throw new Error('the choice must refuse without a pick')
    expect(refused.error).toContain('Point at an element first')
  await settled()
  })
})

describe('pick mode — re-pointing and a frame-built outline', () => {
  test('a new tab with an unreadable address asks for its site; a wrong site is refused, the right one moves the session', async () => {
    let tabUrl: string | undefined = undefined
    const h = harness({
      tabs: {
        query: async () => [{ id: 7, url: 'https://portal.example/start', windowId: 3 }],
        get: async (tabId) => ({ id: tabId, ...(tabUrl !== undefined ? { url: tabUrl } : {}), windowId: 3 }),
        update: async () => ({}),
      },
      runStep: async () => ({ ok: true, checks: [], matchCount: 1, openedTab: { tabId: 99, url: '' } }),
    })
    h.answers = [proposalAnswer('e1', 'click', 'View invoice'), QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'approval', 'approval')
    expect((await h.service.state())?.proposal?.siteUnknown).toBe(true)
    expect((await h.service.approveStep()).ok).toBe(false)
    tabUrl = 'https://invoice.stripe.example/i/1'
    expect((await h.service.approveStep('other.example')).ok).toBe(false)
    expect((await loadBuilderSession())?.tabId).toBe(7)
    expect((await h.service.approveStep('stripe.example')).ok).toBe(true)
    const moved = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(moved.tabId).toBe(99)
    expect(moved.extraOrigins).toEqual(['stripe.example'])
  await settled()
  })

  test('pointing while another tab is in front offers that tab; going back points in the session tab', async () => {
    let front = 7
    const h = harness({
      tabs: {
        query: async () => [{ id: front, ...(front === 7 ? { url: 'https://portal.example/start' } : {}), windowId: 3 }],
        get: async (tabId) => ({ id: tabId, url: tabId === 99 ? 'https://invoice.stripe.example/i/1' : 'https://portal.example/start', windowId: 3 }),
        update: async () => ({}),
      },
    })
    h.answers = [QUESTIONS_ANSWER, QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    front = 99
    expect((await h.service.pickStart()).ok).toBe(true)
    expect((await h.service.state())?.tabMove).toEqual({ site: '' })
    expect((await h.service.pickStart(true)).ok).toBe(true)
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', tabId: 7 })
    await h.service.handlePickedReport({ id: 'e2', role: 'button', name: 'Search', nearby: '' }, ((await loadBuilderSession()) as BuilderSessionState).sessionId)
    expect(h.sentTurnLists).toHaveLength(1)
    await h.service.pickStart() // point again, from the other tab
    expect((await h.service.useTab('stripe.example')).ok).toBe(true)
    const moved = await waitForState((s) => s?.status === 'pick' && s.tabId === 99, 'pick in the other tab')
    expect(moved.tabMove).toBeUndefined()
    await h.service.handlePickedReport({ id: 'e2', role: 'button', name: 'Search', nearby: '' }, moved.sessionId)
    h.answers = [QUESTIONS_ANSWER]
    await h.service.pickChoice('download this')
    const after = await waitForState((s) => s?.turns.some((turn) => turn.content.includes('download this')) === true, 'picked turn')
    expect(after.turns.find((turn) => turn.content.includes('download this'))?.content).toContain('ANOTHER TAB')
  await settled()
  })

  test('pointing brings the session tab to the front (never a tab the user cannot see)', async () => {
    const updates: Array<{ tabId: number; update: unknown }> = []
    const h = harness({
      tabs: {
        query: async () => [{ id: 7, url: 'https://portal.example/start', windowId: 3 }],
        get: async (tabId) => ({ id: tabId, url: 'https://portal.example/start', windowId: 3 }),
        update: async (tabId, update) => {
          updates.push({ tabId, update })
          return {}
        },
      },
    })
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    // Point at something else, then point again from the paused state.
    await h.service.pickStart()
    await h.service.pickStop()
    expect((await h.service.pickStart()).ok).toBe(true)
    expect(updates).toContainEqual({ tabId: 7, update: { active: true } })
  await settled()
  })

  test('"point again" re-arms the frame after a pick and clears the shown pick', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    await h.service.pickStart()
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport({ id: 'e2', role: 'button', name: 'Search', nearby: '' }, state.sessionId)
    await waitForState((s) => s?.picked?.id === 'e2', 'the picked entry')
    const before = h.sent.filter((command) => command.type === 'builder-pick-start').length
    expect((await h.service.pickStart()).ok).toBe(true)
    expect(h.sent.filter((command) => command.type === 'builder-pick-start').length).toBe(before + 1)
    await waitForState((s) => s?.status === 'pick' && s.picked === null, 'pointing again')
    await settled()
  })

  test('an outline the frame built to arm pick mode is adopted (masking stays device-side)', async () => {
    const h = harness()
    const base = h.deps.sendToTab
    let fresh = false
    h.service = h.rebuild({
      sendToTab: async (tab, message) =>
        message.type === 'builder-pick-start' && fresh
          ? {
              type: 'builder-pick-start-result',
              ok: true,
              outline: { entries: [{ id: 'e9', role: 'button', name: 'Fresh', nearby: '' }], truncated: false },
              masking: [{ placeholderName: 'v1', type: 'text', value: 'Other Ltd' }],
            }
          : base(tab, message),
    })
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    fresh = true
    await h.service.pickStart()
    const state = await waitForState((s) => s?.status === 'pick', 'pick')
    expect(state.outline?.entries.some((entry) => entry.id === 'e9')).toBe(true)
    // v1 was taken by the start page's "Acme Ltd": the fresh value is renamed, never overwritten.
    const mappings = await loadMappingEntries(state.workflowId)
    expect(mappings.v1?.value).toBe('Acme Ltd')
    expect(Object.values(mappings).some((entry) => entry?.value === 'Other Ltd')).toBe(true)
  })
})

describe('cancel + reattach', () => {
  test('cancel unregisters and clears; the state answers null', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    const result = await h.service.cancel()
    expect(result.ok).toBe(true)
    expect(await loadBuilderSession()).toBeNull()
    expect(await h.service.state()).toBeNull()
  await settled()
  })

  test('reattach resumes a turn stuck mid-send (the persisted pending turn is re-sent)', async () => {
    // The ORIGINAL service's provider hangs mid-send (phase A persisted
    // `awaitingReply: true` — the worker-death shape). A FRESH service over
    // the same storage (a revived worker) reattaches and re-sends.
    let release: ((answer: string) => void) | undefined
    const gate = new Promise<string>((resolve) => {
      release = resolve
    })
    const h = harness({
      createProvider: async () => ({
        send: async () => gate,
      }),
    })
    await startSession(h)
    await waitForState((s) => s?.awaitingReply === true, 'the in-flight turn')

    // The revived worker: fresh module state, same storage.
    const revived = h.rebuild({
      createProvider: async () => ({
        send: async () => QUESTIONS_ANSWER,
      }),
    })
    await revived.reattach()
    await waitForState((s) => s?.status === 'questions', 'questions')
    const state = await loadBuilderSession()
    expect(state?.turnsUsed).toBe(2) // the original send + the resumed one
    // The abandoned original send must not double-fire: release it into the void.
    release?.(QUESTIONS_ANSWER)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const settledSession = await loadBuilderSession()
    expect(settledSession?.turnsUsed).toBe(2)
  })
})

/* ------------------------------------------------------------------ */
/* The device usage rows (add-guided-builder task 6.1)                 */
/* ------------------------------------------------------------------ */

describe('the device usage rows (task 6.1)', () => {
  test('one row per send with the hosted attribution: purpose, session, step index, outline size, null tokens', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click', 'Click Reports'), QUESTIONS_ANSWER]
    await startSession(h)
    // Send 1 (step 1 under construction) → the proposal holds for confirm.
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    let rows = await loadBuilderUsage()
    expect(rows).toHaveLength(1)
    const state = await loadBuilderSession()
    const expectedChars = outlineEntries().reduce((sum, entry) => sum + JSON.stringify(entry).length, 0)
    expect(rows[0]).toMatchObject({
      purpose: 'build-step',
      route: 'hosted',
      provider: 'hosted',
      model: null,
      sessionId: state?.sessionId,
      stepIndex: 1,
      inputTokens: null,
      outputTokens: null,
      costMicroUsd: null,
      outlineEntries: outlineEntries().length,
      outlineChars: expectedChars,
    })
    expect(typeof rows[0]?.at).toBe('string')

    // Confirm → the step-result turn is send 2, for step 2.
    await h.service.confirmStep()
    await describeStep(h, 'go on')
    await waitForState((s) => s?.status === 'questions', 'questions')
    rows = await loadBuilderUsage()
    expect(rows.map((row) => row.stepIndex)).toEqual([1, 2])
    expect(new Set(rows.map((row) => row.sessionId)).size).toBe(1) // one uuid per session
    // PRIVACY: counts only — no outline text, no answer text in any row.
    expect(JSON.stringify(rows)).not.toContain('Reports')
    expect(JSON.stringify(rows)).not.toContain('All done')
  await settled()
  })

  test('own-key rows carry the provider model, usage and the informative cost', async () => {
    const contexts: Array<{ provider: string; outline: { entries: number; chars: number } | null }> = []
    const h = harness({
      createProvider: async (provider, context) => {
        contexts.push({ provider, outline: context.outline })
        return {
          model: 'claude-sonnet-5-5',
          send: async () => QUESTIONS_ANSWER,
          lastUsage: { inputTokens: 1200, outputTokens: 340 },
        }
      },
    })
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    expect((await h.service.sendRequest()).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions', 'questions')
    const rows = await loadBuilderUsage()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      purpose: 'build-step',
      route: 'own-key',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      inputTokens: 1200,
      outputTokens: 340,
      // 1200 × 3 + 340 × 15 µ$ (the price table's sonnet row).
      costMicroUsd: 8700,
    })
    // The outline SIZE rode the provider context (counts only).
    expect(contexts[0]?.provider).toBe('anthropic')
    expect(contexts[0]?.outline).toEqual({
      entries: outlineEntries().length,
      chars: outlineEntries().reduce((sum, entry) => sum + JSON.stringify(entry).length, 0),
    })
  await settled()
  })

  test('a FAILED send still records its row — with null usage, the attempt counted', async () => {
    const h = harness({
      createProvider: async () => {
        throw new Error('Anthropic rejected the API key (401): bad key')
      },
    })
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    expect((await h.service.sendRequest()).ok).toBe(true)
    await waitForState((s) => s?.status === 'error', 'the honest error')
    const state = await loadBuilderSession()
    const rows = await loadBuilderUsage()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      purpose: 'build-step',
      route: 'own-key',
      provider: 'anthropic',
      model: null,
      sessionId: state?.sessionId,
      stepIndex: 1,
      inputTokens: null,
      outputTokens: null,
      costMicroUsd: null,
    })
  await settled()
  })
})

/* ------------------------------------------------------------------ */
/* The first-request gate (the privacy spec's "viewable before sent")  */
/* ------------------------------------------------------------------ */

describe('the first-request gate (privacy spec)', () => {
  test('the first description composes turn 1 and HOLDS: no send, pendingRequest masked with isFirst', async () => {
    const h = harness()
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    const held = await waitForState((s) => s?.status === 'first-request', 'first-request')
    // The composed request is viewable — masked placeholders, never values.
    expect(held.pendingRequest?.isFirst).toBe(true)
    expect(held.pendingRequest?.text).toContain('download last month’s invoice PDF')
    expect(held.pendingRequest?.text).toContain('{{v1}}')
    expect(held.pendingRequest?.text).not.toContain('Acme Ltd')
    expect(h.sentTurnLists).toHaveLength(0)
  })

  test('pointing at something else instead of sending drops the request: the next description is the first again', async () => {
    const h = harness()
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    expect((await h.service.pickStart()).ok).toBe(true)
    const dropped = (await loadBuilderSession()) as BuilderSessionState
    expect(dropped).toMatchObject({ status: 'pick', turns: [], pendingRequest: null, heldTurn: null })
    await describeStep(h, 'press search', 'e2')
    const held = await waitForState((s) => s?.status === 'first-request', 'first-request')
    expect(held.turns).toHaveLength(1)
    expect(held.turns[0]?.content).toContain('press search')
    expect(held.turns[0]?.content).not.toContain('open the reports page')
    expect(h.sentTurnLists).toHaveLength(0)
  })

  test('builder-send-request releases the hold; later sends refresh pendingRequest with isFirst: false', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER, QUESTIONS_ANSWER]
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports page')
    const outcome = await h.service.sendRequest()
    expect(outcome.ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'questions', 'questions')
    expect(h.sentTurnLists).toHaveLength(1)
    expect(state.turnsUsed).toBe(1)
    expect(state.pendingRequest?.isFirst).toBe(false)
    // The snapshot is the last USER turn's text (the model's answer is not a request).
    const lastUserTurn = [...state.turns].reverse().find((turn) => turn.role === 'user')
    expect(state.pendingRequest?.text).toBe(lastUserTurn?.content)
    // A second sendRequest is refused honestly (the hold is gone).
    const again = await h.service.sendRequest()
    expect(again.ok).toBe(false)
    await settled()
  })

  test('builder-cancel still works from the first-request hold', async () => {
    const h = harness()
    const started = await h.service.start({ ...startInput(), provider: 'anthropic' })
    expect(started.ok).toBe(true)
    await describeStep(h, 'open the reports page')
    await waitForState((s) => s?.status === 'first-request', 'first-request')
    const cancelled = await h.service.cancel()
    expect(cancelled.ok).toBe(true)
    expect(await loadBuilderSession()).toBeNull()
  await settled()
  })

  test('sendRequest refuses when no session holds a first request', async () => {
    const h = harness()
    const refused = await h.service.sendRequest()
    expect(refused.ok).toBe(false)
  await settled()
  })

  test('our AI sends without holding: starting was the agreement', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await h.service.start(startInput())
    await describeStep(h, 'open the reports page')
    await waitForState((s) => s?.status === 'questions', 'questions')
    expect(h.sentTurnLists).toHaveLength(1)
    await settled()
  })
})

/* ------------------------------------------------------------------ */
/* Structured cap errors (Gap 3): DraftingApiError → lastError         */
/* ------------------------------------------------------------------ */

describe('structured cap errors on the session status', () => {
  test('an ai-cap refusal maps scope + resetsAt onto lastError', async () => {
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          throw new DraftingApiError('ai_cap', 'The hosted AI monthly limit for your account is reached.', { scope: 'month', resetsAt: '2027-01-01T00:00:00.000Z' })
        },
      }),
    })
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'error', 'error')
    expect(state.lastError).toEqual({ kind: 'ai-cap', scope: 'month', resetsAt: '2027-01-01T00:00:00.000Z', message: 'The hosted AI monthly limit for your account is reached.' })
  await settled()
  })

  test('a trial-capacity refusal maps the trial scope with its reset instant', async () => {
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          throw new DraftingApiError('trial_capacity', 'The hosted AI trial cap for your account is reached (the global daily trial limit).', { resetsAt: '2026-12-12T00:00:00.000Z' })
        },
      }),
    })
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'error', 'error')
    expect(state.lastError).toEqual({ kind: 'trial-capacity', scope: 'trial', resetsAt: '2026-12-12T00:00:00.000Z', message: 'The hosted AI trial cap for your account is reached (the global daily trial limit).' })
  await settled()
  })

  test('without an account the session says not-connected, never a plan, and goes on when sent again', async () => {
    let connected = false
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          if (!connected) throw new DraftingApiError('not_connected', 'Connect a free account to use the AI. Nothing was sent.')
          throw new Error('offline')
        },
      }),
    })
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'error', 'error')
    expect(state.lastError).toEqual({ kind: 'not-connected', message: 'Connect a free account to use the AI. Nothing was sent.' })
    expect(state.error).not.toMatch(/plan/i)
    connected = true
    await h.service.retryTurn()
    await waitForState((s) => s?.error?.includes('offline') === true, 'the second send')
  await settled()
  })

  test('a plan-required refusal maps the plan-required kind with no scope', async () => {
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          throw new DraftingApiError('plan_required', 'AI drafting through our hosted service needs the Solo plan.')
        },
      }),
    })
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'error', 'error')
    expect(state.lastError).toEqual({ kind: 'plan-required', message: 'AI drafting through our hosted service needs the Solo plan.' })
    expect(state.lastError?.scope).toBeUndefined()
  await settled()
  })

  test('a plain provider failure carries no structured facts on lastError', async () => {
    const h = harness({
      createProvider: async () => ({
        send: async () => {
          throw new Error('offline')
        },
      }),
    })
    await startSession(h)
    const failed = await waitForState((s) => s?.status === 'error', 'the plain error')
    expect(failed.error).toContain('offline')
    // Nothing structured to add for a plain failure — the cap fields stay empty.
    expect(failed.lastError).toBeNull()
  await settled()
  })
})

/* ------------------------------------------------------------------ */
/* Guided EDIT sessions (design decision 8)                            */
/* ------------------------------------------------------------------ */

/** The edit session's scripted baseline: an approved 3-step workflow. */
function editBaselineDoc(): WorkflowDocument {
  const raw = {
    id: 'wf_edit',
    schema: '1.0',
    version: 2,
    name: 'Fetch invoices',
    kind: 'fetch',
    permissions: { domains: ['portal.example'], writes: false },
    inputs: {},
    steps: [
      { id: 'st1', type: 'navigate', url: 'https://portal.example/reports', expect: { textVisible: 'Reports' } },
      { id: 'st2', type: 'click', target: { locators: ['css=#reports-link'] }, effect: 'read', expect: { elementPresent: 'css=#reports-heading' } },
      { id: 'st3', type: 'download', target: { locators: ['css=#pdf-link'] }, effect: 'read', expect: { mime: 'application/pdf' } },
    ],
    cases: { item: 'st3' },
  }
  const result = validateWorkflow(raw)
  expect(result.ok, `the edit baseline fixture must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return result.ok ? result.doc : (raw as unknown as WorkflowDocument)
}

function editStartInput() {
  return {
    name: 'Fetch invoices',
    provider: 'hosted' as const,
    standingAnswers: { nothingFound: 'ask' as const, several: 'ask' as const },
    workflowId: 'wf_edit',
    editRequest: 'Add a step that saves the page as well',
  }
}

function documentAnswer(doc: unknown, say = 'Here is the revised document'): string {
  return ['```json', JSON.stringify({ say, document: doc }), '```'].join('\n')
}

function continuationAnswer(continueAfter: number, say = 'Resuming after that step'): string {
  return ['```json', `{ "say": "${say}", "continueAfter": ${continueAfter} }`, '```'].join('\n')
}

async function startEditSession(h: Harness): Promise<void> {
  const result = await h.service.start(editStartInput())
  expect(result.ok).toBe(true)
  await waitForState((s) => s !== null && s.outline !== null, 'the first outline')
}

describe('guided EDIT sessions (design decision 8)', () => {
  test('start refuses honestly when the workflow has no approved version', async () => {
    const h = harness()
    h.editBaseline = null
    const result = await h.service.start({ ...editStartInput(), provider: 'anthropic' })
    if (result.ok) throw new Error('the start must refuse without an approved version')
    expect(result.error).toContain('no approved version to edit')
    expect(await loadBuilderSession()).toBeNull()
  await settled()
  })

  test('the edit start turn carries the document view + the request, and holds for the first-request gate', async () => {
    const h = harness()
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    const result = await h.service.start({ ...editStartInput(), provider: 'anthropic' })
    expect(result.ok).toBe(true)
    const held = await waitForState((s) => s?.status === 'first-request', 'first-request')
    expect(held.mode).toBe('edit')
    expect(held.workflowId).toBe('wf_edit')
    expect(held.pendingRequest?.text).toContain('THE WORKFLOW TODAY')
    expect(held.pendingRequest?.text).toContain('Add a step that saves the page as well')
    expect(h.sentTurnLists).toHaveLength(0)
    await settled()
  })

  test('a document answer validates, stores a new draft version with the change note, replays, and lands draft-ready (purpose edit)', async () => {
    const providerContexts: Array<{ purpose: string }> = []
    const h = harness({
      createProvider: async (_provider, context) => {
        providerContexts.push({ purpose: context.purpose })
        return {
          send: async (turns) => {
            h.sentTurnLists.push(turns.map((turn) => ({ ...turn })))
            return h.answers.length > 0 ? (h.answers.shift() as string) : QUESTIONS_ANSWER
          },
        }
      },
    })
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    // The model echoes the full document with a stale version + a say — the
    // device pins id/version/changeNote/buildMode and stores version 3.
    h.answers = [documentAnswer({ ...editBaselineDoc(), version: 99 }, 'Swapped the download step')]
    await startEditSession(h)
    const finished = await waitForState((s) => s?.status === 'draft-ready', 'draft-ready')
    expect(h.imports).toHaveLength(1)
    expect(h.imports[0]?.provenance).toEqual({ source: 'ai', route: 'hosted' })
    expect(h.imports[0]?.doc.id).toBe('wf_edit')
    expect(h.imports[0]?.doc.version).toBe(3) // the stale 99 is pinned to the next free version
    expect(h.imports[0]?.doc.buildMode).toBe('guided')
    // The change note: the model's say plus the user's request summary (≤500 chars).
    expect(h.imports[0]?.doc.changeNote).toContain('Swapped the download step')
    expect(h.imports[0]?.doc.changeNote).toContain('requested: Add a step that saves the page as well')
    expect(h.imports[0]?.doc.changeNote?.length ?? 0).toBeLessThanOrEqual(500)
    expect(validateWorkflow(h.imports[0]?.doc).ok).toBe(true)
    expect(finished.draft).toEqual({
      version: 3,
      replayPassed: true,
      changeNote: 'Swapped the download step — requested: Add a step that saves the page as well',
    })
    expect(h.replays).toEqual([{ workflowId: 'wf_edit', version: 3 }])
    // Decision 9: an edit session's sends carry purpose 'edit' (relay + usage row).
    expect(providerContexts[0]?.purpose).toBe('edit')
    const rows = await loadBuilderUsage()
    expect(rows[0]?.purpose).toBe('edit')
  await settled()
  })

  test('an invalid document answer is fed back with the validator issues (the resend is an attempt)', async () => {
    const h = harness()
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    // The "document" carries an unsupported schema version — the validator
    // refuses it and the feedback turn quotes the issue.
    h.answers = [
      documentAnswer({ ...editBaselineDoc(), schema: '9.9' }, 'Trying a new schema'),
      QUESTIONS_ANSWER,
    ]
    await startEditSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'the feedback round')
    expect(h.imports).toHaveLength(0)
    expect(state.turnsUsed).toBe(2)
    const feedback = state.turns.find((turn) => turn.content.includes('does not validate against the workflow schema'))
    expect(feedback).toBeDefined()
    expect(feedback?.content).toContain('Unsupported schema version')
  await settled()
  })

  test('a continuation runs the approved prefix steps live, then the user points; the final doc is prefix + new steps', async () => {
    const h = harness()
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    h.answers = [continuationAnswer(3, 'Resuming after the download')]
    await startEditSession(h)
    // The prefix steps 1–3 ran WITHOUT per-step confirm (they were approved
    // with the workflow): navigate, click, download through the run seam.
    const waiting = await waitForState((s) => s?.status === 'pick', 'the wait after the prefix')
    expect(waiting.log).toHaveLength(3)
    expect(h.runCalls.map((call) => call.kind)).toEqual(['navigate', 'click', 'download'])
    expect(h.sentTurnLists).toHaveLength(1) // the AI makes no step by itself
    expect((await h.service.state())?.changeRequest).toBe('Add a step that saves the page as well')
    h.answers = [proposalAnswer('e1', 'click', 'Adding a click')]
    await describeStep(h, 'open this page')
    const confirm = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(confirm.log).toHaveLength(3)
    expect((await h.service.confirmStep()).ok).toBe(true)
    await finishBuilding(h)
    const standing = await waitForState((s) => s?.status === 'standing-questions', 'standing questions')
    expect(standing.mode).toBe('edit')
    expect((await h.service.setStandingAnswers('ask', 'ask')).ok).toBe(true)
    const finished = await waitForState((s) => s?.status === 'draft-ready', 'draft-ready')
    // The final document = original steps (st1..st3) + the newly confirmed step.
    expect(h.imports).toHaveLength(1)
    expect(h.imports[0]?.doc.steps.map((step) => step.id)).toEqual(['st1', 'st2', 'st3', 's4'])
    expect(h.imports[0]?.doc.version).toBe(3)
    expect(h.imports[0]?.doc.changeNote).toContain('Add a step that saves the page as well')
    expect(validateWorkflow(h.imports[0]?.doc).ok).toBe(true)
    expect(finished.draft?.version).toBe(3)
    expect(finished.draft?.replayPassed).toBe(true)
    expect(h.replays).toEqual([{ workflowId: 'wf_edit', version: 3 }])
    await settled()
  })

  test('a continueAfter beyond the step count is refused with feedback (nothing runs)', async () => {
    const h = harness()
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    h.answers = [continuationAnswer(9), QUESTIONS_ANSWER]
    await startEditSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'the feedback round')
    expect(h.runCalls).toHaveLength(0)
    expect(state.log).toHaveLength(0)
    const feedback = state.turns.find((turn) => turn.content.includes('there is no step 9 to resume after'))
    expect(feedback).toBeDefined()
    expect(state.turnsUsed).toBe(2)
  await settled()
  })

  test('a failing prefix step stops the continuation honestly with the error surfaced', async () => {
    const h = harness({
      runStep: async (_tab, request) => {
        h.runCalls.push({ kind: request.kind, locators: request.locators, ...(request.value !== undefined ? { value: request.value } : {}), ...(request.url !== undefined ? { url: request.url } : {}) })
        if (request.step === 2) return { ok: false, error: 'the link vanished' }
        return { ok: true, matchCount: 1, url: 'https://portal.example/reports', checks: [{ check: 'textVisible', passed: true, expected: 'Reports' }] }
      },
    })
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    h.answers = [continuationAnswer(3)]
    await startEditSession(h)
    const state = await waitForState((s) => s?.status === 'error', 'the honest stop')
    expect(h.runCalls.map((call) => call.kind)).toEqual(['navigate', 'click']) // the download never ran
    expect(state.error).toContain('step 2')
    expect(state.error).toContain('the link vanished')
    expect(h.imports).toHaveLength(0)
  await settled()
  })

  test('an edit continuation with a changed download still seeds the done gate from the prefix', async () => {
    // continueAfter 0 = resume BEFORE the first step: the prefix log is
    // empty, so "That's everything" must be refused (no evidence in the log).
    const h = harness()
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    h.answers = [continuationAnswer(0)]
    await startEditSession(h)
    await waitForState((s) => s?.status === 'pick', 'the wait after done')
    const sentBefore = h.sentTurnLists.length
    expect((await h.service.finish()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.status).toBe('pick')
    expect(state.notice).toContain('does not save or read anything yet')
    expect(h.sentTurnLists).toHaveLength(sentBefore)
    expect(h.imports).toHaveLength(0)
  await settled()
  })
})

describe('for each item of a list', () => {
  const LIST = START_URL // what the scripted frame answers as its address
  const SIMILAR = { locator: 'css=ul > li > a', count: 3, names: ['Reports', 'Bills', 'Orders'] }

  function listHarness(similar: typeof SIMILAR | undefined, listThere = true) {
    const closed: number[] = []
    const h = harness()
    const { sendToTab, runStep } = h.deps
    h.service = h.rebuild({
      tabs: { ...h.deps.tabs, remove: async (tabId) => void closed.push(tabId) },
      sendToTab: async (tab, message) => {
        const reply = await sendToTab(tab, message)
        if (message.type === 'builder-highlight-proposal' && similar !== undefined) return { ...(reply as object), similar }
        if (message.type === 'builder-check-expect' && message.expect.elementPresent === SIMILAR.locator) {
          return { type: 'builder-check-expect-result', checks: [{ check: 'elementPresent', passed: listThere }], url: LIST }
        }
        return reply
      },
      runStep: async (tab, request) => ({ ...(await runStep(tab, request)), ...(request.kind === 'click' ? { openedTab: { tabId: 99, url: 'https://portal.example/item/1' } } : {}) }),
    })
    return { h, closed }
  }

  test('an item ended in another tab: the way back goes to the tab of the list first (tabs 5.2)', async () => {
    const { h, closed } = listHarness(SIMILAR)
    h.answers = [proposalAnswer('e1', 'click', 'Open one')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'the item tab')
    await h.service.confirmStep(false, true)
    await waitForState((s) => s?.status === 'pick' && s.log.length === 1, 'pointing')
    expect((await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })).ok).toBe(true)
    expect(((await loadBuilderSession()) as BuilderSessionState).tabId).toBe(42)
    expect((await h.service.endRepeat()).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'pick', 'done')
    expect(state.log.map((step) => (step.type === 'tab' ? `tab ${step.name}` : step.type))).toEqual(['click', 'tab Prices', 'tab main', 'navigate'])
    expect(state.tabId).toBe(7)
    expect(closed).toContain(99)
  })

  test('the item opens in a new tab; going back closes it, returns to the list and the draft repeats the steps', async () => {
    const { h, closed } = listHarness(SIMILAR)
    h.answers = [proposalAnswer('e1', 'click', 'Open one'), proposalAnswer('e1', 'download')]
    await startSession(h)
    const opened = await waitForState((s) => s?.status === 'confirm', 'the item tab')
    expect(opened.tabId).toBe(99)
    expect((await h.service.state())?.proposal?.similar).toEqual({ count: 3, names: SIMILAR.names })
    await h.service.confirmStep(false, true)
    await describeStep(h, 'download it')
    await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'the download')
    await h.service.confirmStep()
    expect((await h.service.endRepeat()).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'pick', 'done')
    expect(state.tabId).toBe(7)
    expect(closed).toEqual([99])
    expect(h.runCalls.at(-1)).toMatchObject({ kind: 'navigate', url: LIST })
    expect(state.log.map((s) => s.type)).toEqual(['click', 'download', 'navigate'])

    await finishBuilding(h)
    await h.service.setStandingAnswers('stop', 'stop')
    const doc = h.imports.at(-1)?.doc
    expect(doc?.steps.find((s) => s.type === 'loop')).toMatchObject({ each: [SIMILAR.locator], steps: ['s1', 's2', 's3'] })
    expect(validateWorkflow(doc).ok).toBe(true)
  })

  test('a pause set on the repeat goes into the draft; an upside-down range is refused (7.3)', async () => {
    const { h } = listHarness(SIMILAR)
    h.answers = [proposalAnswer('e1', 'click', 'Open one'), proposalAnswer('e1', 'download')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'the item tab')
    await h.service.confirmStep(false, true)
    await describeStep(h, 'download it')
    await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'the download')
    await h.service.confirmStep()
    expect((await h.service.endRepeat()).ok).toBe(true)
    await waitForState((s) => s?.status === 'pick', 'done')
    const refused = await h.service.setRepeatPause('s1', 'items', { unit: 'hours', min: 2, max: 1 })
    expect(refused.ok).toBe(false)
    expect((await h.service.setRepeatPause('s1', 'items', { unit: 'hours', min: 1, max: 2 })).ok).toBe(true)
    const shown = (await h.service.state())?.stepList.find((entry) => 'repeatId' in entry)
    expect(shown).toMatchObject({ pause: { items: { unit: 'hours', min: 1, max: 2 } } })
    await finishBuilding(h)
    await h.service.setStandingAnswers('stop', 'stop')
    const doc = h.imports.at(-1)?.doc
    expect(doc?.steps.find((s) => s.type === 'loop')).toMatchObject({ pause: { items: { unit: 'hours', min: 1, max: 2 } } })
    expect(validateWorkflow(doc).ok).toBe(true)
  })

})

describe('conditions and rows for each item (add-builder-conditions-and-paging)', () => {
  const SIMILAR = { locator: 'css=ul > li > a', count: 3, names: ['Ad 1', 'Ad 2', 'Ad 3'] }
  const goal = 'save the ads whose type contains osaline'
  const conditionAnswer = (is: string, text: string, target = 'e4') =>
    ['```json', `{ "say": "Checking", "condition": { "target": "${target}", "is": "${is}", "text": "${text}" } }`, '```'].join('\n')

  /** `kind`: what the ad shows under "Töö tüüp" (the scripted read). */
  function adHarness(kind: string) {
    const h = harness()
    const { sendToTab, runStep } = h.deps
    h.service = h.rebuild({
      sendToTab: async (tab, message) => {
        const reply = await sendToTab(tab, message)
        if (message.type === 'builder-highlight-proposal') return { ...(reply as object), similar: SIMILAR }
        return reply
      },
      runStep: async (tab, request) => ({
        ...(await runStep(tab, request)),
        ...(request.kind === 'click' ? { openedTab: { tabId: 99, url: 'https://portal.example/ad/1' } } : {}),
        ...(request.kind === 'extract' ? { extracted: [{ name: request.extractName ?? 'x', value: request.extractName === 'title' ? 'Kokk' : kind }] } : {}),
      }),
    })
    return h
  }
  async function openFirstAd(h: ReturnType<typeof adHarness>): Promise<void> {
    await h.service.start({ ...startInput(), goal })
    await point(h)
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'the ad')
    expect((await h.service.confirmStep(false, true)).ok).toBe(true)
  }
  async function describeFirst(h: Harness, text: string, id: string): Promise<void> {
    await describeStep(h, text, id)
    // The first description of the session waits for "Send".
    if ((await loadBuilderSession())?.status === 'first-request') await h.service.sendRequest()
  }
  const WANTED = 'keep the ads whose type contains osaline'

  test('a matching item: the card says so, the log keeps one step, the AI hears only the verdict', async () => {
    const h = adHarness('Täistööaeg või Osaline tööaeg')
    h.answers = [conditionAnswer('contains', 'osaline'), QUESTIONS_ANSWER]
    await openFirstAd(h)
    await describeFirst(h, WANTED, 'e4')
    const shown = await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.condition !== undefined, 'the condition card')
    expect(shown.ranStep?.conditionMatched).toBe(true)
    const status = await h.service.state()
    expect(status?.proposal?.condition).toMatchObject({ is: 'contains', value: 'osaline', join: 'all' })
    expect(status?.stepResult?.conditionMatched).toBe(true)
    expect(status?.stepResult?.resultLine).toContain('The shown item matches')
    expect(status?.stepResult?.resultLine).not.toContain('Täistööaeg')
    await h.service.confirmStep()
    const after = await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the next element')
    expect(after.log.map((step) => step.type)).toEqual(['click', 'extract'])
    expect(after.log[1]).toMatchObject({ type: 'extract', set: 'cond_1', optional: true, capture: { condition: { join: 'all', otherwise: 'skip', comparisons: [{ read: 's2', is: 'contains', value: 'osaline' }] } } })
    const heard = JSON.stringify(after.turns) + after.heldTurn
    expect(heard).toContain('MATCHED')
    expect(heard).not.toContain('Täistööaeg')
  })

  test('an item that does not match still goes on, and the AI is told so without the value', async () => {
    const h = adHarness('Täistööaeg')
    h.answers = [conditionAnswer('contains', 'osaline'), QUESTIONS_ANSWER]
    await openFirstAd(h)
    await describeFirst(h, WANTED, 'e4')
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.condition !== undefined, 'the condition card')
    expect((await h.service.state())?.stepResult?.conditionMatched).toBe(false)
    await h.service.confirmStep()
    const after = await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the next element')
    expect(after.heldTurn).toContain('did NOT match')
    expect(JSON.stringify(after.turns) + after.heldTurn).not.toContain('Täistööaeg')
  })

  test('a condition text the user never wrote is refused and nothing runs', async () => {
    const h = adHarness('Osaline')
    h.answers = [conditionAnswer('contains', 'kokk'), QUESTIONS_ANSWER]
    await openFirstAd(h)
    await describeFirst(h, WANTED, 'e4')
    const state = await waitForState((s) => s?.status === 'questions', 'the refusal')
    expect(state.log).toHaveLength(1)
    expect(JSON.stringify(state.turns)).toContain('is not in anything the user wrote')
    expect(h.runCalls.filter((call) => call.kind === 'extract')).toEqual([])
  })

  test('a condition can be made outside a repeat too (add-condition-paths-tabs-and-google-files 3.3)', async () => {
    const h = adHarness('Osaline')
    h.answers = [conditionAnswer('contains', 'osaline'), QUESTIONS_ANSWER]
    await h.service.start({ ...startInput(), goal })
    await describeFirst(h, WANTED, 'e4')
    const state = await waitForState((s) => s?.status === 'confirm', 'the condition card')
    expect(state.pendingProposal?.condition).toMatchObject({ join: 'all', comparisons: [{ is: 'contains', value: 'osaline' }] })
    expect((await h.service.state())?.stepResult?.conditionMatched).toBe(true)
  })

  test('a row: columns from confirmed reads and the page address, goal kind row, one collect step', async () => {
    const h = adHarness('Osaline')
    await openFirstAd(h)
    await point(h, 'e4')
    await doStep(h, { action: 'read', name: 'title' })
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.action.kind === 'extract', 'the title')
    await h.service.confirmStep()
    expect((await h.service.addRow('ads.csv', true)).ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.row !== undefined, 'the row card')
    const status = await h.service.state()
    expect(status?.proposal?.row).toEqual({ columns: [{ name: 'URL', from: 'page_url' }, { name: 'title', from: 'title' }], file: 'ads.csv' })
    expect(status?.stepResult?.resultLine).toContain('Nothing is written now')
    await h.service.confirmStep()
    const state = await waitForState((s) => s?.status === 'pick', 'the row is kept')
    expect(state.log.map((step) => step.type)).toEqual(['click', 'extract', 'collect'])
    expect(state.goalExpect).toEqual({ kind: 'row' })
    expect(state.log[2]).toMatchObject({ values: { URL: '{{page_url}}', title: '{{title}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' })
    expect(h.runCalls.filter((call) => call.kind === 'collect')).toEqual([])

    // The draft repeats the item steps and saves the row itself — no automatic collect beside it.
    await finishBuilding(h)
    await h.service.setStandingAnswers('stop', 'stop')
    const doc = h.imports.at(-1)?.doc
    expect(validateWorkflow(doc).ok).toBe(true)
    expect(doc?.steps.find((step) => step.type === 'loop')).toMatchObject({ steps: ['s1', 's2', 's3', 'back_s1'] })
    expect(doc?.steps.filter((step) => step.type === 'collect').map((step) => step.id)).toEqual(['s3'])
  })

  test('the user edits the text on the card: the verdict is worked out again, and the edit is kept', async () => {
    const h = adHarness('Täistööaeg')
    h.answers = [conditionAnswer('contains', 'osaline'), QUESTIONS_ANSWER]
    await openFirstAd(h)
    await describeFirst(h, WANTED, 'e4')
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.condition !== undefined, 'the condition card')
    expect((await h.service.state())?.stepResult?.conditionMatched).toBe(false)
    expect((await h.service.editCondition({ text: '  ' })).ok).toBe(false)
    expect((await h.service.editCondition({ text: 'TÄISTÖÖAEG' })).ok).toBe(true)
    const status = await h.service.state()
    expect(status?.proposal?.condition).toMatchObject({ is: 'contains', value: 'TÄISTÖÖAEG', join: 'all' })
    expect(status?.stepResult?.conditionMatched).toBe(true)
    await h.service.confirmStep()
    const after = await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the next element')
    expect(after.log[1]?.capture.condition).toMatchObject({ join: 'all', comparisons: [{ is: 'contains', value: 'TÄISTÖÖAEG' }] })
  })

  test('a row for a Google Sheet: the step names the kind only, the card says when rows are added, and the draft stays valid (7.6)', async () => {
    const h = adHarness('Osaline')
    await openFirstAd(h)
    await point(h, 'e4')
    await doStep(h, { action: 'read', name: 'title' })
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.action.kind === 'extract', 'the title')
    await h.service.confirmStep()
    expect((await h.service.addRow('Job ads', true, 'google_sheet')).ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.row !== undefined, 'the row card')
    const status = await h.service.state()
    expect(status?.proposal?.row).toMatchObject({ file: 'Job ads', to: 'google_sheet' })
    expect(status?.stepResult?.resultLine).toContain('Google Sheet you choose')
    await h.service.confirmStep()
    const state = await waitForState((s) => s?.status === 'pick', 'the row is kept')
    expect(state.log[2]).toMatchObject({ type: 'collect', saveAs: 'Job ads', to: 'google_sheet', mode: 'append' })
    await finishBuilding(h)
    await h.service.setStandingAnswers('stop', 'stop')
    const doc = h.imports.at(-1)?.doc
    expect(validateWorkflow(doc).ok).toBe(true)
    const collect = doc?.steps.find((step) => step.type === 'collect')
    expect(collect).toMatchObject({ to: 'google_sheet', saveAs: 'Job ads' })
    expect(JSON.stringify(doc)).not.toMatch(/sheets\.googleapis|docs\.google|spreadsheets\//)
  })

  test('removing the last step: gone from the log, the goal worked out again, the AI told once', async () => {
    const h = adHarness('Osaline')
    await openFirstAd(h)
    await point(h, 'e4')
    await doStep(h, { action: 'read', name: 'title' })
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.action.kind === 'extract', 'the title')
    await h.service.confirmStep()
    expect((await h.service.addRow('ads.csv', true)).ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.row !== undefined, 'the row card')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the row is kept')
    expect((await h.service.removeStep('s3', 'ask')).ok).toBe(true)
    const state = await loadBuilderSession()
    expect(state?.log.map((step) => step.type)).toEqual(['click', 'extract'])
    expect(state?.goalExpect).toEqual({ kind: 'extract', names: ['title'] })
    expect(state?.heldTurn).toContain('REMOVED a confirmed step')
    expect((await h.service.state())?.stepCount).toBe(2)
  })

  test('removing the step that opened a repeat closes the repeat with it', async () => {
    const h = adHarness('Osaline')
    await openFirstAd(h)
    await waitForState((s) => s?.status === 'pick', 'the rest')
    expect((await h.service.state())?.openRepeat).toEqual({ count: 3 })
    expect((await h.service.removeStep('s1', 'yes')).ok).toBe(true)
    const status = await h.service.state()
    expect(status?.openRepeat).toBeNull()
    expect(status?.stepList).toEqual([])
    expect((await h.service.removeStep('s1', 'yes')).ok).toBe(false)
  })

  test('an instruction that added nothing says so', async () => {
    const h = adHarness('Osaline')
    h.answers = [DONE_ANSWER]
    await h.service.start({ ...startInput(), goal })
    await describeFirst(h, 'look at this', 'e1')
    const state = await waitForState((s) => s?.status === 'pick', 'the rest')
    expect(state.say).toBe('All done')
    expect(state.instruction).toBeNull()
    expect(state.notice).toBe('Nothing was added to the workflow for this element.')
  })

  test('a row holds the values of the open repeat only, and one workflow saves one row', async () => {
    const h = adHarness('Osaline')
    expect((await h.service.start(startInput())).ok).toBe(true)
    expect((await h.service.addRow('ads.csv', true)).ok).toBe(false) // no repeat
    // A value read before the repeat belongs to no item.
    await point(h, 'e4')
    await doStep(h, { action: 'read', name: 'heading' })
    await waitForState((s) => s?.status === 'confirm', 'the heading')
    await h.service.confirmStep()
    await point(h)
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'the ad')
    await h.service.confirmStep(false, true)
    expect((await h.service.addRow('ads.csv', false)).ok).toBe(false) // nothing to save
    expect((await h.service.addRow('ads.csv', true)).ok).toBe(true)
    const card = await waitForState((s) => s?.status === 'confirm', 'the row card')
    expect(card.pendingProposal?.row?.columns).toEqual([{ name: 'URL', from: 'page_url' }])
    await h.service.confirmStep()
    expect((await h.service.addRow('more.csv', true)).ok).toBe(false)
  })
describe('"Save data" card (simplify-saving-data 4.1, 4.5, 4.6)', () => {
  /** A value read outside any repeat. */
  async function readOutside(h: ReturnType<typeof adHarness>, name: string, id = 'e4'): Promise<void> {
    await point(h, id)
    await doStep(h, { action: 'read', name })
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.action.kind === 'extract', `the ${name}`)
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the next element')
  }

  test('nothing read: the card cannot be opened and no hint is shown', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    expect((await h.service.openSaving()).ok).toBe(false)
    expect((await h.service.state())?.saveHint ?? null).toBeNull()
  })

  test('one value read: the hint names it, the card offers it with the address and the date, outside a repeat', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    await readOutside(h, 'title')
    expect((await h.service.state())?.saveHint).toEqual({ unsaved: ['title'], saves: false })
    expect((await h.service.openSaving()).ok).toBe(true)
    const view = (await h.service.state())?.saving
    expect(view?.perItem).toBe(false)
    expect(view?.name).not.toBe('')
    expect(view?.values.map((value) => [value.id, value.ticked])).toEqual([['title', true], ['page_url', true], ['run_date', true]])
    expect(view?.columns).toEqual(['title', 'URL', 'Date'])
  })

  test('confirming a CSV file outside a repeat makes a step without a key, and nothing is sent to the AI about a file', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    await readOutside(h, 'title')
    await h.service.openSaving()
    await h.service.setSaving({ destination: 'csv', name: 'prices' })
    expect((await h.service.confirmSaving()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.saving ?? null).toBeNull()
    expect(state.log.at(-1)).toMatchObject({ type: 'collect', values: { title: '{{title}}', URL: '{{page_url}}', Date: '{{run_date}}' }, saveAs: 'prices.csv' })
    expect(state.log.at(-1)).not.toHaveProperty('key')
    expect((await h.service.state())?.saveHint).toEqual({ unsaved: [], saves: true })
  })

  test('a Google file needs the file first, then confirming uses it', async () => {
    vi.stubGlobal('GOOGLE_ENABLED', true)
    try {
      const h = adHarness('Osaline')
      await h.service.start({ ...startInput(), goal })
      await readOutside(h, 'title')
      await h.service.openSaving()
      expect(((await h.service.state())?.saving)?.destination).toBe('new_sheet')
      const refused = await h.service.confirmSaving()
      expect(refused.ok).toBe(false)
      expect(((await h.service.state())?.saving)?.problem).toBe('Choose the file first.')
      await saveDraftChoice(((await loadBuilderSession()) as BuilderSessionState).workflowId, { kind: 'google_sheet', fileId: 'f1', name: 'Prices' })
      expect((await h.service.confirmSaving()).ok).toBe(true)
      expect(((await loadBuilderSession()) as BuilderSessionState).log.at(-1)).toMatchObject({ type: 'collect', to: 'google_sheet' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('"May replace a filled cell" goes into the step only for the ticked values the user marked (7.5)', async () => {
    vi.stubGlobal('GOOGLE_ENABLED', true)
    try {
      const h = adHarness('Osaline')
      await h.service.start({ ...startInput(), goal })
      await readOutside(h, 'title')
      await h.service.openSaving()
      await saveDraftChoice(((await loadBuilderSession()) as BuilderSessionState).workflowId, { kind: 'google_sheet', fileId: 'f1', name: 'Prices', sheetId: 0, sheetTitle: 'Sheet1' })
      await h.service.setSaving({ destination: 'existing_sheet', overwrite: ['title'] })
      expect((await h.service.confirmSaving()).ok).toBe(true)
      expect(((await loadBuilderSession()) as BuilderSessionState).log.at(-1)).toMatchObject({ type: 'collect', to: 'google_sheet', overwrite: ['title'] })
      // Without the mark (and for a CSV file) nothing may be replaced.
      await h.service.openSaving()
      await h.service.setSaving({ overwrite: [] })
      expect((await h.service.confirmSaving()).ok).toBe(true)
      expect(((await loadBuilderSession()) as BuilderSessionState).log.at(-1)).not.toHaveProperty('overwrite')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('no request holds the Sheet\'s name, its column names or the example values (simplify-saving-data 4.7)', async () => {
    vi.stubGlobal('GOOGLE_ENABLED', true)
    try {
      const h = adHarness('Osaline')
      await h.service.start({ ...startInput(), goal })
      await readOutside(h, 'title')
      await h.service.openSaving()
      await saveDraftChoice(((await loadBuilderSession()) as BuilderSessionState).workflowId, { kind: 'google_sheet', fileId: 'f1', name: 'SECRET-SHEET', sheetId: 0, sheetTitle: 'SECRET-TAB', columns: { title: 'SECRET-COLUMN' } })
      await h.service.setSaving({ destination: 'existing_sheet' })
      expect((await h.service.confirmSaving()).ok).toBe(true)
      await describeStep(h, 'and then look at the page')
      await waitForState((s) => s?.status === 'questions' || s?.status === 'confirm' || s?.status === 'approval', 'the next turn')
      const sent = JSON.stringify(h.sentTurnLists) + JSON.stringify((await loadBuilderSession() as BuilderSessionState).turns)
      expect(sent).not.toContain('SECRET')
      expect(sent).toContain('Save data')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('"Let the AI suggest the matching" sends one message with only names and the goal, and answers a matching (7.4)', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    const before = h.sentTurnLists.length
    h.answers = ['{"matching": {"title": "Nimi", "other": "Hind"}}']
    const result = await h.service.suggestMatching(['Nimi', 'Hind'], ['title', 'price'])
    expect(result).toEqual({ ok: true, matching: { title: 'Nimi' } })
    const sent = h.sentTurnLists.slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toHaveLength(1)
    const text = sent[0]![0]!.content
    expect(text).toContain('"headers":["Nimi","Hind"]')
    expect(text).toContain('"columns":["title","price"]')
    expect(text).not.toContain('OUTLINE')
  })

  test('closing the card keeps everything as it was', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    await readOutside(h, 'title')
    await h.service.openSaving()
    expect((await h.service.closeSaving()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.saving ?? null).toBeNull()
    expect(state.log.map((step) => step.type)).toEqual(['extract'])
  })

  test('opening the card again changes the step, and a value read later moves it behind that read', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    await readOutside(h, 'title')
    await h.service.openSaving()
    await h.service.setSaving({ destination: 'csv', name: 'prices', ticked: ['title'] })
    await h.service.confirmSaving()
    await waitForState((s) => s?.status === 'pick' || s?.status === 'next-step', 'resting')
    await readOutside(h, 'price', 'e3')
    expect(((await h.service.state())?.saveHint)?.unsaved).toEqual(['price'])
    expect((await h.service.openSaving()).ok).toBe(true)
    expect(((await h.service.state())?.saving)?.changing).toBe(true)
    await h.service.setSaving({ ticked: ['title', 'price'] })
    expect((await h.service.confirmSaving()).ok).toBe(true)
    const log = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(log.map((step) => step.type)).toEqual(['extract', 'extract', 'collect'])
    expect(log.map((step) => step.id)).toEqual(['s1', 's2', 's3'])
    expect(log[2]).toMatchObject({ values: { title: '{{title}}', price: '{{price}}' } })
    expect(log.filter((step) => step.type === 'collect')).toHaveLength(1)
  })

  test('an open repeat with nothing read: the card is offered and saves the address of each item', async () => {
    const h = adHarness('Osaline')
    await openFirstAd(h)
    expect((await h.service.state())?.saveHint).toEqual({ unsaved: [], saves: false })
    expect((await h.service.openSaving()).ok).toBe(true)
    const view = (await h.service.state())?.saving
    expect(view?.perItem).toBe(true)
    expect(view?.values.map((value) => [value.id, value.ticked])).toEqual([['page_url', true], ['run_date', false]])
    await h.service.setSaving({ destination: 'csv', name: 'ads' })
    expect((await h.service.confirmSaving()).ok).toBe(true)
    expect(((await loadBuilderSession()) as BuilderSessionState).log.at(-1)).toMatchObject({ type: 'collect', values: { URL: '{{page_url}}' } })
  })

  test('a value of a repeat that has ended is not offered on the card', async () => {
    const h = adHarness('Osaline')
    await openFirstAd(h)
    await point(h, 'e4')
    await doStep(h, { action: 'read', name: 'inner' })
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.action.kind === 'extract', 'the read')
    await h.service.confirmStep()
    await h.service.endRepeat()
    await waitForState((s) => s?.status === 'pick' || s?.status === 'next-step', 'after the repeat')
    expect((await h.service.openSaving()).ok).toBe(true)
    expect(((await h.service.state())?.saving)?.values.map((value) => value.id)).toEqual(['page_url', 'run_date'])
  })

  test('stopping the session removes the slot (a new Sheet is not made)', async () => {
    const h = adHarness('Osaline')
    await h.service.start({ ...startInput(), goal })
    const id = ((await loadBuilderSession()) as BuilderSessionState).workflowId
    await saveDraftChoice(id, { kind: 'google_sheet', fileId: 'f1', name: 'Prices' })
    await h.service.cancel()
    expect(await loadDraftChoice(id)).toBeUndefined()
  })
})
})

describe('result pages (add-builder-conditions-and-paging)', () => {
  const LIST = START_URL
  const SIMILAR = { locator: 'css=ul > li > a', count: 3, names: ['Ad 1', 'Ad 2', 'Ad 3'] }

  function pagesHarness(options: { counts?: number[]; nextUrl?: string; pager?: object; nextFails?: string } = {}) {
    const counts = [...(options.counts ?? [3, 4])]
    const h = harness()
    const { sendToTab, runStep } = h.deps
    const stepKinds: Array<{ kind: string; url?: string; nextPage?: unknown }> = []
    h.service = h.rebuild({
      tabs: { ...h.deps.tabs, remove: async () => {} },
      sendToTab: async (tab, message) => {
        if (message.type === 'builder-pager') return { type: 'builder-pager-result', ok: true, by: 'number', target: ['css=ul.pager'], ...(options.pager ?? {}) }
        if (message.type === 'builder-highlight-locator') return { type: 'builder-highlight-locator-result', matched: true, matches: counts.shift() ?? 0 }
        const reply = await sendToTab(tab, message)
        if (message.type === 'builder-highlight-proposal') return { ...(reply as object), similar: SIMILAR }
        if (message.type === 'builder-check-expect' && message.expect.elementPresent === SIMILAR.locator) {
          return { type: 'builder-check-expect-result', checks: [{ check: 'elementPresent', passed: true }], url: LIST }
        }
        return reply
      },
      runStep: async (tab, request) => {
        stepKinds.push({ kind: request.kind, ...(request.url !== undefined ? { url: request.url } : {}), ...(request.nextPage !== undefined ? { nextPage: request.nextPage } : {}) })
        if (request.kind === 'next-page') {
          return options.nextFails !== undefined ? { ok: false, error: options.nextFails } : { ok: true, url: options.nextUrl ?? `${LIST}?page=2`, checks: [] }
        }
        return { ...(await runStep(tab, request)), ...(request.kind === 'click' ? { openedTab: { tabId: 99, url: 'https://portal.example/item/1' } } : {}) }
      },
    })
    return { h, stepKinds }
  }
  async function closeTheRepeat(h: Harness): Promise<void> {
    await h.service.start(startInput())
    await point(h)
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'the item')
    await h.service.confirmStep(false, true)
    await point(h)
    await doStep(h, { action: 'download' })
    await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'the download')
    await h.service.confirmStep()
    expect((await h.service.endRepeat()).ok).toBe(true)
  }
  /** Points at the pager and repeats for all result pages: no AI request. */
  async function addPages(h: Harness): Promise<void> {
    const picked = await point(h, 'e2')
    expect(picked.pickedPager).toBe(true)
    expect((await doStep(h, { action: 'next-pages' })).ok).toBe(true)
  }

  test('a numbers-only pager: page 2 is opened and counted, the session comes back to page 1, the draft carries the pages', async () => {
    const { h, stepKinds } = pagesHarness()
    await closeTheRepeat(h)
    await addPages(h)
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.pages !== undefined, 'the pages card')
    const status = await h.service.state()
    expect(status?.proposal?.pages).toEqual({ by: 'number', itemsOnNextPage: 4, itemsOnFirstPage: 3 })
    expect(stepKinds.at(-2)).toEqual({ kind: 'next-page', nextPage: { by: 'number', target: ['css=ul.pager'], currentPage: 1 } })
    expect(stepKinds.at(-1)).toEqual({ kind: 'navigate', url: LIST })
    await h.service.confirmStep()
    const state = await waitForState((s) => s?.status === 'pick', 'the pages are kept')
    expect(state.log.at(-1)?.capture.pages).toEqual({ by: 'number', count: 4 })
    expect(state.heldTurn).toContain('covers ALL result pages')
    expect(h.sentTurnLists.at(-1)?.at(-1)?.content).toContain('part of the pager')

    await finishBuilding(h)
    await h.service.setStandingAnswers('stop', 'stop')
    const doc = h.imports.at(-1)?.doc
    expect(validateWorkflow(doc).ok).toBe(true)
    expect(doc?.steps.find((step) => step.type === 'loop')).toMatchObject({ pages: { by: 'number', target: ['css=ul.pager'], max: 10_000 } })
    expect(doc?.steps.some((step) => step.type === 'click' && step.id === state.log.at(-1)?.id)).toBe(false)
  })

  test('after the result pages are set, a click on the same pager is refused and no step is kept', async () => {
    const { h } = pagesHarness()
    await closeTheRepeat(h)
    await addPages(h)
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.pages !== undefined, 'the pages card')
    await h.service.confirmStep()
    const kept = await waitForState((s) => s?.status === 'pick', 'the pages are kept')
    const before = kept.log.length
    const asked = h.sentTurnLists.length
    await point(h, 'e2')
    await doStep(h, { action: 'open' })
    const state = await waitForState((s) => s?.status === 'pick' && s.notice !== null, 'the refusal')
    expect(state.notice).toContain('The repeat already goes through the result pages')
    expect(state.log).toHaveLength(before)
    expect(h.sentTurnLists).toHaveLength(asked)
  })

  test('page 2 without the list is refused, and the session returns to page 1', async () => {
    const { h, stepKinds } = pagesHarness({ counts: [3, 0] })
    await closeTheRepeat(h)
    await addPages(h)
    const state = await waitForState((s) => s?.status === 'pick' && s.notice !== null, 'the refusal')
    expect(state.notice).toContain('the list of items was not found there')
    expect(stepKinds.at(-1)).toEqual({ kind: 'navigate', url: LIST })
    expect(state.log.some((step) => step.capture.pages !== undefined)).toBe(false)
  })

  test('an address that does not change is refused', async () => {
    const { h } = pagesHarness({ nextUrl: `${LIST}#2` })
    await closeTheRepeat(h)
    await addPages(h)
    const state = await waitForState((s) => s?.status === 'pick' && s.notice !== null, 'the refusal')
    expect(state.notice).toContain('The address did not change')
  })

  test('a pager that cannot be opened is refused and nothing is added', async () => {
    const { h } = pagesHarness({ nextFails: 'the control for the next page was not found, or it is disabled' })
    await closeTheRepeat(h)
    await addPages(h)
    const state = await waitForState((s) => s?.status === 'pick' && s.notice !== null, 'the refusal')
    expect(state.notice).toContain('Opening the next result page failed')
    expect(state.log).toHaveLength(3)
  })

  test('result pages need a repeat that was just ended', async () => {
    const { h } = pagesHarness()
    await h.service.start(startInput())
    expect((await point(h, 'e2')).pickedPager).not.toBe(true)
    const runs = h.runCalls.length
    await doStep(h, { action: 'next-pages' })
    const state = await waitForState((s) => s?.status === 'questions', 'the refusal and the next answer')
    expect(state.turns.some((turn) => turn.content.includes('right after a repeat was ended'))).toBe(true)
    expect(h.sentTurnLists[0]?.at(-1)?.content).not.toContain('part of the pager')
    expect(h.runCalls).toHaveLength(runs)
    expect((await h.service.state())?.stepList).toEqual([])
  })
})

describe('download evidence (add-builder-conditions-and-paging 6.5)', () => {
  const DOWNLOAD = proposalAnswer('e1', 'download', 'Download it')

  function downloadHarness(seen: 'started' | 'none' | 'no-permission', granted = true) {
    const asked: number[] = []
    const h = harness()
    h.service = h.rebuild({
      downloadsGranted: async () => granted,
      downloadStartedSince: async (_tab, _since, waitMs) => {
        asked.push(waitMs)
        return seen
      },
    })
    return { h, asked }
  }

  test('a download that starts within 5 seconds (a file, an attachment or a caught blob alike) reaches the card', async () => {
    const { h, asked } = downloadHarness('started')
    h.answers = [DOWNLOAD]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'confirm', 'the card')
    expect(asked).toEqual([5_000])
    expect(state.ranStep?.proposal.action.kind).toBe('download')
  })

  test('a click that starts no download is no download step: nothing is added and the AI hears why', async () => {
    const { h } = downloadHarness('none')
    h.answers = [DOWNLOAD, QUESTIONS_ANSWER]
    await startSession(h)
    const state = await waitForState((s) => s?.status === 'questions', 'the failure turn')
    expect(state.log).toEqual([])
    expect(JSON.stringify(state.turns)).toContain('no file started downloading within 5 seconds')
  })

  test('without Chrome\'s downloads access the proposal waits for the user, who is asked with the approval', async () => {
    const { h } = downloadHarness('started', false)
    h.answers = [DOWNLOAD]
    await startSession(h)
    await waitForState((s) => s?.status === 'approval', 'the approval')
    const status = await h.service.state()
    expect(status?.needsDownloads).toBe(true)
    expect(status?.proposal?.effect).toBe('needs-approval')
  })

  test('a declined permission leaves the step unkept and says why in the panel', async () => {
    const { h } = downloadHarness('no-permission', false)
    h.answers = [DOWNLOAD]
    await startSession(h)
    await waitForState((s) => s?.status === 'approval', 'the approval')
    await h.service.approveStep()
    const state = await waitForState((s) => s?.status === 'next-step', 'the question about the moved page')
    expect(state.log).toEqual([])
    expect(state.notice).toContain('Downloads are not allowed yet')
  })
})

/* ------------------------------------------------------------------ */
/* The user leads (add-user-led-builder-steps)                          */
/* ------------------------------------------------------------------ */

const REPORTS = 'https://portal.example/reports'

/** A harness whose session tab's address the test moves (null = the tab does not answer). */
function movableHarness(overrides: Partial<BuilderSessionDeps> = {}) {
  const h = harness()
  const page: { url: string | null } = { url: REPORTS }
  const base = h.deps.sendToTab
  h.service = h.rebuild({
    sendToTab: async (tab, message) => {
      if (message.type === 'builder-page-status') {
        return page.url === null ? null : { type: 'builder-page-status-result', url: page.url, ready: true }
      }
      return base(tab, message)
    },
    ...overrides,
  })
  return { h, page }
}

/** One instruction that ends with its last step confirmed, so the session waits. */
async function waitingSession(h: Harness, answers: string[] = [proposalAnswer('e1', 'click', 'Opening Reports')]): Promise<BuilderSessionState> {
  h.answers = answers
  await startSession(h)
  await waitForState((s) => s?.status === 'confirm', 'the first step')
  expect((await h.service.confirmStep()).ok).toBe(true)
  return waitForState((s) => s?.status === 'pick', 'the wait for the next instruction')
}

function rolesAlternate(turns: DraftingTurn[]): boolean {
  return turns.every((turn, index) => turn.role === (index % 2 === 0 ? 'user' : 'assistant'))
}

describe('start: a name is enough (add-pointing-led-steps)', () => {
  test('neither a first instruction nor a goal is needed, and the name is', async () => {
    const h = harness()
    expect((await h.service.start({ goal: '', name: ' ', provider: 'hosted' })).ok).toBe(false)
    expect(await loadBuilderSession()).toBeNull()
    expect((await h.service.start({ goal: '', name: 'Fetch invoices', provider: 'anthropic' })).ok).toBe(true)
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', goal: '', standingAnswers: null })
    await describeStep(h, 'open Billing')
    const held = await waitForState((s) => s?.status === 'first-request', 'the first request')
    expect(held.instruction).toEqual({ kind: 'user', text: 'open Billing' })
    expect(held.turns[0]?.content).not.toContain('THE OVERALL GOAL')
  })
})

describe('how an instruction ends (2.3)', () => {
  test('a confirmed step ends the instruction: nothing is sent and the next element is awaited', async () => {
    const h = harness()
    const state = await waitingSession(h)
    expect(h.sentTurnLists).toHaveLength(1)
    expect(state.instruction).toBeNull()
    expect(state.log).toHaveLength(1)
    expect(state.heldTurn).toContain('The user CONFIRMED')
    expect(state.turns.at(-1)?.role).toBe('assistant')
    expect((await h.service.state())?.status).toBe('pick')
  })

  test('a step the AI tries again after a rejection before it ran keeps the instruction and the element', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e2', 'click', 'Press it'), proposalAnswer('e2', 'click', 'Press it again')]
    await startSession(h, 'press search', 'e2')
    await waitForState((s) => s?.status === 'approval', 'the step')
    await h.service.rejectStep('not yet')
    const state = await waitForState((s) => s?.status === 'approval' && s.turns.length > 3, 'the second try')
    expect(state.instruction).toEqual({ kind: 'user', text: 'press search' })
    expect(state.log).toHaveLength(0)
    expect(h.sentTurnLists).toHaveLength(2)
  })
})

describe('the turn for the next description', () => {
  test('nothing is sent while waiting, and the next instruction is ONE turn with a fresh outline', async () => {
    const h = harness()
    await waitingSession(h)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(h.sentTurnLists).toHaveLength(1)
    const outlinesBefore = h.sent.filter((command) => command.type === 'builder-outline').length
    h.answers = [QUESTIONS_ANSWER]
    expect((await describeStep(h, 'download the latest invoice')).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions', 'the answer')
    expect(h.sent.filter((command) => command.type === 'builder-outline').length).toBe(outlinesBefore + 1)
    const turns = h.sentTurnLists.at(-1) as DraftingTurn[]
    expect(rolesAlternate(turns)).toBe(true)
    const last = turns.at(-1) as DraftingTurn
    expect(last.role).toBe('user')
    expect(last.content).toContain('download the latest invoice')
    expect(last.content).toContain('--- OUTLINE DATA BEGIN ---')
    // The held result of the last step is sent exactly once.
    expect(last.content.split('The user CONFIRMED the step').length - 1).toBe(1)
    expect(JSON.stringify(turns.slice(0, -1))).not.toContain('The user CONFIRMED the step')
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.heldTurn).toBeNull()
  })

  test('a description needs an element and some words', async () => {
    const h = harness()
    await waitingSession(h)
    expect((await h.service.pickChoice('go on')).ok).toBe(false) // nothing picked
    expect((await describeStep(h, '   ')).ok).toBe(false)
    h.answers = [QUESTIONS_ANSWER]
    expect((await h.service.pickChoice('go on')).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions', 'questions')
    expect((await h.service.pickChoice('again')).ok).toBe(false)
  })

  test('the picked element that is gone when the words are sent: nothing is sent, the user points again', async () => {
    const h = harness()
    await waitingSession(h)
    const base = h.deps.sendToTab
    h.service = h.rebuild({ sendToTab: async (tab, message) => (message.type === 'builder-outline' ? { ...((await base(tab, message)) as object), kept: null } : base(tab, message)) })
    const requests = h.sentTurnLists.length
    expect((await describeStep(h, 'open it')).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state).toMatchObject({ status: 'pick', picked: null, instruction: null })
    expect(state.notice).not.toBeNull()
    expect(h.sentTurnLists).toHaveLength(requests)
  })

  test('a picked element that is no outline entry of its own is in every outline the AI gets, and can be used', async () => {
    const h = harness()
    await waitingSession(h)
    const SALARY = { id: 'e82', role: 'generic', name: 'Brutopalk 2000 €/kuus', nearby: '' }
    const base = h.deps.sendToTab
    h.service = h.rebuild({ sendToTab: async (tab, message) => (message.type === 'builder-outline' ? { ...((await base(tab, message)) as object), kept: SALARY } : base(tab, message)) })
    h.answers = [
      ['```json', '{ "say": "", "outline": "more", "near": "e2" }', '```'].join('\n'),
      ['```json', '{ "say": "", "action": { "kind": "extract", "target": "e82", "value": "salary", "expect": { "text": "The salary" } } }', '```'].join('\n'),
    ]
    const requests = h.sentTurnLists.length
    expect((await describeStep(h, 'read the salary')).ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm', 'the step on the picked element')
    const outlines = h.sentTurnLists.slice(requests).map((turns) => turns.at(-1)?.content.split('--- OUTLINE DATA BEGIN ---')[1] ?? '')
    expect(outlines).toHaveLength(2)
    for (const outline of outlines) expect(outline).toContain('"id": "e82"')
  })

})

describe('"That\'s everything" (2.5)', () => {
  test('a refusal sends no request, stays waiting and names what is missing', async () => {
    const h = harness()
    await waitingSession(h)
    const outcome = await h.service.finish()
    expect(outcome.ok).toBe(true)
    expect(h.sentTurnLists).toHaveLength(1)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.status).toBe('pick')
    expect(state.notice).toContain('does not save or read anything yet')
    // The next pick clears the notice.
    h.answers = [QUESTIONS_ANSWER]
    await describeStep(h, 'download it')
    await waitForState((s) => s?.status === 'questions', 'questions')
    expect(((await loadBuilderSession()) as BuilderSessionState).notice).toBeNull()
  })

  test('a pass reaches the standing questions with nothing preselected', async () => {
    const h = harness()
    await waitingSession(h, [proposalAnswer('e1', 'download', 'Downloading')])
    expect((await h.service.finish()).ok).toBe(true)
    const status = await h.service.state()
    expect(status?.status).toBe('standing-questions')
    expect(status?.standingAnswers).toBeNull()
    expect(h.sentTurnLists).toHaveLength(1)
  })
})

describe('pointing at something else drops the open step', () => {
  async function dropAt(h: Harness, status: BuilderSessionState['status']): Promise<BuilderSessionState> {
    await waitForState((s) => s?.status === status, status)
    const outcome = await h.service.pickStart()
    expect(outcome.ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.status).toBe('pick')
    expect(state.instruction).toBeNull()
    expect(state.pendingProposal).toBeNull()
    expect(state.ranStep).toBeNull()
    expect(state.pendingQuestions).toBeNull()
    return state
  }

  test('at a proposal waiting for approval', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e2', 'click')]
    await startSession(h, 'press it', 'e2')
    await dropAt(h, 'approval')
    expect(h.runCalls).toHaveLength(0)
  })

  test('at a step that ran: the confirmed steps stay, the unconfirmed one is gone', async () => {
    const h = harness()
    h.answers = [proposalAnswer('e1', 'click', 'Open Billing'), proposalAnswer('e1', 'click', 'Next')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'step 1')
    await h.service.confirmStep()
    await describeStep(h, 'then this')
    await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'step 2')
    const state = await dropAt(h, 'confirm')
    expect(state.log).toHaveLength(1)
    expect(state.heldTurn).toContain('DROPPED')
    expect(h.sentTurnLists).toHaveLength(2)
  })

  test('at a question it is the answer: the words are kept and the AI hears why', async () => {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER, proposalAnswer('e2', 'click')]
    await startSession(h, 'open all items', 'e1')
    const state = await dropAt(h, 'questions')
    expect(state.keptWords).toBe('open all items')
    expect(state.heldTurn).toContain('answers your question by pointing')
    expect(state.heldTurn).not.toContain('DROPPED')
    await describeStep(h, 'open all items', 'e2')
    await waitForState((s) => s?.status === 'approval' || s?.status === 'confirm', 'the new step')
    expect(JSON.stringify(h.sentTurnLists.at(-1))).toContain('answers your question by pointing')
    expect((await loadBuilderSession())?.keptWords).toBeUndefined()
  })

  test('at questions and a value hold', async () => {
    const q = harness()
    q.answers = [QUESTIONS_ANSWER]
    await startSession(q)
    await dropAt(q, 'questions')

    const v = harness()
    v.answers = [proposalAnswer('e4', 'type', 'Typing', ', "value": "month_1"')]
    await startSession(v, 'type the month', 'e4')
    await dropAt(v, 'value')
  })

  test('after a failed request: the next instruction joins the unanswered turn, roles still alternate', async () => {
    const failing = harness({
      createProvider: async () => ({
        send: async () => {
          throw new Error('provider down')
        },
      }),
    })
    await startSession(failing)
    await dropAt(failing, 'error')
    const sent: DraftingTurn[][] = []
    const service = failing.rebuild({
      createProvider: async () => ({
        send: async (turns) => {
          sent.push(turns.map((turn) => ({ ...turn })))
          return QUESTIONS_ANSWER
        },
      }),
    })
    expect((await describeStep(failing, 'open Billing instead', 'e1', service)).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions', 'questions')
    expect(sent[0]).toHaveLength(1)
    expect(sent[0]?.[0]?.content).toContain('open Billing instead')
    expect(sent[0]?.[0]?.content).toContain('--- OUTLINE DATA BEGIN ---')
  })

  test('the effect question and a running step refuse it', async () => {
    const h = harness()
    h.frame.dataSent = [true]
    h.answers = [proposalAnswer('e1', 'click')]
    await startSession(h)
    await waitForState((s) => s?.status === 'effect-question', 'the effect question')
    expect((await h.service.pickStart()).ok).toBe(false)
    expect(((await loadBuilderSession()) as BuilderSessionState).status).toBe('effect-question')

    const state = (await loadBuilderSession()) as BuilderSessionState
    await saveBuilderSession({ ...state, status: 'running' })
    expect((await h.service.pickStart()).ok).toBe(false)
    await saveBuilderSession({ ...state, status: 'effect-question' })
    await settled()
  })
})

describe('a page that is not where the last step ended', () => {
  test('pointing from there asks first; "Go back" loads the earlier address and points there', async () => {
    const { h, page } = movableHarness()
    await waitingSession(h)
    await h.service.pickStop()
    page.url = 'https://portal.example/settings'
    const runsBefore = h.runCalls.length
    const outcome = await h.service.pickStart()
    expect(outcome.ok && outcome.session.movedByHand).toEqual({ from: REPORTS, to: 'https://portal.example/settings' })
    expect(((await loadBuilderSession()) as BuilderSessionState).status).toBe('next-step')
    expect(h.runCalls).toHaveLength(runsBefore)
    page.url = REPORTS
    // The page is back by itself: pointing just starts.
    expect((await h.service.pickStart()).ok).toBe(true)
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', movedByHand: null })

    await h.service.pickStop()
    page.url = 'https://portal.example/settings'
    await h.service.pickStart()
    expect((await h.service.pickStart(false, 'go-back')).ok).toBe(true)
    expect(h.runCalls.slice(runsBefore)).toEqual([{ kind: 'navigate', locators: [], url: REPORTS }])
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', movedByHand: null })
    expect(h.sentTurnLists).toHaveLength(1)
  })

  test('"Continue from here": no navigation, and the AI hears of it once', async () => {
    const { h, page } = movableHarness()
    await waitingSession(h)
    await h.service.pickStop()
    page.url = 'https://portal.example/settings'
    const runsBefore = h.runCalls.length
    expect((await h.service.pickStart(false, 'continue')).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(h.runCalls).toHaveLength(runsBefore)
    expect(state).toMatchObject({ status: 'pick', restUrl: 'https://portal.example/settings', movedByHand: null })
    expect(state.heldTurn).toContain('moved the page by hand')
  })

  test('a page that loads while pointing is asked about too, and a paused session is left alone', async () => {
    const { h, page } = movableHarness()
    await waitingSession(h)
    page.url = 'https://portal.example/settings'
    await h.service.handleFrameReady(7)
    expect(((await loadBuilderSession()) as BuilderSessionState).movedByHand).not.toBeNull()
    await h.service.pickStart(false, 'continue')
    await h.service.pickStop()
    await h.service.handleFrameReady(7)
    expect(await loadBuilderSession()).toMatchObject({ status: 'next-step', pickPaused: true })
  })

  test('a closed tab continues in another tab', async () => {
    const { h, page } = movableHarness()
    await waitingSession(h)
    page.url = null
    const service = h.rebuild({
      tabs: { ...h.deps.tabs, create: async () => ((page.url = REPORTS), { id: 42 }) },
      sendToTab: async (tab, message) =>
        page.url === null ? null : message.type === 'builder-page-status' ? { type: 'builder-page-status-result', url: page.url, ready: true } : h.deps.sendToTab(tab, message),
    })
    expect((await service.pickStart(true)).ok).toBe(true)
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', tabId: 42, movedByHand: null })
  })

  test('a drop after an unconfirmed click asks about the page the click opened', async () => {
    const { h, page } = movableHarness()
    h.answers = [proposalAnswer('e1', 'click', 'Open Billing')]
    page.url = START_URL
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'the step ran')
    page.url = 'https://portal.example/billing' // the click moved the page
    expect((await h.service.pickStart()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.restUrl).toBe(START_URL)
    expect(state.status).toBe('next-step')
    expect(state.movedByHand).toEqual({ from: START_URL, to: 'https://portal.example/billing' })
  })
})

describe('pausing and correcting the pick', () => {
  test('"Pause pointing" and Esc give the page its clicks back; pointing again sends nothing', async () => {
    const h = harness()
    const waiting = await waitingSession(h)
    expect((await h.service.pickStop()).ok).toBe(true)
    expect(await loadBuilderSession()).toMatchObject({ status: 'next-step', pickPaused: true })
    expect(h.sent.at(-1)?.type).toBe('builder-pick-stop')
    await h.service.pickStart()
    expect(await loadBuilderSession()).toMatchObject({ status: 'pick', pickPaused: false })
    await h.service.handlePickCancelled('another session')
    expect((await loadBuilderSession())?.status).toBe('pick')
    await h.service.handlePickCancelled(waiting.sessionId)
    expect(await loadBuilderSession()).toMatchObject({ status: 'next-step', pickPaused: true })
    expect(h.sentTurnLists).toHaveLength(1)
  })

  test('"Larger area" asks the page for the element around the picked one', async () => {
    const h = harness()
    await h.service.start(startInput())
    expect((await h.service.pickResize('larger')).ok).toBe(false) // nothing picked
    await point(h)
    const base = h.deps.sendToTab
    const asked: string[] = []
    h.service = h.rebuild({
      sendToTab: async (tab, message) => {
        if (message.type !== 'builder-pick-resize') return base(tab, message)
        asked.push(message.direction)
        return { type: 'builder-pick-resize-result', ok: message.direction === 'larger' }
      },
    })
    expect((await h.service.pickResize('larger')).ok).toBe(true)
    expect((await h.service.pickResize('smaller')).ok).toBe(false)
    expect(asked).toEqual(['larger', 'smaller'])
  })

})

describe('a failed test run and edit continuations (2.9)', () => {
  const failedAt = (stepId: string) => ({
    ok: true as const,
    report: { ranAt: new Date(NOW).toISOString(), version: 1, passed: false, runStatus: 'failed-and-notified' as const, firstFailure: { stepId, stepLabel: 'a step', check: 'expects', detail: 'not there' }, steps: [] },
  })

  test('the failing step is shown again by pointing, and the test starts again only after "That\'s everything"', async () => {
    let runs = 0
    const h = harness({
      runColdReplay: async () =>
        (runs += 1) === 1 ? failedAt('s2') : { ok: true, report: { ranAt: new Date(NOW).toISOString(), version: 1, passed: true, runStatus: 'succeeded', steps: [] } },
    })
    h.answers = [proposalAnswer('e1', 'click', 'Open'), proposalAnswer('e1', 'download', 'Download')]
    await startSession(h)
    await waitForState((s) => s?.status === 'confirm', 'step 1')
    await h.service.confirmStep()
    await describeStep(h, 'download it')
    await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'step 2')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'wait')
    await h.service.finish()
    await h.service.setStandingAnswers('stop', 'ask')
    await waitForState((s) => s?.status === 'replay-failed', 'failed')

    h.answers = [proposalAnswer('e1', 'download', 'Fixed download')]
    expect((await h.service.fixReplay()).ok).toBe(true)
    expect(h.sentTurnLists).toHaveLength(2)
    await describeStep(h, 'download this file')
    await waitForState((s) => s?.status === 'confirm', 'the fix step')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the fix is finished')
    expect(runs).toBe(1) // nothing tests by itself

    await h.service.finish()
    const status = await h.service.state()
    expect(status?.status).toBe('standing-questions')
    expect(status?.standingAnswers).toEqual({ nothingFound: 'stop', several: 'ask' }) // the earlier answers are kept
    await h.service.setStandingAnswers('stop', 'ask')
    await waitForState((s) => s?.status === 'draft-ready', 'draft-ready')
    expect(runs).toBe(2)
  })
})

describe('a session stored by the previous version (2.10)', () => {
  test('a "fix" in flight becomes the wait for the next element, and the confirmed steps stay', async () => {
    const h = harness()
    const state = await waitingSession(h)
    const old = { ...state, status: 'questions', instruction: { kind: 'suggest', text: 'the goal' }, pendingQuestions: [{ id: 'q1', question: 'Which?' }] } as unknown as BuilderSessionState
    for (const key of ['pointFirst', 'instructionTarget', 'refusals', 'pickPaused'] as const) delete old[key]
    await saveBuilderSession(old)
    const revived = h.rebuild()
    await revived.reattach()
    const status = await revived.state()
    expect(['pick', 'next-step']).toContain(status?.status)
    expect(status?.instruction).toBeNull()
    expect(status?.stepCount).toBe(1)
    expect((await revived.pickStart()).ok).toBe(true)
    expect((await loadBuilderSession())?.status).toBe('pick')
    expect(h.sentTurnLists).toHaveLength(1)
  })
})

describe('every item of a list is the user\'s choice (3.1, 3.2)', () => {
  const SIM = { locator: 'css=ul > li > a', count: 3, names: ['Reports', 'Bills', 'Orders'] }

  function similarHarness(similar: typeof SIM | undefined, options: { listThere?: boolean; foundAgain?: { locator: string; count: number }; landed?: string } = {}) {
    const closed: number[] = []
    const h = harness()
    const { sendToTab, runStep } = h.deps
    h.service = h.rebuild({
      tabs: { ...h.deps.tabs, remove: async (tabId) => void closed.push(tabId) },
      sendToTab: async (tab, message) => {
        const reply = await sendToTab(tab, message)
        if (message.type === 'builder-highlight-proposal' && similar !== undefined) return { ...(reply as object), similar }
        if (message.type === 'builder-check-expect' && message.expect.elementPresent === SIM.locator) {
          return { type: 'builder-check-expect-result', checks: [{ check: 'elementPresent', passed: options.listThere !== false }], url: options.landed ?? START_URL }
        }
        if (message.type === 'builder-find-list') return { type: 'builder-find-list-result', ...(options.foundAgain !== undefined ? { list: options.foundAgain } : {}) }
        return reply
      },
      runStep: async (tab, request) => ({ ...(await runStep(tab, request)), ...(request.kind === 'click' ? { openedTab: { tabId: 99, url: 'https://portal.example/item/1' } } : {}) }),
    })
    return { h, closed }
  }

  /** Something is done on the opened item, so the repeat can be ended. */
  async function readOnItem(h: Harness): Promise<void> {
    await point(h)
    await doStep(h, { action: 'read', name: 'title' })
    await waitForState((s) => s?.status === 'confirm', 'the read')
    await h.service.confirmStep()
  }

  async function atConfirm(h: Harness, answers: string[]) {
    h.answers = answers
    await startSession(h)
    return waitForState((s) => s?.status === 'confirm', 'the confirm card')
  }

  test('a plain click on one of several offers both choices; only this one is preselected', async () => {
    const { h } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open the first')])
    const status = await h.service.state()
    expect(status?.proposal?.similar).toEqual({ count: 3, names: SIM.names })
    expect(status?.proposal?.each).toBeUndefined()
    await h.service.confirmStep(false, false)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.log[0]?.capture.each).toBeUndefined()
  })

  test('every item: the step opens the repeat with the list and its size', async () => {
    const { h } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open the first'), QUESTIONS_ANSWER])
    expect((await h.service.confirmStep(false, true)).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.log[0]?.capture.each).toEqual({ locator: SIM.locator, count: 3 })
    expect((await h.service.state())?.openRepeat).toEqual({ count: 3 })
  })

  test('the AI cannot choose all items: an "each" the user did not choose is refused', async () => {
    const { h } = similarHarness(SIM)
    const card = await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one', ', "each": true'), proposalAnswer('e1', 'click', 'Open one')])
    expect(card.turns.some((turn) => turn.content.includes('did not choose all similar elements'))).toBe(true)
    const status = await h.service.state()
    expect(status?.proposal?.each).toBeUndefined()
    expect(status?.proposal?.similar).toEqual({ count: 3, names: SIM.names })
  })

  test('without the offer, "all items" is refused', async () => {
    const { h } = similarHarness(undefined)
    await atConfirm(h, [proposalAnswer('e1', 'click')])
    expect((await h.service.state())?.proposal?.similar).toBeUndefined()
    expect((await h.service.confirmStep(false, true)).ok).toBe(false)
  })

  test('one money-moving item removes the choice', async () => {
    const { h } = similarHarness({ ...SIM, names: ['Reports', 'Pay now', 'Orders'] })
    await atConfirm(h, [proposalAnswer('e1', 'click')])
    expect((await h.service.state())?.proposal?.similar).toBeUndefined()
  })

  test('an open repeat removes the choice for the next item-like step', async () => {
    const { h } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one'), proposalAnswer('e1', 'download', 'Download')])
    await h.service.confirmStep(false, true)
    await describeStep(h, 'download it')
    const second = await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'the download')
    expect(second.pendingProposal?.similar).toBeUndefined()
  })

  test('"Done with this item" goes back to the list without an AI request', async () => {
    const { h, closed } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one'), proposalAnswer('e1', 'download', 'Download')])
    await h.service.confirmStep(false, true)
    await describeStep(h, 'download it')
    await waitForState((s) => s?.status === 'confirm' && s.log.length === 1, 'the download')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    const sentBefore = h.sentTurnLists.length
    expect((await h.service.state())?.openRepeat).toEqual({ count: 3 })
    const outcome = await h.service.endRepeat()
    expect(outcome.ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(h.sentTurnLists).toHaveLength(sentBefore)
    expect(state.status).toBe('pick')
    expect(state.log.map((step) => step.type)).toEqual(['click', 'download', 'navigate'])
    expect(state.log.at(-1)?.capture.endsEach).toBe(true)
    expect(state.tabId).toBe(7)
    expect(closed).toEqual([99])
    expect(state.heldTurn).toContain('repeated for each item')
    expect(outcome.ok && outcome.session.openRepeat).toBeNull()
    expect(state.notice).toBeNull()
  })

  test('a list that is gone leaves the repeat open with a reason', async () => {
    const { h } = similarHarness(SIM, { listThere: false })
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one')])
    await h.service.confirmStep(false, true)
    await readOnItem(h)
    await waitForState((s) => s?.status === 'pick', 'the wait')
    const sentBefore = h.sentTurnLists.length
    const outcome = await h.service.endRepeat()
    expect(outcome.ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.notice).toContain('list was not recognised there')
    expect(state.log).toHaveLength(2)
    expect((await h.service.state())?.openRepeat).toEqual({ count: 3 })
    expect(h.sentTurnLists).toHaveLength(sentBefore)
  })

  test('a list whose locator no longer answers is found again from the opened item, and the workflow uses the new locator', async () => {
    const found = { locator: 'css=main > article > a', count: 5 }
    const { h } = similarHarness(SIM, { listThere: false, foundAgain: found })
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one')])
    await h.service.confirmStep(false, true)
    await readOnItem(h)
    await waitForState((s) => s?.status === 'pick', 'the wait')
    expect((await h.service.endRepeat()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.notice).toBeNull()
    expect(state.log[0]?.capture.each).toEqual(found)
    expect(state.log.at(-1)?.capture.endsEach).toBe(true)
    expect(state.heldTurn).toContain('5')
  })

  test.each([
    ['the filter is not blamed when the list page opened at the same address', START_URL, 'does not mean that your search or filter changed'],
    ['another address is named as the reason', 'https://portal.example/login', 'led to another page'],
  ])('%s', async (_name, landed, words) => {
    const { h } = similarHarness(SIM, { listThere: false, landed })
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one')])
    await h.service.confirmStep(false, true)
    await readOnItem(h)
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await h.service.endRepeat()
    expect(((await loadBuilderSession()) as BuilderSessionState).notice).toContain(words)
  })

  test('a repeat that only opens its items cannot be ended, and nothing moves', async () => {
    const { h } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one')])
    await h.service.confirmStep(false, true)
    const runs = h.runCalls.length
    expect((await h.service.endRepeat()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.notice).toContain('Nothing is done on the item yet')
    expect(state.log).toHaveLength(1)
    expect(h.runCalls).toHaveLength(runs)
  })

  test('removing the way back reopens the item, so the next step is made there', async () => {
    const { h } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one')])
    await h.service.confirmStep(false, true)
    await readOnItem(h)
    await h.service.endRepeat()
    const ended = (await h.service.state())?.stepList[0]
    expect(ended).toMatchObject({ open: false, opensItems: true, endStepId: 's3' })
    expect((await h.service.removeStep('s3', 'ask')).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state).toMatchObject({ status: 'pick', tabId: 99, notice: null })
    expect(state.log.map((step) => step.type)).toEqual(['click', 'extract'])
    expect(h.runCalls.at(-1)).toMatchObject({ kind: 'click' })
    expect((await h.service.state())?.openRepeat).toEqual({ count: 3 })
  })

  test('an ended repeat can be tried, and the page from before comes back', async () => {
    const { h } = similarHarness(SIM)
    await atConfirm(h, [proposalAnswer('e1', 'click', 'Open one')])
    await h.service.confirmStep(false, true)
    await readOnItem(h)
    await h.service.endRepeat()
    expect((await h.service.tryRepeat('s1')).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.trial).toMatchObject({ repeatId: 's1' })
    expect(state.trial?.items.map((item) => item.item)).toEqual([2, 3])
    expect(state).toMatchObject({ status: 'pick', movedByHand: null })
    expect(h.page.url).toBe(START_URL)
    expect((await h.service.state())?.stepList[0]).toMatchObject({ tried: true })
    expect(state.log).toHaveLength(3)
  })

  test('there is nothing to end without an open repeat', async () => {
    const { h } = similarHarness(undefined)
    await waitingSession(h)
    expect((await h.service.endRepeat()).ok).toBe(false)
  })
})

describe('a group chosen while pointing (add-point-first-building 3.1 to 3.3)', () => {
  const E1 = { id: 'e1', role: 'link', name: 'Reports', nearby: '' }
  const GROUP = { locator: 'css=ul > li > a', count: 3, names: ['Reports', 'Bills', 'Orders'] }

  async function pointedAt(h: Harness, group: typeof GROUP | null, answers: string[] = []): Promise<BuilderSessionState> {
    h.answers = [QUESTIONS_ANSWER, ...answers]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    await h.service.pickStart()
    await waitForState((s) => s?.status === 'pick', 'pick')
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(E1, state.sessionId, group)
    return waitForState((s) => s?.picked?.id === 'e1', 'the picked entry')
  }

  test('the group comes with the pick, "Only this one" first; choosing, correcting and a click that fits no rule keep it, and a restart does not lose it', async () => {
    const h = harness()
    const picked = await pointedAt(h, GROUP)
    expect(picked.pickedGroup).toMatchObject({ entryId: 'e1', locator: GROUP.locator, count: 3, chosen: false })
    expect((await h.service.state())?.pickedGroup).toEqual({ count: 3, chosen: false, choosable: true })

    await h.service.pickGroup('all')
    expect(h.sent.at(-1)).toMatchObject({ type: 'builder-pick-mode', mode: 'all' })
    expect(((await loadBuilderSession()) as BuilderSessionState).pickedGroup?.chosen).toBe(true)

    // A click took one element out: the group is the one the frame found.
    await h.service.handleGroupReport({ type: 'builder-group', sessionId: picked.sessionId, change: 'removed', entry: null, group: { locator: 'css=ul > li.ad > a', count: 2, names: ['Reports', 'Bills'] } })
    expect((await h.service.state())?.pickedGroup).toEqual({ count: 2, chosen: true, choosable: true, lastClick: 'removed' })

    // A click that fitted no rule was undone: the earlier group stays.
    await h.service.handleGroupReport({ type: 'builder-group', sessionId: picked.sessionId, change: 'no-rule', entry: null, group: null })
    expect((await h.service.state())?.pickedGroup).toMatchObject({ count: 2, chosen: true, lastClick: 'no-rule' })

    // The service worker restarts: a fresh service over the same storage.
    expect((await h.rebuild().state())?.pickedGroup).toMatchObject({ count: 2, chosen: true })

    // "Only this one" goes back to the first choice, the group stays shown.
    await h.service.pickGroup('only')
    expect((await h.service.state())?.pickedGroup).toMatchObject({ count: 2, chosen: false })

    // "Point again" starts over.
    await h.service.pickStart()
    expect((await loadBuilderSession())?.pickedGroup).toBeNull()
    await settled()
  })

  test('a pick that stands alone has no group', async () => {
    const h = harness()
    const picked = await pointedAt(h, null)
    expect(picked.pickedGroup).toBeNull()
    expect((await h.service.state())?.pickedGroup).toBeNull()
    await settled()
  })

  test('with no group yet, a second example that fits no rule says so', async () => {
    const h = harness()
    const picked = await pointedAt(h, null)
    await h.service.pickGroup('all')
    await h.service.handleGroupReport({ type: 'builder-group', sessionId: picked.sessionId, change: 'no-rule', entry: null, group: null })
    expect((await h.service.state())?.notice).toContain('cannot be told apart')
    await settled()
  })

  test('“open each item” that leaves the page where it was is not a success', async () => {
    const h = harness({ retryMs: 0, runStep: async () => ({ ok: true, matchCount: 1, checks: [] }) })
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'click', 'Open', ', "each": true')])
    await h.service.pickGroup('all')
    await h.service.pickChoice('open each')
    const state = await waitForState((s) => s?.status === 'confirm', 'the card')
    expect(state?.ranStep?.checks.expectedMet).toBe(false)
    expect(state?.ranStep?.checkNotes.join(' ')).toContain('probably not opened')
  })

  test('all N chosen: the step opens the repeat over the group and the card only states it', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'click', 'Open', ', "each": true')])
    await h.service.pickGroup('all')
    await h.service.pickChoice('Open each')
    const card = await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    expect(card.pendingProposal?.each).toEqual({ locator: GROUP.locator, count: 3, names: GROUP.names })
    expect(card.pendingProposal?.similar).toBeUndefined() // no second question
    expect((await h.service.state())?.proposal?.each?.count).toBe(3)
    expect(h.sent.some((command) => command.type === 'builder-pick-stop')).toBe(true)
    await h.service.confirmStep()
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.log[0]?.capture.each).toEqual({ locator: GROUP.locator, count: 3 })
    expect(state.pickedGroup).toBeNull()
    await settled()
  })

  test('a download in the chosen group is repeated too', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'download', 'Download', ', "each": true')])
    await h.service.pickGroup('all')
    await h.service.pickChoice('Download each')
    const card = await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    expect(card.pendingProposal?.each?.count).toBe(3)
    await settled()
  })

  test('nothing chosen: the step is for this one only, whatever the AI says, and no second choice is offered', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'click', 'Open', ', "each": true'), proposalAnswer('e1', 'click', 'Open')])
    await h.service.pickChoice('Open it')
    const card = await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    expect(card.pendingProposal?.each).toBeUndefined()
    expect(card.pendingProposal?.similar).toBeUndefined()
    await settled()
  })

  test('the AI that leaves the group out is sent back once; then the user\'s choice stands', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'click', 'Open one'), proposalAnswer('e1', 'click', 'Open one again')])
    await h.service.pickGroup('all')
    await h.service.pickChoice('Open each')
    const card = await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    const refusals = h.sentTurnLists.flat().filter((turn) => turn.content.includes('answer again with "each": true'))
    expect(refusals.length).toBeGreaterThan(0)
    expect(card.pendingProposal?.each?.count).toBe(3)
    await settled()
  })

  test('30 ads with "Payment specialist" among them can all be chosen and opened', async () => {
    const h = harness()
    const names = Array.from({ length: 30 }, (_, index) => (index === 4 ? 'Payment specialist' : `Ad ${index + 1}`))
    await pointedAt(h, { ...GROUP, count: 30, names }, [proposalAnswer('e1', 'click', 'Open', ', "each": true')])
    expect((await h.service.state())?.pickedGroup).toEqual({ count: 30, chosen: false, choosable: true })
    expect((await h.service.pickGroup('all')).ok).toBe(true)
    await h.service.pickChoice('Open each')
    const card = await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    expect(card.pendingProposal?.each?.count).toBe(30)
    await settled()
  })

  test('a step that clicks is refused when a payment button is in the group; taking it out allows the step', async () => {
    const base = harness()
    const withButton = { ...GROUP, names: ['Reports', 'Pay now', 'Orders'], paymentButtons: ['Pay now'] }
    const h = base
    h.service = h.rebuild({
      sendToTab: async (tab, message) =>
        message.type === 'builder-pick-start' && message.resume === true
          ? (h.sent.push(message), { type: 'builder-pick-start-result', ok: true, resumed: { entry: E1, group: withButton } })
          : h.deps.sendToTab(tab, message),
    })
    const picked = await pointedAt(h, withButton, [proposalAnswer('e1', 'click', 'Open', ', "each": true'), proposalAnswer('e1', 'click', 'Open', ', "each": true')])
    expect((await h.service.pickGroup('all')).ok).toBe(true)
    await h.service.pickChoice('Open each')
    const refused = await waitForState((s) => s?.status === 'pick' && typeof s.notice === 'string', 'the refusal')
    expect(h.runCalls).toEqual([])
    expect(refused.notice).toContain('“Pay now”')
    expect(refused.notice).toContain('take it out of the group')
    // The group is still chosen, so a click on the button takes it out.
    expect(refused.pickedGroup).toMatchObject({ chosen: true, count: 3 })
    await h.service.handleGroupReport({ type: 'builder-group', sessionId: picked.sessionId, change: 'removed', entry: null, group: { ...GROUP, count: 2, names: ['Reports', 'Orders'], paymentButtons: [] } })
    await h.service.pickChoice('Open each')
    const card = await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    expect(card.pendingProposal?.each?.count).toBe(2)
    await settled()
  })

  test('while a repeat is open on a page, a list on its item page may be chosen as a repeat inside it (7.1)', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'click', 'Open', ', "each": true'), QUESTIONS_ANSWER])
    await h.service.pickGroup('all')
    await h.service.pickChoice('Open each')
    await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'pick')
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(E1, state.sessionId, GROUP)
    await waitForState((s) => s?.picked?.id === 'e1', 'the pick')
    expect((await h.service.state())?.pickedGroup).toMatchObject({ choosable: true })
    expect((await h.service.pickGroup('all')).ok).toBe(true)
    await settled()
  })

  test('a fourth level is refused: three repeats are open already (7.1)', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [proposalAnswer('e1', 'click', 'Open', ', "each": true'), QUESTIONS_ANSWER])
    await h.service.pickGroup('all')
    await h.service.pickChoice('Open each')
    await waitForState((s) => s?.status === 'confirm', 'the confirm card')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'pick')
    const state = (await loadBuilderSession()) as BuilderSessionState
    const first = state.log[0]!
    const deeper = (id: string, locator: string): typeof first => ({ ...first, id, capture: { ...first.capture, each: { locator, count: 2 } } }) as typeof first
    await saveBuilderSession({ ...state, log: [first, deeper('s2', 'css=.l2'), deeper('s3', 'css=.l3')] })
    const again = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(E1, again.sessionId, GROUP)
    await waitForState((s) => s?.picked?.id === 'e1', 'the pick')
    expect((await h.service.state())?.pickedGroup).toMatchObject({ choosable: false, blocked: 'repeat-levels' })
    const refused = await h.service.pickGroup('all')
    expect(refused.ok).toBe(false)
    expect(refused.ok === false && refused.error).toContain('3 levels')
    await settled()
  })

  test('the AI is told the size and the choice and no name outside the outline', async () => {
    const h = harness()
    await pointedAt(h, GROUP, [QUESTIONS_ANSWER])
    await h.service.pickGroup('all')
    await h.service.pickChoice('Open each')
    await waitForState((s) => s?.status === 'questions' && s.turns.length > 3, 'the turn after the choice')
    const sent = h.sentTurnLists.flat().map((turn) => turn.content).join('\n')
    expect(sent).toContain('ALL 3 similar elements')
    expect(sent).not.toContain('Bills')
    expect(sent).not.toContain('Orders')
    await settled()
  })
})

describe('every step on the page is described to the AI (add-ai-judged-steps)', () => {
  type Entry = { id: string; role: string; name: string; nearby: string }
  const LINK: Entry = { id: 'e1', role: 'link', name: 'Reports', nearby: '' }
  const BUTTON: Entry = { id: 'e2', role: 'button', name: 'Search', nearby: 'Invoices | {{v1}}' }
  const PAY: Entry = { id: 'e5', role: 'button', name: 'Pay now', nearby: '' }
  const MOVES = ', "money": { "moves": true, "why": "It starts a transfer" }'

  async function pointedAtEntry(h: Harness, entry: Entry): Promise<void> {
    await h.service.start(startInput())
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(entry, state.sessionId)
  }
  async function describeWith(h: Harness, answers: string[], text = 'do it'): Promise<void> {
    h.answers = answers
    await h.service.pickChoice(text)
    if ((await loadBuilderSession())?.status === 'first-request') await h.service.sendRequest()
    await settled()
  }

  test('a button needs approval', async () => {
    const h = harness()
    await pointedAtEntry(h, BUTTON)
    await doStep(h, { action: 'open' })
    expect((await loadBuilderSession())?.status).toBe('approval')
    expect(h.runCalls).toHaveLength(0)
  })

  test('a step judged to move money ends the instruction with the reason, and nothing runs', async () => {
    const h = harness()
    await pointedAtEntry(h, BUTTON)
    await describeWith(h, [proposalAnswer('e2', 'click', 'Click', MOVES), proposalAnswer('e2', 'click')])
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.status).toBe('pick')
    expect(state.notice).toContain('It starts a transfer')
    expect(state.log).toEqual([])
    expect(state.instruction).toBeNull()
    expect(h.runCalls).toHaveLength(0)
    // The AI is not asked again.
    expect(h.sentTurnLists).toHaveLength(1)
  })

  test('the judgement also stops a link, which would open by itself', async () => {
    const h = harness()
    await pointedAtEntry(h, LINK)
    await describeWith(h, [proposalAnswer('e1', 'click', 'Open', MOVES)])
    expect(h.runCalls).toHaveLength(0)
    expect((await loadBuilderSession())?.notice).toContain('It starts a transfer')
  })

  test('the fixed list wins over a wrong "harmless"', async () => {
    const h = harness()
    await pointedAtEntry(h, PAY)
    await describeWith(h, [proposalAnswer('e5', 'click'), proposalAnswer('e5', 'download')])
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(h.runCalls).toHaveLength(0)
    expect(state.moneyBlocked).toContain('does not press payment buttons')
    expect(state.log).toEqual([])
  })

  test('a click without a judgement is sent back and nothing runs', async () => {
    const h = harness()
    await pointedAtEntry(h, LINK)
    await describeWith(h, [['```json', '{ "say": "", "action": { "kind": "click", "target": "e1" } }', '```'].join('\n'), QUESTIONS_ANSWER])
    expect(h.runCalls).toHaveLength(0)
    expect(h.sentTurnLists.at(-1)?.at(-1)?.content).toContain('needs "money"')
  })

  test('the name of a value is the user’s to change; an invalid or taken one is not confirmed', async () => {
    const h = harness()
    await pointedAtEntry(h, LINK)
    await doStep(h, { action: 'read', name: 'text' })
    expect((await h.service.confirmStep(false, undefined, 'two words')).ok).toBe(false)
    expect((await loadBuilderSession())?.status).toBe('confirm')
    expect((await h.service.confirmStep(false, undefined, 'price')).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.log[0]).toMatchObject({ type: 'extract', set: 'price' })
    expect(state.goalExpect).toEqual({ kind: 'extract', names: ['price'] })
    expect(state.heldTurn).toContain('with value price')
    await h.service.handlePickedReport(LINK, state.sessionId)
    await doStep(h, { action: 'read', name: 'price' })
    const taken = await h.service.confirmStep()
    expect(taken.ok).toBe(false)
    if (!taken.ok) expect(taken.error).toContain('already used')
    expect(((await loadBuilderSession()) as BuilderSessionState).log).toHaveLength(1)
    expect((await h.service.confirmStep(false, undefined, 'price_2')).ok).toBe(true)
  })

  test('inside an open repeat a condition becomes the usual condition card', async () => {
    const h = harness()
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    const first = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(LINK, first.sessionId, { locator: 'css=ul > li > a', count: 3, names: ['Reports', 'Bills', 'Orders'] })
    await h.service.pickGroup('all')
    await doStep(h, { action: 'open' })
    await h.service.confirmStep()
    expect((await h.service.state())?.openRepeat).toEqual({ count: 3 })
    await h.service.handlePickedReport({ id: 'e2', role: 'generic', name: 'Search', nearby: '' }, first.sessionId)
    await doStep(h, { action: 'condition', text: 'osaline' })
    const card = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(card.pendingProposal?.condition).toMatchObject({ join: 'all', otherwise: 'skip', comparisons: [{ is: 'contains', value: 'osaline' }] })
  })
})

describe('words against the picked element (add-point-first-building 5.1, 5.2)', () => {
  const VALUE = { id: 'e1', role: 'generic', name: 'Palk: 2450 €', nearby: '' }
  const CAPTION_BONUS = { id: 'e9', role: 'caption', name: 'Boonus', nearby: '', state: 'has value' }
  const PAIRS = { own: { caption: 'Palk', value: '2450 €' }, others: [{ caption: 'Boonus', value: '300 €' }, { caption: 'Id', value: '7' }] }

  function captionHarness() {
    const h = harness()
    const { sendToTab } = h.deps
    h.service = h.rebuild({
      sendToTab: async (tab, message) => {
        if (message.type === 'builder-captions') return { type: 'builder-captions-result', ok: true, ...PAIRS }
        if (message.type === 'builder-caption-entry') {
          return message.caption === 'Boonus' ? { type: 'builder-caption-entry-result', ok: true, entry: CAPTION_BONUS } : { type: 'builder-caption-entry-result', ok: false }
        }
        const reply = await sendToTab(tab, message)
        return message.type === 'builder-outline' && message.keep === 'e9' ? { ...(reply as object), kept: CAPTION_BONUS } : reply
      },
    })
    return h
  }

  async function pointed(h: Harness, answers: string[] = []): Promise<void> {
    h.answers = [QUESTIONS_ANSWER, ...answers]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    await h.service.pickStart()
    await waitForState((s) => s?.status === 'pick', 'pick')
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(VALUE, state.sessionId)
    await waitForState((s) => s?.picked?.id === 'e1', 'the pick')
  }

  test('words that name "Boonus" while the element is "Palk" ask which one, without an AI request, with both values shown', async () => {
    const h = captionHarness()
    await pointed(h)
    const requests = h.sentTurnLists.length
    const outcome = await h.service.pickChoice('only if Boonus contains 300')
    expect(outcome.ok).toBe(true)
    const status = await h.service.state()
    expect(status?.captionQuestion?.options).toEqual([
      { caption: 'Boonus', value: '300 €' },
      { caption: 'Palk', value: '2450 €' },
    ])
    expect(status?.status).toBe('pick')
    expect(h.sentTurnLists).toHaveLength(requests)
  })

  test('the chosen caption becomes the picked element and the next AI request holds neither value', async () => {
    const h = captionHarness()
    await pointed(h, [QUESTIONS_ANSWER])
    await h.service.pickChoice('only if Boonus contains 300')
    expect((await h.service.pickCaption('Boonus')).ok).toBe(true)
    expect((await h.service.state())?.picked).toMatchObject({ id: 'e9', role: 'caption', name: 'Boonus' })
    // The panel repeats the choice with the same words; the question is not asked twice.
    expect((await h.service.pickChoice('only if Boonus contains 300')).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions' && s.turns.length > 3, 'the turn')
    const sent = h.sentTurnLists.flat().map((turn) => turn.content).join('\n')
    expect(sent).toContain('"id": "e9"')
    expect(sent).not.toContain('2450')
    expect(sent).not.toContain('300 €')
    await settled()
  })

  test('words that do not name a caption, or name the element\'s own, ask nothing', async () => {
    const h = captionHarness()
    await pointed(h, [QUESTIONS_ANSWER, QUESTIONS_ANSWER])
    await h.service.pickChoice('keep only the high ones')
    await waitForState((s) => s?.status === 'questions' && s.turns.length > 3, 'the turn')
    expect((await h.service.state())?.captionQuestion).toBeNull()
    await settled()
  })

  test('an answer that is not one of the choices is refused', async () => {
    const h = captionHarness()
    await pointed(h)
    await h.service.pickChoice('only if Boonus contains 300')
    expect((await h.service.pickCaption('Other')).ok).toBe(false)
  })
})

describe('reading inside the rows of the list the page shows (add-point-first-building 6.4)', () => {
  const PRICE = { id: 'e1', role: 'generic', name: '120 EUR', nearby: '' }
  const TITLE = { id: 'e2', role: 'generic', name: 'Oak table', nearby: '' }
  const HEADING = { id: 'e4', role: 'heading', name: 'Catalogue', nearby: '' }
  const ROWS = { locator: 'css=ul.products > li', count: 20 }

  function rowHarness(reply: (message: { id: string; rows?: string }) => Record<string, unknown>): { h: Harness; rowAsks: Array<{ id: string; rows?: string }>; navigations: string[] } {
    const h = harness()
    const rowAsks: Array<{ id: string; rows?: string }> = []
    const { sendToTab } = h.deps
    h.service = h.rebuild({
      sendToTab: async (tab, message) => {
        if (message.type === 'builder-row') {
          rowAsks.push({ id: message.id, ...(message.rows !== undefined ? { rows: message.rows } : {}) })
          return { type: 'builder-row-result', ...reply(message) }
        }
        return sendToTab(tab, message)
      },
    })
    return { h, rowAsks, navigations: h.runCalls.filter((call) => call.kind === 'navigate').map((call) => call.url ?? '') }
  }

  async function point(h: Harness, entry: typeof PRICE, group = { locator: 'css=.price', count: 20, names: [] as string[] }): Promise<void> {
    if ((await loadBuilderSession()) === null) {
      h.answers = [QUESTIONS_ANSWER]
      await startSession(h)
      await waitForState((s) => s?.status === 'questions', 'questions')
    }
    await h.service.pickStart()
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(entry, state.sessionId, group)
    await waitForState((s) => s?.picked?.id === entry.id, 'the pick')
  }

  const found = (fields: string[], position = 1, presentIn = 17): Record<string, unknown> => ({ ok: true, rows: ROWS, position, fields, presentIn })

  test('a read of the chosen group runs inside the row pointed at and opens the repeat over the rows', async () => {
    const { h, rowAsks } = rowHarness(() => found(['css=span.price'], 4))
    await point(h, PRICE)
    expect((await doStep(h, { action: 'read-rows', name: 'price' })).ok).toBe(true)
    const card = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(rowAsks).toEqual([{ id: 'e1' }])
    expect(card.pendingProposal?.each).toMatchObject({ locator: ROWS.locator, count: 20 })
    expect(card.pendingProposal?.inRow).toEqual({ rows: ROWS, position: 4, presentIn: 17 })
    expect(h.runCalls.at(-1)).toMatchObject({ kind: 'extract', locators: ['css=span.price'] })
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    const log = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(log[0]).toMatchObject({ type: 'extract', set: 'price', target: { locators: ['css=span.price'] }, capture: { each: ROWS, inItem: true } })
    expect((await h.service.state())?.openRepeat).toEqual({ count: 20 })
    await settled()
  })

  test('a further field is looked for in the repeat\'s own rows, and a field outside them is refused with a plain reason', async () => {
    const { h, rowAsks } = rowHarness((message) => (message.id === 'e4' ? { ok: false, reason: 'not-in-row' } : found(['css=h3'], 4)))
    await point(h, PRICE)
    await doStep(h, { action: 'read-rows', name: 'price' })
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')

    await point(h, TITLE)
    expect((await doStep(h, { action: 'read', name: 'title' })).ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(rowAsks.at(-1)).toEqual({ id: 'e2', rows: ROWS.locator })
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')

    await point(h, HEADING)
    await doStep(h, { action: 'read', name: 'heading' })
    expect((await h.service.state())?.notice).toContain('not inside one of the rows')
    expect(((await loadBuilderSession()) as BuilderSessionState).log).toHaveLength(2)
    await settled()
  })

  test('rows that cannot be told apart are said so, and nothing is added', async () => {
    const { h } = rowHarness(() => ({ ok: false, reason: 'no-rows' }))
    await point(h, PRICE)
    const outcome = await doStep(h, { action: 'read-rows', name: 'price' })
    expect(outcome.ok).toBe(true)
    expect((await h.service.state())?.notice).toContain('could not be told apart')
    expect(((await loadBuilderSession()) as BuilderSessionState).log).toHaveLength(0)
    await settled()
  })

  test('"Only this one": one value is read and no repeat starts, whatever the AI says', async () => {
    const { h, rowAsks } = rowHarness(() => found(['css=span.price']))
    await point(h, PRICE)
    h.answers = [proposalAnswer('e1', 'extract', 'Read', ', "value": "price", "each": true'), proposalAnswer('e1', 'extract', 'Read', ', "value": "price"')]
    await h.service.pickChoice('read the price')
    const card = await waitForState((s) => s?.status === 'confirm', 'the card')
    expect(card.turns.some((turn) => turn.content.includes('did not choose all similar elements'))).toBe(true)
    expect(card.pendingProposal?.each).toBeUndefined()
    expect(card.pendingProposal?.inRow).toBeUndefined()
    expect(rowAsks).toHaveLength(0)
    await settled()
  })

  test('an AI that leaves the rows out is told once; then the user\'s choice stands', async () => {
    const { h } = rowHarness(() => found(['css=span.price'], 4))
    await point(h, PRICE)
    await h.service.pickGroup('all')
    h.answers = [proposalAnswer('e1', 'extract', 'Read', ', "value": "price"'), proposalAnswer('e1', 'extract', 'Read', ', "value": "price"')]
    await h.service.pickChoice('read the price')
    const card = await waitForState((s) => s?.status === 'confirm', 'the card')
    expect(card.turns.filter((turn) => turn.content.includes('answer again with "each": true'))).toHaveLength(1)
    expect(card.pendingProposal?.inRow?.rows.count).toBe(20)
    await settled()
  })

  test('"Done with this item" ends the repeat on the same page: the list is checked, nothing is loaded', async () => {
    const { h } = rowHarness(() => found(['css=span.price'], 4))
    await point(h, PRICE)
    await doStep(h, { action: 'read-rows', name: 'price' })
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    const opened = h.runCalls.length
    const done = await h.service.endRepeat()
    void done
    const log = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(log.at(-1)).toMatchObject({ type: 'wait_for', capture: { endsEach: true, inItem: true } })
    expect(h.runCalls.filter((call) => call.kind === 'navigate')).toHaveLength(0)
    expect(h.runCalls).toHaveLength(opened)
    expect((await h.service.state())?.openRepeat).toBeNull()
    await settled()
  })
})

describe('trying the open repeat on other items (add-point-first-building 7.1)', () => {
  const ROWS = { locator: 'css=ul.products > li', count: 20 }
  const PRICE = { id: 'e1', role: 'generic', name: '120 EUR', nearby: '' }
  const KIND = { id: 'e2', role: 'generic', name: 'osaline', nearby: '' }

  /** A session with a repeat over 20 rows, in which "price" is read (and, with `condition`, a condition on "kind"). */
  async function repeatOpen(opts: { condition?: boolean; value?: (n: number, name: string) => string | null; failAt?: number } = {}): Promise<{ h: Harness; runs: Array<Record<string, unknown>> }> {
    const h = harness()
    const runs: Array<Record<string, unknown>> = []
    const { sendToTab } = h.deps
    h.service = h.rebuild({
      sendToTab: async (tab, message) => {
        if (message.type === 'builder-row') return { type: 'builder-row-result', ok: true, rows: ROWS, position: 1, fields: [message.id === 'e2' ? 'css=.kind' : 'css=.price'], presentIn: 20 }
        return sendToTab(tab, message)
      },
      runStep: async (tab, request) => {
        if (request.inRow === undefined) return h.deps.runStep(tab, request)
        runs.push({ kind: request.kind, locators: request.locators, position: request.inRow.position, name: request.extractName })
        if (opts.failAt === request.inRow.position && request.extractName === 'price') return { ok: false, error: 'not-found', url: 'https://portal.example/reports', checks: [] }
        const value = (opts.value ?? ((n: number) => `v${n}`))(request.inRow.position, request.extractName ?? '')
        return { ok: true, matchCount: 1, url: 'https://portal.example/reports', checks: [], extracted: request.extractName !== undefined && value !== null ? [{ name: request.extractName, value }] : [] }
      },
    })
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    const read = async (entry: typeof PRICE, action: Described): Promise<void> => {
      await h.service.pickStart()
      const state = (await loadBuilderSession()) as BuilderSessionState
      await h.service.handlePickedReport(entry, state.sessionId, { locator: 'css=.price', count: 20, names: [] })
      await waitForState((s) => s?.picked?.id === entry.id, 'the pick')
      expect((await doStep(h, action)).ok).toBe(true)
      await waitForState((s) => s?.status === 'confirm', 'confirm')
      await h.service.confirmStep()
      await waitForState((s) => s?.status === 'pick', 'the wait')
    }
    await read(PRICE, { action: 'read-rows', name: 'price' })
    if (opts.condition === true) {
      const state = (await loadBuilderSession()) as BuilderSessionState
      state.userWords = [...(state.userWords ?? []), 'osaline']
      await saveBuilderSession(state)
      await read(KIND, { action: 'condition', text: 'osaline' })
    }
    return { h, runs }
  }

  test('without a condition it tries the second to the fourth item, reads their values and adds nothing', async () => {
    const { h, runs } = await repeatOpen()
    const requests = h.sentTurnLists.length
    const logBefore = ((await loadBuilderSession()) as BuilderSessionState).log.length
    runs.length = 0
    expect((await h.service.tryRepeat()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.trial?.items.map((item) => item.item)).toEqual([2, 3, 4])
    expect(state.trial?.items[0]).toMatchObject({ name: 'Row 2', values: [{ name: 'price', value: 'v2' }], matched: null })
    expect(state.trial?.ended).toBe('limit')
    expect(runs.map((run) => run.position)).toEqual([2, 3, 4])
    expect(runs.every((run) => run.kind === 'extract')).toBe(true)
    expect(state.log).toHaveLength(logBefore)
    expect(h.sentTurnLists).toHaveLength(requests)
    expect(state.status).toBe('pick')
    await settled()
  })

  test('with a condition it goes on until both results were seen: five items that do not match, then one that does', async () => {
    const { h } = await repeatOpen({ condition: true, value: (n, name) => (name.startsWith('cond') ? (n === 6 ? 'Osaline tööaeg' : 'täistööaeg') : `p${n}`) })
    const state = (await loadBuilderSession()) as BuilderSessionState
    state.shownMatched = false
    await saveBuilderSession(state)
    await h.service.tryRepeat()
    const trial = ((await loadBuilderSession()) as BuilderSessionState).trial
    expect(trial?.items.map((item) => item.matched)).toEqual([false, false, false, false, true])
    expect(trial?.items.map((item) => item.item)).toEqual([2, 3, 4, 5, 6])
    expect(trial?.ended).toBe('both-seen')
    await settled()
  })

  test('no match among ten: it stops at ten and says so, with the values that were read', async () => {
    const { h } = await repeatOpen({ condition: true, value: (_n, name) => (name.startsWith('cond') ? 'täistööaeg' : 'p') })
    const state = (await loadBuilderSession()) as BuilderSessionState
    state.shownMatched = false
    await saveBuilderSession(state)
    await h.service.tryRepeat()
    const trial = ((await loadBuilderSession()) as BuilderSessionState).trial
    expect(trial?.items).toHaveLength(10)
    expect(trial?.items.every((item) => item.matched === false)).toBe(true)
    expect(trial?.items[0]?.values.length).toBeGreaterThan(0)
    expect(trial?.ended).toBe('limit')
    await settled()
  })

  test('a step that fails on one item names that item and the step; the repeat stays open', async () => {
    const { h } = await repeatOpen({ failAt: 3 })
    await h.service.tryRepeat()
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.trial?.items[1]).toMatchObject({ item: 3, failed: { step: expect.stringContaining('Read') } })
    expect(state.trial?.items[0]?.failed).toBeUndefined()
    expect((await h.service.state())?.openRepeat).toEqual({ count: 20 })
    await settled()
  })

  test('"That\'s everything" names an open repeat and an untried one; after trying and ending it, nothing is loose', async () => {
    const { h } = await repeatOpen()
    await h.service.finish()
    const loose = ((await loadBuilderSession()) as BuilderSessionState).looseEnds ?? []
    expect(loose).toEqual([
      { text: 'The repeat for every item is not ended yet.', repeatId: 's1', action: 'end' },
      { text: 'The repeat for every item was not tried on another item.', repeatId: 's1', action: 'try' },
    ])
    await h.service.tryRepeat()
    await h.service.endRepeat()
    await h.service.finish()
    const after = (await loadBuilderSession()) as BuilderSessionState
    expect(after.looseEnds ?? null).toBeNull()
    expect(after.status).toBe('standing-questions')
    await settled()
  })

  test('"Save a row for each item" makes the row card from the address and the values read, without a request', async () => {
    const { h } = await repeatOpen()
    const requests = h.sentTurnLists.length
    expect((await h.service.addRow('ads', true)).ok).toBe(true)
    const card = await waitForState((s) => s?.status === 'confirm', 'confirm')
    expect(card.pendingProposal?.row).toEqual({ columns: [{ name: 'URL', from: 'page_url' }, { name: 'price', from: 'price' }], file: 'ads.csv' })
    expect(h.sentTurnLists).toHaveLength(requests)
    await h.service.confirmStep()
    const after = await waitForState((s) => s?.status === 'pick', 'the wait')
    expect(after.log.at(-1)).toMatchObject({ type: 'collect', saveAs: 'ads.csv', values: { URL: '{{page_url}}', price: '{{price}}' } })
    expect(h.sentTurnLists).toHaveLength(requests)
    // A second row is refused: one file is enough.
    expect((await h.service.addRow('more', true)).ok).toBe(false)
    await settled()
  })

  test('what was read stays on the device: no turn holds a value, and the trial goes with the session', async () => {
    const { h } = await repeatOpen({ value: (n) => `secret-${n}` })
    await h.service.tryRepeat()
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(JSON.stringify(state.turns)).not.toContain('secret-')
    expect(JSON.stringify(state.heldTurn ?? '')).not.toContain('secret-')
    // The next request carries the numbers of the trial, and no value.
    expect(state.heldTurn).toContain('tried the repeat\'s steps on 3 other items')
    h.answers = [QUESTIONS_ANSWER]
    await describeStep(h, 'and then look at the page')
    await waitForState((s) => s?.status === 'questions' && s.turns.length > 1, 'the turn')
    const request = JSON.stringify(h.sentTurnLists.at(-1))
    expect(request).toContain('tried the repeat')
    expect(request).not.toContain('secret-')
    await h.service.cancel()
    expect(await loadBuilderSession()).toBeNull()
  })
})

describe('removing any step, and loose ends (add-point-first-building 7.3, 7.4)', () => {
  const READ_A = { id: 'e1', role: 'link', name: 'Reports', nearby: '' }

  /** Confirms `count` steps: reads of a link's text, then asks nothing of the AI. */
  async function withReads(names: string[]): Promise<Harness> {
    const h = harness()
    h.answers = [QUESTIONS_ANSWER]
    await startSession(h)
    await waitForState((s) => s?.status === 'questions', 'questions')
    for (const name of names) {
      await h.service.pickStart()
      const state = (await loadBuilderSession()) as BuilderSessionState
      await h.service.handlePickedReport(READ_A, state.sessionId)
      await waitForState((s) => s?.picked?.id === 'e1', 'the pick')
      expect((await doStep(h, { action: 'read', name })).ok).toBe(true)
      await waitForState((s) => s?.status === 'confirm', 'confirm')
      await h.service.confirmStep()
      await waitForState((s) => s?.status === 'pick', 'the wait')
    }
    return h
  }

  test('a step that only reads can go alone; the others keep their order and get new numbers', async () => {
    const h = await withReads(['a', 'b', 'c'])
    const before = ((await loadBuilderSession()) as BuilderSessionState).log
    expect((await h.service.removeStep(before[1]?.id ?? '', 'ask')).ok).toBe(true)
    const log = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(log.map((step) => (step.type === 'extract' ? step.set : ''))).toEqual(['a', 'c'])
    expect(log.map((step) => step.id)).toEqual(['s1', 's2'])
    await settled()
  })

  test('a step that opens a page takes the later steps; they are named first and removed only after "yes"', async () => {
    const h = await withReads([])
    await h.service.pickStart()
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(READ_A, state.sessionId)
    await waitForState((s) => s?.picked?.id === 'e1', 'the pick')
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await h.service.pickStart()
    await h.service.handlePickedReport(READ_A, state.sessionId)
    await waitForState((s) => s?.picked?.id === 'e1', 'the pick')
    await doStep(h, { action: 'read', name: 'later' })
    await waitForState((s) => s?.status === 'confirm', 'confirm')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    const log = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(log).toHaveLength(2)
    // Opening moved the page (the later step was made on the page it opened).
    log[1] = { ...log[1], capture: { ...(log[1] as { capture: Record<string, unknown> }).capture, url: 'https://portal.example/page-2' } } as (typeof log)[number]
    const saved = (await loadBuilderSession()) as BuilderSessionState
    saved.log = log
    await saveBuilderSession(saved)

    await h.service.removeStep(log[0]?.id ?? '', 'ask')
    const asked = (await loadBuilderSession()) as BuilderSessionState
    expect(asked.removeQuestion?.steps).toHaveLength(1)
    expect(asked.log).toHaveLength(2)
    await h.service.removeStep(log[0]?.id ?? '', 'no')
    expect(((await loadBuilderSession()) as BuilderSessionState).log).toHaveLength(2)
    await h.service.removeStep(log[0]?.id ?? '', 'yes')
    expect(((await loadBuilderSession()) as BuilderSessionState).log).toHaveLength(0)
    await settled()
  })

  test('a value that a later step saves is not removed alone, and the step that saves it is named', async () => {
    const h = await withReads(['palk'])
    const state = (await loadBuilderSession()) as BuilderSessionState
    state.log = [
      ...state.log,
      { id: 's2', type: 'collect', values: { Palk: '{{palk}}' }, mode: 'append', saveAs: 'rows.csv', capture: { url: state.startUrl, mainFrame: true, locators: [{ locator: 'css=body', matches: 1 }], dataSent: false } },
    ]
    await saveBuilderSession(state)
    await h.service.removeStep('s1', 'ask')
    const after = (await loadBuilderSession()) as BuilderSessionState
    expect(after.log).toHaveLength(2)
    expect(after.notice).toContain('Save a row')
    await settled()
  })

  test('"That\'s everything" names a value that nothing uses; "Continue anyway" goes on, and no request is sent', async () => {
    const h = await withReads(['palk'])
    const requests = h.sentTurnLists.length
    expect((await h.service.finish()).ok).toBe(true)
    const named = (await loadBuilderSession()) as BuilderSessionState
    expect(named.looseEnds?.[0]?.text).toContain('is read but not saved or used')
    expect(named.status).toBe('pick')
    expect((await h.service.finish(true)).ok).toBe(true)
    expect(((await loadBuilderSession()) as BuilderSessionState).status).toBe('standing-questions')
    expect(h.sentTurnLists).toHaveLength(requests)
    await settled()
  })

  test('nothing loose, no question', async () => {
    const h = await withReads([])
    const state = (await loadBuilderSession()) as BuilderSessionState
    state.log = [
      { id: 's1', type: 'download', target: { locators: ['css=a'] }, capture: { url: state.startUrl, mainFrame: true, locators: [{ locator: 'css=a', matches: 1 }], dataSent: false } } as never,
    ]
    state.goalExpect = { kind: 'download' }
    state.status = 'next-step'
    await saveBuilderSession(state)
    await h.service.finish()
    const after = (await loadBuilderSession()) as BuilderSessionState
    expect(after.looseEnds ?? null).toBeNull()
    expect(after.status).toBe('standing-questions')
    await settled()
  })
})

describe('conditions with several comparisons and two paths (add-condition-paths-tabs-and-google-files 3.2, 3.3, 3.4)', () => {
  type Entry = { id: string; role: string; name: string; nearby: string }
  const PRICE: Entry = { id: 'e2', role: 'generic', name: '1 299,00 €', nearby: '' }
  const TOWN: Entry = { id: 'e7', role: 'generic', name: 'Tartu', nearby: '' }
  const NOTE: Entry = { id: 'e8', role: 'generic', name: 'note', nearby: '' }

  /** The page reads the given values one after another (the last one stays). */
  function readsHarness(values: string[]) {
    const h = harness()
    const { runStep } = h.deps
    let at = 0
    h.service = h.rebuild({
      runStep: async (tab, request) => ({
        ...(await runStep(tab, request)),
        ...(request.kind === 'extract' ? { extracted: [{ name: request.extractName ?? 'x', value: values[Math.min(at++, values.length - 1)] as string }] } : {}),
      }),
    })
    return h
  }

  async function pointAt(h: Harness, entry: Entry, first = false): Promise<void> {
    if (first) {
      h.answers = [QUESTIONS_ANSWER]
      await startSession(h)
      await waitForState((s) => s?.status === 'questions', 'questions')
    }
    await h.service.pickStart()
    await waitForState((s) => s?.status === 'pick', 'pick')
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(entry, state.sessionId)
    await waitForState((s) => s?.picked?.id === entry.id, 'the pick')
  }

  /** The first comparison, confirmed. */
  async function confirmedPrice(h: Harness, decimal: '.' | ',' | null = ','): Promise<void> {
    await pointAt(h, PRICE, true)
    expect((await doStep(h, { action: 'condition', is: 'less', text: '1500', as: 'number', ...(decimal !== null ? { decimal } : {}) })).ok).toBe(true)
    await waitForState((s) => s?.status === 'confirm', 'the card')
  }

  test('a number is compared by value: 1 299,00 € is less than 1500', async () => {
    const h = readsHarness(['1 299,00 €'])
    const requests = () => h.sentTurnLists.length
    await confirmedPrice(h)
    const before = requests()
    const status = await h.service.state()
    expect(status?.stepResult?.conditionMatched).toBe(true)
    expect(status?.stepResult?.comparisons).toHaveLength(1)
    expect(status?.stepResult?.comparisons?.[0]).toMatchObject({ met: true })
    expect(status?.stepResult?.needsDecimal).toBeUndefined()
    expect(requests()).toBe(before)
    // The value read is not in anything the AI is sent.
    expect(JSON.stringify(h.sentTurnLists)).not.toContain('1 299')
  })

  test('an unclear decimal sign is asked before the condition can be confirmed', async () => {
    const h = readsHarness(['1.299'])
    await confirmedPrice(h, null)
    expect((await h.service.state())?.stepResult?.needsDecimal).toBe(true)
    const refused = await h.service.confirmStep()
    expect(refused.ok).toBe(false)
    expect((await h.service.editCondition({ decimal: ',' })).ok).toBe(true)
    const after = await h.service.state()
    expect(after?.stepResult?.needsDecimal).toBeUndefined()
    expect(after?.stepResult?.conditionMatched).toBe(true)
    expect((await h.service.confirmStep()).ok).toBe(true)
  })

  test('a number comparison with a word is refused', async () => {
    const h = readsHarness(['1299'])
    await pointAt(h, PRICE, true)
    await doStep(h, { action: 'condition', is: 'less', text: 'cheap', as: 'number' })
    const state = await waitForState((s) => s?.status === 'questions', 'the refusal and the next answer')
    expect(state.turns.some((turn) => turn.content.includes('is not in anything the user wrote'))).toBe(true)
    expect(h.runCalls.filter((call) => call.kind === 'extract')).toEqual([])
  })

  test('a further comparison without an open condition, or after a step, is sent back', async () => {
    const h = readsHarness(['1 299,00 €', 'x'])
    await pointAt(h, TOWN, true)
    await doStep(h, { action: 'condition', is: 'equals', text: 'Tartu', more: true })
    const first = await waitForState((s) => s?.status === 'questions', 'the refusal')
    expect(first.turns.some((turn) => turn.content.includes('no condition is open'))).toBe(true)
    expect(h.sentTurnLists.at(-2)?.at(-1)?.content).not.toContain('A condition is OPEN')
    await h.service.pickStart()
    await pointAt(h, PRICE)
    await doStep(h, { action: 'condition', is: 'less', text: '1500', as: 'number', decimal: ',' })
    expect((await h.service.confirmStep()).ok).toBe(true)
    await pointAt(h, NOTE)
    await doStep(h, { action: 'read', name: 'note' })
    expect((await h.service.confirmStep()).ok).toBe(true)
    await pointAt(h, TOWN)
    h.answers = []
    await doStep(h, { action: 'condition', is: 'equals', text: 'Tartu', more: true })
    const after = await waitForState((s) => s?.status === 'questions', 'the second refusal')
    expect(after.log).toHaveLength(2)
    expect(after.turns.at(-2)?.content).toContain('a step follows it already')
  })

  test('ten comparisons are the most', async () => {
    const h = readsHarness(['1 299,00 €', 'Tartu'])
    await confirmedPrice(h)
    await h.service.confirmStep()
    const state = (await loadBuilderSession()) as BuilderSessionState
    const condition = state.log[0]?.capture.condition as { comparisons: unknown[] }
    condition.comparisons = Array.from({ length: 10 }, () => condition.comparisons[0])
    await saveBuilderSession(state)
    await pointAt(h, TOWN)
    h.answers = []
    await doStep(h, { action: 'condition', is: 'equals', text: 'Tartu', more: true })
    const after = await waitForState((s) => s?.status === 'questions', 'the refusal')
    expect(after.turns.at(-2)?.content).toContain('at most 10 comparisons')
  })

  test('a further comparison joins the condition: all of these, with a result for each', async () => {
    const h = readsHarness(['1 299,00 €', 'Tallinn'])
    await confirmedPrice(h)
    expect((await h.service.confirmStep()).ok).toBe(true)
    await waitForState((s) => s?.status === 'pick' && s.log.length === 1, 'the wait')
    expect((await h.service.state())?.openCondition).toMatchObject({ id: 's1', join: 'all', otherwise: 'skip', canChange: true, canAddMore: true })
    await pointAt(h, TOWN)
    const more = await doStep(h, { action: 'condition', is: 'equals', text: 'Tartu', more: true })
    expect(more).toMatchObject({ ok: true })
    expect(h.sentTurnLists.at(-1)?.at(-1)?.content).toContain('A condition is OPEN')
    await waitForState((s) => s?.status === 'confirm', 'the second card')
    const card = await h.service.state()
    expect(card?.stepResult?.comparisons?.map((entry) => entry.met)).toEqual([true, false])
    expect(card?.stepResult?.conditionMatched).toBe(false)
    expect(card?.proposal?.condition).toMatchObject({ further: true, join: 'all' })
    expect((await h.service.confirmStep()).ok).toBe(true)
    const after = await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the wait')
    expect(after.log[1]?.capture.conditionOf).toBe('s1')
    expect(after.log[0]?.capture.condition).toMatchObject({ comparisons: [{ read: 's1' }, { read: 's2', is: 'equals', value: 'Tartu' }] })
    // "any of these" turns the verdict around.
    expect((await h.service.setConditionChoice({ join: 'any' })).ok).toBe(true)
    expect((await loadBuilderSession())?.log[0]?.capture.condition).toMatchObject({ join: 'any' })
  })

  test('two paths: steps are made in each, "If yes" needs one, and finishing waits for both to end', async () => {
    const h = readsHarness(['1 299,00 €', 'x', 'y'])
    await confirmedPrice(h)
    expect((await h.service.confirmStep()).ok).toBe(true)
    await waitForState((s) => s?.status === 'pick', 'the wait')
    expect((await h.service.setConditionChoice({ otherwise: 'path' })).ok).toBe(true)
    expect((await h.service.state())?.openPath).toMatchObject({ side: 'then', name: 'If yes', steps: 0 })

    // "If yes" may not be ended empty.
    await h.service.endPath()
    expect((await loadBuilderSession())?.openPath).toMatchObject({ side: 'then' })
    expect((await h.service.state())?.notice).toContain('at least one step')

    await pointAt(h, NOTE)
    await doStep(h, { action: 'read', name: 'yes_value' })
    await waitForState((s) => s?.status === 'confirm', 'the step in the first path')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the wait')
    expect((await loadBuilderSession())?.log[1]?.capture.path).toEqual({ condition: 's1', side: 'then' })

    // The condition's choices can no longer change once a step follows it.
    expect((await h.service.setConditionChoice({ otherwise: 'skip' })).ok).toBe(false)

    expect((await h.service.endPath()).ok).toBe(true)
    expect((await loadBuilderSession())?.openPath).toEqual({ condition: 's1', side: 'else' })
    // Finishing names the open path.
    await h.service.finish()
    expect((await h.service.state())?.notice).toContain('Otherwise')
    expect((await h.service.state())?.notice).toContain('still open')

    await pointAt(h, NOTE)
    await doStep(h, { action: 'read', name: 'no_value' })
    await waitForState((s) => s?.status === 'confirm', 'the step in the second path')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick' && s.log.at(-1)?.type === 'extract' && s.log.at(-1)?.capture.path?.side === 'else', 'the wait')
    // A path that stayed on the page needs no way back.
    const steps = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(steps.map((step) => [step.type, step.capture.path?.side ?? null])).toEqual([['extract', null], ['extract', 'then'], ['navigate', 'then'], ['extract', 'else']])
    expect((await h.service.endPath()).ok).toBe(true)
    expect((await loadBuilderSession())?.openPath).toBeNull()
    const list = (await h.service.state())?.stepList ?? []
    expect(list.filter((entry) => 'conditionId' in entry).map((entry) => (entry as { name: string }).name)).toEqual(['If yes', 'Otherwise'])
  })

  test('a path that opened another page ends with the way back to the page of the condition', async () => {
    const h = readsHarness(['1 299,00 €'])
    await confirmedPrice(h)
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await h.service.setConditionChoice({ otherwise: 'path' })
    await pointAt(h, { id: 'e1', role: 'link', name: 'Reports', nearby: '' })
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'the opened page')
    // The click led to another page.
    h.page.url = 'https://portal.example/reports'
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the wait')
    expect((await h.service.endPath()).ok).toBe(true)
    const steps = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(steps.map((step) => [step.type, step.capture.path?.side ?? null])).toEqual([['extract', null], ['click', 'then'], ['navigate', 'then']])
    expect(steps[2]?.type === 'navigate' ? steps[2].url : '').toBe(steps[0]?.capture.url)
    expect((await loadBuilderSession())?.openPath).toEqual({ condition: 's1', side: 'else' })
  })

  test('a path that went to another tab ends in the tab of the condition, and the way back is part of the path', async () => {
    const h = readsHarness(['1 299,00 €'])
    await confirmedPrice(h)
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await h.service.setConditionChoice({ otherwise: 'path' })
    expect((await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })).ok).toBe(true)
    await pointAt(h, { id: 'e8', role: 'generic', name: 'Title', nearby: '' })
    await doStep(h, { action: 'read', name: 'title' })
    await waitForState((s) => s?.status === 'confirm', 'the read')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick' && s.log.length === 3, 'the wait')
    // The fake has one page for every tab: main shows the page of the condition again.
    const conditionUrl = ((await loadBuilderSession()) as BuilderSessionState).log[0]?.capture.url as string
    h.deps.tabs.get = async (tabId) => ({ id: tabId, url: conditionUrl, windowId: 3 })
    h.page.url = conditionUrl
    expect((await h.service.endPath()).ok).toBe(true)
    const steps = ((await loadBuilderSession()) as BuilderSessionState).log
    expect(steps.map((step) => [step.type, step.capture.path?.side ?? null, step.type === 'tab' ? step.name : null])).toEqual([
      ['extract', null, null],
      ['tab', 'then', 'Prices'],
      ['extract', 'then', null],
      ['tab', 'then', 'main'],
    ])
    expect((await h.service.state())?.tabs?.active).toBe('main')
  })

  test('no condition can start while a path is open', async () => {
    const h = readsHarness(['1 299,00 €'])
    await confirmedPrice(h)
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await h.service.setConditionChoice({ otherwise: 'path' })
    await pointAt(h, TOWN)
    h.answers = []
    await doStep(h, { action: 'condition', is: 'equals', text: 'Tartu' })
    const state = await waitForState((s) => s?.status === 'questions', 'the refusal')
    expect(state.turns.some((turn) => turn.content.includes('a path is open'))).toBe(true)
    expect(state.log).toHaveLength(1)
  })

  test('removing a condition names the steps that go with it and removes them after a yes; ids and paths follow', async () => {
    const h = readsHarness(['1 299,00 €', 'x'])
    await confirmedPrice(h)
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await h.service.setConditionChoice({ otherwise: 'path' })
    await pointAt(h, NOTE)
    await doStep(h, { action: 'read', name: 'yes_value' })
    await waitForState((s) => s?.status === 'confirm', 'the step in the path')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick' && s.log.length >= 2, 'the wait')
    await h.service.removeStep('s1', 'ask')
    const asked = await h.service.state()
    expect(asked?.removeQuestion).toMatchObject({ stepId: 's1', condition: true })
    expect(asked?.removeQuestion?.steps.length).toBeGreaterThanOrEqual(1)
    expect((await loadBuilderSession())?.log.length).toBeGreaterThanOrEqual(2)
    await h.service.removeStep('s1', 'yes')
    const after = (await loadBuilderSession()) as BuilderSessionState
    expect(after.log).toEqual([])
    expect(after.openPath).toBeNull()
  })

  test('removing a further comparison takes it out of the condition and the ids stay in step', async () => {
    const h = readsHarness(['1 299,00 €', 'Tartu'])
    await confirmedPrice(h)
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick', 'the wait')
    await pointAt(h, TOWN)
    await doStep(h, { action: 'condition', is: 'equals', text: 'Tartu', more: true })
    await waitForState((s) => s?.status === 'confirm', 'the second card')
    await h.service.confirmStep()
    await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the wait')
    await h.service.removeStep('s2', 'ask')
    const after = (await loadBuilderSession()) as BuilderSessionState
    expect(after.log).toHaveLength(1)
    expect(after.log[0]?.capture.condition).toMatchObject({ comparisons: [{ read: 's1' }] })
    expect((after.log[0]?.capture.condition as { comparisons: unknown[] }).comparisons).toHaveLength(1)
  })

  const aiCondition = (condition: Record<string, unknown>) => ['```json', JSON.stringify({ say: 'Checking', condition }), '```'].join('\n')

  async function askAi(h: Harness, wanted: string, answer: string): Promise<void> {
    h.answers = [answer, QUESTIONS_ANSWER]
    await h.service.start({ ...startInput(), goal: 'keep the ads cheaper than 1500' })
    await pointAt(h, PRICE)
    await describeStep(h, wanted, 'e2')
  }

  test('the AI may propose one number comparison with the user\'s own limit', async () => {
    const h = readsHarness(['1 299,00 €'])
    await askAi(h, 'only ads cheaper than 1 500', aiCondition({ target: 'e2', is: 'less', text: '1500', as: 'number', decimal: ',' }))
    const card = await waitForState((s) => s?.status === 'confirm', 'the condition card')
    expect(card.pendingProposal?.condition).toMatchObject({ comparisons: [{ is: 'less', value: '1500', as: 'number', decimal: ',' }] })
    expect((await h.service.state())?.stepResult?.conditionMatched).toBe(true)
  })

  test('an invented limit is refused and nothing runs', async () => {
    const h = readsHarness(['1 299,00 €'])
    await askAi(h, 'only cheap ones', aiCondition({ target: 'e2', is: 'less', text: '1000', as: 'number' }))
    const state = await waitForState((s) => s?.status === 'questions', 'the refusal')
    expect(JSON.stringify(state.turns)).toContain('is not in anything the user wrote')
    expect(state.log).toEqual([])
    expect(h.runCalls.filter((call) => call.kind === 'extract')).toEqual([])
  })

  test('an answer that adds a path or a second comparison is refused without a change', async () => {
    const h = readsHarness(['1 299,00 €'])
    await askAi(h, 'only ads cheaper than 1500', aiCondition({ target: 'e2', is: 'less', text: '1500', as: 'number', otherwise: 'path' }))
    const state = await waitForState((s) => s?.status === 'questions', 'the refusal')
    expect(JSON.stringify(state.turns)).toContain('is not allowed')
    expect(state.log).toEqual([])
  })

  describe('"Find one that goes this way" (task 3.5)', () => {
    const LIST = { locator: 'css=ul > li > a', count: 5, names: ['Ad 1', 'Ad 2', 'Ad 3', 'Ad 4', 'Ad 5'] }

    /** The list's ads show `kinds[n - 1]` under their type; an ad is open after a click on it. */
    function adsHarness(kinds: string[]) {
      const h = harness()
      const { sendToTab, runStep } = h.deps
      let open = 1
      h.service = h.rebuild({
        sendToTab: async (tab, message) => {
          const reply = await sendToTab(tab, message)
          if (message.type === 'builder-highlight-proposal') return { ...(reply as object), similar: LIST }
          return reply
        },
        runStep: async (tab, request) => {
          const nth = /^nth=(\d+)\|/.exec(request.locators[0] ?? '')
          if (request.kind === 'click' && nth !== null) open = Number(nth[1])
          return {
            ...(await runStep(tab, request)),
            ...(request.kind === 'click' ? { openedTab: { tabId: 99, url: `https://portal.example/ad/${open}` } } : {}),
            ...(request.kind === 'extract' ? { extracted: [{ name: request.extractName ?? 'x', value: kinds[open - 1] ?? '' }] } : {}),
          }
        },
      })
      return h
    }

    /** The repeat is open, "type contains osaline" is confirmed and "Otherwise" is the path being built. */
    async function otherwiseIsNext(h: Harness): Promise<void> {
      await h.service.start({ ...startInput(), goal: 'keep the ads whose type contains osaline' })
      await point(h)
      await doStep(h, { action: 'open' })
      await waitForState((s) => s?.status === 'confirm', 'the ad')
      await h.service.confirmStep(false, true)
      await waitForState((s) => s?.status === 'pick' && s.log.length === 1, 'the wait')
      await pointAt(h, { id: 'e4', role: 'generic', name: 'Osaline', nearby: '' })
      expect((await doStep(h, { action: 'condition', is: 'contains', text: 'osaline' })).ok).toBe(true)
      await waitForState((s) => s?.status === 'confirm', 'the condition card')
      await h.service.confirmStep()
      await waitForState((s) => s?.status === 'pick' && s.log.length === 2, 'the wait')
      await h.service.setConditionChoice({ otherwise: 'path' })
      await pointAt(h, { id: 'e8', role: 'generic', name: 'Title', nearby: '' })
      await doStep(h, { action: 'read', name: 'title' })
      await waitForState((s) => s?.status === 'confirm', 'the first path step')
      await h.service.confirmStep()
      await waitForState((s) => s?.status === 'pick' && s.log.at(-1)?.capture.path?.side === 'then', 'the wait')
      await h.service.endPath()
      await waitForState((s) => s?.status === 'pick' && s.openPath?.side === 'else', 'the other path')
    }

    test('the panel says that the shown item does not lead to "Otherwise" and offers to look', async () => {
      const h = adsHarness(['Osaline', 'Osaline', 'Osaline', 'Täistööaeg', 'Osaline'])
      await otherwiseIsNext(h)
      const status = await h.service.state()
      expect(status?.openPath).toMatchObject({ side: 'else', fits: false, canFind: true })
    })

    test('a hit on the fourth item: it is opened and kept open, and nothing is downloaded or saved', async () => {
      const h = adsHarness(['Osaline', 'Osaline', 'Osaline', 'Täistööaeg', 'Osaline'])
      await otherwiseIsNext(h)
      const outcome = await h.service.findPathItem()
      expect(outcome.ok).toBe(true)
      const state = (await loadBuilderSession()) as BuilderSessionState
      expect(state.notice).toContain('Item 4')
      expect(state.shownMatched).toBe(false)
      const clicks = h.runCalls.filter((call) => call.kind === 'click').map((call) => call.locators[0])
      expect(clicks.at(-1)).toBe('nth=4|css=ul > li > a')
      expect(h.runCalls.map((call) => call.kind)).not.toContain('download')
      expect(state.log.map((step) => step.type)).not.toContain('collect')
      expect(state.log.map((step) => step.type)).not.toContain('download')
    })

    test('no item leads there: it says so, goes back to the shown item, and names the path as not tested', async () => {
      const h = adsHarness(['Osaline', 'Osaline', 'Osaline', 'Osaline', 'Osaline'])
      await otherwiseIsNext(h)
      await h.service.findPathItem()
      const state = (await loadBuilderSession()) as BuilderSessionState
      expect(state.notice).toContain('None of the')
      expect(state.untestedPaths).toEqual([{ condition: 's2', side: 'else' }])
      expect(state.openPath).toMatchObject({ side: 'else' })
    })

    test('when the shown item already fits, there is nothing to look for', async () => {
      const h = adsHarness(['Täistööaeg', 'Osaline'])
      await otherwiseIsNext(h)
      const outcome = await h.service.findPathItem()
      expect(outcome.ok).toBe(false)
    })
  })
})

describe('tabs (add-condition-paths-tabs-and-google-files 5.1, 5.2)', () => {
  async function started(overrides: Partial<BuilderSessionDeps> = {}) {
    const h = harness(overrides)
    await h.service.start({ ...startInput(), goal: 'compare the prices' })
    await waitForState((s) => s?.status === 'pick', 'pointing')
    return h
  }
  const tabSteps = async () => ((await loadBuilderSession()) as BuilderSessionState).log.filter((step) => step.type === 'tab')

  test('"Open another tab…" from an address: the tab opens, a step is added, pointing goes on there, and no AI request is made', async () => {
    const created: unknown[] = []
    const h = await started({ tabs: { query: async () => [{ id: 7, url: START_URL, windowId: 3 }], get: async (tabId) => ({ id: tabId, url: START_URL, windowId: 3 }), update: async () => ({}), create: async (properties) => { created.push(properties); return { id: 55 } } } })
    const turns = h.sentTurnLists.length
    const result = await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    expect(result.ok).toBe(true)
    expect(created).toEqual([{ url: 'https://shop.example/prices', active: true }])
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.tabId).toBe(55)
    expect(state.status).toBe('pick')
    expect(await tabSteps()).toMatchObject([{ name: 'Prices', url: 'https://shop.example/prices' }])
    expect((await h.service.state())?.tabs).toEqual({ names: ['main', 'Prices'], active: 'Prices' })
    expect(h.sentTurnLists.length).toBe(turns)
  })

  test('a site the user did not allow is refused, and nothing opens', async () => {
    const created: unknown[] = []
    let allowed = true
    const h = await started({ permissions: { contains: async () => allowed }, tabs: { query: async () => [{ id: 7, url: START_URL, windowId: 3 }], get: async (tabId) => ({ id: tabId, url: START_URL }), update: async () => ({}), create: async (p) => { created.push(p); return { id: 55 } } } })
    allowed = false
    const result = await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    expect(result.ok).toBe(false)
    expect((result as { error?: string }).error).toContain('shop.example')
    expect(created).toEqual([])
    expect(await tabSteps()).toEqual([])
  })

  test('names: a taken name, "main", a bad name and the sixth tab are refused', async () => {
    const h = await started()
    expect((await h.service.openTab({ name: 'main', url: 'https://shop.example/a' })).ok).toBe(false)
    expect((await h.service.openTab({ name: '!', url: 'https://shop.example/a' })).ok).toBe(false)
    for (const name of ['A', 'B', 'C', 'D']) expect((await h.service.openTab({ name, url: `https://shop.example/${name}` })).ok).toBe(true)
    expect(((await h.service.openTab({ name: 'a', url: 'https://shop.example/x' })) as { error?: string }).error).toContain('open already')
    expect(((await h.service.openTab({ name: 'E', url: 'https://shop.example/e' })) as { error?: string }).error).toContain('5 tabs')
  })

  test('"Go to main" switches back, adds a step, and the next step is made in the tab it was left in', async () => {
    const updates: number[] = []
    const h = await started({ tabs: { query: async () => [{ id: 7, url: START_URL, windowId: 3 }], get: async (tabId) => ({ id: tabId, url: START_URL, windowId: 3 }), update: async (tabId) => { updates.push(tabId); return {} }, create: async () => ({ id: 55 }) } })
    await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    expect((await h.service.goToTab('main')).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.tabId).toBe(7)
    expect(updates.at(-1)).toBe(7)
    expect((await tabSteps()).map((step) => (step.type === 'tab' ? [step.name, step.url ?? null] : null))).toEqual([['Prices', 'https://shop.example/prices'], ['main', null]])
    expect((await h.service.state())?.tabs?.active).toBe('main')
    expect((await h.service.goToTab('main')).ok).toBe(false)
    expect((await h.service.goToTab('Nope')).ok).toBe(false)
  })

  test('from the tab in front: its site must be allowed and it must be another tab', async () => {
    let front = 7
    const h = await started({ tabs: { query: async () => [{ id: front, url: front === 7 ? START_URL : 'https://shop.example/p', windowId: 3 }], get: async (tabId) => ({ id: tabId, url: tabId === 61 ? 'https://shop.example/p' : START_URL, windowId: 3 }), update: async () => ({}), create: async () => ({ id: 55 }) } })
    front = 61
    expect((await h.service.openTab({ name: 'Prices', site: 'other.example' })).ok).toBe(false)
    expect((await h.service.openTab({ name: 'Prices', site: 'shop.example' })).ok).toBe(true)
    expect(((await loadBuilderSession()) as BuilderSessionState).tabId).toBe(61)
    expect(await tabSteps()).toMatchObject([{ name: 'Prices', url: 'https://shop.example/p' }])
  })

  /** Browser tabs that can be closed, as Chrome answers for them. */
  function closableTabs() {
    const open = new Map<number, string>([[7, START_URL]])
    const created: Array<{ id: number; url: string }> = []
    let next = 55
    const tabs: BuilderSessionDeps['tabs'] = {
      query: async () => [{ id: 7, url: START_URL, windowId: 3 }],
      get: async (tabId) => {
        if (!open.has(tabId)) throw new Error(`No tab with id: ${tabId}.`)
        return { id: tabId, url: open.get(tabId) as string, windowId: 3 }
      },
      update: async (tabId) => {
        if (!open.has(tabId)) throw new Error(`No tab with id: ${tabId}.`)
        return {}
      },
      create: async (properties) => {
        const id = next++
        open.set(id, properties.url as string)
        created.push({ id, url: properties.url as string })
        return { id }
      },
      remove: async (tabId) => void open.delete(tabId),
    }
    return { open, created, tabs }
  }

  test('a tab that was closed is opened again at its last address, and the notice says so', async () => {
    const browserTabs = closableTabs()
    const h = await started({ tabs: browserTabs.tabs })
    await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    browserTabs.open.delete(7)
    await h.service.goToTab('main')
    let state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.notice).toContain('was closed')
    expect(browserTabs.created.at(-1)).toEqual({ id: 56, url: START_URL })
    expect(state.tabId).toBe(56)
    expect(state.status).toBe('pick')
    expect(await tabSteps()).toHaveLength(2)
    browserTabs.open.delete(55)
    await h.service.goToTab('Prices')
    state = (await loadBuilderSession()) as BuilderSessionState
    expect(browserTabs.created.at(-1)).toEqual({ id: 57, url: 'https://shop.example/prices' })
    expect(state.tabId).toBe(57)
    // The tab left behind is still known by its new browser tab.
    await h.service.goToTab('main')
    expect(((await loadBuilderSession()) as BuilderSessionState).tabId).toBe(56)
  })

  test('trying the items when their tab was closed: the list is opened again, and the session ends in the tab it was in', async () => {
    const browserTabs = closableTabs()
    const ran: Array<{ tabId: number; kind: string; url?: string }> = []
    const h = harness({ tabs: browserTabs.tabs })
    const { sendToTab, runStep } = h.deps
    h.service = h.rebuild({
      sendToTab: async (tab, message) => {
        const reply = await sendToTab(tab, message)
        return message.type === 'builder-highlight-proposal' ? { ...(reply as object), similar: { locator: 'css=ul > li > a', count: 3, names: ['Ad 1', 'Ad 2', 'Ad 3'] } } : reply
      },
      runStep: async (tab, request) => {
        ran.push({ tabId: tab.tabId, kind: request.kind, ...(request.url !== undefined ? { url: request.url } : {}) })
        if (!browserTabs.open.has(tab.tabId)) return { ok: false, error: `the page could not be opened: No tab with id: ${tab.tabId}.` }
        return { ...(await runStep(tab, request)), ...(request.kind === 'extract' ? { extracted: [{ name: request.extractName ?? 'x', value: 'Kokk' }] } : {}) }
      },
    })
    await h.service.start({ ...startInput(), goal: 'read the ads' })
    await point(h)
    await doStep(h, { action: 'open' })
    await waitForState((s) => s?.status === 'confirm', 'the ad')
    await h.service.confirmStep(false, true)
    await point(h, 'e4')
    await doStep(h, { action: 'read', name: 'title' })
    await waitForState((s) => s?.status === 'confirm' && s.pendingProposal?.action.kind === 'extract', 'the title')
    await h.service.confirmStep()
    await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    browserTabs.open.delete(7)
    ran.length = 0
    expect((await h.service.tryRepeat()).ok).toBe(true)
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.trial?.items.map((item) => item.failed)).toEqual([undefined, undefined])
    expect(state.trial?.items.map((item) => item.values[0]?.value)).toEqual(['Kokk', 'Kokk'])
    expect(ran.every((call) => call.tabId !== 7)).toBe(true)
    // The user's own second tab is never taken to the list, and the session is back in it.
    expect(ran.some((call) => call.tabId === 55)).toBe(false)
    expect(state.tabId).toBe(55)
    expect(state.namedTabs?.find((tab) => tab.name === 'main')?.tabId).not.toBe(7)
  })

  test('removing the last tab step leaves the tab and closes the one it opened', async () => {
    const removed: number[] = []
    const h = await started({ tabs: { query: async () => [{ id: 7, url: START_URL, windowId: 3 }], get: async (tabId) => ({ id: tabId, url: START_URL }), update: async () => ({}), create: async () => ({ id: 55 }), remove: async (id) => { removed.push(id) } } })
    await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    const id = (await tabSteps())[0]?.id as string
    expect((await h.service.removeStep(id, 'ask')).ok).toBe(true)
    expect(removed).toEqual([55])
    expect(await tabSteps()).toEqual([])
    expect(((await loadBuilderSession()) as BuilderSessionState).tabId).toBe(7)
    expect((await h.service.state())?.tabs).toBeNull()
  })

  test('a tab step with steps after it is not removed alone', async () => {
    const h = await started()
    await h.service.openTab({ name: 'Prices', url: 'https://shop.example/prices' })
    await h.service.goToTab('main')
    const first = (await tabSteps())[0]?.id as string
    await h.service.removeStep(first, 'ask')
    expect(((await loadBuilderSession()) as BuilderSessionState).notice).toContain('Remove them first')
    expect(await tabSteps()).toHaveLength(2)
  })
})

describe('cancelling the open step (add-ai-judged-steps 5.1, 5.2, 5.4)', () => {
  /** The AI answers only when the test lets it: each send waits for its own release. */
  function slowHarness() {
    const h = harness()
    const pending: Array<{ answer: (text: string) => void; fail: (error: Error) => void }> = []
    h.service = h.rebuild({
      createProvider: async () => ({
        send: (turns) => {
          h.sentTurnLists.push(turns.map((turn) => ({ ...turn })))
          return new Promise<string>((resolve, reject) => pending.push({ answer: resolve, fail: reject }))
        },
      }),
    })
    const sends = async (count: number): Promise<void> => {
      const deadline = Date.now() + 2_000
      while (pending.length < count) {
        if (Date.now() > deadline) throw new Error(`only ${pending.length} requests were sent`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    return { h, pending, sends }
  }
  const idle = () => new Promise((resolve) => setTimeout(resolve, 40))
  const stored = async () => (await loadBuilderSession()) as BuilderSessionState

  /** One confirmed step, then the element of the next one is picked. */
  async function withOneStep(h: Harness): Promise<void> {
    await h.service.start(startInput())
    await point(h)
    await doStep(h, { action: 'read', name: 'first' })
    expect((await h.service.confirmStep()).ok).toBe(true)
  }
  async function cancelled(h: Harness): Promise<BuilderSessionState> {
    const requests = h.sentTurnLists.length
    expect((await h.service.cancelStep()).ok).toBe(true)
    await idle()
    const state = await stored()
    expect(state.log.map((step) => step.id)).toEqual(['s1'])
    expect(state).toMatchObject({ status: 'pick', picked: null, instruction: null, pendingProposal: null, ranStep: null, pendingQuestions: null })
    expect(h.sentTurnLists).toHaveLength(requests)
    return state
  }

  test('a late answer changes nothing, and the next description is sent and answered', async () => {
    const { h, pending, sends } = slowHarness()
    await h.service.start(startInput())
    await describeStep(h, 'open the reports')
    await h.service.sendRequest()
    await sends(1)
    expect((await h.service.cancelStep()).ok).toBe(true)
    expect((await stored()).turns).toEqual([])
    // Described again while the old answer is still on its way: no second "Send", and nothing is sent yet.
    await describeStep(h, 'search for it', 'e2')
    expect((await stored()).status).toBe('proposing')
    pending[0]?.answer(proposalAnswer('e1', 'click'))
    await sends(2)
    expect(h.runCalls).toEqual([])
    const sent = h.sentTurnLists[1] ?? []
    expect(sent).toHaveLength(1)
    expect(sent[0]?.content).toContain('search for it')
    expect(sent[0]?.content).not.toContain('open the reports')
    expect(sent[0]?.content).toContain('GUIDED ANSWER FORMAT')
    pending[1]?.answer(proposalAnswer('e2', 'click'))
    const state = await waitForState((s) => s?.status === 'approval', 'the answer to the new description')
    expect(state.turnsUsed).toBe(2) // the cancelled request counts
  })

  test('a late error changes nothing', async () => {
    const { h, pending, sends } = slowHarness()
    await h.service.start(startInput())
    await describeStep(h, 'open the reports')
    await h.service.sendRequest()
    await sends(1)
    await h.service.cancelStep()
    pending[0]?.fail(new Error('too late'))
    await idle()
    expect(await stored()).toMatchObject({ status: 'pick', error: null })
    // The loop is free again.
    await describeStep(h, 'search for it', 'e2')
    await sends(2)
    pending[1]?.answer(QUESTIONS_ANSWER)
    await waitForState((s) => s?.status === 'questions', 'the next answer')
  })

  test('what was held for the cancelled request goes out with the next one', async () => {
    const { h, pending, sends } = slowHarness()
    await h.service.start(startInput())
    const state = await stored()
    await saveBuilderSession({ ...state, heldTurn: 'The user CONFIRMED something.' })
    await describeStep(h, 'open the reports')
    await h.service.sendRequest()
    await sends(1)
    await h.service.cancelStep()
    expect((await stored()).heldTurn).toBe('The user CONFIRMED something.')
    pending[0]?.answer(QUESTIONS_ANSWER)
    await idle()
    await describeStep(h, 'search for it', 'e2')
    await sends(2)
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('The user CONFIRMED something.')
    pending[1]?.answer(QUESTIONS_ANSWER)
    await waitForState((s) => s?.status === 'questions', 'the answer')
  })

  test('a session stored without a request id goes on when it is sent again', async () => {
    const { h, pending, sends } = slowHarness()
    await h.service.start(startInput())
    await describeStep(h, 'open the reports')
    await h.service.sendRequest()
    await sends(1)
    const old = await stored()
    delete old.requestId
    await saveBuilderSession(old)
    const restarted = h.rebuild({ createProvider: async () => ({ send: async () => QUESTIONS_ANSWER }) })
    await restarted.reattach()
    await waitForState((s) => s?.status === 'questions', 'the answer after the restart')
    pending[0]?.answer(QUESTIONS_ANSWER)
    await idle()
  })

  test('a picked element is let go', async () => {
    const h = harness()
    await withOneStep(h)
    const before = (await stored()).heldTurn
    await point(h, 'e2')
    const state = await cancelled(h)
    expect(state.heldTurn).toBe(before)
  })

  test('the first request before it is sent', async () => {
    const h = harness()
    await h.service.start({ ...startInput(), provider: 'anthropic' })
    await describeStep(h, 'open the reports')
    expect((await stored()).status).toBe('first-request')
    expect((await h.service.cancelStep()).ok).toBe(true)
    expect(await stored()).toMatchObject({ status: 'pick', turns: [], pendingRequest: null, log: [] })
    expect(h.sentTurnLists).toHaveLength(0)
  })

  test('while the AI works', async () => {
    const { h, pending, sends } = slowHarness()
    const quick = h.rebuild()
    const slow = h.service
    h.service = quick
    await withOneStep(h)
    h.service = slow
    await describeStep(h, 'search', 'e2')
    await sends(1)
    expect((await stored()).status).toBe('proposing')
    await cancelled(h)
    pending[0]?.answer(proposalAnswer('e2', 'click'))
    await idle()
    expect((await stored()).status).toBe('pick')
  })

  const states: Array<[string, (h: Harness) => Promise<void>]> = [
    ['approval', async (h) => void (await point(h, 'e2'), await doStep(h, { action: 'open' }))],
    ['confirm', async (h) => void (await point(h, 'e2'), await doStep(h, { action: 'read', name: 'second' }))],
    [
      'effect-question',
      async (h) => {
        h.frame.dataSent = [true]
        await point(h, 'e1')
        await doStep(h, { action: 'open' })
      },
    ],
    [
      'questions',
      async (h) => {
        h.answers = [QUESTIONS_ANSWER]
        await describeStep(h, 'search', 'e2')
        await settled()
      },
    ],
    [
      'value',
      async (h) => {
        h.answers = [proposalAnswer('e4', 'type', 'Type', ', "value": "month"')]
        await describeStep(h, 'type the month', 'e4')
        await settled()
      },
    ],
  ]
  for (const [status, open] of states) {
    test(`at "${status}": confirmed steps stay, nothing is added and no request is sent`, async () => {
      const h = harness()
      await withOneStep(h)
      await open(h)
      expect((await stored()).status).toBe(status)
      await cancelled(h)
    })
  }

  test('at "screenshot" (older sessions only) and at "error"', async () => {
    const h = harness()
    await withOneStep(h)
    h.answers = [QUESTIONS_ANSWER]
    await describeStep(h, 'search', 'e2')
    await settled()
    await saveBuilderSession({ ...(await stored()), status: 'screenshot', pendingQuestions: null, screenshotReason: 'icons' })
    await cancelled(h)
    h.service = h.rebuild({ createProvider: async () => ({ send: async () => Promise.reject(new Error('no network')) }) })
    await describeStep(h, 'search', 'e2')
    await waitForState((s) => s?.status === 'error', 'the error')
    const state = await cancelled(h)
    expect(state.error).toBeNull()
    expect(state.turns.at(-1)?.role).toBe('assistant')
  })

  test('after a click that opened another page, the panel says so and offers the way back', async () => {
    const h = harness()
    await withOneStep(h)
    await saveBuilderSession({ ...(await stored()), restUrl: START_URL })
    h.page.url = START_URL
    await point(h, 'e1')
    await doStep(h, { action: 'open' })
    expect(h.page.url).toBe('https://portal.example/reports')
    expect((await h.service.cancelStep()).ok).toBe(true)
    const state = await stored()
    expect(state.log).toHaveLength(1)
    expect(state.movedByHand).toEqual({ from: START_URL, to: 'https://portal.example/reports' })
    expect((await h.service.pickStart(false, 'go-back')).ok).toBe(true)
    expect(h.page.url).toBe(START_URL)
    expect((await stored()).status).toBe('pick')
  })

  test('with no open step there is nothing to cancel', async () => {
    const h = harness()
    await h.service.start(startInput())
    expect((await h.service.cancelStep()).ok).toBe(false)
  })

  test('the panel hears that something is done on the page', async () => {
    const h = harness()
    await h.service.start(startInput())
    await point(h)
    await doStep(h, { action: 'open' })
    expect(h.statuses.map((status) => (status as { status: string }).status)).toContain('running')
    expect((await h.service.state())?.status).toBe('confirm')
  })
})

describe('changing a confirmed step (add-ai-judged-steps 6.1 to 6.5)', () => {
  const HOME = START_URL
  const AD = 'https://portal.example/ad/1'

  /**
   * A site with several browser tabs: each has its own address, `links` says
   * where a click on a locator leads, `missing` what the page does not have,
   * `text` what a read gives.
   */
  function site(options: { links?: Record<string, string>; missing?: string[]; text?: Record<string, string> } = {}) {
    const base = harness()
    const pages = new Map<number, string>([[7, HOME]])
    const links: Record<string, string> = { 'css=#e1': 'https://portal.example/reports', ...options.links }
    const missing = new Set(options.missing ?? [])
    const text = options.text ?? {}
    const closed: number[] = []
    const runs: Array<{ tab: number; kind: string; locator: string; url?: string }> = []
    const looked: string[] = []
    let next = 100
    const overrides: Partial<BuilderSessionDeps> = {
      retryMs: 0,
      tabs: {
        query: async () => [{ id: 7, url: HOME, windowId: 3 }],
        get: async (id) => {
          if (!pages.has(id)) throw new Error('no such tab')
          return { id, url: pages.get(id) as string, windowId: 3 }
        },
        update: async (id) => {
          if (!pages.has(id)) throw new Error('no such tab')
          return {}
        },
        create: async ({ url }) => {
          next += 1
          pages.set(next, url)
          return { id: next }
        },
        remove: async (id: number) => {
          pages.delete(id)
          closed.push(id)
        },
      },
      runStep: async (session, request) => {
        const locator = request.locators.find((candidate) => !missing.has(candidate)) ?? ''
        runs.push({ tab: session.tabId, kind: request.kind, locator, ...(request.url !== undefined ? { url: request.url } : {}) })
        if (request.kind === 'navigate') pages.set(session.tabId, request.url as string)
        else if (locator === '') return { ok: false, error: 'not-found' }
        if (request.kind === 'click' && links[locator] !== undefined) pages.set(session.tabId, links[locator] as string)
        return {
          ok: true,
          matchCount: 1,
          url: pages.get(session.tabId) as string,
          checks: [],
          ...(request.kind === 'extract' && request.extractName !== undefined ? { extracted: [{ name: request.extractName, value: text[locator] ?? 'some text' }] } : {}),
        }
      },
      sendToTab: async (tab, message) => {
        if (!pages.has(tab.tabId)) return null
        if (message.type === 'builder-page-status') return { type: 'builder-page-status-result', url: pages.get(tab.tabId) as string, ready: true, picking: false }
        if (message.type === 'builder-find-element') {
          base.sent.push(message)
          looked.push(message.locators.join(' '))
          return { type: 'builder-find-element-result', found: message.locators.some((locator) => !missing.has(locator)) }
        }
        return base.deps.sendToTab(tab, message)
      },
    }
    base.service = createBuilderSession({ ...base.deps, ...overrides })
    const restart = (): void => {
      base.service = createBuilderSession({ ...base.deps, ...overrides })
    }
    return { h: base, pages, missing, closed, runs, looked, links, text, restart }
  }
  type Site = ReturnType<typeof site>

  const stored = async () => (await loadBuilderSession()) as BuilderSessionState
  /** Points at any element of the scripted page. */
  const pointAt = async (h: Harness, id: string): Promise<void> => {
    const state = await waitForState((current) => current?.status === 'pick', 'pointing')
    await h.service.handlePickedReport(entryOf(id) ?? null, state.sessionId)
  }
  /** The described step, with the approval a button needs. */
  const make = async (h: Harness, step: Described): Promise<void> => {
    await doStep(h, step)
    if ((await stored()).status === 'approval') await h.service.approveStep()
  }
  const add = async (s: Site, id: string, step: Described, each?: boolean): Promise<void> => {
    await pointAt(s.h, id)
    await make(s.h, step)
    expect(await s.h.service.confirmStep(false, each)).toMatchObject({ ok: true })
  }
  const shape = (log: BuilderSessionState['log']) => log.map((step) => `${step.id} ${step.type} ${step.capture.a11y?.name ?? ''}${step.type === 'extract' ? ` as ${step.set}` : ''}`)

  /** Open Reports, read e2 as first, read e3 as second, read e4 as third. */
  async function fourSteps(s: Site): Promise<void> {
    await s.h.service.start(startInput())
    await add(s, 'e1', { action: 'open' })
    await add(s, 'e2', { action: 'read', name: 'first' })
    await add(s, 'e3', { action: 'read', name: 'second' })
    await add(s, 'e4', { action: 'read', name: 'third' })
  }

  test('another element is read: the step keeps its place and its name, the others are unchanged', async () => {
    const s = site()
    await fourSteps(s)
    const before = await stored()
    const requests = s.h.sentTurnLists.length
    s.runs.length = 0
    expect((await s.h.service.changeStep('s3')).ok).toBe(true)
    let state = await stored()
    expect(state).toMatchObject({ status: 'pick', tabId: 101, restUrl: 'https://portal.example/reports' })
    // Getting there runs the click only, in a tab of its own, and asks the AI nothing.
    expect(s.runs).toEqual([{ tab: 101, kind: 'click', locator: 'css=#e1' }])
    expect(s.h.sentTurnLists).toHaveLength(requests)
    expect(s.h.sent.at(-1)).toMatchObject({ type: 'builder-find-element', locators: ['css=#e3'], mark: true })
    // Until it is confirmed the panel shows the old steps.
    let status = await s.h.service.state()
    expect(status).toMatchObject({ stepCount: 4, change: { stepId: 's3', number: 3, broken: null } })
    expect(status?.stepList.map((entry) => ('title' in entry ? entry.title : ''))[2]).toBe('Read “Payment history” as second')

    await pointAt(s.h, 'e2')
    await make(s.h, { action: 'read', name: 'something_else' })
    const turn = s.h.sentTurnLists.at(-1)?.at(-1)?.content ?? ''
    expect(turn).toContain('CHANGING a confirmed step')
    expect(turn).toContain('REPLACES')
    status = await s.h.service.state()
    expect(status?.proposal?.value).toBe('second')
    expect((await s.h.service.confirmStep()).ok).toBe(true)
    state = await stored()
    expect(shape(state.log)).toEqual(['s1 click Reports', 's2 extract Search as first', 's3 extract Search as second', 's4 extract Query as third'])
    expect(state.log.filter((_, at) => at !== 2)).toEqual(before.log.filter((_, at) => at !== 2))
    expect(state.change ?? null).toBeNull()
    expect(state).toMatchObject({ status: 'pick', tabId: 101 })
    expect(state.heldTurn).toContain('REPLACED')
    expect(s.h.sentTurnLists).toHaveLength(requests + 1)
  })

  test('the name is free to change, and a name of another step is refused', async () => {
    const s = site()
    await fourSteps(s)
    await s.h.service.changeStep('s2')
    await pointAt(s.h, 'e3')
    await make(s.h, { action: 'read', name: 'x' })
    const refused = await s.h.service.confirmStep(false, undefined, 'third')
    expect(refused).toMatchObject({ ok: false })
    expect((await s.h.service.confirmStep(false, undefined, 'price')).ok).toBe(true)
    expect(shape((await stored()).log)[1]).toBe('s2 extract Payment history as price')
  })

  test('cancelled before and after the new step ran: everything is as it was, in the tab that was left', async () => {
    for (const ran of [false, true]) {
      const s = site()
      await fourSteps(s)
      const before = await stored()
      await s.h.service.changeStep('s1')
      if (ran) {
        await pointAt(s.h, 'e3')
        await make(s.h, { action: 'open' })
        expect((await stored()).status).toBe('confirm')
      }
      expect((await s.h.service.cancelStep()).ok).toBe(true)
      const state = await stored()
      expect(state.log).toEqual(before.log)
      expect(state).toMatchObject({ status: 'pick', tabId: 7, restUrl: before.restUrl, goalExpect: before.goalExpect })
      expect(state.change ?? null).toBeNull()
      expect(state.movedByHand ?? null).toBeNull()
      expect(s.closed).toEqual([101])
      if (ran) expect(state.heldTurn).toContain('gave up changing')
      else expect(state.heldTurn).toBe(before.heldTurn)
    }
  })

  test('the tab that was left is closed meanwhile: cancelling goes to the end again', async () => {
    const s = site()
    await fourSteps(s)
    const before = await stored()
    await s.h.service.changeStep('s1')
    s.pages.delete(7)
    expect((await s.h.service.cancelStep()).ok).toBe(true)
    const state = await stored()
    expect(state.log).toEqual(before.log)
    expect(state.status).toBe('pick')
    expect(s.pages.get(state.tabId)).toBe('https://portal.example/reports')
  })

  test('a page that cannot be reached: the step that stopped is named and nothing is changed', async () => {
    const s = site()
    await fourSteps(s)
    const before = await stored()
    s.missing.add('css=#e1')
    expect((await s.h.service.changeStep('s3')).ok).toBe(true)
    const state = await stored()
    expect(state.log).toEqual(before.log)
    expect(state.change ?? null).toBeNull()
    expect(state.notice).toContain('Reports')
    expect(state.notice).toContain('No step was changed')
    expect(state).toMatchObject({ status: 'pick', tabId: 7 })
  })

  test('a worker restart in the middle of a change', async () => {
    const s = site()
    await fourSteps(s)
    const before = await stored()
    await s.h.service.changeStep('s3')
    s.restart()
    await s.h.service.reattach()
    expect(await s.h.service.state()).toMatchObject({ stepCount: 4, change: { stepId: 's3' } })
    await pointAt(s.h, 'e2')
    await make(s.h, { action: 'read', name: 'x' })
    s.restart()
    expect((await s.h.service.confirmStep()).ok).toBe(true)
    expect((await stored()).log).toHaveLength(before.log.length)
  })

  test('a changed link: later steps are checked in order, looked up and never read or downloaded', async () => {
    const s = site({ links: { 'css=#e3': 'https://portal.example/invoices', 'css=#e2': 'https://portal.example/detail' } })
    await s.h.service.start(startInput())
    await add(s, 'e1', { action: 'open' })
    await add(s, 'e2', { action: 'open' })
    await add(s, 'e4', { action: 'read', name: 'total' })
    await add(s, 'e2', { action: 'download' })
    await s.h.service.changeStep('s1')
    await pointAt(s.h, 'e3')
    await make(s.h, { action: 'open' })
    s.runs.length = 0
    s.looked.length = 0
    expect((await s.h.service.confirmStep()).ok).toBe(true)
    expect(s.runs).toEqual([{ tab: 101, kind: 'click', locator: 'css=#e2' }])
    expect(s.looked).toEqual(['css=#e4', 'css=#e2'])
    const state = await stored()
    expect(shape(state.log)).toEqual(['s1 click Payment history', 's2 click Search', 's3 extract Query as total', 's4 download Search'])
    expect(state.notice).toContain('still work')
  })

  /** Six steps, where the fourth is not possible once the second was changed. */
  async function sixStepsFourthFails(s: Site): Promise<BuilderSessionState> {
    await s.h.service.start(startInput())
    await add(s, 'e1', { action: 'open' })
    await add(s, 'e2', { action: 'open' })
    await add(s, 'e3', { action: 'read', name: 'a' })
    await add(s, 'e7', { action: 'read', name: 'b' })
    await add(s, 'e4', { action: 'read', name: 'c' })
    await add(s, 'e8', { action: 'read', name: 'd' })
    const before = await stored()
    await s.h.service.changeStep('s2')
    await pointAt(s.h, 'e3')
    await make(s.h, { action: 'open' })
    s.missing.add('css=#e7')
    expect((await s.h.service.confirmStep()).ok).toBe(true)
    return before
  }

  test('the fourth step does not work any more: it and the later ones are named and go only after a yes', async () => {
    const s = site()
    const before = await sixStepsFourthFails(s)
    const status = await s.h.service.state()
    expect(status).toMatchObject({ status: 'next-step', stepCount: 6 })
    expect(status?.change?.broken).toEqual(['Read “Tartu” as b', 'Read “Query” as c', 'Read “note” as d'])
    // Nothing else is possible until the user chose.
    expect((await s.h.service.pickStart()).ok).toBe(false)
    expect((await s.h.service.finish()).ok).toBe(false)
    expect((await s.h.service.removeStep('s1', 'yes')).ok).toBe(false)
    s.restart()
    expect((await s.h.service.answerChange('remove')).ok).toBe(true)
    const state = await stored()
    expect(shape(state.log)).toEqual(['s1 click Reports', 's2 click Payment history', 's3 extract Payment history as a'])
    expect(state.log).toHaveLength(before.log.length - 3)
    expect(state.goalExpect).toEqual({ kind: 'extract', names: ['a'] })
    expect(state.status).toBe('pick')
    expect(state.heldTurn).toContain('REMOVED')
  })

  test('the old step is kept: all six are as they were', async () => {
    const s = site()
    const before = await sixStepsFourthFails(s)
    expect((await s.h.service.answerChange('keep-old')).ok).toBe(true)
    const state = await stored()
    expect(state.log).toEqual(before.log)
    expect(state).toMatchObject({ status: 'pick', tabId: 7 })
    expect((await s.h.service.answerChange('remove')).ok).toBe(false)
  })

  /** The similar-items offer on the confirm card, as the frame reports it for e1. */
  function withList(s: Site): void {
    const inner = s.h.deps.sendToTab
    s.h.deps.sendToTab = async (tab, message) => {
      const reply = await inner(tab, message)
      return message.type === 'builder-highlight-proposal' && message.kind === 'click' ? { ...(reply as object), similar: { locator: 'css=a.ad', count: 3, names: ['Ad 1', 'Ad 2', 'Ad 3'] } } : reply
    }
  }

  async function adsWithRow(s: Site): Promise<void> {
    withList(s)
    await s.h.service.start(startInput())
    await add(s, 'e1', { action: 'open' }, true)
    await add(s, 'e2', { action: 'read', name: 'text' })
    expect((await s.h.service.addRow('ads.csv', true)).ok).toBe(true)
    expect((await s.h.service.confirmStep()).ok).toBe(true)
  }

  test('a step inside a repeat: the item it was built on is opened, without downloads, rows or an AI request', async () => {
    const s = site({ links: { 'css=#e1': AD } })
    await adsWithRow(s)
    await add(s, 'e4', { action: 'download' })
    await add(s, 'e8', { action: 'read', name: 'note' })
    const requests = s.h.sentTurnLists.length
    s.runs.length = 0
    await s.h.service.changeStep('s5')
    const state = await stored()
    expect(s.runs).toEqual([{ tab: 101, kind: 'click', locator: 'css=#e1' }])
    expect(state.restUrl).toBe(AD)
    expect(s.h.sentTurnLists).toHaveLength(requests)
  })

  test('a repeat given up: its later steps are the ones that go, without being tried', async () => {
    const s = site({ links: { 'css=#e1': AD } })
    await adsWithRow(s)
    await s.h.service.changeStep('s1')
    await pointAt(s.h, 'e1')
    await make(s.h, { action: 'open' })
    s.looked.length = 0
    expect((await s.h.service.confirmStep(false, false)).ok).toBe(true)
    expect(s.looked).toEqual([])
    expect((await s.h.service.state())?.change?.broken).toEqual(['Read “Search” as text', 'Save a row to ads.csv'])
    await s.h.service.answerChange('remove')
    expect(shape((await stored()).log)).toEqual(['s1 click Reports'])
  })

  test('a read whose value is saved in a row cannot become a click, and the row step is named', async () => {
    const s = site({ links: { 'css=#e1': AD } })
    await adsWithRow(s)
    const before = await stored()
    await s.h.service.changeStep('s2')
    await pointAt(s.h, 'e3')
    s.runs.length = 0
    await make(s.h, { action: 'open' })
    const state = await stored()
    expect(state.notice).toContain('Save a row for each item')
    expect(s.runs).toEqual([])
    expect(state.status).toBe('pick')
    await s.h.service.cancelStep()
    expect((await stored()).log).toEqual(before.log)
  })

  test('a step in the "Otherwise" path: the other path is not taken on the way there', async () => {
    const s = site({ text: { 'css=#e7': 'Tartu' } })
    await s.h.service.start(startInput())
    await add(s, 'e7', { action: 'condition', text: 'Tallinn' })
    await s.h.service.setConditionChoice({ otherwise: 'path' })
    await add(s, 'e2', { action: 'open' })
    await s.h.service.endPath()
    await add(s, 'e3', { action: 'read', name: 'other' })
    await s.h.service.endPath()
    await add(s, 'e4', { action: 'read', name: 'shared' })
    const before = await stored()
    s.runs.length = 0
    await s.h.service.changeStep('s3')
    expect(s.runs.filter((run) => run.kind === 'click')).toEqual([])
    expect((await stored()).openPath).toEqual({ condition: 's1', side: 'else' })
    await pointAt(s.h, 'e8')
    await make(s.h, { action: 'read', name: 'x' })
    expect((await s.h.service.confirmStep()).ok).toBe(true)
    const state = await stored()
    expect(shape(state.log)).toEqual(['s1 extract Tartu as ' + (before.log[0] as { set: string }).set, 's2 click Search', 's3 extract note as other', 's4 extract Query as shared'])
    expect(state.log[2]?.capture.path).toEqual({ condition: 's1', side: 'else' })
    expect(state.log[0]?.capture.condition).toEqual(before.log[0]?.capture.condition)
    expect(state.openPath ?? null).toBeNull()
  })

  test('a step without an element cannot be changed', async () => {
    const s = site({ links: { 'css=#e1': AD } })
    await adsWithRow(s)
    expect((await s.h.service.changeStep('s3')).ok).toBe(false)
    const list = (await s.h.service.state())?.stepList ?? []
    const steps = list.flatMap((entry) => ('steps' in entry ? entry.steps : [entry]))
    expect(steps.map((step) => step.canChange ?? false)).toEqual([true, true, false])
    expect(steps[2]?.edit).toEqual({ file: 'ads.csv' })
  })

  describe('in place, without the page or the AI', () => {
    test('a renamed value is renamed in the row that saves it; a name in use is refused', async () => {
      const s = site({ links: { 'css=#e1': AD } })
      await adsWithRow(s)
      const requests = s.h.sentTurnLists.length
      s.runs.length = 0
      expect((await s.h.service.editStep('s2', { name: 'price' })).ok).toBe(true)
      let state = await stored()
      expect(state.log[1]).toMatchObject({ set: 'price' })
      expect(state.log[2]).toMatchObject({ values: { URL: '{{page_url}}', price: '{{price}}' } })
      expect(s.runs).toEqual([])
      expect(s.h.sentTurnLists).toHaveLength(requests)
      expect(state.status).toBe('pick')
      await add(s, 'e3', { action: 'read', name: 'other' })
      expect((await s.h.service.editStep('s4', { name: 'price' })).ok).toBe(false)
      expect((await s.h.service.editStep('s4', { name: 'no good' })).ok).toBe(false)
      expect((await s.h.service.editStep('s3', { file: 'all ads' })).ok).toBe(true)
      state = await stored()
      expect((state.log[2] as { saveAs: string }).saveAs).toMatch(/^all ads.*csv$/)
    })

    test('another limit: the condition uses it, and the repeat counts as not tried', async () => {
      const s = site({ links: { 'css=#e1': AD }, text: { 'css=#e7': '1300' } })
      withList(s)
      await s.h.service.start(startInput())
      await add(s, 'e1', { action: 'open' }, true)
      await pointAt(s.h, 'e7')
      await make(s.h, { action: 'condition', is: 'less', text: '1500', as: 'number' })
      expect((await s.h.service.confirmStep()).ok).toBe(true)
      await add(s, 'e2', { action: 'read', name: 'text' })
      await saveBuilderSession({ ...(await stored()), triedRepeats: ['s1'] })
      const list = (await s.h.service.state())?.stepList.flatMap((entry) => ('steps' in entry ? entry.steps : [entry])) ?? []
      expect(list[1]?.edit).toEqual({ comparison: { is: 'less', value: '1500', as: 'number' } })
      expect((await s.h.service.editStep('s2', { text: '' })).ok).toBe(false)
      expect((await s.h.service.editStep('s2', { text: '1200' })).ok).toBe(true)
      const state = await stored()
      expect(state.log[1]?.capture.condition).toMatchObject({ comparisons: [{ read: 's2', is: 'less', value: '1200', as: 'number' }] })
      expect(state.triedRepeats).toEqual([])
      expect(state.shownMatched).toBe(false)
      const block = (await s.h.service.state())?.stepList.find((entry) => 'repeatId' in entry)
      expect(block).toMatchObject({ tried: false, triable: true })
    })
  })
})

describe('the AI leads (add-ai-led-building 4.3)', () => {
  const led = (answer: Record<string, unknown>): string => ['```json', JSON.stringify({ say: 'Next', ...answer }), '```'].join('\n')
  const openReports = led({ action: { kind: 'click', target: 'e1', money: { moves: false, why: 'opens a page' } }, name: 'Monthly reports' })
  const openHistory = led({ action: { kind: 'click', target: 'e3', money: { moves: false, why: 'opens a list' } } })
  const readQuery = led({ action: { kind: 'extract', target: 'e4', value: 'query_text' } })

  const ranSteps = (h: Harness) => h.runCalls

  /** A link that leads to another site is still a question: one of the cases where the user can say "No". */
  const AWAY = { e1: 'https://other.example/reports' }

  async function startLed(answers: string[], hrefs: Record<string, string> = {}): Promise<Harness> {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    Object.assign(h.frame.hrefs, hrefs)
    h.answers.push(...answers)
    expect((await h.service.start(startInput())).ok).toBe(true)
    return h
  }

  const asks = (): Promise<BuilderSessionState> => waitForState((s) => s?.status === 'approval', 'the question')

  test('it asks the AI at once, with the sentence and a marked outline, and runs the step without a question', async () => {
    const h = await startLed([openReports])
    await rests()

    expect(h.sentTurnLists[0]?.[0]?.content).toContain('download last month’s invoice PDF')
    expect(h.sent.some((message) => message.type === 'builder-outline' && message.marks === true)).toBe(true)
    expect(h.sent.some((message) => message.type === 'builder-pick-start')).toBe(false)
    const state = await h.service.state()
    expect(state?.led?.question).toBeNull()
    expect(state?.name).toBe('Monthly reports')
    expect(state?.stepCount).toBe(1)
    expect(ranSteps(h)).toEqual([expect.objectContaining({ kind: 'click', locators: ['css=#e1'] })])
    expect(state?.led?.done).toEqual([{ line: 'I opened “Reports”.' }])
  })

  test('a kept step asks for the next one by itself, and every step is listed as it happens', async () => {
    const h = await startLed([openReports, openHistory])
    await rests()

    const next = (await loadBuilderSession()) as BuilderSessionState
    expect(ranSteps(h)).toHaveLength(2)
    expect(next.log.map((step) => step.type)).toEqual(['click', 'click'])
    expect(h.sentTurnLists).toHaveLength(3)
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('1. ')
    const state = await h.service.state()
    expect(state?.led?.last?.line).toContain('Payment history')
    expect(state?.led?.done?.map((entry) => entry.line)).toEqual(['I opened “Reports”.', 'I opened “Payment history”.'])
  })

  test('a read is kept at once; its value is shown to the user and never told to the AI', async () => {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    h.service = h.rebuild({ settleMs: 0, runStep: async (_tab, request) => {
      h.runCalls.push({ kind: request.kind, locators: request.locators })
      return { ok: true, matchCount: 1, url: 'https://portal.example/reports', checks: [{ check: 'elementPresent', passed: true }], ...(request.kind === 'extract' ? { extracted: [{ name: 'query_text', value: '2000 euros' }] } : {}) }
    } })
    h.answers.push(readQuery)
    await h.service.start(startInput())
    await rests()

    expect(ranSteps(h)).toHaveLength(1)
    expect((await h.service.state())?.led?.done).toEqual([{ line: 'I read “2000 euros” as the query text.' }])
    expect((await h.service.state())?.stepCount).toBe(1)
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('[read as "query_text"]')
    expect(JSON.stringify(h.sentTurnLists)).not.toContain('2000 euros')
  })

  test('"No" to a link to another site keeps nothing, clicks nothing and waits for the user', async () => {
    const h = await startLed([openReports], AWAY)
    await asks()
    expect((await h.service.state())?.led?.question).toBe('I will open “Reports”. Is this right?')
    expect((await h.service.rejectStep()).ok).toBe(true)

    const state = await h.service.state()
    expect(state?.status).toBe('pick')
    expect(state?.led?.help?.reason).toBe('no')
    expect(state?.stepCount).toBe(0)
    expect(ranSteps(h)).toHaveLength(0)
    expect(h.sentTurnLists).toHaveLength(1)
  })

  test('a stuck AI opens the help card with what it looked for', async () => {
    const h = await startLed([led({ stuck: { looked: 'your invoices' } })])
    await waitForState((s) => s?.status === 'pick', 'the help card')
    expect((await h.service.state())?.led?.help).toEqual({ reason: 'stuck', looked: 'your invoices' })
    expect(h.sentTurnLists).toHaveLength(1)
  })

  const pointAt = async (h: Harness, id: string): Promise<void> => {
    const state = (await loadBuilderSession()) as BuilderSessionState
    await h.service.handlePickedReport(entryOf(id) ?? null, state.sessionId)
  }

  async function refuse(h: Harness): Promise<void> {
    await asks()
    await h.service.rejectStep()
  }

  test('words alone are enough to correct, and the AI gets them', async () => {
    const h = await startLed([openReports, openHistory], AWAY)
    await refuse(h)
    expect((await h.service.ledAction('send', '  ')).ok).toBe(false)
    expect((await h.service.ledAction('send', 'the payments, not the reports')).ok).toBe(true)
    await rests()
    const told = h.sentTurnLists[1]?.at(-1)?.content ?? ''
    expect(told).toContain('the payments, not the reports')
    expect(told).toContain('STEPS THE USER REFUSED')
    expect((await loadBuilderSession())?.log.map((step) => step.capture.a11y?.name)).toEqual(['Payment history'])
  })

  test('pointing alone is enough, and another element than the pointed one is not acted on', async () => {
    const h = await startLed([openReports, openReports, openHistory], AWAY)
    await refuse(h)
    await pointAt(h, 'e3')
    expect((await h.service.ledAction('send')).ok).toBe(true)
    await rests()
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('the user pointed at element e3')
    expect(h.sentTurnLists[2]?.at(-1)?.content).toContain('is not the element the user pointed at')
    expect(ranSteps(h)).toEqual([expect.objectContaining({ locators: ['css=#e3'] })])
    expect((await loadBuilderSession())?.log.map((step) => step.capture.a11y?.name)).toEqual(['Payment history'])
  })

  test('words and pointing go together', async () => {
    const h = await startLed([openReports, openHistory], AWAY)
    await refuse(h)
    await pointAt(h, 'e3')
    await h.service.ledAction('send', 'this one')
    await rests()
    const told = h.sentTurnLists[1]?.at(-1)?.content ?? ''
    expect(told).toContain('"this one"')
    expect(told).toContain('pointed at element e3')
  })

  test('a refused step is not shown again, and after two repeats the user is asked for help', async () => {
    const h = await startLed([openReports, openReports, openReports, openHistory], AWAY)
    await refuse(h)
    await h.service.ledAction('go-on')
    await waitForState((s) => s?.status === 'pick', 'the help card')
    expect((await h.service.state())?.led?.help?.reason).toBe('stuck')
    // Start, then two repeats of the refused step; no further request.
    expect(h.sentTurnLists).toHaveLength(3)
    expect(ranSteps(h)).toHaveLength(0)
  })

  test('a refused step is shown when the user points at its element', async () => {
    const h = await startLed([openReports, openReports], AWAY)
    await refuse(h)
    await pointAt(h, 'e1')
    await h.service.ledAction('send')
    await asks()
    expect((await h.service.state())?.led?.question).toBe('I will open “Reports”. Is this right?')
  })

  test('two "No" are counted, and a kept step starts the count again', async () => {
    const h = await startLed([openReports, openHistory], { ...AWAY, e3: 'https://other.example/history' })
    await refuse(h)
    await h.service.ledAction('go-on')
    await refuse(h)
    expect((await h.service.state())?.led?.noes).toBe(2)
    h.answers.push(readQuery)
    await h.service.ledAction('go-on')
    await rests()
    expect((await h.service.state())?.led?.noes).toBe(0)
  })

  test('"Let me show you" drops the question and sends nothing', async () => {
    const h = await startLed([openReports], AWAY)
    await asks()
    expect((await h.service.ledAction('show-me')).ok).toBe(true)
    const state = await h.service.state()
    expect(state?.led?.help?.reason).toBe('take-over')
    expect(state?.stepCount).toBe(0)
    expect(h.sentTurnLists).toHaveLength(1)
  })

  test('"Undo" takes the last step away, returns to its page and asks what was wrong', async () => {
    const h = await startLed([openReports])
    await rests()
    const sends = h.sentTurnLists.length
    expect((await h.service.ledAction('undo')).ok).toBe(true)
    const state = await h.service.state()
    expect(state?.stepCount).toBe(0)
    expect(state?.led?.help?.reason).toBe('undo')
    expect(state?.led?.last).toBeNull()
    expect(state?.led?.done?.at(-1)?.line).toMatch(/^I took a step out of the workflow, as you asked: .*Reports/)
    expect(h.runCalls.at(-1)).toMatchObject({ kind: 'navigate', url: START_URL })
    expect(h.sentTurnLists).toHaveLength(sends)
  })

  test('two answers that cannot be used open the help card, and no third request is sent', async () => {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    h.answers.push('no json here', 'still none')
    await h.service.start(startInput())
    await waitForState((s) => s?.status === 'pick', 'the help card')
    expect((await h.service.state())?.led?.help?.reason).toBe('stuck')
    expect(h.sentTurnLists).toHaveLength(2)
  })

  test('the same element on another page is not the refused step', async () => {
    const h = await startLed([openReports, openReports], AWAY)
    await refuse(h)
    h.page.url = 'https://portal.example/archive'
    await h.service.ledAction('go-on')
    await asks()
    expect((await h.service.state())?.led?.question).toBe('I will open “Reports”. Is this right?')
  })

  async function runsOne(overrides: Partial<BuilderSessionDeps>): Promise<Harness> {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    h.service = h.rebuild({ settleMs: 0, ...overrides })
    h.answers.push(openReports)
    await h.service.start(startInput())
    await rests()
    return h
  }

  test('a step whose expected result did not show is still kept, and the AI is told it may drop it', async () => {
    const h = await runsOne({ runStep: async () => ({ ok: true, matchCount: 1, url: 'https://portal.example/reports', checks: [{ check: 'textVisible', passed: false }] }) })
    expect((await h.service.state())?.stepCount).toBe(1)
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('what you expected did not show')
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('answer "drop" for step 1')
  })

  test('a step whose element cannot be told from others is not kept, and the AI is told', async () => {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    const base = h.deps.sendToTab
    h.service = h.rebuild({
      settleMs: 0,
      sendToTab: async (tab, message) => {
        const reply = await base(tab, message)
        return message.type === 'builder-highlight-proposal' ? { ...(reply as object), locators: [{ locator: 'css=a', matches: 3 }] } : reply
      },
    })
    h.answers.push(openReports)
    await h.service.start(startInput())
    await rests()
    expect((await h.service.state())?.stepCount).toBe(0)
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('the step was done on the page but NOT added')
  })

  test('a step that sent data is kept without a question, marked as answered by the AI', async () => {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    h.frame.dataSent.push(true)
    h.answers.push(openReports)
    await h.service.start(startInput())
    await rests()
    const state = (await loadBuilderSession()) as BuilderSessionState
    expect(state.log[0]?.capture).toMatchObject({ dataSent: true, effectAnswer: 'show-only', effect: 'read', answeredBy: 'ai' })
    expect(state.effectQuestionStep ?? null).toBeNull()
    expect((await h.service.state())?.led?.last).toMatchObject({ sent: true })
  })

  const OLD_STATES: ReadonlyArray<BuilderSessionState['status']> = ['goal-set', 'first-request', 'proposing', 'next-step', 'approval', 'running', 'confirm', 'effect-question', 'questions', 'pick', 'screenshot', 'value', 'error']

  test.each(OLD_STATES)('a session stored by the older version in "%s" opens on the help card with its steps (4.7)', async (status) => {
    const h = await startLed([openReports])
    const built = await rests()
    const { led: _led, ledLast: _last, ...old } = built
    void _led
    void _last
    await saveBuilderSession({ ...old, status })
    const sends = h.sentTurnLists.length
    const state = await h.service.state()
    expect(state?.status).toBe('next-step')
    expect(state?.led?.help?.reason).toBe('take-over')
    expect(state?.stepCount).toBe(1)
    expect(h.sentTurnLists).toHaveLength(sends)
  })

  test('the old states stay as they are while the setting is off', async () => {
    const h = harness()
    await startSession(h)
    expect((await h.service.state())?.led).toBeUndefined()
  })
})


describe('the AI leads through lists, saving and the end (add-ai-led-building 6)', () => {
  const led = (answer: Record<string, unknown>): string => ['```json', JSON.stringify({ say: 'Next', ...answer }), '```'].join('\n')
  const money = { moves: false, why: 'opens a page' }
  const SIMILAR = { locator: 'css=ul > li > a', count: 3, names: ['Ad 1', 'Ad 2', 'Ad 3'] }
  /** A list of its own on the opened item's page, at element e3. */
  const INNER = { locator: 'css=table > tr > a', count: 2, names: ['File 1', 'File 2'] }
  const openEach = led({ action: { kind: 'click', target: 'e1', each: true, money } })
  const readSalary = led({ action: { kind: 'extract', target: 'e4', value: 'salary' } })
  const itemDone = led({ itemDone: true })
  const save = led({ save: { values: ['salary'], kind: 'csv' } })
  const openInner = led({ action: { kind: 'click', target: 'e3', each: true, money } })
  const finished = led({ finished: true })
  const pages = led({ nextPages: { target: 'e3' } })

  interface Options {
    similar?: (typeof SIMILAR & { paymentButtons?: string[] }) | null
    listThere?: boolean
    rows?: true
    matches?: number[]
  }

  async function start(answers: string[], options: Options = {}): Promise<Harness> {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    const similar = options.similar === undefined ? SIMILAR : options.similar
    const matches = [...(options.matches ?? [3, 4])]
    const base = h.deps.sendToTab
    h.service = h.rebuild({
      settleMs: 0,
      sendToTab: async (tab, message) => {
        if (message.type === 'builder-row' && options.rows === true) return { type: 'builder-row-result', ok: true, rows: { locator: SIMILAR.locator, count: 3 }, position: 1, presentIn: 3, fields: ['css=span'] }
        if (message.type === 'builder-pager') return { type: 'builder-pager-result', ok: true, by: 'number', target: ['css=ul.pager'] }
        if (message.type === 'builder-highlight-locator') return { type: 'builder-highlight-locator-result', matched: true, matches: matches.length > 1 ? matches.shift() : matches[0] }
        const reply = await base(tab, message)
        if (message.type === 'builder-highlight-proposal' && message.id === 'e1' && similar !== null) return { ...(reply as object), similar }
        if (message.type === 'builder-highlight-proposal' && message.id === 'e3') return { ...(reply as object), similar: INNER }
        if (message.type === 'builder-check-expect' && message.expect.elementPresent === SIMILAR.locator) {
          return { type: 'builder-check-expect-result', checks: [{ check: 'elementPresent', passed: options.listThere !== false }], url: START_URL }
        }
        return reply
      },
      runStep: async (_tab, request) => {
        h.runCalls.push({ kind: request.kind, locators: request.locators })
        const url = request.kind === 'next-page' ? `${START_URL}?page=2` : request.kind === 'navigate' && request.url !== undefined ? request.url : 'https://portal.example/reports'
          // An item of a list inside an item has a page of its own.
          + (request.kind === 'click' && h.page.url === 'https://portal.example/reports' ? '/1' : '')
        if (request.kind !== 'next-page') h.page.url = url
        return { ok: true, matchCount: 1, url, checks: [{ check: 'elementPresent', passed: true }], ...(request.kind === 'extract' ? { extracted: [{ name: 'salary', value: '2000' }] } : {}) }
      },
    })
    h.answers.push(...answers)
    expect((await h.service.start(startInput())).ok).toBe(true)
    return h
  }

  const asked = async (h: Harness, what: string): Promise<string> => {
    let question = ''
    for (let attempt = 0; attempt < 200; attempt += 1) {
      question = (await h.service.state())?.led?.question ?? ''
      if (question.includes(what)) return question
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const state = (await loadBuilderSession()) as BuilderSessionState
    throw new Error(`never asked "${what}": ${state.status} ${question} ${JSON.stringify(state.ledHelp)} ${state.notice} ${h.sentTurnLists.at(-1)?.at(-1)?.content.slice(0, 200)}`)
  }
  const lastTurn = (h: Harness): string => h.sentTurnLists.at(-1)?.at(-1)?.content ?? ''
  const doneLines = async (h: Harness): Promise<string[]> => ((await h.service.state())?.led?.done ?? []).map((entry) => entry.line)
  const session = async (): Promise<BuilderSessionState> => (await loadBuilderSession()) as BuilderSessionState

  test('a list is recognised without being told and repeated at once, with "Only this one" offered (6.1)', async () => {
    const h = await start([openEach])
    await rests()
    expect((await session()).log[0]?.capture.each?.count).toBe(3)
    expect((await h.service.state())?.led?.onlyThisOne).toBe(true)
    expect(await doneLines(h)).toEqual(['I opened the first of these 3 items; each of them will be done.'])

    expect((await h.service.ledAction('only-this-one')).ok).toBe(true)
    await rests()
    expect((await session()).log).toHaveLength(1)
    expect((await session()).log[0]?.capture.each).toBeUndefined()
    expect(lastTurn(h)).toContain('The repeat was removed')
    expect((await h.service.state())?.led?.onlyThisOne).toBeUndefined()
    expect((await doneLines(h)).at(-1)).toBe('You chose only this one: it is not done for the other items.')
  })

  test('"Only this one" is refused while no repeat is open', async () => {
    const h = await start([readSalary])
    await rests()
    expect((await h.service.ledAction('only-this-one')).ok).toBe(false)
    expect((await session()).log).toHaveLength(1)
  })

  test('a list inside an item is a repeat inside the repeat, without a question (6.1)', async () => {
    await start([openEach, openInner, readSalary])
    await rests()
    const { log } = await session()
    expect(log.map((step) => step.capture.each?.count)).toEqual([3, 2, undefined])
  })

  test('no similar items: sent back once, then the user is asked to point at two (6.1)', async () => {
    const h = await start([openEach, openEach], { similar: null })
    await waitForState((s) => s?.status === 'pick', 'the help card')
    expect((await h.service.state())?.led?.help).toEqual({ reason: 'stuck', items: true })
    expect(h.sentTurnLists).toHaveLength(2)
  })

  test('a payment button among the similar items rules out every item (6.1)', async () => {
    const h = await start([openEach, led({ action: { kind: 'click', target: 'e1', money } })], { similar: { ...SIMILAR, paymentButtons: ['Pay now'] } })
    await rests()
    expect((await session()).log).toHaveLength(1)
    expect((await session()).log[0]?.capture.each).toBeUndefined()
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('without "each"')
  })

  test('"itemDone" ends the repeat and goes back to the list without a question (6.2)', async () => {
    const h = await start([openEach, readSalary, itemDone, itemDone])
    await rests()
    expect(JSON.stringify(h.sentTurnLists.at(-1))).toContain('are not saved and cannot be saved after the repeat')
    expect((await session()).log).toHaveLength(3)
    expect((await session()).log.at(-1)?.capture.endsEach).toBe(true)
    expect((await doneLines(h)).at(-1)).toBe('I finished this one: the same will be done for every item of the list.')
  })

  const back = led({ back: true })
  const readRows = led({ action: { kind: 'extract', target: 'e4', value: 'job_type', each: true } })

  test('"back" from an item just opened takes out the step that opened it, without a question (5.6)', async () => {
    const h = await start([openEach, back])
    await rests()
    expect((await session()).log).toHaveLength(0)
    expect(h.page.url).toBe(START_URL)
    expect(lastTurn(h)).toContain('The page before is shown again')
    expect((await doneLines(h)).at(-1)).toBe('I went back to the page before, and took out the step that opened the other one.')
  })

  test('"back" after a read on a page opened once becomes a step (5.6)', async () => {
    const h = await start([led({ action: { kind: 'click', target: 'e1', money } }), readSalary, back])
    await rests()
    const { log } = await session()
    expect(log).toHaveLength(3)
    expect(log[2]).toMatchObject({ type: 'navigate', url: START_URL })
    expect((await doneLines(h)).at(-1)).toBe('I went back to the page before.')
  })

  test('"back" with nothing opened, or with work done on an item, is sent back in the format of this session (5.6)', async () => {
    const none = await start([back])
    await rests()
    const refused = none.sentTurnLists[1]?.at(-1)?.content ?? ''
    expect(refused).toContain('no step has opened a page yet')
    expect(refused).toContain('"itemDone": true')
    expect(refused).not.toContain('GUIDED ANSWER FORMAT')
    expect(none.runCalls).toHaveLength(0)

    const item = await start([openEach, readSalary, back, save])
    await waitForState((s) => (s?.saving ?? null) !== null, 'the saving card')
    expect(lastTurn(item)).toContain('answer "itemDone"')
  })

  test('answers to questions come with the page as it is now; after going back by hand only "back" goes on (5.7)', async () => {
    const h = await start([openEach, led({ questions: ['Which words mean full time?'] }), openEach, back])
    const waiting = await waitForState((s) => s?.status === 'questions', 'the question')
    h.page.url = waiting.log[0]?.capture.url ?? ''
    expect((await h.service.answerQuestions([{ id: 'q1', question: 'Which words mean full time?', answer: 'Täistööaeg' }])).ok).toBe(true)
    await waitForState((s) => s?.status === 'questions' && s.log.length === 0, 'the step taken out')
    const turn = h.sentTurnLists[2]?.at(-1)?.content ?? ''
    expect(turn).toContain('answer: "Täistööaeg"')
    expect(turn).toContain('PAGE OUTLINE')
    expect(turn).toContain('went back by hand')
    expect(turn).not.toContain('say "done"')
    expect((await session()).ledReturned).toBeUndefined()
  })

  test('a repeat that reads rows cannot open an item: the AI is told to end it first (5.8)', async () => {
    const h = await start([readRows, openEach, itemDone, itemDone, openEach], { rows: true })
    await rests()
    expect(JSON.stringify(h.sentTurnLists)).toContain('only reads in the rows of the list')
    const { log } = await session()
    expect(log[0]?.capture.each?.count).toBe(3)
    expect(log[1]?.capture.endsEach).toBe(true)
    expect(log.at(-1)?.type).toBe('click')
    expect(log.at(-1)?.capture.each?.count).toBe(3)
  })

  test.each([
    ['rows read in the list', () => start([readRows], { rows: true })],
    ['result pages', () => closedRepeat([pages])],
  ])('what was done is told as done, not as still to come (%s)', async (_what, made) => {
    const h = await made()
    await rests()
    const lines = await doneLines(h)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.filter((line) => /\bI will\b/.test(line))).toEqual([])
  })

  test('the end of a repeat can be taken back with "Undo": the repeat is open again (6.2)', async () => {
    const h = await start([openEach, readSalary, itemDone, itemDone])
    await rests()
    expect((await session()).log).toHaveLength(3)

    expect((await h.service.ledAction('undo')).ok).toBe(true)
    // The last kept step is the end of the repeat: it goes, and what was read on the item stays.
    expect((await session()).log.map((step) => step.type)).toEqual(['click', 'extract'])
    h.answers.push(led({ action: { kind: 'extract', target: 'e4', value: 'town' } }))
    expect((await h.service.ledAction('send', 'also read the town')).ok).toBe(true)
    await rests()
    expect(h.sentTurnLists.at(-2)?.at(-1)?.content).toContain('A repeat is OPEN')
    expect((await session()).log).toHaveLength(3)
  })

  test('nothing done on the item yet is sent back; a list that is gone keeps the repeat open (6.2)', async () => {
    const early = await start([openEach, itemDone, readSalary])
    await rests()
    expect(early.sentTurnLists[2]?.at(-1)?.content).toContain('nothing was done on this item yet')
    expect((await session()).log).toHaveLength(2)

    await start([openEach, readSalary, itemDone, itemDone], { listThere: false })
    await waitForState((s) => s?.status === 'pick', 'the help card')
    expect((await session()).notice).toContain('The repeat stays open')
    expect((await session()).log).toHaveLength(2)
  })

  async function closedRepeat(answers: string[], options: Options = {}): Promise<Harness> {
    const h = await start([openEach, readSalary, save, itemDone, itemDone, ...answers], options)
    await waitForState((s) => s?.saving != null, 'the saving card')
    await h.service.confirmSaving()
    return h
  }

  test('result pages are added after a repeat without a question (6.3)', async () => {
    const h = await closedRepeat([pages, finished])
    await asked(h, 'Is something missing?')
    expect((await session()).log.at(-1)?.capture.pages).toEqual({ by: 'number', count: 4 })
    expect((await doneLines(h)).at(-1)).toContain('the next one shows 4 items')
  })

  test('once result pages are added the AI is told they are all done, and a click on the pager is sent back', async () => {
    const h = await closedRepeat([pages, led({ action: { kind: 'click', target: 'e3', money } }), finished])
    await asked(h, 'Is something missing?')
    const sent = JSON.stringify(h.sentTurnLists)
    expect(sent).toContain('the repeat now goes through ALL result pages')
    expect(sent).toContain('Never open another result page')
    expect(sent).toContain('The repeat before goes through ALL result pages')
    expect(sent).toContain('every item on every page is done. Never open another result page')
    expect((await session()).log.filter((step) => step.type === 'click' && step.capture.pages === undefined)).toHaveLength(1)
  })

  test('a read under a name already used is sent back before anything runs', async () => {
    const h = await start([openEach, readSalary, readSalary, led({ action: { kind: 'extract', target: 'e4', value: 'town' } })])
    await rests()
    expect(JSON.stringify(h.sentTurnLists)).toContain('the name \\"salary\\" is already used')
    expect((await session()).log.map((step) => (step.type === 'extract' ? step.set : step.type))).toEqual(['click', 'salary', 'town'])
  })

  test('result pages can be taken back with "Undo"; the repeat stays (6.3)', async () => {
    const h = await closedRepeat([pages])
    await rests()
    const before = (await session()).log.length
    expect((await h.service.ledAction('undo')).ok).toBe(true)
    const { log } = await session()
    expect(log).toHaveLength(before - 1)
    expect(log.some((step) => step.capture.pages !== undefined)).toBe(false)
    expect(log.some((step) => step.capture.endsEach === true)).toBe(true)
  })

  test('a list that is not found on the next page is said, and the repeat is kept (6.3)', async () => {
    const h = await closedRepeat([pages, finished], { matches: [3, 0] })
    await asked(h, 'Is something missing?')
    expect((await session()).log.some((step) => step.capture.pages !== undefined)).toBe(false)
    expect((await session()).notice).toContain('the list of items was not found')
    expect(lastTurn(h)).toContain('cannot be used')
  })

  test('a saving step of a finished repeat is not dropped: the AI is told to change its kind of file instead', async () => {
    const h = await closedRepeat([led({ drop: { step: 3 } }), finished])
    await asked(h, 'Is something missing?')
    expect(JSON.stringify(h.sentTurnLists.at(-1))).toContain('saves inside a repeat that is finished')
    expect((await session()).log.filter((step) => step.type === 'collect')).toHaveLength(1)
  })

  test('without Google every turn says so, and asking for a Sheet of saved values is sent back', async () => {
    const h = await closedRepeat([led({ save: { values: ['salary'], kind: 'sheet' } }), finished])
    await asked(h, 'Is something missing?')
    expect(lastTurn(h)).toContain('cannot save to Google Drive')
    expect(JSON.stringify(h.sentTurnLists.at(-1))).toContain('these values are saved already, into a CSV file')
  })

  test('with Google, the same values with another kind of file open the card to change where they go', async () => {
    const global = globalThis as { GOOGLE_ENABLED?: boolean }
    global.GOOGLE_ENABLED = true
    try {
      const h = await closedRepeat([led({ save: { values: ['salary'], kind: 'sheet' } })])
      const state = await waitForState((s) => s?.saving != null, 'the saving card again')
      expect(state.saving).toMatchObject({ destination: 'new_sheet', changing: true, ticked: ['salary', 'page_url'] })
      expect(lastTurn(h)).not.toContain('cannot save to Google Drive')
    } finally {
      delete global.GOOGLE_ENABLED
    }
  })

  test('saving opens the card with the wanted value ticked; the AI names no file (6.4)', async () => {
    const h = await start([readSalary, led({ save: { values: ['title'] } }), save])
    const state = await waitForState((s) => s?.saving != null, 'the saving card')
    expect(state.saving).toMatchObject({ destination: 'csv', ticked: ['salary'] })
    expect((await session()).log.some((step) => step.type === 'collect')).toBe(false)
    h.answers.push(finished)
    expect((await h.service.confirmSaving()).ok).toBe(true)
    await asked(h, 'Is something missing?')
    expect((await session()).log.filter((step) => step.type === 'collect')).toHaveLength(1)
  })

  test('the AI saves the address and the date without reading them from the page', async () => {
    const h = await start([readSalary, led({ save: { values: ['salary', 'page_url', 'run_date'] } })])
    const state = await waitForState((s) => s?.saving != null, 'the saving card')
    expect(state.saving?.ticked).toEqual(['salary', 'page_url', 'run_date'])
    expect(h.sentTurnLists.flat().map((turn) => turn.content).join('\n')).not.toContain('were not read where they can be saved')
  })

  test('"finished" too early is sent back: nothing to save, then values not saved (6.6)', async () => {
    const h = await start([finished, readSalary, finished, finished])
    await asked(h, 'Is something missing?')
    const turns = JSON.stringify(h.sentTurnLists.at(-1))
    expect(turns).toContain('the job is not finished')
    expect(turns).toContain('read and are not saved')
  })

  test('"Something is missing" goes on with the user\'s words, and "That\'s everything" ends (6.6)', async () => {
    const h = await start([readSalary, finished, finished, led({ action: { kind: 'extract', target: 'e4', value: 'town' } })])
    await asked(h, 'Is something missing?')
    await h.service.rejectStep('I also need the town')
    expect((await h.service.state())?.led?.help?.reason).toBe('missing')
    await h.service.ledAction('send', 'I also need the town')
    await rests()
    expect((await session()).log.map((step) => (step.type === 'extract' ? step.set : step.type))).toEqual(['salary', 'town'])

    const done = await start([readSalary, finished, finished])
    await asked(done, 'Is something missing?')
    expect((await done.service.finish(true)).ok).toBe(true)
    expect((await session()).status).toBe('standing-questions')
  })

  test('a failed test run goes back and the AI is asked again with the reason (6.7)', async () => {
    const h = await start([readSalary, finished, finished, readSalary])
    await asked(h, 'Is something missing?')
    await h.service.finish(true)
    await saveBuilderSession({ ...(await session()), status: 'replay-failed', lastReport: { step: 'Read “salary”', stepId: 's1', check: 'elementPresent', message: 'the value was not found' } as never })
    expect((await h.service.fixReplay()).ok).toBe(true)
    await rests()
    expect(h.sentTurnLists[3]?.at(-1)?.content).toContain('the value was not found')
    // The failed step went, and the AI made it again.
    expect((await session()).log).toHaveLength(1)
  })
})

describe('the AI looks before it asks (add-ai-led-building 9)', () => {
  const led = (answer: Record<string, unknown>): string => ['```json', JSON.stringify({ say: 'Next', ...answer }), '```'].join('\n')
  const money = { moves: false, why: 'opens a page' }
  const LIST = { locator: 'css=ul > li > a', count: 6, names: ['1', '2', '3', '4', '5', '6'] }
  const ad = (n: number): string => `https://portal.example/ad/${n}`
  /** Ads 3 and 5 are in English; ad 4 is part time. */
  const FIELDS: Record<number, Record<string, string>> = {
    1: { 'Töö tüüp': 'täistööaeg', Asukoht: 'Tallinn' },
    2: { 'Töö tüüp': 'täistööaeg', Asukoht: 'Tartu' },
    3: { 'Job type': 'Full-time', Location: 'Narva' },
    4: { 'Töö tüüp': 'osaline tööaeg', Asukoht: 'Pärnu' },
    5: { 'Job type': 'Full-time', Location: 'Viljandi' },
    6: { 'Töö tüüp': 'täistööaeg', Asukoht: 'Valga' },
  }
  const openEach = led({ action: { kind: 'click', target: 'e1', each: true, money } })
  const readType = led({ action: { kind: 'extract', target: 'e4', value: 'job_type' } })
  const look = led({ lookAround: { value: 'job_type' } })
  const lookEnglish = led({ lookAround: { value: 'job_type', names: ['Job type'] } })
  const fullTime = led({ onlyWhen: { value: 'job_type', names: ['Töö tüüp', 'Job type'], texts: ['täistööaeg', 'Full-time'] } })
  const itemDone = led({ itemDone: true })

  async function start(answers: string[], fields = FIELDS): Promise<Harness> {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    const base = h.deps.sendToTab
    const shown = (): Record<string, string> => fields[Number(/\/ad\/(\d+)/.exec(h.page.url)?.[1] ?? 0)] ?? {}
    h.service = h.rebuild({
      settleMs: 0,
      sendToTab: async (tab, message) => {
        if (message.type === 'builder-fields') return { type: 'builder-fields-result', fields: Object.entries(shown()).map(([caption, value]) => ({ caption, value })) }
        const reply = await base(tab, message)
        if (message.type === 'builder-highlight-proposal') {
          if (message.id === 'e1') return { ...(reply as object), similar: LIST }
          if (message.id === 'e4') return { ...(reply as object), locators: [{ locator: 'beside=Töö tüüp', matches: 1 }, { locator: 'css=aside > div', matches: 1 }, { locator: 'pos=1,2', matches: 1 }] }
          if (message.id === 'e3') return { ...(reply as object), href: ad(5) }
          if (message.id === 'e2') return { ...(reply as object), locators: [{ locator: 'role=heading[name=Job details]', matches: 1 }, { locator: 'pos=1,1', matches: 1 }] }
        }
        if (message.type === 'builder-check-expect') return { type: 'builder-check-expect-result', checks: [{ check: 'elementPresent', passed: true }], url: START_URL }
        return reply
      },
      runStep: async (_tab, request) => {
        h.runCalls.push({ kind: request.kind, locators: request.locators, ...(request.url !== undefined ? { url: request.url } : {}) })
        if (request.kind === 'navigate') return { ok: true, matchCount: 1, url: request.url as string, checks: [] }
        if (request.kind === 'click') {
          const n = /^nth=(\d+)\|/.exec(request.locators[0] ?? '')?.[1]
          if (n === undefined && request.locators[0] === 'css=#e3' && h.page.url !== ad(1)) return { ok: false, error: 'not-found' }
          return { ok: true, matchCount: 1, url: n !== undefined ? ad(Number(n)) : request.locators[0] === 'css=#e3' ? h.page.url : ad(1), checks: [{ check: 'textVisible', passed: true }] }
        }
        if (request.locators[0] === 'role=heading[name=Job details]') return { ok: true, matchCount: 1, url: h.page.url, checks: [{ check: 'elementPresent', passed: true }], extracted: [{ name: request.extractName as string, value: 'Job details' }] }
        const value = request.locators.filter((locator) => locator.startsWith('beside=')).map((locator) => shown()[locator.slice('beside='.length)]).find((text) => text !== undefined)
        if (value === undefined) return { ok: false, error: 'not-found' }
        return { ok: true, matchCount: 1, url: h.page.url, checks: [{ check: 'elementPresent', passed: true }], extracted: [{ name: request.extractName as string, value }] }
      },
    })
    h.answers.push(...answers)
    expect((await h.service.start(startInput())).ok).toBe(true)
    return h
  }

  const session = async (): Promise<BuilderSessionState> => (await loadBuilderSession()) as BuilderSessionState
  const lastTurn = (h: Harness): string => h.sentTurnLists.at(-1)?.at(-1)?.content ?? ''
  const allTurns = (h: Harness): string => (h.sentTurnLists.at(-1) ?? []).filter((turn) => turn.role === 'user').map((turn) => turn.content).join('\n')
  const opened = (answers: string[], fields = FIELDS): Promise<Harness> => start([openEach, readType, ...answers], fields)
  const doneLines = async (h: Harness): Promise<string[]> => ((await h.service.state())?.led?.done ?? []).map((entry) => entry.line)

  test('two languages become one step: the field is found under both captions, with the texts the AI chose', async () => {
    const h = await opened([look, lookEnglish, fullTime])
    await rests()
    // Looking added nothing, and the stored pages answered the second look.
    const { log } = await session()
    expect(log).toHaveLength(2)
    expect(h.runCalls.filter((call) => call.locators[0]?.startsWith('nth='))).toHaveLength(5)
    expect(h.page.url).toBe(ad(1))
    const read = log[1]
    expect(read?.type === 'extract' && read.target?.locators).toEqual(['beside=Töö tüüp', 'beside=Job type'])
    expect(read?.capture.condition).toMatchObject({ join: 'any', otherwise: 'skip', comparisons: [{ is: 'equals', value: 'täistööaeg' }, { is: 'equals', value: 'Full-time' }] })
    expect((await h.service.state())?.led?.question).toBeNull()
    expect((await doneLines(h)).at(-1)).toBe('Only items where the job type says “täistööaeg” or “Full-time” are done.')
  })

  test('with the check in force, "itemDone" ends the repeat by itself', async () => {
    await opened([look, lookEnglish, fullTime, itemDone])
    await rests()
    const { log } = await session()
    expect(log).toHaveLength(3)
    expect(log[2]?.capture.endsEach).toBe(true)
  })

  test('the AI hears the texts of this field only; of pages without it, the captions', async () => {
    const h = await opened([look, lookEnglish, fullTime])
    await rests()
    const told = allTurns(h)
    expect(told).toContain('"täistööaeg" on 3')
    expect(told).toContain('On 2 of them there is no such field')
    expect(told).toContain('"Job type"')
    expect(told).toContain('"Full-time" on 2')
    for (const town of ['Tartu', 'Narva', 'Pärnu', 'Viljandi', 'Valga']) expect(told).not.toContain(town)
  })

  test('a text that was not found is refused and decides nothing', async () => {
    const invented = led({ onlyWhen: { value: 'job_type', names: ['Töö tüüp'], texts: ['täiskoht'] } })
    const part = led({ onlyWhen: { value: 'job_type', names: ['Töö tüüp'], texts: ['osaline tööaeg'] } })
    const h = await opened([look, invented, part, itemDone])
    await rests()
    expect(allTurns(h)).toContain('these texts were not found: "täiskoht"')
    expect((await session()).log[1]?.capture.condition).toMatchObject({ comparisons: [{ value: 'osaline tööaeg' }] })
    // The next steps are made on an item that counts.
    expect(h.runCalls.some((call) => call.locators[0] === `nth=4|${LIST.locator}`)).toBe(true)
  })

  test('a value read from a heading cannot be looked at: the AI is told which step to drop, and reads the field by its caption', async () => {
    const readHeading = led({ action: { kind: 'extract', target: 'e2', value: 'job_type' } })
    const h = await start([openEach, readHeading, lookEnglish, led({ drop: { step: 2 } }), readType, look, lookEnglish, fullTime])
    await rests()
    expect(allTurns(h)).toContain('Answer "drop" for step 2, then read the field with an extract step on its caption entry')
    expect((await doneLines(h)).some((line) => line.startsWith('I took a step out of the workflow:') && line.includes('Search'))).toBe(true)
    const { log } = await session()
    expect(log).toHaveLength(2)
    expect(log[1]?.capture.condition).toBeDefined()
  })

  test('reading a name again says which step has it and that it can be dropped', async () => {
    const h = await opened([readType, led({ drop: { step: 2 } })])
    await rests()
    expect(allTurns(h)).toContain('already used by confirmed step 2')
    expect(allTurns(h)).toContain('answer "drop" for step 2 first')
    expect((await session()).log).toHaveLength(1)
  })

  test('asking the user for the words is sent back once with "look first"', async () => {
    const ask = led({ questions: ['Which words mean full-time?'] })
    const h = await opened([ask, look, lookEnglish, fullTime])
    await rests()
    expect(allTurns(h)).toContain('the user does not know how the site words "job_type"')
  })

  test('onlyWhen without looking is sent back', async () => {
    const h = await opened([fullTime, look, lookEnglish, fullTime])
    await rests()
    expect(allTurns(h)).toContain('answer "lookAround" with "job_type" first')
  })

  test('the user goes back to the list and points at an English item: it is looked at, and no step is made', async () => {
    const clickExample = led({ action: { kind: 'click', target: 'e3', money } })
    const h = await opened([led({ stuck: { looked: 'the English words' } }), clickExample, look, lookEnglish, fullTime])
    await waitForState((s) => s?.status === 'pick', 'the help card')
    h.page.url = START_URL
    await h.service.handlePickedReport(entryOf('e3') ?? null, (await session()).sessionId)
    expect((await h.service.ledAction('send', 'this one is in English')).ok).toBe(true)
    await rests()
    expect(allTurns(h)).toContain('looked at 6 items')
    expect((await session()).log).toHaveLength(2)
    expect(h.runCalls.some((call) => call.kind === 'navigate' && call.url === ad(5))).toBe(true)
    expect(h.page.url).toBe(ad(1))
    // The id of the pointed element was right in one outline only.
    const demands = (h.sentTurnLists.at(-1) ?? []).filter((turn) => turn.content.includes('the user pointed at element'))
    expect(demands).toHaveLength(1)
    expect(lastTurn(h)).toContain('— the user pointed at “Payment history”')
  })

  test('a step that works on this item only is found before the repeat ends, and is taken out', async () => {
    const onlyHere = led({ action: { kind: 'click', target: 'e3', money } })
    const h = await opened([look, lookEnglish, fullTime, onlyHere, itemDone, led({ drop: { step: 3 } }), itemDone])
    await rests()
    expect(allTurns(h)).toContain('worked on none of them')
    expect((await doneLines(h)).some((line) => line.startsWith('I took a step out of the workflow:') && line.includes('Payment history'))).toBe(true)
    const { log } = await session()
    expect(log).toHaveLength(3)
    expect(log[2]?.capture.endsEach).toBe(true)
    expect(log.some((step) => step.capture.a11y?.name === 'Payment history')).toBe(false)
  })

  test('the saving card ticks the address of each item, and says when Google is missing', async () => {
    const h = await opened([led({ save: { values: ['job_type'], kind: 'sheet' } })])
    await waitForState((s) => s?.saving !== undefined && s.saving !== null, 'the saving card')
    const state = await session()
    expect(state.saving?.ticked).toEqual(['job_type', 'page_url'])
    if (state.saving?.destination === 'csv') expect(state.notice).toContain('cannot save to Google')
    void h
  })
})

describe('the AI leads a change and an edit (add-ai-led-building 7.2)', () => {
  const led = (answer: Record<string, unknown>): string => ['```json', JSON.stringify({ say: 'Next', ...answer }), '```'].join('\n')
  const open = (target: string): string => led({ action: { kind: 'click', target, money: { moves: false, why: 'opens a page' } } })
  const lastTurn = (h: Harness): string => h.sentTurnLists.at(-1)?.at(-1)?.content ?? ''

  test('a confirmed step is changed with the same cards', async () => {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    h.answers.push(open('e1'))
    await h.service.start(startInput())
    await rests()

    await h.service.ledAction('show-me')
    expect((await h.service.changeStep('s1')).ok).toBe(true)
    expect((await h.service.state())?.led?.help?.reason).toBe('change')
    h.answers.push(open('e3'))
    expect((await h.service.ledAction('send', 'the payment history instead')).ok).toBe(true)
    const state = await waitForState((s) => s?.status === 'pick' && s.change === undefined, 'the changed workflow')
    expect(state.log).toHaveLength(1)
    expect(state.log[0]?.capture.a11y?.name).toBe('Payment history')
    expect(lastTurn(h)).toContain('CHANGING a confirmed step')
  })

  test('an edit of an approved workflow goes on led after the AI said where it begins', async () => {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    h.editBaseline = { doc: editBaselineDoc(), nextVersion: 3 }
    h.answers.push(continuationAnswer(1), open('e3'))
    expect((await h.service.start({ ...editStartInput(), editRequest: 'open the payment history too' })).ok).toBe(true)
    if ((await loadBuilderSession())?.status === 'first-request') await h.service.sendRequest()
    const state = await rests()
    expect(h.sentTurnLists[1]?.at(-1)?.content).toContain('open the payment history too')
    // The step before the change, from the approved version, and the new one.
    expect(state.log).toHaveLength(2)
    expect(state.log[1]?.capture.a11y?.name).toBe('Payment history')
  })
})


/* ------------------------------------------------------------------ */
/* The AI acts and investigates on its own                             */
/* (change ai-acts-and-investigates-on-its-own)                        */
/* ------------------------------------------------------------------ */

describe('the AI acts and investigates on its own', () => {
  const led = (answer: Record<string, unknown>): string => ['```json', JSON.stringify({ say: 'Next', ...answer }), '```'].join('\n')
  const money = { moves: false, why: 'opens a page' }
  const PAYS = { moves: true, why: 'it starts a transfer' }
  const click = (target: string, extra: Record<string, unknown> = {}): string => led({ action: { kind: 'click', target, money, ...extra } })
  const read = (target: string, value: string, extra: Record<string, unknown> = {}): string => led({ action: { kind: 'extract', target, value, ...extra } })
  const itemDone = led({ itemDone: true })
  const NEXT_PAGE = 'https://portal.example/reports'
  const ROWS = 'css=ul > li > a'
  const LIST = { locator: ROWS, count: 6, names: ['1', '2', '3', '4', '5', '6'] }

  const worked = (request: BuilderRunRequest): BuilderRunOutcome => ({
    ok: true,
    matchCount: 1,
    url: request.kind === 'navigate' && request.url !== undefined ? request.url : NEXT_PAGE,
    checks: [{ check: 'elementPresent', passed: true }],
    ...(request.kind === 'extract' && request.extractName !== undefined ? { extracted: [{ name: request.extractName, value: '2000 euros' }] } : {}),
  })
  const notThere: BuilderRunOutcome = { ok: false, error: 'not-found', checks: [] }

  interface Script {
    goal?: string
    /** Changes a reply of the scripted frame. */
    frame?: (message: BuilderToContent, reply: unknown) => unknown
    /** What a step does; undefined: it works. */
    run?: (request: BuilderRunRequest, number: number) => BuilderRunOutcome | Promise<BuilderRunOutcome> | undefined
    deps?: Partial<BuilderSessionDeps>
    retryMs?: number
    /** Holds the answer to the AI request of this number (1 = the first) until it is released. */
    hold?: { request: number; until: Promise<void> }
  }

  async function acting(answers: string[], script: Script = {}) {
    const h = harness({ settleMs: 0 })
    await updateSettings({ ledBuilding: true })
    const base = h.deps
    const requests: BuilderRunRequest[] = []
    const messages: BuilderToContent[] = []
    const contexts: Array<{ afterFailure?: boolean }> = []
    let asked = 0
    const overrides: Partial<BuilderSessionDeps> = {
      settleMs: 0,
      retryMs: script.retryMs ?? 0,
      sendToTab: async (tab, message) => {
        messages.push(message)
        const reply = await base.sendToTab(tab, message)
        return script.frame === undefined ? reply : script.frame(message, reply)
      },
      runStep: async (_tab, request) => {
        requests.push(request)
        return (await script.run?.(request, requests.length)) ?? worked(request)
      },
      createProvider: async (provider, context) => {
        contexts.push(context)
        const inner = await base.createProvider(provider, context)
        return {
          send: async (turns) => {
            asked += 1
            const number = asked
            const answer = await inner.send(turns)
            if (script.hold?.request === number) await script.hold.until
            return answer
          },
        }
      },
      ...script.deps,
    }
    h.service = h.rebuild(overrides)
    h.answers.push(...answers)
    expect((await h.service.start({ ...startInput(), ...(script.goal !== undefined ? { goal: script.goal } : {}) })).ok).toBe(true)
    return { h, requests, messages, contexts, overrides }
  }

  const session = async (): Promise<BuilderSessionState> => (await loadBuilderSession()) as BuilderSessionState
  const turn = (h: Harness, request: number): string => h.sentTurnLists[request]?.at(-1)?.content ?? ''
  const lastTurn = (h: Harness): string => h.sentTurnLists.at(-1)?.at(-1)?.content ?? ''
  const done = async (h: Harness) => (await h.service.state())?.led?.done ?? []
  const asks = (): Promise<BuilderSessionState> => waitForState((s) => s?.status === 'approval', 'the question')
  const later = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50))
  async function until(holds: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 3_000
    while (!holds()) {
      if (Date.now() > deadline) throw new Error(`never ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  function gate(): { wait: Promise<void>; open: () => void } {
    let open: () => void = () => {}
    const wait = new Promise<void>((resolve) => (open = resolve))
    return { wait, open }
  }
  const highlighted = (change: (reply: Record<string, unknown>, id: string) => Record<string, unknown>) => (message: BuilderToContent, reply: unknown): unknown =>
    message.type === 'builder-highlight-proposal' ? change(reply as Record<string, unknown>, message.id) : reply
  const named = (name: string, nearby = '') => highlighted((reply, id) => ({ ...reply, entry: { id, role: 'button', name, nearby }, webLink: false }))

  describe('what runs by itself, and what still needs the user', () => {
    test('an element that was not sent to the AI is refused, although the page would find it', async () => {
      const { h, requests, messages } = await acting([click('e999'), click('e2')])
      await rests()
      expect(messages.some((message) => message.type === 'builder-highlight-proposal' && message.id === 'e999')).toBe(false)
      expect(turn(h, 1)).toContain('"e999" is not in the latest outline')
      expect(requests).toHaveLength(1)
    })

    test('a form: the user’s word is typed and the button pressed without a question', async () => {
      const { h, requests } = await acting([led({ action: { kind: 'type', target: 'e4', text: 'invoice' } }), click('e2')])
      await rests()
      expect(requests.map((request) => [request.kind, request.value])).toEqual([['type', 'invoice'], ['click', undefined]])
      expect((await done(h)).map((entry) => entry.line)).toEqual(['I typed “invoice” into “Query”.', 'I pressed “Search”.'])
      const state = await session()
      expect(state.log.map((step) => step.type)).toEqual(['type', 'click'])
      expect(await loadMappingEntries(state.workflowId)).toMatchObject({ text_1: { value: 'invoice' } })
    })

    test('words the user did not write are never typed', async () => {
      const { h, requests } = await acting([led({ action: { kind: 'type', target: 'e4', text: 'hunter2' } })])
      await rests()
      expect(requests).toEqual([])
      expect(turn(h, 1)).toContain('the user did not write "hunter2"')
      expect((await session()).log).toEqual([])
    })

    test.each([{ text: 'invoice' }, { value: 'pin' }])('nothing is ever typed into a password field (%o)', async (what) => {
      const { h, requests } = await acting([led({ action: { kind: 'type', target: 'e4', ...what } })], { frame: highlighted((reply) => ({ ...reply, password: true })) })
      await rests()
      expect(requests).toEqual([])
      expect(turn(h, 1)).toContain('that is a password field')
    })

    test('a value only the user knows is asked for, and typed at once when given', async () => {
      const { h, requests } = await acting([led({ action: { kind: 'type', target: 'e4', value: 'account_number' } })])
      await waitForState((s) => s?.status === 'value', 'the value question')
      expect(requests).toEqual([])
      expect((await h.service.setValue('EE12')).ok).toBe(true)
      await rests()
      expect(requests.map((request) => [request.kind, request.value])).toEqual([['type', 'EE12']])
      expect((await session()).log).toHaveLength(1)
    })

    test('a link to another site is asked first, and "Yes" opens it', async () => {
      const { h, requests } = await acting([click('e1')], { frame: highlighted((reply) => ({ ...reply, href: 'https://other.example/x' })) })
      await asks()
      expect(requests).toEqual([])
      expect((await h.service.approveStep()).ok).toBe(true)
      await rests()
      expect(requests).toHaveLength(1)
      expect((await session()).log).toHaveLength(1)
    })

    test('a download that needs Chrome’s permission: the panel asks for it and the AI waits', async () => {
      const { h, requests } = await acting([led({ action: { kind: 'download', target: 'e1', money } })], {
        deps: { downloadsGranted: async () => false, downloadStartedSince: async () => 'no-permission' },
      })
      await waitForState((s) => s?.status !== 'proposing' && s?.status !== 'running', 'the AI waiting')
      // The permission can only be asked from a click on the panel, before the step runs.
      expect(requests).toEqual([])
      expect((await h.service.state())?.status).toBe('approval')
      // The card asks Chrome for the access with the click on "Yes".
      expect((await h.service.state())?.needsDownloads).toBe(true)
    })
  })

  describe('payments (spec: judged by the AI, and by the fixed check)', () => {
    test('a step the AI judged to move money waits for one "Yes", is pressed once and is never a step', async () => {
      const pay = click('e2', { money: PAYS })
      const { h, requests } = await acting([pay, pay], { frame: named('Teosta ülekanne') })
      await asks()
      const view = (await h.service.state())?.led
      expect(view?.ask).toBe('pay')
      expect(view?.question).toBe('I want to press “Teosta ülekanne”. This may spend money. Should I?')
      expect(requests).toEqual([])

      expect((await h.service.approveStep()).ok).toBe(true)
      await waitForState((s) => s?.status === 'approval' && h.sentTurnLists.length === 2, 'the second payment question')
      expect(requests).toEqual([expect.objectContaining({ kind: 'click', payment: '' })])
      expect((await h.service.state())?.led?.question).toContain('I already pressed “Teosta ülekanne” once')
      expect((await session()).log).toEqual([])
      expect(await done(h)).toEqual([{ line: 'I pressed “Teosta ülekanne”, as you allowed. It is not part of the workflow.', changed: true }])
      expect(turn(h, 1)).toContain('Never press it again')
    })

    test.each(['click', 'download'])('a clear payment button waits for "Yes" also when the AI judged it harmless (%s), and "No" presses nothing', async (kind) => {
      const { h, requests } = await acting([led({ action: { kind, target: 'e5', money } })])
      await asks()
      expect((await h.service.state())?.led?.ask).toBe('pay')
      expect(requests).toEqual([])
      expect((await h.service.rejectStep()).ok).toBe(true)
      expect(requests).toEqual([])
      expect((await session()).log).toEqual([])
      expect((await h.service.state())?.led?.help?.reason).toBe('no')
    })

    test.each(['Payment history', 'Payment specialist'])('“%s”, judged harmless, runs without a question', async (name) => {
      const { requests } = await acting([click('e3')], { frame: highlighted((reply, id) => ({ ...reply, entry: { id, role: 'link', name, nearby: '' } })) })
      await rests()
      expect(requests).toHaveLength(1)
      expect((await session()).log).toHaveLength(1)
    })

    test('payment words beside a button do not make it a payment button', async () => {
      const { requests } = await acting([click('e2')], { frame: named('Download PDF', 'Payment due') })
      await rests()
      expect(requests).toHaveLength(1)
      expect(requests[0]?.payment).toBeUndefined()
    })

    test('a click without a judgement does not run, and the next turn asks for it', async () => {
      const { h, requests } = await acting([led({ action: { kind: 'click', target: 'e2' } })])
      await rests()
      expect(requests).toEqual([])
      expect(turn(h, 1)).toContain('money')
      expect((await session()).log).toEqual([])
    })

    test('a button that starts a download, judged harmless, runs without a question', async () => {
      const { requests } = await acting([led({ action: { kind: 'download', target: 'e2', money } })], { frame: named('Get the file') })
      await rests()
      expect(requests.map((request) => request.kind)).toEqual(['download'])
      expect((await session()).log.map((step) => step.type)).toEqual(['download'])
    })

    test('one question never covers a payment for every item', async () => {
      const { h, requests } = await acting([click('e5', { each: true })])
      await rests()
      expect(requests).toEqual([])
      expect(turn(h, 1)).toContain('one question covers one payment')
    })

    test('a button that took a payment name after it was chosen is not pressed without a "Yes"', async () => {
      const { h, requests } = await acting([click('e2')], { run: (_request, number) => (number === 1 ? { ok: false, notPressed: true, paymentButton: 'Buy now', paymentLabel: 'Buy now\nBuy now', checks: [] } : undefined) })
      await asks()
      expect((await h.service.state())?.led?.question).toContain('“Buy now”')
      expect(requests).toHaveLength(1)
      expect(requests[0]?.payment).toBeUndefined()
      expect((await h.service.approveStep()).ok).toBe(true)
      await rests()
      expect(requests[1]?.payment).toBe('Buy now\nBuy now')
      expect((await session()).log).toEqual([])
    })

    test('one payment button in a group: it is not clicked, the panel names it and there is no repeat', async () => {
      const { h, requests } = await acting([click('e1', { each: true })], {
        frame: highlighted((reply) => ({ ...reply, similar: { ...LIST, paymentButtons: ['Pay now'] } })),
      })
      await rests()
      expect(requests).toEqual([])
      expect((await session()).log).toEqual([])
      const view = await h.service.state()
      expect(JSON.stringify([view?.notice, view?.led])).toContain('Pay now')
    })
  })

  describe('what the review found: restarts, other sites, payments and typed values', () => {
    const PAY = click('e2', { money: PAYS })
    const ELSEWHERE = 'https://evil.example/form?order=1'
    const waits = (): Promise<BuilderSessionState> => waitForState((s) => s?.status === 'next-step' && s.ledHelp !== undefined, 'the AI waiting for the user')
    /** The page the frame and the tab report; a test moves it. */
    const wandering = (page: { url: string }) => (message: BuilderToContent, reply: unknown): unknown =>
      message.type === 'builder-page-status' ? { ...(reply as object), url: page.url } : reply

    test('"Stop" that wakes a restarted worker is not undone by the reattach running beside it', async () => {
      const stuck = gate()
      const { h, requests, overrides } = await acting([click('e2'), click('e2')], { hold: { request: 1, until: stuck.wait } })
      await until(() => h.sentTurnLists.length === 1, 'asked the AI')
      const revived = h.rebuild(overrides)
      await Promise.all([revived.reattach(), revived.stop()])
      await later()
      expect(h.sentTurnLists).toHaveLength(1)
      expect(requests).toEqual([])
      expect((await session()).ledHelp?.reason).toBe('stopped')
      stuck.open()
      await later()
      expect(requests).toEqual([])
    })

    test('a restart while a payment button is pressed: the AI does not go on, and the payment is not asked as new', async () => {
      // What a worker that died mid-press would find in storage: the session as written before the press.
      let stored: BuilderSessionState | undefined
      const { h, overrides } = await acting([PAY, PAY], {
        frame: named('Teosta ülekanne'),
        run: (_request, number) => (number === 1 ? loadBuilderSession().then((found) => ((stored = found as BuilderSessionState), notThere)) : undefined),
      })
      await asks()
      expect((await h.service.approveStep()).ok).toBe(true)
      await until(() => stored !== undefined, 'pressed')
      await later()
      expect(stored).toMatchObject({ pendingProposal: null, ledPaying: { name: 'Teosta ülekanne' } })
      const asked = h.sentTurnLists.length
      await saveBuilderSession(stored as BuilderSessionState)
      await h.rebuild(overrides).reattach()
      const after = await session()
      expect(after.status).toBe('next-step')
      expect(after.ledHelp?.looked).toContain('It may have happened already')
      expect(after.ledPaid?.name).toBe('Teosta ülekanne')
      expect(after.ledDone?.at(-1)?.line).toContain('I may have pressed “Teosta ülekanne”')
      expect(h.sentTurnLists).toHaveLength(asked)
    })

    test.each([
      ['a page that never answered', { ok: false, error: 'the page did not answer', checks: [] }],
      ['no answer at all', { ok: false, checks: [] }],
    ])('a payment with %s is told as perhaps made, and the AI waits', async (_what, outcome) => {
      const { h, requests } = await acting([PAY, PAY], { frame: named('Teosta ülekanne'), run: () => outcome })
      await asks()
      expect((await h.service.approveStep()).ok).toBe(true)
      await waits()
      expect(requests).toHaveLength(1)
      expect(h.sentTurnLists).toHaveLength(1)
      const view = (await h.service.state())?.led
      expect(view?.help?.looked).toContain('Check whether the payment went through')
      expect((await done(h)).at(-1)?.line).toContain('not known whether it went through')
      expect((await session()).ledFailed).toBeUndefined()
    })

    test('a tab a payment opens stays open, and the AI waits', async () => {
      const closed: number[] = []
      const base = harness().deps.tabs
      const { h } = await acting([PAY, PAY], {
        frame: named('Teosta ülekanne'),
        run: () => ({ ok: true, checks: [], openedTab: { tabId: 99, url: 'https://bank.example/confirm' } }),
        deps: { tabs: { ...base, remove: async (tabId) => void closed.push(tabId) } },
      })
      await asks()
      expect((await h.service.approveStep()).ok).toBe(true)
      await waits()
      expect(closed).toEqual([])
      expect((await h.service.state())?.led?.help?.looked).toContain('opened a new tab')
      expect(h.sentTurnLists).toHaveLength(1)
    })

    test('a payment the page’s own list does not know is still named in the question', async () => {
      const { h } = await acting([PAY], { frame: highlighted((reply, id) => ({ ...reply, entry: { id, role: 'button', name: 'Teosta ülekanne', nearby: '' }, webLink: false, paymentName: null })) })
      await asks()
      expect((await h.service.state())?.led?.question).toBe('I want to press “Teosta ülekanne”. This may spend money. Should I?')
    })

    test('a button that moves the tab to another site: the user is asked, and nothing there is read or pressed', async () => {
      const page = { url: START_URL }
      const { h, requests } = await acting([click('e2'), click('e2')], {
        frame: wandering(page),
        run: () => ((page.url = ELSEWHERE), { ok: true, url: ELSEWHERE, checks: [] }),
      })
      await asks()
      expect((await session()).pendingProposal?.leavesTo).toBe('evil.example')
      expect(requests).toHaveLength(1)
      expect(h.sentTurnLists).toHaveLength(1)
    })

    test('a tab that drifted to another site before a step: the step is not run there', async () => {
      const page = { url: START_URL }
      const { h, requests } = await acting([click('e2'), click('e2')], {
        frame: (message, reply) => {
          if (message.type === 'builder-highlight-proposal') page.url = ELSEWHERE
          return wandering(page)(message, reply)
        },
      })
      await waits()
      expect(requests).toEqual([])
      expect((await h.service.state())?.led?.help?.looked).toContain('evil.example')
      expect(h.sentTurnLists).toHaveLength(1)
    })

    test('a value read off a page is never typed back into one', async () => {
      const masked = (message: BuilderToContent, reply: unknown): unknown =>
        message.type === 'builder-outline' ? { ...(reply as object), masking: [{ placeholderName: 'v1', type: 'text', value: 'EE471000001020145685' }] } : reply
      for (const value of ['{{v1}}', 'v1']) {
        const { h, requests } = await acting([led({ action: { kind: 'type', target: 'e4', value } })], { frame: masked })
        await rests()
        expect(requests).toEqual([])
        expect(turn(h, 1)).toContain('is not something the user gave')
      }
    })

    test('a tab a try opened is told by its site only', async () => {
      const { h } = await acting([click('e1', { try: true })], {
        run: () => ({ ok: true, checks: [], openedTab: { tabId: 99, url: 'https://other.example/reset/SECRET-TOKEN' } }),
        deps: { tabs: { ...harness().deps.tabs, remove: async () => {} } },
      })
      await rests()
      expect(turn(h, 1)).toContain('It opened a new tab (other.example)')
      expect(turn(h, 1)).not.toContain('SECRET-TOKEN')
    })
  })

  describe('trying, and changing something', () => {
    test('a try runs, is listed as a try and is not added', async () => {
      const { h, requests } = await acting([click('e1', { try: true })])
      await rests()
      expect(requests).toHaveLength(1)
      expect((await session()).log).toEqual([])
      expect(await done(h)).toEqual([{ line: 'Tried: I opened “Reports”.', tried: true }])
      expect(turn(h, 1)).toContain('That was a try')
      expect(turn(h, 1)).toContain('PAGE OUTLINE')
    })

    test('at most 10 tries until a step is kept; then the count starts again', async () => {
      const tried = click('e1', { try: true })
      const { h, requests } = await acting([...Array<string>(11).fill(tried), click('e3'), tried])
      await rests()
      expect(turn(h, 11)).toContain('you tried 10 times')
      // Ten tries, the kept step and one more try.
      expect(requests).toHaveLength(12)
      expect((await session()).log).toHaveLength(1)
      expect((await done(h)).filter((entry) => entry.tried === true)).toHaveLength(11)
    })

    test('a try that reads tells the AI how much was found, never the value', async () => {
      const { h } = await acting([read('e4', 'salary', { try: true })])
      await rests()
      expect(turn(h, 1)).toContain('The read found 10 characters')
      expect(JSON.stringify(h.sentTurnLists)).not.toContain('2000 euros')
      expect((await session()).log).toEqual([])
    })

    test('a step that changes something runs, is marked and is no part of the workflow', async () => {
      const { h, requests } = await acting([click('e2', { changes: true })])
      await rests()
      expect(requests).toHaveLength(1)
      expect((await session()).log).toEqual([])
      expect(await done(h)).toEqual([{ line: 'I pressed “Search”. It changed something on the site, so it is not part of the workflow.', changed: true }])
      expect(turn(h, 1)).toContain('NOT part of the workflow')
    })

    test('a try neither leaves the site nor pays without a "Yes"', async () => {
      const away = await acting([click('e1', { try: true })], { frame: highlighted((reply) => ({ ...reply, href: 'https://other.example/x' })) })
      await asks()
      expect(away.requests).toEqual([])
      await away.h.service.ledAction('show-me')

      const pay = await acting([click('e5', { try: true })])
      await asks()
      expect(pay.requests).toEqual([])
      expect((await pay.h.service.state())?.led?.ask).toBe('pay')
    })

    test('a tab that a try opened is closed again', async () => {
      const removed: number[] = []
      const { h } = await acting([click('e1', { try: true })], {
        run: () => ({ ok: true, checks: [], url: 'https://portal.example/popup', openedTab: { tabId: 99, url: 'https://portal.example/popup?id=1' } }),
        deps: {
          tabs: {
            query: async () => [{ id: 7, url: START_URL, windowId: 3 }],
            get: async (tabId) => ({ id: tabId, url: START_URL, windowId: 3 }),
            update: async () => ({}),
            remove: async (tabId) => void removed.push(tabId),
          },
        },
      })
      await rests()
      expect(removed).toEqual([99])
      expect((await session()).tabId).toBe(7)
      expect(turn(h, 1)).toContain('opened a new tab')
    })
  })

  describe('investigating before asking', () => {
    const stuck = (tried: string) => led({ stuck: { looked: 'the row', tried } })
    const failsFirst = (_request: BuilderRunRequest, number: number) => (number === 1 ? notThere : undefined)

    test('the first "stuck" after a failure is sent back; the help card then says what was tried', async () => {
      const { h } = await acting([click('e1'), stuck('the link'), stuck('the link and the menu')], { run: failsFirst })
      await waitForState((s) => s?.status === 'pick', 'the help card')
      expect(h.sentTurnLists).toHaveLength(3)
      expect(turn(h, 2)).toContain('try another way yourself (not-found)')
      expect((await h.service.state())?.led?.help).toEqual({ reason: 'stuck', looked: 'the row', tried: 'the link and the menu' })
    })

    test('the first question after a failure is sent back once, then shown', async () => {
      const ask = led({ questions: ['Which row?'] })
      const { h } = await acting([click('e1'), ask, ask], { run: failsFirst })
      await rests()
      expect(h.sentTurnLists).toHaveLength(3)
      expect(turn(h, 2)).toContain('before the user is asked, try another way yourself')
      expect((await session()).pendingQuestions).toMatchObject([{ question: 'Which row?' }])
    })

    test('a question only the user can answer is shown at once when nothing failed', async () => {
      const { h } = await acting([led({ questions: ['Which price limit means "cheap"?'] })])
      await rests()
      expect(h.sentTurnLists).toHaveLength(1)
    })

    const appeared = (value: { entries: number; dialog: boolean }) => (message: BuilderToContent, reply: unknown): unknown =>
      message.type === 'builder-outline' ? { ...(reply as object), appeared: value } : reply

    test('a click that changed nothing: the AI is told, and its first "stuck" goes back', async () => {
      const { h } = await acting([click('e1'), stuck('the row'), stuck('the link')], {
        frame: appeared({ entries: 0, dialog: false }),
        run: (request) => ({ ...worked(request), url: START_URL }),
      })
      await waitForState((s) => s?.status === 'pick', 'the help card')
      expect(turn(h, 1)).toContain('The address stayed the same.')
      expect(turn(h, 1)).toContain('Nothing new appeared on the page.')
      expect(turn(h, 2)).toContain('the item\'s own address')
    })

    test('a preview over the list: the next turn says the address stayed and a panel appeared', async () => {
      const { h, messages } = await acting([click('e1')], { frame: appeared({ entries: 9, dialog: true }), run: (request) => ({ ...worked(request), url: START_URL }) })
      await rests()
      expect(turn(h, 1)).toContain('The address stayed the same. A panel or dialog appeared; its content is listed first in the outline.')
      // What was there is remembered before the step runs.
      expect(messages.some((message) => message.type === 'builder-mark-seen')).toBe(true)
    })

    test('a new address and a slow page are told', async () => {
      let clock = NOW
      const { h } = await acting([click('e1')], {
        deps: { now: () => new Date(clock) },
        run: () => void (clock += 7_000),
      })
      await rests()
      expect(turn(h, 1)).toContain('The address changed.')
      expect(turn(h, 1)).toContain('The page took 7 seconds.')
    })

    test('requests after a failure are marked for the stronger model, until a step is kept', async () => {
      const { contexts } = await acting([click('e1'), click('e3')], { run: failsFirst })
      await rests()
      expect(contexts.map((context) => context.afterFailure === true)).toEqual([false, true, false])
    })
  })

  describe('a repeat on the list’s own page', () => {
    /** A list whose items show over it: the address stays the list's. */
    const onList = (request: BuilderRunRequest): BuilderRunOutcome => ({ ...worked(request), url: request.kind === 'navigate' && request.url !== undefined ? request.url : START_URL })
    const listFrame = (row: Record<string, unknown> | null) => (message: BuilderToContent, reply: unknown): unknown => {
      if (message.type === 'builder-highlight-proposal' && message.id === 'e1') return { ...(reply as object), similar: LIST }
      if (message.type === 'builder-row' && row !== null) return { type: 'builder-row-result', ...row }
      return reply
    }
    const inRow = { ok: true, rows: { locator: ROWS, count: 6 }, position: 1, presentIn: 6, fields: ['css=h3'] }
    const openEach = click('e1', { each: true })

    test('a read in the row belongs to the current item, and the finished workflow reads each item’s own', async () => {
      const { h, requests } = await acting([openEach, read('e4', 'title'), itemDone, itemDone], { frame: listFrame(inRow), run: onList })
      await rests()
      expect(requests[1]).toMatchObject({ kind: 'extract', locators: ['css=h3'], inRow: { items: [ROWS], position: 1 } })
      const { log } = await session()
      expect(log[1]?.capture.currentItem).toBe(true)
      expect(log[1]?.capture.inItem).toBeUndefined()

      await h.service.ledAction('show-me')
      expect((await h.service.finish(true)).ok).toBe(true)
      expect((await h.service.setStandingAnswers()).ok).toBe(true)
      const doc = h.imports[0]?.doc
      const extract = doc?.steps.find((step) => step.type === 'extract')
      expect(extract && 'target' in extract ? extract.target : undefined).toMatchObject({ locators: ['css=h3'], item: doc?.steps.find((step) => step.type === 'loop')?.id })
    })

    test('trying the repeat on other items reads inside each item’s own row', async () => {
      const { requests } = await acting([openEach, read('e4', 'title'), itemDone, itemDone], { frame: listFrame(inRow), run: onList })
      await rests()
      // Each read that follows the opening of item n is made in row n, never in the first row that matches.
      const tried = requests.flatMap((request, index) => {
        const n = /^nth=(\d+)\|/.exec(request.locators[0] ?? '')?.[1]
        return n === undefined ? [] : [{ item: Number(n), readIn: requests[index + 1]?.inRow?.position }]
      })
      expect(tried.length).toBeGreaterThan(0)
      expect(tried).toEqual(tried.map(({ item }) => ({ item, readIn: item })))
    })

    test('a click in the row belongs to the current item too', async () => {
      const { requests } = await acting([openEach, click('e2')], { frame: listFrame(inRow), run: onList })
      await rests()
      expect(requests[1]).toMatchObject({ kind: 'click', locators: ['css=h3'], inRow: { items: [ROWS], position: 1 } })
      expect((await session()).log[1]?.capture.currentItem).toBe(true)
    })

    test('an element that cannot be found inside each row is refused', async () => {
      const { h, requests } = await acting([openEach, read('e4', 'title')], { frame: listFrame({ ok: false, reason: 'no-field' }), run: onList })
      await rests()
      expect(requests).toHaveLength(1)
      expect((await session()).log).toHaveLength(1)
      expect(JSON.stringify(h.sentTurnLists)).toContain('cannot be found inside each row')
    })

    test.each([
      ['a click', click('e2', { each: true })],
      ['a read', read('e4', 'title', { each: true })],
    ])('a stray "for each item" on %s inside the open repeat is dropped, not refused', async (_what, stray) => {
      const { h, requests } = await acting([openEach, stray], { frame: listFrame(null) })
      await rests()
      expect(requests).toHaveLength(2)
      const { log } = await session()
      expect(log).toHaveLength(2)
      expect(log[1]?.capture.each).toBeUndefined()
      expect(JSON.stringify(h.sentTurnLists)).not.toContain('Your last answer')
    })

    test.each([
      ['items at the list’s own address', START_URL, ['title']],
      ['items with addresses of their own', NEXT_PAGE, ['title', 'page_url']],
    ])('saving, %s: page_url is ticked only when it tells rows apart', async (_what, url, ticked) => {
      await acting([openEach, read('e4', 'title'), led({ save: { values: ['title'], kind: 'csv' } })], {
        frame: listFrame(null),
        run: (request) => ({ ...worked(request), url }),
      })
      const state = await waitForState((s) => s?.saving != null, 'the saving card')
      expect(state.saving?.ticked).toEqual(ticked)
    })
  })

  describe('items with addresses of their own', () => {
    const JOB = (n: number): string => `https://portal.example/job/${n}`
    const linked = (message: BuilderToContent, reply: unknown): unknown => {
      if (message.type === 'builder-highlight-proposal' && message.id === 'e1') return { ...(reply as object), href: JOB(1), similar: { ...LIST, linked: true } }
      if (message.type === 'builder-item-link') return { type: 'builder-item-link-result', ok: true, href: JOB(Number(/^nth=(\d+)\|/.exec(message.locator)?.[1] ?? 1)) }
      return reply
    }

    async function finished(h: Harness) {
      await h.service.ledAction('show-me')
      expect((await h.service.finish(true)).ok).toBe(true)
      expect((await h.service.setStandingAnswers()).ok).toBe(true)
      return h.imports[0]?.doc
    }

    test('each item is opened by its address, in the build, on other items and in the workflow', async () => {
      const { h, requests, messages } = await acting([click('e1', { each: true }), read('e4', 'title'), itemDone, itemDone], { frame: linked })
      await rests()
      expect(requests[0]).toMatchObject({ kind: 'navigate', url: JOB(1), locators: [] })
      expect((await session()).log[0]?.capture.openAddress).toBe(true)
      // Trying on other items goes by their addresses too.
      expect(messages.some((message) => message.type === 'builder-item-link' && message.locator === `nth=2|${ROWS}`)).toBe(true)
      expect(requests.some((request) => request.kind === 'navigate' && request.url === JOB(2))).toBe(true)
      expect(requests.some((request) => request.kind === 'click')).toBe(false)

      const doc = await finished(h)
      expect(doc?.steps.find((step) => step.type === 'click')).toMatchObject({ open: 'address' })
      expect(doc?.steps.find((step) => step.type === 'loop')).toBeDefined()
      expect(doc?.steps.find((step) => step.type === 'loop')).not.toHaveProperty('skipKnown')
    })

    test('"only new" ends up in the workflow: items an earlier run did are skipped', async () => {
      const { h } = await acting([click('e1', { each: true, newOnly: true }), read('e4', 'title'), itemDone, itemDone], { frame: linked })
      await rests()
      expect((await session()).log[0]?.capture.newOnly).toBe(true)
      expect((await finished(h))?.steps.find((step) => step.type === 'loop')).toMatchObject({ skipKnown: true })
    })

    test('an item that is not a link is clicked', async () => {
      const { requests } = await acting([click('e1', { each: true })], {
        frame: highlighted((reply, id) => (id === 'e1' ? { ...reply, similar: LIST } : reply)),
      })
      await rests()
      expect(requests[0]).toMatchObject({ kind: 'click' })
      expect((await session()).log[0]?.capture.openAddress).toBeUndefined()
    })
  })

  describe('filters and values that may be missing', () => {
    const goal = 'Collect the jobs with TypeScript, React or Node in Europe; worldwide counts'
    const words = (target: string, texts: string[]) => led({ condition: { target, is: 'contains', texts } })
    const items = highlighted((reply, id) => (id === 'e1' ? { ...reply, similar: LIST } : reply))

    test('two filters, each asking for any of the user’s words, both hold', async () => {
      await acting([click('e1', { each: true }), words('e4', ['TypeScript', 'React', 'Node']), words('e3', ['Europe', 'worldwide'])], { goal, frame: items })
      await rests()
      const { log } = await session()
      expect(log).toHaveLength(3)
      const contains = (values: string[]) => ({ join: 'any', otherwise: 'skip', comparisons: values.map((value) => expect.objectContaining({ is: 'contains', value })) })
      expect(log[1]?.capture.condition).toMatchObject(contains(['TypeScript', 'React', 'Node']))
      expect(log[2]?.capture.condition).toMatchObject(contains(['Europe', 'worldwide']))
    })

    test('the AI is told when the item shown does not meet the rule it set', async () => {
      const { h } = await acting([click('e1', { each: true }), words('e4', ['worldwide'])], { goal, frame: items })
      await rests()
      expect(lastTurn(h)).toContain('does NOT meet it')
    })

    test('a word the user did not write is refused', async () => {
      const { h } = await acting([click('e1', { each: true }), words('e4', ['TypeScript', 'Python'])], { goal, frame: items })
      await rests()
      expect(lastTurn(h)).toContain('"Python" is not in anything the user wrote')
      expect((await session()).log).toHaveLength(1)
    })

    test('a rule about words reads all of what the named part stands for; another read does not', async () => {
      const asked: Array<true | undefined> = []
      const frame = highlighted((reply, id) => (id === 'e1' ? { ...reply, similar: LIST } : reply))
      await acting([click('e1', { each: true }), words('e4', ['TypeScript']), read('e2', 'title')], {
        goal,
        frame: (message, reply) => {
          if (message.type === 'builder-highlight-proposal') asked.push(message.whole)
          return frame(message, reply)
        },
      })
      await rests()
      expect(asked).toEqual([undefined, true, undefined])
    })

    test('a value not every item has is read as optional', async () => {
      await acting([read('e4', 'salary', { optional: true }), read('e2', 'title')])
      await rests()
      const { log } = await session()
      expect(log[0]).toMatchObject({ type: 'extract', optional: true })
      expect(log[1]).not.toHaveProperty('optional')
    })
  })

  describe('looking at other items', () => {
    /** A list whose items show in a preview at the list's own address. */
    interface Looked {
      goal?: string
      /** The fields of item `n`; 0 is the list itself. */
      fields?: (n: number) => { fields: Array<{ caption: string; value: string }>; long?: Array<{ caption: string; words: string[] }> }
      /** A step that does not work on item `n`. */
      fails?: (request: BuilderRunRequest, n: number) => boolean
      /** Holds the step that opens this item. */
      hold?: { item: number; until: Promise<void> }
      /** How many reads after an item is opened still show the list. */
      slow?: number
      retryMs?: number
      /** Opening an item changes the address. */
      ownAddress?: boolean
    }
    const shownFields = (n: number) => ({ fields: n === 0 ? [] : [{ caption: 'Job type', value: n % 2 === 0 ? 'Part-time' : 'Full-time' }] })

    async function looking(answers: string[], options: Looked = {}) {
      let open = 0
      let stale = 0
      const fieldsOf = options.fields ?? shownFields
      const built = await acting(answers, {
        ...(options.goal !== undefined ? { goal: options.goal } : {}),
        ...(options.retryMs !== undefined ? { retryMs: options.retryMs } : {}),
        frame: (message, reply) => {
          if (message.type === 'builder-highlight-proposal' && message.id === 'e1') return { ...(reply as object), similar: LIST }
          if (message.type === 'builder-highlight-proposal' && message.id === 'e4') return { ...(reply as object), locators: [{ locator: 'beside=Job type', matches: 1 }] }
          if (message.type === 'builder-fields') {
            const n = stale > 0 ? (stale--, 0) : open
            return { type: 'builder-fields-result', long: [], ...fieldsOf(n) }
          }
          return reply
        },
        run: async (request) => {
          const url = request.kind === 'navigate' && request.url !== undefined ? request.url : START_URL
          if (request.kind === 'navigate') open = 0
          const nth = /^nth=(\d+)\|/.exec(request.locators[0] ?? '')?.[1]
          if (request.kind === 'click' && (nth !== undefined || request.locators[0] === 'css=#e1')) {
            open = Number(nth ?? 1)
            if (nth !== undefined) stale = options.slow ?? 0
            if (options.hold !== undefined && options.hold.item === Number(nth)) await options.hold.until
          }
          if (options.fails?.(request, open) === true) return notThere
          return { ...worked(request), url: options.ownAddress === true && open > 0 ? `${START_URL}/item/${open}` : url }
        },
      })
      const opened = (): number[] => built.requests.flatMap((request) => (request.kind === 'click' ? (/^nth=(\d+)\|/.exec(request.locators[0] ?? '')?.[1] ?? []) : [])).map(Number)
      return { ...built, opened }
    }

    const openEach = click('e1', { each: true })
    const readType = read('e4', 'job_type')
    const look = led({ lookAround: { value: 'job_type' } })
    const toldOfLook = (h: Harness): string => (h.sentTurnLists.at(-1) ?? []).map((entry) => entry.content).join('\n')

    test('items that share an address are told apart by their number', async () => {
      const { h, opened } = await looking([openEach, readType, look])
      await rests()
      expect(opened()).toEqual([2, 3, 4, 5, 6])
      expect(toldOfLook(h)).toContain('looked at 5 items')
      expect(toldOfLook(h)).toContain('"Part-time" on 3')
      expect(toldOfLook(h)).toContain('"Full-time" on 2')
      expect((await session()).log).toHaveLength(2)
    })

    test('a slow preview is waited for', async () => {
      const { h } = await looking([openEach, readType, look], { slow: 3 })
      await rests()
      expect(toldOfLook(h)).toContain('"Part-time" on 3')
      expect(toldOfLook(h)).toContain('"Full-time" on 2')
    })

    test('only the steps before the looked-up read are done again: nothing closes the item first', async () => {
      const { requests } = await looking([openEach, click('e2'), readType, click('e3'), look])
      await rests()
      const first = requests.findIndex((request) => request.locators[0] === `nth=2|${ROWS}`)
      const last = requests.findIndex((request) => request.locators[0] === `nth=6|${ROWS}`)
      const during = requests.slice(first, last + 2).map((request) => request.locators[0])
      expect(during).toContain('css=#e2')
      expect(during).not.toContain('css=#e3')
    })

    test('a long text is reported as counts of the user’s words', async () => {
      const long = (n: number) => ({ fields: [], long: n === 0 ? [] : [{ caption: 'Job type', words: n <= 4 ? ['Europe'] : [] }] })
      const { h, messages } = await looking([openEach, readType, look], { goal: 'jobs open to Worldwide or Europe', fields: long })
      await rests()
      const asked = messages.find((message) => message.type === 'builder-fields')
      expect(asked && 'words' in asked ? asked.words : []).toEqual(expect.arrayContaining(['Worldwide', 'Europe']))
      expect(toldOfLook(h)).toContain('is a long text on 5 of them')
      expect(toldOfLook(h)).toContain('"Europe" on 3')
      expect(toldOfLook(h)).toContain('2 hold none of them')
    })

    test.each<[string, Looked, string[]]>([
      ['the items did not open', { fails: (request) => request.locators[0]?.startsWith('nth=') === true }, [openEach, readType, look]],
      ['a step on them failed', { fails: (request, n) => request.locators[0] === 'css=#e2' && n > 1 }, [openEach, click('e2'), readType, look]],
      ['they showed no field with a caption', { fields: () => ({ fields: [] }) }, [openEach, readType, look]],
    ])('when nothing could be read the AI is told that %s', async (why, options, answers) => {
      const { h } = await looking(answers, options)
      await rests()
      const reason = why === 'the items did not open' ? '3 did not open' : why === 'a step on them failed' ? '3 opened but a step on them failed' : '5 showed no field with a caption'
      // A failed step also says which one and what went wrong with it.
      expect(JSON.stringify(h.sentTurnLists)).toContain(`no other item could be read (${reason}${why === 'a step on them failed' ? ': step 2 ' : ')'}`)
    })

    test('an item whose step fails once is opened from the list again and then read', async () => {
      // One showing of item 3 is ten tries of its step: all of them fail, the next showing works.
      let failed = 0
      const { h, opened } = await looking([openEach, click('e2'), readType, look], {
        fails: (request, n) => request.locators[0] === 'css=#e2' && n === 3 && ++failed <= 10,
      })
      await rests()
      expect(opened()).toEqual([2, 3, 3, 4, 5, 6])
      expect(toldOfLook(h)).toContain('looked at 5 items')
    })

    test('when the item cannot be shown again the AI gets a turn with the reason before the user is asked', async () => {
      let pressed = 0
      const { h } = await looking([openEach, click('e2'), readType, look, led({ stuck: true }), led({ stuck: true })], {
        fails: (request) => request.locators[0] === 'css=#e2' && ++pressed > 1,
      })
      await waitForState((s) => s?.status === 'pick' && s.ledHelp?.reason === 'stuck', 'the user being asked')
      expect(JSON.stringify(h.sentTurnLists)).toContain('The item could not be shown again: step 2 did not find its element')
    })

    describe('"Stop"', () => {
      test('while looking at other items: no further item is opened and the confirmed steps stay', async () => {
        const held = gate()
        const { h, requests, opened } = await looking([openEach, readType, look], { hold: { item: 3, until: held.wait } })
        await until(() => opened().includes(3), 'opened the third item')
        const log = (await session()).log
        const count = requests.length
        expect((await h.service.stop()).ok).toBe(true)
        held.open()
        await later()
        expect(requests).toHaveLength(count)
        expect(opened()).toEqual([2, 3])
        expect((await session()).log).toEqual(log)
        expect((await h.service.state())?.led?.help?.reason).toBe('stopped')
        expect(h.sentTurnLists).toHaveLength(3)
      })

      test('and then going on: a new look opens the items that were not looked at', async () => {
        const held = gate()
        const { h, opened } = await looking([openEach, readType, look], { hold: { item: 3, until: held.wait } })
        await until(() => opened().includes(3), 'opened the third item')
        await h.service.stop()
        held.open()
        h.answers.push(look)
        expect((await h.service.ledAction('go-on')).ok).toBe(true)
        await rests()
        expect(opened()).toEqual(expect.arrayContaining([4, 5, 6]))
        expect(toldOfLook(h)).toContain('looked at 5 items')
      })

      test('during a wait between two tries: the wait ends and nothing is pressed afterwards', async () => {
        const { h, requests } = await looking([openEach, click('e2'), readType, look], {
          fails: (request, n) => request.locators[0] === 'css=#e2' && n > 1,
          retryMs: 60_000,
          // So that nothing waits for the address before the step that is tried again.
          ownAddress: true,
        })
        await until(() => requests.some((request, index) => request.locators[0] === 'css=#e2' && requests[index - 1]?.locators[0] === `nth=2|${ROWS}`), 'tried the step on the second item')
        await later()
        const count = requests.length
        expect((await h.service.stop()).ok).toBe(true)
        await later()
        expect(requests).toHaveLength(count)
        expect((await session()).log).toHaveLength(3)
      })
    })

    describe('"Stop" while the steps are tried on other items', () => {
      async function stopped() {
        const held = gate()
        const built = await looking([openEach, readType, itemDone, itemDone], { hold: { item: 2, until: held.wait } })
        await until(() => built.opened().includes(2), 'tried the second item')
        const count = built.requests.length
        expect((await built.h.service.stop()).ok).toBe(true)
        held.open()
        await later()
        return { ...built, count }
      }

      test('no further item is opened and the repeat stays open', async () => {
        const { h, requests, opened, count } = await stopped()
        expect(requests).toHaveLength(count)
        expect(opened()).toEqual([2])
        expect((await session()).log.map((step) => step.type)).toEqual(['click', 'extract'])
        expect((await h.service.state())?.led?.help?.reason).toBe('stopped')
        expect((await h.service.state())?.openRepeat).not.toBeNull()
      })

      test('going on, "itemDone" tries the steps on other items before the repeat ends', async () => {
        const { h, opened } = await stopped()
        h.answers.push(itemDone, itemDone)
        expect((await h.service.ledAction('go-on')).ok).toBe(true)
        await rests()
        expect(opened()).toEqual(expect.arrayContaining([3, 5]))
      })

      test('items that were never tried are not shown as failed', async () => {
        const { h } = await stopped()
        const trial = (await h.service.state())?.trial
        expect(trial?.items.filter((item) => item.failed !== undefined) ?? []).toEqual([])
      })
    })
  })

  describe('"Stop"', () => {
    test('there is nothing to stop without an AI-led session', async () => {
      const none = harness()
      expect((await none.service.stop()).ok).toBe(false)
      await startSession(none)
      expect((await none.service.stop()).ok).toBe(false)
    })

    test('while the AI thinks: the late answer is ignored and the card names the last thing done', async () => {
      const held = gate()
      const { h, requests } = await acting([click('e1'), click('e3')], { hold: { request: 2, until: held.wait } })
      await until(() => h.sentTurnLists.length === 2, 'asked a second time')
      expect((await h.service.stop()).ok).toBe(true)
      const state = await h.service.state()
      expect(state?.status).toBe('next-step')
      expect(state?.led?.help).toEqual({ reason: 'stopped', looked: 'The last thing I did: I opened “Reports”.' })
      held.open()
      await later()
      expect(requests).toHaveLength(1)
      expect(h.sentTurnLists).toHaveLength(2)
      expect((await session()).log).toHaveLength(1)
    })

    test('before anything was done, the card names nothing', async () => {
      const held = gate()
      const { h, requests } = await acting([click('e1')], { hold: { request: 1, until: held.wait } })
      await until(() => h.sentTurnLists.length === 1, 'asked')
      await h.service.stop()
      held.open()
      await later()
      expect(requests).toEqual([])
      expect((await h.service.state())?.led?.help).toEqual({ reason: 'stopped' })
    })

    test('during a step: nothing follows, and the card says it may have happened, not that it was undone', async () => {
      const held = gate()
      const { h, requests } = await acting([click('e1')], { run: async (request) => (await held.wait, worked(request)) })
      await until(() => requests.length === 1, 'ran the step')
      expect((await h.service.stop()).ok).toBe(true)
      const help = (await h.service.state())?.led?.help
      expect(help).toEqual({ reason: 'stopped', looked: 'I was opening “Reports”. It may have happened already.' })
      held.open()
      await later()
      expect(requests).toHaveLength(1)
      expect(h.sentTurnLists).toHaveLength(1)
      expect((await session()).log).toEqual([])
    })

    test('while waiting for a page: the wait ends at once and no AI request follows', async () => {
      let gone = false
      let probes = 0
      const { h } = await acting([click('e1')], {
        run: () => void (gone = true),
        frame: (message, reply) => {
          if (message.type !== 'builder-page-status' || !gone) return reply
          probes += 1
          return { ...(reply as object), ready: false }
        },
      })
      await until(() => probes > 0, 'waited for the page')
      const before = Date.now()
      expect((await h.service.stop()).ok).toBe(true)
      expect(Date.now() - before).toBeLessThan(2_000)
      await later()
      expect(h.sentTurnLists).toHaveLength(1)
      expect((await session()).log).toHaveLength(1)
      expect((await h.service.state())?.led?.help?.reason).toBe('stopped')
    })

    test('a request that was still being prepared is not sent', async () => {
      const held = gate()
      let preparing = false
      const h = harness({ settleMs: 0 })
      await updateSettings({ ledBuilding: true })
      h.service = h.rebuild({
        settleMs: 0,
        createProvider: async (provider, context) => {
          preparing = true
          await held.wait
          return h.deps.createProvider(provider, context)
        },
      })
      await h.service.start(startInput())
      await until(() => preparing, 'prepared the request')
      expect((await h.service.stop()).ok).toBe(true)
      held.open()
      await later()
      expect(h.sentTurnLists).toEqual([])
    })

    test('after stopping the user can write, take a step back, point and let the AI go on', async () => {
      const held = gate()
      const { h, requests } = await acting([click('e1'), click('e3')], { hold: { request: 2, until: held.wait } })
      await until(() => h.sentTurnLists.length === 2, 'asked a second time')
      await h.service.stop()
      held.open()

      h.answers.push(click('e3'))
      expect((await h.service.ledAction('send', 'the payment history')).ok).toBe(true)
      await rests()
      expect(lastTurn(h)).toBeDefined()
      expect(requests).toHaveLength(2)
      await h.service.stop()
      expect((await h.service.ledAction('undo')).ok).toBe(true)
      expect((await session()).log).toHaveLength(1)
      expect((await h.service.pickStart()).ok).toBe(true)
      expect((await h.service.state())?.status).toBe('pick')
      h.answers.push(click('e2'))
      expect((await h.service.ledAction('go-on')).ok).toBe(true)
      await rests()
      expect((await session()).log).toHaveLength(2)
    })

    test.each(['state', 'reattach'] as const)('a stop the worker died over is carried out after the restart (%s)', async (first) => {
      const held = gate()
      const { h, overrides } = await acting([click('e1'), click('e3')], { hold: { request: 2, until: held.wait } })
      await until(() => h.sentTurnLists.length === 2, 'asked a second time')
      // The press was stored; the worker died before it could be carried out.
      await requestBuilderStop((await session()).sessionId)
      const restarted = h.rebuild(overrides)
      await restarted[first]()
      const state = await restarted.state()
      expect(state?.status).toBe('next-step')
      expect(state?.led?.help).toMatchObject({ reason: 'stopped', looked: 'The last thing I did: I opened “Reports”.' })
      await restarted.reattach()
      await later()
      expect(h.sentTurnLists).toHaveLength(2)
      expect(await h.driver.get<unknown>(STORAGE_KEYS.builderStop)).toBeUndefined()
    })

    test('a stop stored for another session is ignored', async () => {
      const { h } = await acting([click('e1')])
      await rests()
      await requestBuilderStop('another-session')
      expect((await h.service.state())?.status).toBe('questions')
    })

    test('cancelling while a step runs does not bring the session back', async () => {
      const held = gate()
      const { h, requests } = await acting([click('e1')], { run: async (request) => (await held.wait, worked(request)) })
      await until(() => requests.length === 1, 'ran the step')
      expect((await h.service.cancel()).ok).toBe(true)
      held.open()
      await later()
      expect(await loadBuilderSession()).toBeNull()
      expect(h.sentTurnLists).toHaveLength(1)
    })
  })
})
