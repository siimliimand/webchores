// @vitest-environment jsdom
/**
 * Component tests for the repair view (add-repair-flow tasks 3.5/3.6),
 * following the RatingSheet.test.tsx pattern: the tiny createRoot harness,
 * no testing-library. The api module and the workflow-record store are
 * mocked; the SENDS are pinned through the mocked api's calls, the
 * onDone/onDraftValid callbacks' pure contract — idle → start (route D) →
 * the paste pane; a stored proposal → the diff + Apply when the self-apply
 * gate said yes, reason + "Review and approve" when refused; the hand-over
 * evidence round back into repair-start.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { SCHEMA_VERSION, type WorkflowDocument } from '@bwa/workflow-schema'
import type { RepairFlowReply, RepairSessionStatus, RepairStateReply } from '../../../lib/protocol'
import type { WorkflowRecord } from '../../../lib/stores'
import { RepairView } from './RepairView'
import * as api from '../api'
import { loadWorkflowRecord } from '../../../lib/stores'

vi.mock('../api', () => ({
  repairGetState: vi.fn(),
  repairStart: vi.fn(),
  repairSubmitAnswer: vi.fn(),
  repairCopyText: vi.fn(),
  repairCancel: vi.fn(),
  repairApply: vi.fn(),
  repairHandoverStart: vi.fn(),
  repairHandoverCancel: vi.fn(),
  repairStop: vi.fn(),
  readDraftingKeys: vi.fn(async () => ({})),
  draftingGetState: vi.fn(async () => ({
    type: 'drafting-state',
    workflowId: 'wf-portal',
    keys: { anthropic: null, google: null },
    disclosureSeen: true,
    hostedDisclosureSeen: true,
    attemptsRemaining: { session: 3, day: 10 },
    session: null,
  })),
  draftingAckDisclosure: vi.fn(),
  draftingAckHostedDisclosure: vi.fn(),
  // The real parsed-doc guard, mirrored (the component imports it from api).
  asWorkflowDocument: (value: unknown): WorkflowDocument | null => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    if (typeof (value as { id?: unknown }).id !== 'string') return null
    if (!Array.isArray((value as { steps?: unknown }).steps)) return null
    return value as WorkflowDocument
  },
}))

const settings = vi.hoisted(() => ({ value: {} as { ledBuilding?: boolean } }))
vi.mock('../../../lib/stores', () => ({
  loadWorkflowRecord: vi.fn(),
  loadSettings: vi.fn(async () => settings.value),
}))

const WORKFLOW_ID = 'wf-portal'
const RUN_ID = 'run-1'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const doc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: WORKFLOW_ID,
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'Portal statements',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [
    { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
    { id: 's2', type: 'click', effect: 'read', target: { locators: ['role=button[name=Search]'] }, expect: {} },
    { id: 's3', type: 'extract', target: { locators: ['css=#total'] }, expect: {} },
  ],
  ...overrides,
})

const BASELINE_DOC = doc()
const REPAIRED_DOC = doc({
  version: 3,
  changeNote: 'Repair: step s2 locator updated after the page changed (not-found).',
  steps: [
    { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
    { id: 's2', type: 'click', effect: 'read', target: { locators: ['role=button[name=Search invoices]'] }, expect: {} },
    { id: 's3', type: 'extract', target: { locators: ['css=#total'] }, expect: {} },
  ],
})

const record = (): WorkflowRecord => ({
  id: WORKFLOW_ID,
  name: 'Portal statements',
  versions: {
    1: { doc: BASELINE_DOC, importedAt: '2026-02-01T09:00:00.000Z' },
    3: { doc: REPAIRED_DOC, importedAt: '2026-03-01T10:00:00.000Z', provenance: { source: 'repair' } },
  },
  approvals: { 1: { approvedAt: '2026-02-02T09:00:00.000Z', requestedOrigins: [], requestedOptionalPermissions: [] } },
  changeLog: [],
})

/** A protocol-shaped repair session with every field the panel renders. */
function session(overrides: Partial<RepairSessionStatus> = {}): RepairSessionStatus {
  return {
    runId: RUN_ID,
    workflowId: WORKFLOW_ID,
    stepId: 's2',
    kind: 'not-found',
    provider: 'anthropic',
    status: 'active',
    startedAt: '2026-03-01T11:00:00.000Z',
    attemptsUsed: 0,
    attemptsRemaining: { session: 3, day: 10 },
    questions: null,
    questionsTruncated: false,
    copyText: null,
    lastProposal: null,
    ...overrides,
  }
}

/** The `repair-state` reply the mock answers by default: a waiting page-changed run, no session. */
function stateReply(overrides: Record<string, unknown> = {}): RepairStateReply {
  return {
    type: 'repair-state',
    runId: RUN_ID,
    found: true,
    workflowId: WORKFLOW_ID,
    workflowName: 'Portal statements',
    failure: { kind: 'not-found', stepId: 's2', message: 'No locator matched an element.' },
    session: null,
    ...overrides,
  } as RepairStateReply
}

/* ------------------------------------------------------------------ */
/* Tiny render harness (no testing-library dependency)                 */
/* ------------------------------------------------------------------ */

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.mocked(loadWorkflowRecord).mockResolvedValue(record())
  vi.mocked(api.repairGetState).mockResolvedValue(stateReply() as never)
  vi.mocked(api.repairStart).mockResolvedValue(null)
  vi.mocked(api.repairApply).mockResolvedValue(null)
  vi.mocked(api.repairHandoverStart).mockResolvedValue(null)
  vi.mocked(api.repairStop).mockResolvedValue(null)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  // resetAllMocks (not clearAllMocks): an unconsumed mockResolvedValueOnce
  // from a failed test must not leak into the next one.
  vi.resetAllMocks()
})

function render(onDone = vi.fn(), onDraftValid = vi.fn()): { onDone: ReturnType<typeof vi.fn>; onDraftValid: ReturnType<typeof vi.fn> } {
  act(() => {
    root.render(<RepairView workflowId={WORKFLOW_ID} runId={RUN_ID} onDone={onDone} onDraftValid={onDraftValid} />)
  })
  return { onDone, onDraftValid }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** The buttons whose text matches, in document order. */
function buttonsWith(text: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button')).filter((button) => button.textContent?.trim() === text) as HTMLButtonElement[]
}

function radios(): HTMLInputElement[] {
  return Array.from(container.querySelectorAll('input[type="radio"]')) as HTMLInputElement[]
}

function click(button: HTMLButtonElement | HTMLInputElement): void {
  act(() => {
    button.click()
  })
}

function textOf(): string {
  return container.textContent ?? ''
}

function setRadio(value: string): void {
  const radio = radios().find((candidate) => candidate.value === value)
  expect(radio).toBeDefined()
  if (radio !== undefined) {
    act(() => {
      radio.click()
    })
  }
}

/** Types into a textarea via React's native value setter (the controlled-input tracker). */
async function typeTextarea(label: string, text: string): Promise<void> {
  const textarea = Array.from(container.querySelectorAll('textarea')).find((candidate) => candidate.getAttribute('aria-label') === label)
  expect(textarea).toBeDefined()
  await act(async () => {
    if (textarea !== null && textarea !== undefined) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, text)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await Promise.resolve()
  })
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('RepairView', () => {
  test('the idle pane renders the failure header, the route choice and honest disabled starts; Stop is offered', async () => {
    render()
    await flush()
    expect(textOf()).toContain('Repair')
    expect(textOf()).toContain('Portal statements')
    // "What changed": the failed step + the kind label + the failure message.
    expect(textOf()).toContain('Step s2 failed — the target is gone from the page.')
    expect(textOf()).toContain('No locator matched an element.')
    // Four routes (hosted visible without a known off answer).
    expect(radios().map((radio) => radio.value)).toEqual(['manual', 'hosted', 'anthropic', 'google'])
    // Nothing starts before a route is chosen.
    expect(buttonsWith('Start repair')[0]?.disabled).toBe(true)
    expect(buttonsWith('Do this step myself')[0]?.disabled).toBe(true)
    // The run can always be given up on.
    expect(buttonsWith('Stop').length).toBe(1)
    // Choosing a route enables the starts.
    setRadio('manual')
    expect(buttonsWith('Start repair')[0]?.disabled).toBe(false)
    expect(buttonsWith('Do this step myself')[0]?.disabled).toBe(false)
  })

  test('a key route without a stored key is unavailable with the honest hint', async () => {
    render()
    await flush()
    const anthropic = radios().find((radio) => radio.value === 'anthropic')
    expect(anthropic?.disabled).toBe(true)
    expect(textOf()).toContain('Anthropic key needs a key')
  })

  test('start repair (route D): the paste pane renders the copy box and submits the pasted answer', async () => {
    const pasted: Array<{ runId: string; text: string }> = []
    vi.mocked(api.repairStart).mockImplementationOnce(async (request) => {
      expect(request.provider).toBe('manual')
      expect(request.notes).toBeUndefined()
      return {
        type: 'repair-start-result',
        ok: true,
        runId: RUN_ID,
        outcome: 'pending_paste',
        status: session({ provider: 'manual', copyText: 'Repair the workflow: …' }),
      } satisfies RepairFlowReply
    })
    vi.mocked(api.repairSubmitAnswer).mockImplementationOnce(async (runId, text) => {
      pasted.push({ runId, text })
      return {
        type: 'repair-submit-result',
        ok: true,
        runId: RUN_ID,
        outcome: 'proposal_stored',
        status: session({ provider: 'manual', status: 'proposing', copyText: null, lastProposal: {
          version: 3,
          baselineVersion: 1,
          scopeWidened: false,
          selfApply: { ok: true },
          doc: REPAIRED_DOC,
        } }),
      } satisfies RepairFlowReply
    })
    const { onDone } = render()
    await flush()
    setRadio('manual')
    click(buttonsWith('Start repair')[0] as HTMLButtonElement)
    await flush()
    // The paste pane: the request is inspectable, the attempt note shows.
    expect(textOf()).toContain('Your request is ready')
    expect(textOf()).toContain('Repair the workflow: …')
    expect(textOf()).toContain('Each paste counts as one of your 3 attempts this session.')
    expect(textOf()).toContain('3 of 3 attempts left this session · 10 of 10 left today')
    // The answer round-trips verbatim, then the proposal pane takes over.
    await typeTextarea('Pasted answer', 'here is the fixed document …')
    click(buttonsWith('Use this answer')[0] as HTMLButtonElement)
    await flush()
    expect(pasted).toEqual([{ runId: RUN_ID, text: 'here is the fixed document …' }])
    expect(textOf()).toContain('Apply repair')
    expect(onDone).not.toHaveBeenCalled()
  })

  test('a stored proposal: the diff renders; the self-apply gate passing offers Apply, and applying ends the view', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(
      stateReply({
        session: session({
          status: 'proposing',
          lastProposal: { version: 3, baselineVersion: 1, scopeWidened: true, selfApply: { ok: true }, doc: REPAIRED_DOC },
        }),
      }),
    )
    const { onDone } = render()
    await flush()
    // The scope-widened flag renders prominently above the diff.
    expect(textOf()).toContain('This repair widens scope — review it carefully')
    // The diff, computed panel-side against the stored baseline.
    expect(textOf()).toContain('What changed since the version you approved')
    expect(textOf()).toContain('Compared with version 1')
    expect(textOf()).toContain('Note from the author of this version')
    // The gate passing → Apply (never the approval routing yet).
    expect(buttonsWith('Apply repair').length).toBe(1)
    expect(buttonsWith('Review and approve').length).toBe(0)
    // Applying restarts the occurrence — the view hands back to the status list.
    vi.mocked(api.repairApply).mockResolvedValueOnce({ type: 'repair-apply-result', ok: true, runId: RUN_ID, version: 3, restartedRunId: 'run-2' })
    click(buttonsWith('Apply repair')[0] as HTMLButtonElement)
    await flush()
    expect(api.repairApply).toHaveBeenCalledWith(RUN_ID)
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  test('a refused proposal: the gate reason renders and Review and approve hands the STORED version to App', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(
      stateReply({
        session: session({
          status: 'proposing',
          lastProposal: {
            version: 3,
            baselineVersion: 1,
            scopeWidened: false,
            selfApply: { ok: false, reason: 'a saved test case failed on replay' },
            doc: REPAIRED_DOC,
          },
        }),
      }),
    )
    const { onDraftValid } = render()
    await flush()
    expect(textOf()).not.toContain('This repair widens scope')
    expect(textOf()).toContain('This repair cannot apply itself — a saved test case failed on replay.')
    expect(buttonsWith('Apply repair').length).toBe(0)
    expect(buttonsWith('Review and approve').length).toBe(1)
    click(buttonsWith('Review and approve')[0] as HTMLButtonElement)
    // The version is already stored — the screen switch carries it, no import.
    expect(onDraftValid).toHaveBeenCalledWith(WORKFLOW_ID, 3)
  })

  test('the hand-over evidence flow: the waiting pane, then the masked evidence offered back into the repair', async () => {
    // The hand-over lives on the proposing pane (the session exists — the
    // hand-over feeds it); the parked proposal is a hand-over draft that
    // never self-applies.
    vi.mocked(api.repairGetState).mockResolvedValue(
      stateReply({
        session: session({
          status: 'proposing',
          lastProposal: {
            version: 4,
            baselineVersion: 1,
            scopeWidened: false,
            selfApply: { ok: false, reason: 'you acted by hand, so the draft always goes through approval' },
            doc: REPAIRED_DOC,
          },
        }),
      }),
    )
    vi.mocked(api.repairHandoverStart).mockResolvedValueOnce({
      type: 'repair-handover-result',
      ok: true,
      runId: RUN_ID,
      outcome: 'evidence',
      evidence: 'click at … on "Submit" (masked)',
    })
    render()
    await flush()
    click(buttonsWith('Do this step myself')[0] as HTMLButtonElement)
    // The armed capture takes over the view immediately (before any reply).
    expect(textOf()).toContain('Click the right element in the automation window')
    await flush()
    // The session exists → no repair-start precedes the hand-over.
    expect(api.repairStart).not.toHaveBeenCalled()
    expect(api.repairHandoverStart).toHaveBeenCalledWith(RUN_ID)
    // The evidence comes back: it is offered back into the repair as notes.
    expect(textOf()).toContain('masked notes')
    expect(textOf()).toContain('click at … on "Submit" (masked)')
    vi.mocked(api.repairStart).mockResolvedValueOnce({
      type: 'repair-start-result',
      ok: true,
      runId: RUN_ID,
      outcome: 'needs_answers',
      questions: ['Which column is the total?'],
      questionsTruncated: false,
      status: session({ questions: ['Which column is the total?'] }),
    } satisfies RepairFlowReply)
    click(buttonsWith('Send this to the repair')[0] as HTMLButtonElement)
    await flush()
    expect(api.repairStart).toHaveBeenCalledWith({ runId: RUN_ID, provider: 'anthropic', notes: 'click at … on "Submit" (masked)' })
    // The repaired session continues on the questions pane.
    expect(textOf()).toContain('The model asks')
    expect(textOf()).toContain('Which column is the total?')
  })

  test('a user who cannot answer the questions lets the AI decide, without typing anything', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(stateReply({ session: session({ questions: ['Which locator should I use?'] }) }))
    vi.mocked(api.repairSubmitAnswer).mockResolvedValueOnce(null)
    render()
    await flush()
    click(buttonsWith('I don’t know, let the AI decide')[0] as HTMLButtonElement)
    await flush()
    expect(api.repairSubmitAnswer).toHaveBeenCalledWith(RUN_ID, expect.stringContaining('Choose the most likely fix yourself'))
  })

  test('the hand-over refuses without a session until a route starts one; sensitive lands as an honest error line', async () => {
    render()
    await flush()
    setRadio('manual')
    vi.mocked(api.repairStart).mockResolvedValueOnce({
      type: 'repair-start-result',
      ok: true,
      runId: RUN_ID,
      outcome: 'pending_paste',
      status: session({ provider: 'manual', copyText: 'Repair the workflow: …' }),
    } satisfies RepairFlowReply)
    vi.mocked(api.repairHandoverStart).mockResolvedValueOnce({
      type: 'repair-handover-result',
      ok: false,
      runId: RUN_ID,
      outcome: 'sensitive',
      error: 'The action was on a sensitive field — nothing was captured.',
    })
    click(buttonsWith('Do this step myself')[0] as HTMLButtonElement)
    await flush()
    // No session existed → the view started one first (route D, no attempt).
    expect(api.repairStart).toHaveBeenCalledWith({ runId: RUN_ID, provider: 'manual' })
    expect(api.repairHandoverStart).toHaveBeenCalledWith(RUN_ID)
    // The sensitive outcome is a short inline error, back on the paste pane.
    expect(textOf()).toContain('The action was on a sensitive field — nothing was captured.')
    expect(textOf()).toContain('Your request is ready')
  })

  test('the limit pane keeps the proposal and hands it to the approval screen', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(
      stateReply({
        session: session({
          status: 'limit_reached',
          attemptsRemaining: { session: 0, day: 0 },
          lastProposal: { version: 3, baselineVersion: 1, scopeWidened: false, selfApply: { ok: false, reason: 'the automation tab is gone' }, doc: REPAIRED_DOC },
        }),
      }),
    )
    const { onDraftValid } = render()
    await flush()
    expect(textOf()).toContain('Repair stopped — attempt limit reached (3 per session, 10 per workflow per day).')
    expect(textOf()).toContain('Your latest proposal is saved.')
    click(buttonsWith('Review and approve')[0] as HTMLButtonElement)
    expect(onDraftValid).toHaveBeenCalledWith(WORKFLOW_ID, 3)
  })

  test('the limit pane without a valid proposal reports only — never a discard', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(
      stateReply({ session: session({ status: 'limit_reached', attemptsRemaining: { session: 0, day: 0 }, lastProposal: null }) }),
    )
    render()
    await flush()
    expect(textOf()).toContain('Repair stopped')
    expect(textOf()).not.toContain('Your latest proposal is saved.')
    expect(buttonsWith('Review and approve').length).toBe(0)
  })

  test('a run that stopped waiting shows the honest gone pane; Back ends the view', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(
      stateReply({ found: false, workflowId: undefined, workflowName: undefined, failure: undefined, session: null }),
    )
    const { onDone } = render()
    await flush()
    expect(textOf()).toContain('This run is not waiting anymore')
    click(buttonsWith('Back')[0] as HTMLButtonElement)
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  test('Stop gives up on the run without a repair and ends the view', async () => {
    const { onDone } = render()
    await flush()
    vi.mocked(api.repairStop).mockResolvedValueOnce({ type: 'operation-result', request: 'repair-stop', ok: true })
    setRadio('manual')
    click(buttonsWith('Stop')[0] as HTMLButtonElement)
    await flush()
    expect(api.repairStop).toHaveBeenCalledWith(RUN_ID)
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})

describe('"Fix it" (add-ai-led-building 7.3)', () => {
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 4; turn += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
  }
  const proposing = (selfApply: { ok: true } | { ok: false; reason: string }) =>
    stateReply({
      session: session({ status: 'proposing', provider: 'hosted', lastProposal: { version: 3, baselineVersion: 1, doc: REPAIRED_DOC, scopeWidened: false, selfApply } as never }),
    }) as never

  beforeEach(() => {
    settings.value = { ledBuilding: true }
    vi.mocked(loadWorkflowRecord).mockResolvedValue(record())
    vi.mocked(api.readDraftingKeys).mockResolvedValue({})
    vi.mocked(api.draftingGetState).mockResolvedValue({ keys: { anthropic: null, google: null }, disclosureSeen: true, hostedDisclosureSeen: true } as never)
    ;(api.asWorkflowDocument as unknown) = (value: unknown) => value
  })
  afterEach(() => {
    settings.value = {}
  })

  test('it starts with the stored AI and no notes, and asks nothing first', async () => {
    render()
    await settle()
    expect(api.repairStart).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, provider: 'hosted' })
    expect(radios()).toHaveLength(0)
    expect(container.querySelector('textarea')).not.toBeNull()
    expect(textOf()).toContain('Show it myself')
  })

  test('the fix is one question; "Yes" applies what may apply itself', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(proposing({ ok: true }))
    render()
    await settle()
    expect(textOf()).toContain('The button is now called “Search invoices”. Shall I use it?')
    click(container.querySelector<HTMLButtonElement>('[data-repair-yes]')!)
    await settle()
    expect(api.repairApply).toHaveBeenCalledWith(RUN_ID)
    expect(api.repairStart).not.toHaveBeenCalled()
  })

  test('"Yes" leads to the approval when the rules ask for one', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(proposing({ ok: false, reason: 'scope' }))
    const { onDraftValid } = render()
    await settle()
    click(container.querySelector<HTMLButtonElement>('[data-repair-yes]')!)
    await settle()
    expect(onDraftValid).toHaveBeenCalledWith(WORKFLOW_ID, 3)
    expect(api.repairApply).not.toHaveBeenCalled()
  })

  test('"No" lets the user write or show it', async () => {
    vi.mocked(api.repairGetState).mockResolvedValue(proposing({ ok: true }))
    render()
    await settle()
    click(container.querySelector<HTMLButtonElement>('[data-repair-no]')!)
    expect(textOf()).toContain('What should be different?')
    const box = container.querySelector<HTMLTextAreaElement>('[data-repair-words]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'the other button')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click(container.querySelector<HTMLButtonElement>('[data-repair-send]')!)
    await settle()
    expect(api.repairStart).toHaveBeenCalledWith({ runId: RUN_ID, provider: 'hosted', notes: 'the other button' })
  })
})
