// @vitest-environment jsdom
/**
 * Component tests for the edit view (add-guided-builder task 4.2, the
 * session/protocol contract), following the RepairView.test.tsx pattern:
 * the api module and the workflow-record store are MOCKED. The pinned
 * flows: submitting starts the session in EDIT mode (`builder-start` with
 * workflowId + editRequest and NO goal), the returned statuses render in
 * the shared pane (the first-request privacy gate; draft-ready with the
 * change note + replay result → the existing approval screen's hand-off),
 * a failed start renders the honest fallback, and an empty request sends
 * nothing.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { SCHEMA_VERSION, type WorkflowDocument } from '@bwa/workflow-schema'
import type { BuilderResultReply, BuilderSessionStatus } from '../../../lib/protocol'
import type { WorkflowRecord } from '../../../lib/stores'
import { EditView } from './EditView'
import * as api from '../api'
import { loadWorkflowRecord } from '../../../lib/stores'

vi.mock('../api', () => {
  // EVERY builder + drafting send the panel knows, as spies: the tests pin
  // exactly which fires (the edit start) and that none of the OTHER AI
  // routes does.
  return {
    builderGetState: vi.fn(),
    builderStart: vi.fn(),
    builderStartEdit: vi.fn(),
    builderSendRequest: vi.fn(),
    builderCancel: vi.fn(),
    builderApproveStep: vi.fn(),
    builderRejectStep: vi.fn(),
    builderConfirmStep: vi.fn(),
  builderCancelStep: vi.fn(),
        builderFinish: vi.fn(),
    builderEndRepeat: vi.fn(),
      builderAnswerEffect: vi.fn(),
    builderAnswerQuestions: vi.fn(),
    builderPickStart: vi.fn(),
    builderPickStop: vi.fn(),
    builderPickChoice: vi.fn(),
    builderSetValue: vi.fn(),
    builderGrantScreenshot: vi.fn(),
    builderStandingAnswers: vi.fn(),
    builderGetUsage: vi.fn(),
    onBuilderEvent: vi.fn(() => () => {}),
    readDraftingKeys: vi.fn(async () => ({})),
    draftingGetState: vi.fn(),
    draftingStart: vi.fn(),
    draftingSubmitAnswer: vi.fn(),
    draftingCancel: vi.fn(),
    draftingTestKey: vi.fn(),
    connectorPrepareShare: vi.fn(),
    connectorShareRecording: vi.fn(),
    repairGetState: vi.fn(),
    repairStart: vi.fn(),
    repairSubmitAnswer: vi.fn(),
  }
})

vi.mock('../../../lib/stores', () => ({
  loadWorkflowRecord: vi.fn(),
}))

/* ------------------------------------------------------------------ */
/* Tiny render harness                                                 */
/* ------------------------------------------------------------------ */

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  // The mount read: idle unless a test overrides it.
  vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui)
  })
}

function buttonsWith(text: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button')).filter((button) => button.textContent?.includes(text))
}

async function clickButton(text: string): Promise<void> {
  const button = buttonsWith(text)[0]
  expect(button, `button "${text}" should render`).toBeDefined()
  await act(async () => {
    button?.click()
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function setInput(label: string, value: string): Promise<void> {
  const input =
    container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) ??
    container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)
  expect(input, `input "${label}" should render`).not.toBeNull()
  await act(async () => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, value)
    input?.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
}

function replyWith(session: BuilderSessionStatus | null, ok = true, error?: string): BuilderResultReply {
  return { type: 'builder-result', request: 'builder-get-state', ok, ...(error !== undefined ? { error } : {}), session }
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const doc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: 'wf_portal',
  schema: SCHEMA_VERSION,
  version: 2,
  name: 'Portal statements',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} }],
  ...overrides,
})

const record = (): WorkflowRecord => ({
  id: 'wf_portal',
  name: 'Portal statements',
  versions: {
    1: { doc: doc({ version: 1 }), importedAt: '2026-02-01T09:00:00.000Z' },
    3: {
      doc: doc({ version: 3, changeNote: 'Download the PDF instead of the CSV.' }),
      importedAt: '2026-03-01T10:00:00.000Z',
      evidence: { selfTest: { ranAt: '2026-03-01T10:05:00.000Z', version: 3, passed: true, runStatus: 'succeeded', steps: [] } },
    },
  },
  approvals: { 1: { approvedAt: '2026-02-02T09:00:00.000Z', requestedOrigins: [], requestedOptionalPermissions: [] } },
  changeLog: [],
  activeVersion: 1,
})

const editSession = (overrides: Partial<BuilderSessionStatus> = {}): BuilderSessionStatus => ({
  workflowId: 'wf_portal',
  name: 'Portal statements',
  origin: 'portal.supplier.example',
  startUrl: 'https://portal.supplier.example/',
  goal: '',
  provider: 'hosted',
  status: 'first-request',
  mode: 'edit',
  startedAt: '2026-12-11T10:00:00.000Z',
  stepCount: 0,
  say: '',
  proposal: null,
  stepResult: null,
  questions: null,
  screenshotReason: null,
  picked: null,
  pendingValueName: null,
  effectQuestionStep: null,
  standingAnswers: null,
  pendingRequest: { text: 'THE REQUEST: revise the workflow "Portal statements": download the PDF instead of the CSV. Outline: …', isFirst: true },
  lastError: null,
  draft: null,
  error: null,
  moneyBlocked: null,
  instruction: null,
  stepList: [],
  openRepeat: null,
  movedByHand: null,
  notice: null,
  ...overrides,
})

const WORKFLOW_ID = 'wf_portal'

/** Mounts with the record loaded and flushes the initial state reads. */
async function mountLoaded(): Promise<void> {
  vi.mocked(loadWorkflowRecord).mockResolvedValue(record())
  render(<EditView workflowId={WORKFLOW_ID} onDone={vi.fn()} onDraftValid={vi.fn()} />)
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('EditView start form', () => {
  test('the request box renders with the workflow’s name; a stored draft shows its change note and replay result', async () => {
    await mountLoaded()
    expect(container.textContent).toContain('Portal statements')
    expect(container.querySelector('textarea[aria-label="Describe the change in your own words"]')).not.toBeNull()
    const draftCard = container.querySelector('[data-edit-draft]')
    expect(draftCard?.textContent).toContain('Version 3')
    expect(draftCard?.textContent).toContain('Download the PDF instead of the CSV.')
    expect(draftCard?.textContent).toContain('replay passed')
  })

  test('an empty request leaves submit disabled and sends nothing', async () => {
    await mountLoaded()
    const submit = buttonsWith('Request the change')[0]
    expect(submit?.disabled).toBe(true)
    expect(api.builderStartEdit).not.toHaveBeenCalled()
    expect(api.builderStart).not.toHaveBeenCalled()
    expect(api.draftingStart).not.toHaveBeenCalled()
  })
})

describe('EditView edit-mode start (the contract)', () => {
  test('submitting starts the session via builder-start with workflowId + editRequest and NO goal', async () => {
    vi.mocked(api.builderStartEdit).mockResolvedValue(replyWith(editSession()))
    await mountLoaded()
    await setInput('Describe the change in your own words', 'download the PDF instead of the CSV')
    // The route picker requires a choice (hosted needs no key).
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="builder-route"][value="hosted"]')?.click()
      await Promise.resolve()
    })
    await clickButton('Request the change')
    expect(api.builderStartEdit).toHaveBeenCalledTimes(1)
    const payload = vi.mocked(api.builderStartEdit).mock.calls[0]?.[0]
    expect(payload).toEqual({
      workflowId: WORKFLOW_ID,
      name: 'Portal statements',
      editRequest: 'download the PDF instead of the CSV',
      provider: 'hosted',
      standingAnswers: { nothingFound: 'ask', several: 'ask' },
    })
    expect(JSON.stringify(payload)).not.toContain('"goal"')
    // No other AI route fired.
    expect(api.builderStart).not.toHaveBeenCalled()
    expect(api.draftingStart).not.toHaveBeenCalled()
    expect(api.connectorPrepareShare).not.toHaveBeenCalled()
    expect(api.repairStart).not.toHaveBeenCalled()
  })

  test('the returned edit session renders in the shared pane: the first-request gate with the request text + Send', async () => {
    vi.mocked(api.builderStartEdit).mockResolvedValue(replyWith(editSession()))
    vi.mocked(api.builderSendRequest).mockResolvedValue(
      replyWith(editSession({ status: 'proposing', pendingRequest: { text: '…', isFirst: false } })),
    )
    await mountLoaded()
    await setInput('Describe the change in your own words', 'download the PDF instead of the CSV')
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="builder-route"][value="hosted"]')?.click()
      await Promise.resolve()
    })
    await clickButton('Request the change')
    const gate = container.querySelector('[data-first-request]')
    expect(gate).not.toBeNull()
    expect(gate?.textContent).toContain('nothing is sent yet')
    expect(container.querySelector('[data-first-request-text]')?.textContent).toContain('download the PDF instead of the CSV')
    await clickButton('Send')
    expect(api.builderSendRequest).toHaveBeenCalledTimes(1)
    // The gate left with the session.
    expect(container.querySelector('[data-first-request]')).toBeNull()
  })

  test('draft-ready renders the change note + replay result and leads to the approval screen', async () => {
    const onDraftValid = vi.fn()
    vi.mocked(loadWorkflowRecord).mockResolvedValue(record())
    // A reopened panel lands straight in the session (the mount get-state
    // returns the draft-ready edit session).
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        editSession({
          status: 'draft-ready',
          draft: { version: 5, replayPassed: true, changeNote: 'Download the PDF instead of the CSV.' },
        }),
      ),
    )
    render(<EditView workflowId={WORKFLOW_ID} onDone={vi.fn()} onDraftValid={onDraftValid} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const card = container.querySelector('[data-draft-ready]')
    expect(card?.textContent).toContain('Draft version 5 is stored')
    expect(container.querySelector('[data-change-note]')?.textContent).toContain('Download the PDF instead of the CSV.')
    // Finished on an earlier visit: no jump, the button leads to the
    // existing approval screen (diff leads).
    expect(onDraftValid).not.toHaveBeenCalled()
    await act(async () => card?.querySelector<HTMLButtonElement>('.btn--primary')?.click())
    expect(onDraftValid).toHaveBeenCalledTimes(1)
    expect(onDraftValid).toHaveBeenCalledWith(WORKFLOW_ID, 5)
  })

  test('a failed start renders the honest fallback beside the reply’s error — no session, no hand-off', async () => {
    const onDraftValid = vi.fn()
    vi.mocked(loadWorkflowRecord).mockResolvedValue(record())
    vi.mocked(api.builderStartEdit).mockResolvedValue(replyWith(null, false, 'A guided session is already running ("Monthly statement").'))
    render(<EditView workflowId={WORKFLOW_ID} onDone={vi.fn()} onDraftValid={onDraftValid} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await setInput('Describe the change in your own words', 'download the PDF instead of the CSV')
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="builder-route"][value="hosted"]')?.click()
      await Promise.resolve()
    })
    await clickButton('Request the change')
    expect(container.querySelector('[data-edit-notice]')?.textContent).toContain('could not start')
    expect(container.querySelector('[data-edit-notice]')?.textContent).toContain('Nothing was sent')
    expect(container.querySelector('[data-edit-notice]')?.textContent).toContain('already running')
    expect(onDraftValid).not.toHaveBeenCalled()
  })
})

describe('EditView after a continuation (the shared pointing card)', () => {
  const resumed = (overrides: Partial<BuilderSessionStatus> = {}) =>
    editSession({
      status: 'pick',
      goal: 'download the PDF instead of the CSV',
      stepList: [
        { id: 's1', number: 1, kind: 'open', title: 'Open “Statements”' },
        { id: 's2', number: 2, kind: 'download', title: 'Download “Statement”' },
      ],
      changeRequest: 'download the PDF instead of the CSV',
      stepCount: 2,
      standingAnswers: null,
      ...overrides,
    })

  async function mountResumed(session: BuilderSessionStatus): Promise<void> {
    vi.mocked(loadWorkflowRecord).mockResolvedValue(record())
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session))
    render(<EditView workflowId={WORKFLOW_ID} onDone={vi.fn()} onDraftValid={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  test('the continuation ends with "That’s everything", and the user points at what should change', async () => {
    vi.mocked(api.builderFinish).mockResolvedValue(replyWith(resumed({ status: 'standing-questions', standingAnswers: { nothingFound: 'ask', several: 'ask' } })))
    await mountResumed(resumed())
    expect(container.querySelector('[data-pointing="on"]')).not.toBeNull()
    expect(container.querySelector('[data-change-request]')?.textContent).toContain('download the PDF instead of the CSV')
    expect(Array.from(container.querySelectorAll('[data-step] .steps__title')).map((li) => li.textContent)).toEqual(['Open “Statements”', 'Download “Statement”'])
    expect(api.builderFinish).not.toHaveBeenCalled()
    await clickButton('That’s everything')
    expect(api.builderFinish).toHaveBeenCalledTimes(1)
  })

  test('the final questions keep the workflow’s own answers preselected', async () => {
    await mountResumed(resumed({ status: 'standing-questions', standingAnswers: { nothingFound: 'stop', several: 'ask' } }))
    expect(container.querySelector<HTMLInputElement>('input[name="builder-nothingFound"][value="stop"]')?.checked).toBe(true)
    expect(container.querySelector<HTMLInputElement>('input[name="builder-several"][value="ask"]')?.checked).toBe(true)
  })

  test('the open instruction can be dropped while the edit waits for an answer', async () => {
    vi.mocked(api.builderCancelStep).mockResolvedValue(replyWith(resumed()))
    await mountResumed(resumed({ status: 'questions', instruction: { kind: 'user', text: 'download the PDF instead of the CSV' }, questions: [{ id: 'q1', question: 'Which month?' }] }))
    await clickButton('Cancel this step')
    expect(api.builderCancelStep).toHaveBeenCalledTimes(1)
  })
})
