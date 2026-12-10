/**
 * The drafting service's unit tests (tasks 2.1/2.2 + the background halves
 * of 3.2 and 4.2): route B scripted through `ScriptedDraftingProvider`,
 * route D manual with NO provider ever constructed, the limit semantics
 * (attempts recorded BEFORE send/process; at the limit the last draft and
 * failure report are kept, never discarded), the questions flow and the
 * invalid-answer feedback turn — all in plain Node over the MemoryDriver.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import {
  ScriptedDraftingProvider,
  buildDraftingRequest,
  DAY_MS,
  type DraftingRequestInput,
} from '@bwa/drafting'
import { NOTHING_FOUND_ACTIONS, SEVERAL_ACTIONS } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import type { SelfTestReport, VersionProvenance } from '../lib/stores'
import { ATTEMPT_STORAGE_KEYS, draftingSessionStore, type DraftingRoute, type DraftingSessionState } from './attempts'
import { saveDraftingKey } from './keys'
import { applyStandingAnswers, createDraftingService, selfTestFailureReportFrom, type DraftingSelfTestRun, type DraftingServiceDeps } from './service'
import { DraftingApiError } from './errors'

const NOW = 1_800_000_000_000
const API_KEY = 'sk-ant-api03-service-test-key'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** A workflow document that passes the core's validateWorkflow. */
function validAnswerDoc(workflowId = 'wf_ai', version = 1): Record<string, unknown> {
  return {
    id: workflowId,
    schema: '1.0',
    version,
    name: 'AI draft',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    cases: { item: 's1' },
    steps: [
      {
        id: 's1',
        type: 'download',
        effect: 'read',
        target: { locators: ['css=a[href$=".pdf"]'] },
        saveAs: 'statement.pdf',
        expect: { elementPresent: 'css=body' },
      },
    ],
  }
}

function draftAnswer(workflowId = 'wf_ai', version = 1): string {
  return ['```json', JSON.stringify({ workflow: validAnswerDoc(workflowId, version), questions: [] }), '```'].join('\n')
}

function questionsAnswer(questions: string[]): string {
  return ['```json', JSON.stringify({ questions }), '```'].join('\n')
}

const REQUEST: Omit<DraftingRequestInput, 'schemaGuide'> = {
  maskedRecording: '{"name":"statements","steps":[{"id":"s1","value":"{{v1}}"}]}',
  notes: 'monthly statement',
  markedInputs: [{ name: 'v1', type: 'month' }],
  standingAnswers: { nothingFound: 'succeed_empty', several: 'stop' },
}

let driver: MemoryDriver
let entries: Array<{ workflowId: string; doc: unknown; provenance: VersionProvenance }>
let scripted: ScriptedDraftingProvider
let providerConstructed: number

function makeService(overrides: Partial<DraftingServiceDeps> = {}) {
  return createDraftingService({
    now: () => NOW,
    createProvider: async (provider: DraftingRoute, context) => {
      providerConstructed += 1
      if (overrides.createProvider !== undefined) return overrides.createProvider(provider, context)
      return scripted
    },
    onDraftValid: async (workflowId, doc, provenance) => {
      const version = (doc as { version: number }).version
      entries.push({ workflowId, doc, provenance })
      return { version, doc }
    },
    ...overrides,
  })
}

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  entries = []
  providerConstructed = 0
  scripted = new ScriptedDraftingProvider([])
})

async function seedSession(overrides: Partial<DraftingSessionState>): Promise<void> {
  await draftingSessionStore.create({
    workflowId: 'wf_ai',
    provider: 'manual',
    turns: [{ role: 'user', content: 'turn one' }],
    startedAt: new Date(NOW).toISOString(),
    sessionAttempts: 0,
    status: 'active',
    pendingTurn: { role: 'user', content: 'turn one' },
    pendingQuestions: null,
    ...overrides,
  })
}

/* ------------------------------------------------------------------ */
/* Route B (own key, scripted provider)                                */
/* ------------------------------------------------------------------ */

describe('route B — start, questions, answers, draft', () => {
  beforeEach(async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([
      questionsAnswer(['Which link opens the statement?', 'Which page follows the download?']),
      draftAnswer(),
    ])
  })

  test('start sends turn 1, stores the questions and stops for answers', async () => {
    const service = makeService()
    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toEqual({
      kind: 'needs_answers',
      questions: ['Which link opens the statement?', 'Which page follows the download?'],
      questionsTruncated: false,
    })
    expect(result.status?.attemptsUsed).toBe(1)
    expect(result.status?.questions).toHaveLength(2)
    expect(providerConstructed).toBe(1)
    // Attempt recorded BEFORE the send: the timestamp persisted.
    expect((driver.dump()[ATTEMPT_STORAGE_KEYS.draftingAttempts] as Record<string, number[]>)['wf_ai']).toHaveLength(1)

    // Route B has no copy text while questions are pending — it sends itself.
    expect(result.status?.copyText).toBeNull()
    expect(entries).toEqual([])
  })

  test('submitting answers relays them as the next user turn and stores the draft', async () => {
    const service = makeService()
    await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', 'The Statements link; then the dashboard.')

    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_ai', version: 1, doc: expect.anything() })
    expect(result.status?.status).toBe('complete')
    expect(result.status?.attemptsUsed).toBe(2)
    expect(entries).toHaveLength(1)
    expect((entries[0]!.doc as { id: string }).id).toBe('wf_ai')

    // The relay turn carried the questions AND the user's answers.
    const secondSend = scripted.sentTurns[1]
    expect(secondSend).toHaveLength(3)
    expect(secondSend?.[2]?.role).toBe('user')
    expect(secondSend?.[2]?.content).toContain('Which link opens the statement?')
    expect(secondSend?.[2]?.content).toContain('The Statements link; then the dashboard.')
  })

  test('the whole conversation is re-sent each round (provider gets the full turn list)', async () => {
    const service = makeService()
    await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })
    await service.submitAnswer('wf_ai', 'answers')
    expect(scripted.sentTurns[0]).toHaveLength(1)
    expect(scripted.sentTurns[1]).toHaveLength(3)
    expect(scripted.calls).toBe(2)
  })
})

describe('route B — invalid answers loop as attempts', () => {
  test('a valid first answer completes the session in one attempt', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([draftAnswer()])
    const service = makeService()
    const started = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })
    expect(started.outcome).toMatchObject({ kind: 'draft_valid' })
    expect(started.status?.attemptsUsed).toBe(1)
  })

  test('a validation-invalid draft never stores a version; its feedback is auto-sent', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const invalid = ['```json', JSON.stringify({ workflow: { ...validAnswerDoc(), steps: [] }, questions: [] }), '```'].join('\n')
    scripted = new ScriptedDraftingProvider([invalid, draftAnswer()])
    const service = makeService()

    const first = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })
    expect(first.outcome).toMatchObject({ kind: 'draft_valid' })
    // Two attempts consumed (invalid round + revised round), one version stored.
    expect((first.status as NonNullable<typeof first.status>).attemptsUsed).toBe(2)
    expect(entries).toHaveLength(1)
  })

  test('an unparseable reply auto-sends the feedback turn (attempt counted per send)', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider(['plain prose, no JSON at all', draftAnswer()])
    const service = makeService()
    const started = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })
    expect(started.outcome).toMatchObject({ kind: 'draft_valid' })
    const secondSend = scripted.sentTurns[1]
    expect(secondSend?.at(-1)?.content).toContain('could not be read as the answer format')
    expect((started.status as NonNullable<typeof started.status>).attemptsUsed).toBe(2)
  })
})

describe('route B — provider errors keep the session', () => {
  test('a quota error maps honestly, the attempt stays consumed, turn 1 stays pending', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const service = makeService({
      createProvider: async () => {
        throw new DraftingApiError('quota', 'Anthropic rate limit or quota reached (429)')
      },
    })
    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toEqual({ kind: 'provider_error', errorKind: 'quota', message: expect.stringContaining('quota') })
    expect(result.status?.attemptsUsed).toBe(1) // recorded BEFORE the send, not refunded
    expect(result.status?.status).toBe('active')
    expect(result.status?.copyText).toBe(buildDraftingRequest(REQUEST)) // turn 1 pending for a retry
    expect(entries).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Route D (manual — the user is the transport, NO network)             */
/* ------------------------------------------------------------------ */

describe('route D — manual copy/paste', () => {
  test('the copy text is EXACTLY the pending user turn — nothing added', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('route D must never construct a provider') } })
    const result = await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })

    expect(result.outcome).toEqual({ kind: 'pending_paste' })
    expect(result.status?.provider).toBe('manual')
    const copy = await service.copyText('wf_ai')
    expect(copy).toBe(buildDraftingRequest(REQUEST))
    expect(providerConstructed).toBe(0)
    expect(scripted.calls).toBe(0)
  })

  test('a pasted valid draft is processed and stored with NO network call', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('route D must never construct a provider') } })
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', draftAnswer())

    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_ai', version: 1, doc: expect.anything() })
    expect(result.status?.attemptsUsed).toBe(1) // every paste counts (decision 6)
    expect(providerConstructed).toBe(0)
    expect(entries).toHaveLength(1)
    expect((await service.copyText('wf_ai'))).toBeNull() // nothing left to copy
  })

  test('a pasted questions answer shows the questions; the copy text becomes the relay block', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('route D must never construct a provider') } })
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', questionsAnswer(['Which link opens the statement?']))

    expect(result.outcome).toEqual({ kind: 'needs_answers', questions: ['Which link opens the statement?'], questionsTruncated: false })
    const copy = await service.copyText('wf_ai')
    expect(copy).toContain('My answers to your questions:')
    expect(copy).toContain('1. Which link opens the statement?')
    expect(providerConstructed).toBe(0)
  })

  test('a pasted invalid answer counts an attempt and its feedback becomes the copy text', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('route D must never construct a provider') } })
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', 'totally not JSON')

    expect(result.outcome).toEqual({ kind: 'pending_paste' })
    expect(result.status?.attemptsUsed).toBe(1)
    const copy = await service.copyText('wf_ai')
    expect(copy).toContain('could not be read as the answer format')
    expect(entries).toEqual([]) // no version stored
  })

  test('more than three questions are shown truncated', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('route D must never construct a provider') } })
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', questionsAnswer(['q1', 'q2', 'q3', 'q4', 'q5']))
    expect(result.outcome).toEqual({ kind: 'needs_answers', questions: ['q1', 'q2', 'q3'], questionsTruncated: true })
  })
})

/* ------------------------------------------------------------------ */
/* Draft provenance (add-launch-metrics task 1.1, design decision 1)   */
/* ------------------------------------------------------------------ */

describe('the draft entry carries the route provenance', () => {
  test('route B — the user’s own stored API key — drafts over own-key', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([draftAnswer()])
    const service = makeService()
    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toMatchObject({ kind: 'draft_valid' })
    expect(entries).toHaveLength(1)
    expect(entries[0]?.provenance).toEqual({ source: 'ai', route: 'own-key' })
  })

  test('route D — copy-paste — drafts over paste, with NO provider ever constructed', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('route D must never construct a provider') } })
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', draftAnswer())

    expect(result.outcome).toMatchObject({ kind: 'draft_valid' })
    expect(entries).toHaveLength(1)
    expect(entries[0]?.provenance).toEqual({ source: 'ai', route: 'paste' })
    expect(providerConstructed).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* Limits (the 4.2 half)                                               */
/* ------------------------------------------------------------------ */

describe('attempt limits — keep the draft and the report, never discard', () => {
  test('route B stops after three failed attempts and keeps the session', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider(['no json', 'still no json', 'nope'])
    const service = makeService()
    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status?.status).toBe('limit_reached')
    expect(result.status?.attemptsUsed).toBe(3)
    expect(scripted.calls).toBe(3) // no further request sent
    // The day window carries all three attempts.
    expect((driver.dump()[ATTEMPT_STORAGE_KEYS.draftingAttempts] as Record<string, number[]>)['wf_ai']).toHaveLength(3)
  })

  test('a limit-reached session answers further submissions with the kept draft + report', async () => {
    const service = makeService()
    const keptDraft = validAnswerDoc()
    const report = { stepId: 's1', step: 'download the statement', check: 'the page shows the statement' }
    await seedSession({ sessionAttempts: 3, lastDraft: keptDraft, lastVersion: 1, lastReport: report })

    const result = await service.submitAnswer('wf_ai', 'a fourth paste')
    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status?.status).toBe('limit_reached')
    expect(result.status?.lastVersion).toBe(1)
    expect(result.status?.lastReport).toEqual(report)
    expect(entries).toEqual([]) // nothing processed, nothing stored
  })

  test('the self-test feedback seam keeps the report and refuses a fourth round', async () => {
    const service = makeService()
    await seedSession({ provider: 'anthropic', sessionAttempts: 3, lastDraft: validAnswerDoc(), lastVersion: 1 })
    const report = { step: 'click on the Search button', check: 'the results list appears' }
    const result = await service.submitSelfTestFeedback('wf_ai', report)

    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status?.lastReport).toEqual(report) // kept WITH the draft
    expect(result.status?.attemptsUsed).toBe(3)
  })

  test('the self-test feedback seam on an open route-D session becomes the copy text', async () => {
    const service = makeService()
    await seedSession({ sessionAttempts: 1 })
    const report = { stepId: 's2', step: 'type the month', check: 'the field shows the month' }
    const result = await service.submitSelfTestFeedback('wf_ai', report)

    expect(result.outcome).toEqual({ kind: 'pending_paste' })
    expect(result.status?.lastReport).toEqual(report)
    const copy = await service.copyText('wf_ai')
    expect(copy).toContain('failed the readiness self-test replay')
    expect(copy).toContain('SELF-TEST REPORT DATA BEGIN')
  })

  test('a fresh start is refused when the rolling-day budget is exhausted (it survives cancel)', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('must not be constructed') } })
    const ten = Array.from({ length: 10 }, (_, i) => NOW - (i + 1) * 1000)
    const map: Record<string, number[]> = { wf_ai: ten }
    await driver.set(ATTEMPT_STORAGE_KEYS.draftingAttempts, map)

    const result = await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status).toBeNull()
    const { draftingSessionStore } = await import('./attempts')
    expect(await draftingSessionStore.list()).toEqual([])
  })

  test('day attempts older than 24h do not block a fresh start', async () => {
    const service = makeService()
    const ten = Array.from({ length: 10 }, (_, i) => NOW - DAY_MS - (i + 1) * 1000)
    const map: Record<string, number[]> = { wf_ai: ten }
    await driver.set(ATTEMPT_STORAGE_KEYS.draftingAttempts, map)

    const result = await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    expect(result.outcome).toEqual({ kind: 'pending_paste' })
    expect(result.status?.attemptsRemaining.day).toBe(10)
  })
})

/* ------------------------------------------------------------------ */
/* Key/session lifecycle                                               */
/* ------------------------------------------------------------------ */

describe('lifecycle', () => {
  test('route B without a stored key is refused before anything is created', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('must not be constructed') } })
    const result = await service.start({ workflowId: 'wf_ai', provider: 'google', request: REQUEST })
    expect(result.outcome).toEqual({ kind: 'no_key', provider: 'google' })
    expect(result.status).toBeNull()
    expect(await draftingSessionStore.list()).toEqual([])
  })

  test('cancel drops the session; submissions afterwards report no session', async () => {
    const service = makeService()
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    await service.cancel('wf_ai')
    expect(await service.copyText('wf_ai')).toBeNull()
    expect((await service.submitAnswer('wf_ai', draftAnswer())).outcome).toEqual({ kind: 'no_session' })
    expect((await service.state('wf_ai'))).toBeNull()
  })

  test('a completed session reports closed on further submissions', async () => {
    const service = makeService()
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    await service.submitAnswer('wf_ai', draftAnswer())
    const again = await service.submitAnswer('wf_ai', draftAnswer())
    expect(again.outcome).toEqual({ kind: 'session_closed' })
  })

  test('a fresh start replaces an earlier session for the same workflow', async () => {
    const service = makeService()
    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.start({ workflowId: 'wf_ai', provider: 'manual', request: { ...REQUEST, notes: 'restarted' } })
    expect(result.outcome).toEqual({ kind: 'pending_paste' })
    expect(await service.copyText('wf_ai')).toBe(buildDraftingRequest({ ...REQUEST, notes: 'restarted' }))
  })

  test('disclosure marker delegates to the drafting store', async () => {
    const service = makeService()
    expect(await service.disclosureSeen()).toBe(false)
    await service.markDisclosureSeen()
    expect(await service.disclosureSeen()).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Task 3.1 — the standing answers are written into `cases`             */
/* ------------------------------------------------------------------ */

describe('standing answers → cases (task 3.1, design decision 4)', () => {
  test('the product answers OVERRIDE the model\'s cases values; its item is kept', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const modelWrote = { ...validAnswerDoc(), cases: { item: 's1', nothingFound: 'stop', several: 'ask' } }
    scripted = new ScriptedDraftingProvider([['```json', JSON.stringify({ workflow: modelWrote, questions: [] }), '```'].join('\n')])
    const service = makeService()
    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toMatchObject({ kind: 'draft_valid' })
    // The user said succeed_empty/stop (REQUEST); the model's stop/ask lost.
    expect((entries[0]?.doc as { cases?: unknown }).cases).toEqual({ item: 's1', nothingFound: 'succeed_empty', several: 'stop' })
  })

  test('the model omitting cases entirely still gets the answers injected (it cannot drop them)', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const noCases = validAnswerDoc()
    delete (noCases as { cases?: unknown }).cases
    scripted = new ScriptedDraftingProvider([['```json', JSON.stringify({ workflow: noCases, questions: [] }), '```'].join('\n')])
    const service = makeService()
    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toMatchObject({ kind: 'draft_valid' })
    expect((entries[0]?.doc as { cases?: unknown }).cases).toEqual({ nothingFound: 'succeed_empty', several: 'stop' })
  })

  test('a wrong cases.item fails validation and flows back as draft_invalid (never stored)', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const badItem = { ...validAnswerDoc(), cases: { item: 's99' } }
    const bad = ['```json', JSON.stringify({ workflow: badItem, questions: [] }), '```'].join('\n')
    scripted = new ScriptedDraftingProvider([bad, draftAnswer()])
    const service = makeService()
    const started = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    // The revised answer completes — nothing was stored for the bad one.
    expect(started.outcome).toMatchObject({ kind: 'draft_valid' })
    expect(entries).toHaveLength(1)
    const feedback = scripted.sentTurns[1]?.at(-1)?.content ?? ''
    expect(feedback).toContain('CASES_ITEM_INVALID')
    expect(feedback).toContain('cases.item')
  })

  test('non-enum standing answers refuse the start before anything is created', async () => {
    const service = makeService({ createProvider: async () => { throw new Error('must not be constructed') } })
    const result = await service.start({
      workflowId: 'wf_ai',
      provider: 'manual',
      request: { ...REQUEST, standingAnswers: { nothingFound: 'explode', several: 'stop' } },
    })
    expect(result.outcome).toMatchObject({ kind: 'bad_request' })
    expect(result.status).toBeNull()
    expect(await draftingSessionStore.list()).toEqual([])
  })

  test('applyStandingAnswers is pure over the schema enums', () => {
    for (const nothingFound of NOTHING_FOUND_ACTIONS) {
      for (const several of SEVERAL_ACTIONS) {
        const injected = applyStandingAnswers({ id: 'w', cases: { item: 's1', nothingFound: 'stop', several: 'ask' } }, { nothingFound, several }) as { cases: Record<string, unknown> }
        expect(injected.cases).toEqual({ item: 's1', nothingFound, several })
      }
    }
    // A non-object never crashes the injection.
    expect(applyStandingAnswers('not a doc', { nothingFound: 'stop', several: 'ask' })).toBe('not a doc')
  })
})

/* ------------------------------------------------------------------ */
/* Task 4.1 — the self-test loop                                        */
/* ------------------------------------------------------------------ */

/** A stored report (lib/stores `SelfTestReport`) as the runner writes it. */
function storedReport(overrides: Partial<SelfTestReport> = {}): SelfTestReport {
  return {
    ranAt: new Date(NOW).toISOString(),
    version: 1,
    passed: true,
    runStatus: 'succeeded',
    steps: [],
    ...overrides,
  }
}

const FAILED_STORED_REPORT = storedReport({
  passed: false,
  firstFailure: { stepId: 's1', stepLabel: 'click "Search"', check: 'expects', detail: 'the replay did not execute this step' },
  steps: [{ stepId: 's1', stepLabel: 'click "Search"', checks: [{ check: 'expects', status: 'fail', detail: 'the replay did not execute this step' }] }],
})

describe('the self-test loop (task 4.1)', () => {
  let selfTestScript: DraftingSelfTestRun[]
  let selfTestRuns: Array<{ workflowId: string; version: number }>
  let persistedStatuses: Array<string | undefined>

  /** runSelfTest wired to the script; also records the session status the panel would poll. */
  function scriptedSelfTest(): (workflowId: string, version: number) => Promise<DraftingSelfTestRun> {
    return async (workflowId: string, version: number) => {
      selfTestRuns.push({ workflowId, version })
      const persisted = await draftingSessionStore.get(workflowId)
      persistedStatuses.push(persisted?.status)
      const next = selfTestScript.shift()
      if (next === undefined) throw new Error('self-test script ran dry')
      return next
    }
  }

  beforeEach(() => {
    selfTestScript = []
    selfTestRuns = []
    persistedStatuses = []
  })

  test('fail-once-then-pass: feedback names step+check, both versions stored, attempts counted', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([draftAnswer('wf_ai', 1), draftAnswer('wf_ai', 2)])
    selfTestScript = [{ ok: true, report: FAILED_STORED_REPORT }, { ok: true, report: storedReport({ version: 2 }) }]
    const service = makeService({ runSelfTest: scriptedSelfTest() })

    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_ai', version: 2, doc: expect.anything() })
    expect(result.status?.status).toBe('complete')
    // The replay ran per stored version; the status was persisted as
    // self_testing BEFORE each (the panel's poll beat).
    expect(selfTestRuns).toEqual([{ workflowId: 'wf_ai', version: 1 }, { workflowId: 'wf_ai', version: 2 }])
    expect(persistedStatuses).toEqual(['self_testing', 'self_testing'])
    expect(entries.map((entry) => (entry.doc as { version: number }).version)).toEqual([1, 2])
    // Two attempts: the first send + the feedback auto-send (the replay
    // itself is a local run, not a provider request).
    expect(result.status?.attemptsUsed).toBe(2)
    // The auto-sent turn names the failing step and check as DATA.
    const feedback = scripted.sentTurns[1]?.at(-1)
    expect(feedback?.role).toBe('user')
    expect(feedback?.content).toContain('Failing step: click "Search" (step id "s1")')
    expect(feedback?.content).toContain('Failed check: expects.')
    expect(feedback?.content).toContain('the replay did not execute this step')
    expect(feedback?.content).toContain('SELF-TEST REPORT DATA BEGIN')
  })

  test('a passing replay completes straight to the approval hand-off', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([draftAnswer()])
    selfTestScript = [{ ok: true, report: storedReport() }]
    const service = makeService({ runSelfTest: scriptedSelfTest() })

    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })
    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_ai', version: 1, doc: expect.anything() })
    expect(result.status?.status).toBe('complete')
    expect(result.status?.lastVersion).toBe(1)
    expect(result.status?.lastReport).toBeNull()
    expect(scripted.calls).toBe(1)
  })

  test('the THIRD failed self-test stops at the limit: draft + report kept, no further request', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([draftAnswer('wf_ai', 1), draftAnswer('wf_ai', 2), draftAnswer('wf_ai', 3)])
    const failing = (): DraftingSelfTestRun => ({ ok: true, report: { ...FAILED_STORED_REPORT } })
    selfTestScript = [failing(), failing(), failing()]
    const service = makeService({ runSelfTest: scriptedSelfTest() })

    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    // teaching-loop spec: no further request after the third failed attempt,
    // and the panel gets the draft WITH its failing step and check.
    expect(result.outcome).toEqual({ kind: 'limit_reached' })
    expect(result.status?.status).toBe('limit_reached')
    expect(result.status?.lastVersion).toBe(3)
    // The draft itself is KEPT with the report — never discarded (spec).
    expect((await draftingSessionStore.get('wf_ai'))?.lastDraft).toBeDefined()
    expect(result.status?.lastReport).toEqual({
      stepId: 's1',
      step: 'click "Search"',
      check: 'expects',
      message: 'the replay did not execute this step',
    })
    expect(result.status?.attemptsUsed).toBe(3)
    expect(scripted.calls).toBe(3)
  })

  test('route D: a failed self-test exposes the feedback as the next copy text', async () => {
    scripted = new ScriptedDraftingProvider([]) // never constructed on route D
    selfTestScript = [{ ok: true, report: FAILED_STORED_REPORT }]
    const service = makeService({ runSelfTest: scriptedSelfTest() })

    await service.start({ workflowId: 'wf_ai', provider: 'manual', request: REQUEST })
    const result = await service.submitAnswer('wf_ai', draftAnswer())

    expect(result.outcome).toEqual({ kind: 'pending_paste' })
    expect(result.status?.lastReport).toMatchObject({ stepId: 's1', step: 'click "Search"', check: 'expects' })
    const copy = await service.copyText('wf_ai')
    expect(copy).toContain('failed the readiness self-test replay')
    expect(copy).toContain('Failing step: click "Search" (step id "s1")')
    expect(providerConstructed).toBe(0)
  })

  test('a replay refusal becomes a document-level report and stays in the loop', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    scripted = new ScriptedDraftingProvider([draftAnswer('wf_ai', 1), draftAnswer('wf_ai', 2)])
    selfTestScript = [{ ok: false, error: 'No recording exists for workflow "wf_ai".' }, { ok: true, report: storedReport({ version: 2 }) }]
    const service = makeService({ runSelfTest: scriptedSelfTest() })

    const result = await service.start({ workflowId: 'wf_ai', provider: 'anthropic', request: REQUEST })

    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_ai', version: 2, doc: expect.anything() })
    // The refusal's honest text rode the feedback turn as a document-level report.
    const refusalFeedback = scripted.sentTurns[1]?.at(-1)?.content ?? ''
    expect(refusalFeedback).toContain('the replay could not start')
    expect(refusalFeedback).toContain('No recording exists for workflow "wf_ai".')
    expect(result.status?.lastReport).toBeNull() // the second replay PASSED — the report cleared for the hand-off
  })

  test('a submission while the replay runs is refused as busy', async () => {
    const service = makeService({ runSelfTest: scriptedSelfTest() })
    await seedSession({ status: 'self_testing', provider: 'anthropic', sessionAttempts: 1, lastVersion: 1, lastDraft: validAnswerDoc() })

    const result = await service.submitAnswer('wf_ai', draftAnswer())
    expect(result.outcome).toEqual({ kind: 'session_busy' })
    expect(result.status?.status).toBe('self_testing')
    expect(entries).toEqual([])
  })

  test('submitSelfTestFeedback reopens a self_testing session (the loop\u2019s external seam)', async () => {
    const service = makeService({ runSelfTest: scriptedSelfTest() })
    await seedSession({ status: 'self_testing', sessionAttempts: 1, lastVersion: 1, lastDraft: validAnswerDoc() })

    const result = await service.submitSelfTestFeedback('wf_ai', { stepId: 's2', step: 'type the month', check: 'page', message: 'the path differs' })
    expect(result.outcome).toEqual({ kind: 'pending_paste' }) // seeded route D: the feedback becomes the copy text
    expect(result.status?.lastReport).toMatchObject({ step: 'type the month', check: 'page' })
  })

  test('selfTestFailureReportFrom maps the stored report; a failed run without a step failure is document-level', () => {
    expect(selfTestFailureReportFrom(storedReport())).toBeNull()
    expect(selfTestFailureReportFrom(FAILED_STORED_REPORT)).toEqual({
      stepId: 's1',
      step: 'click "Search"',
      check: 'expects',
      message: 'the replay did not execute this step',
    })
    const runFailed = storedReport({ passed: false, runStatus: 'stopped-by-user', runFailure: 'the tab was closed' })
    expect(selfTestFailureReportFrom(runFailed)).toEqual({
      step: 'the draft replay',
      check: 'the replay ended stopped-by-user',
      message: 'the tab was closed',
    })
  })
})

/* ------------------------------------------------------------------ */
/* Route A: the hosted relay (add-hosted-ai-drafting tasks 3.1/3.2/3.3) */
/* ------------------------------------------------------------------ */

describe('drafting service — hosted route A', () => {
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
    entries = []
    providerConstructed = 0
    scripted = new ScriptedDraftingProvider([])
  })

  test('start mints the session uuid, passes the attribution context, and the draft carries hosted provenance', async () => {
    const contexts: Array<{ workflowId: string; sessionId: string; purpose: string }> = []
    scripted = new ScriptedDraftingProvider([draftAnswer('wf_ai', 1)])
    const service = createDraftingService({
      now: () => NOW,
      createProvider: async (_provider, context) => {
        contexts.push(context)
        providerConstructed += 1
        return scripted
      },
      onDraftValid: async (workflowId, doc, provenance) => {
        entries.push({ workflowId, doc, provenance })
        return { version: (doc as { version: number }).version, doc }
      },
    })

    const result = await service.start({ workflowId: 'wf_ai', provider: 'hosted', request: REQUEST })

    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_ai', version: 1, doc: expect.anything() })
    expect(contexts).toHaveLength(1)
    // The session's uuid: a valid uuid, minted once, carried on the session.
    expect(contexts[0]).toMatchObject({ workflowId: 'wf_ai', purpose: 'draft' })
    expect(contexts[0]!.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    const stored = await draftingSessionStore.get('wf_ai')
    expect(stored?.sessionId).toBe(contexts[0]!.sessionId)
    // Task 3.3: the draft's provenance names the hosted route.
    expect(entries[0]?.provenance).toEqual({ source: 'ai', route: 'hosted' })
  })

  test('a legacy session without a sessionId mints one on its first hosted send and persists it', async () => {
    // The mint happens on a SEND — seed a hosted session with pending
    // questions, whose answers submission auto-sends (sendAndProcess).
    await seedSession({ provider: 'hosted', sessionId: undefined, pendingQuestions: ['Which link?'] })
    const contexts: Array<{ sessionId: string }> = []
    scripted = new ScriptedDraftingProvider([draftAnswer()])
    const service = createDraftingService({
      now: () => NOW,
      createProvider: async (_provider, context) => {
        contexts.push(context)
        return scripted
      },
      onDraftValid: async (workflowId, doc, provenance) => {
        entries.push({ workflowId, doc, provenance })
        return { version: (doc as { version: number }).version, doc }
      },
    })

    const result = await service.submitAnswer('wf_ai', 'The Statements link.')
    expect(result.outcome.kind).toBe('draft_valid')
    expect(contexts).toHaveLength(1)
    const stored = await draftingSessionStore.get('wf_ai')
    // The SAME uuid every later turn of this conversation carries.
    expect(stored?.sessionId).toBe(contexts[0]!.sessionId)
  })

  test('a 429 ai-cap from the relay reaches the outcome with its scope and reset instant', async () => {
    const service = makeService({
      createProvider: async () => {
        throw new DraftingApiError('ai_cap', 'The hosted AI daily limit for this workflow is reached.', {
          scope: 'workflow',
          resetsAt: '2026-12-11T08:00:00.000Z',
        })
      },
    })
    const result = await service.start({ workflowId: 'wf_cap', provider: 'hosted', request: REQUEST })
    expect(result.outcome).toEqual({
      kind: 'provider_error',
      errorKind: 'ai_cap',
      message: 'The hosted AI daily limit for this workflow is reached.',
      capScope: 'workflow',
      resetsAt: '2026-12-11T08:00:00.000Z',
    })
    // The session is kept (the pending turn stays pending — a retry path).
    const stored = await draftingSessionStore.get('wf_cap')
    expect(stored?.status).toBe('active')
  })

  test('a 402 from the relay reaches the outcome as plan_required', async () => {
    const service = makeService({
      createProvider: async () => {
        throw new DraftingApiError('plan_required', 'AI drafting through our hosted service needs the Solo plan.')
      },
    })
    const result = await service.start({ workflowId: 'wf_plan', provider: 'hosted', request: REQUEST })
    expect(result.outcome).toEqual({
      kind: 'provider_error',
      errorKind: 'plan_required',
      message: 'AI drafting through our hosted service needs the Solo plan.',
    })
  })

  test('hosted start never asks for a provider key', async () => {
    // No key stored — route B would refuse with no_key; route A starts.
    scripted = new ScriptedDraftingProvider([draftAnswer('wf_nokey', 1)])
    const service = makeService()
    const result = await service.start({ workflowId: 'wf_nokey', provider: 'hosted', request: REQUEST })
    expect(result.outcome).toEqual({ kind: 'draft_valid', workflowId: 'wf_nokey', version: 1, doc: expect.anything() })
  })
})
