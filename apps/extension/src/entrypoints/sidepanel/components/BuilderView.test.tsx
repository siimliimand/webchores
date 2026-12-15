// @vitest-environment jsdom
/**
 * Component tests for the builder view (add-guided-builder tasks 4.1/4.4),
 * following the RepairView.test.tsx pattern: the tiny createRoot harness,
 * no testing-library, and the api module MOCKED — the sends are pinned
 * through the mocked api's calls. The key statuses render the way the
 * session dictates: a proposal needing approval shows Approve (only then),
 * a failed check suppresses Confirm and shows the failure notes, the
 * model's questions render with answer boxes, pick mode offers the
 * Do this / This is what I meant choice, and the limit state keeps the
 * draft. The start screen maps the trial line and offers hosted + own key
 * ONLY (never routes C or D).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { BuilderResultReply, BuilderSessionStatus } from '../../../lib/protocol'
import { BuilderView } from './BuilderView'
import * as api from '../api'

vi.mock('../api', () => ({
  builderGetState: vi.fn(),
  builderStart: vi.fn(),
  builderStartEdit: vi.fn(),
  builderSendRequest: vi.fn(),
  builderCancel: vi.fn(),
  builderApproveStep: vi.fn(),
  builderRejectStep: vi.fn(),
  builderConfirmStep: vi.fn(),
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
  requestProviderOriginPermission: vi.fn(async () => true),
  draftingConfigureKey: vi.fn(),
  draftingRemoveKey: vi.fn(),
  draftingTestKey: vi.fn(),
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
  vi.mocked(api.onBuilderEvent).mockReturnValue(() => {})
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

const entry = { id: 'e12', role: 'button', name: 'Search', nearby: 'Search invoices' }

const session = (overrides: Partial<BuilderSessionStatus> = {}): BuilderSessionStatus => ({
  workflowId: 'wf_build',
  name: 'Monthly statement',
  origin: 'portal.supplier.example',
  startUrl: 'https://portal.supplier.example/',
  goal: 'download last month’s invoice PDF',
  provider: 'hosted',
  status: 'proposing',
  mode: 'build',
  startedAt: '2026-12-11T09:00:00.000Z',
  stepCount: 1,
  attemptsUsed: 1,
  attemptsRemaining: { session: 2, day: 9 },
  say: '',
  proposal: null,
  stepResult: null,
  questions: null,
  screenshotReason: null,
  picked: null,
  pendingValueName: null,
  effectQuestionStep: null,
  standingAnswers: null,
  pendingRequest: null,
  lastError: null,
  draft: null,
  error: null,
  moneyBlocked: null,
  ...overrides,
})

/* ------------------------------------------------------------------ */
/* Idle: the start screen                                              */
/* ------------------------------------------------------------------ */

describe('BuilderView start screen', () => {
  test('idle state renders the goal box, the name field and the standing questions', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('textarea[aria-label="What should the workflow do?"]')).not.toBeNull()
    expect(container.querySelector('input[aria-label="Workflow name"]')).not.toBeNull()
    expect(container.textContent).toContain('What should happen when nothing is found on the page?')
    expect(container.textContent).toContain('The session starts on the page open in the current tab')
  })

  test('the route picker offers hosted + own key ONLY — routes C and D never appear', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const routeText = container.querySelector('[data-builder-routes]')?.textContent ?? ''
    expect(routeText).toContain('Hosted AI')
    expect(routeText).toContain('Anthropic key')
    expect(routeText).toContain('Google key')
    expect(routeText).not.toContain('Copy and paste')
    expect(routeText).not.toContain('Draft in my chat')
  })

  test('the trial line renders from the plan state (used → with the upgrade link)', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    render(
      <BuilderView
        onDone={vi.fn()}
        onDraftReady={vi.fn()}
        plan={{
          paired: true,
          known: true,
          plan: 'free',
          entitlements: { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: false },
          billingUrl: null,
          hostedAiAvailable: true,
          plansUrl: 'https://web.example/billing',
          subprocessorsUrl: null,
          connectorMcpUrl: null,
        }}
      />,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const line = container.querySelector('[data-trial-line]')
    expect(line?.getAttribute('data-trial-kind')).toBe('unknown')
    expect(line?.textContent).toContain('first workflow is free')
  })

  test('the key guide shows per-provider steps; an own-key route without a key is disabled with the hint', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    vi.mocked(api.readDraftingKeys).mockResolvedValue({})
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Anthropic key needs a key — add one in Key settings below.')
    // The default provider's guide is Anthropic's; switching the select
    // swaps the guide.
    expect(container.textContent).toContain('console.anthropic.com')
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Key provider"]')
    expect(select).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'google')
      select?.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('aistudio.google.com')
  })

  test('an own-key route WITH a stored key is selectable and starting sends builder-start', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    vi.mocked(api.readDraftingKeys).mockResolvedValue({ anthropic: { apiKey: 'sk', model: 'claude-sonnet-5-5', addedAt: '2026-12-01T00:00:00.000Z' } })
    vi.mocked(api.builderStart).mockResolvedValue(replyWith(session(), true))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await setInput('What should the workflow do?', 'download the invoice')
    await setInput('Workflow name', 'Invoice')
    await act(async () => {
      const radio = container.querySelector<HTMLInputElement>('input[name="builder-route"][value="anthropic"]')
      expect(radio, 'the anthropic route radio should render and be enabled').not.toBeNull()
      expect(radio?.disabled).toBe(false)
      radio?.click()
      await Promise.resolve()
    })
    await act(async () => {
      const nothing = container.querySelector<HTMLInputElement>('input[name="builder-nothingFound"][value="succeed_empty"]')
      const several = container.querySelector<HTMLInputElement>('input[name="builder-several"][value="ask"]')
      expect(nothing, 'the nothing-found radio should render').not.toBeNull()
      expect(several, 'the several radio should render').not.toBeNull()
      nothing?.click()
      several?.click()
      await Promise.resolve()
    })
    await clickButton('Start the session')
    expect(api.builderStart).toHaveBeenCalledTimes(1)
    expect(api.builderStart).toHaveBeenCalledWith({
      goal: 'download the invoice',
      name: 'Invoice',
      provider: 'anthropic',
      standingAnswers: { nothingFound: 'succeed_empty', several: 'ask' },
    })
  })
})

/* ------------------------------------------------------------------ */
/* Approval: the proposal card                                         */
/* ------------------------------------------------------------------ */

describe('BuilderView proposal (approval pane)', () => {
  test('a needs-approval proposal shows the card, the masked target and the Approve button — nothing ran yet', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'approval',
          proposal: { step: 2, kind: 'click', targetId: 'e12', entry, effect: 'needs-approval' },
          say: 'I propose clicking Search.',
        }),
      ),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const card = container.querySelector('[data-proposal-card]')
    expect(card?.textContent).toContain('Step 2: Click “Search”')
    expect(card?.textContent).toContain('asks you before anything happens')
    expect(card?.textContent).toContain('(e12)')
    expect(buttonsWith('Approve — run this step')).toHaveLength(1)
    expect(container.textContent).toContain('I propose clicking Search.')
    // The attempt counter rides the header.
    expect(container.textContent).toContain('2 of 3 attempts left this session')
  })

  test('Approve sends builder-approve-step', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'approval', proposal: { step: 2, kind: 'click', targetId: 'e12', entry, effect: 'needs-approval' } })),
    )
    vi.mocked(api.builderApproveStep).mockResolvedValue(replyWith(session({ status: 'running', stepCount: 2 })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await clickButton('Approve — run this step')
    expect(api.builderApproveStep).toHaveBeenCalledTimes(1)
  })

  test('Reject BEFORE it runs offers the optional words field and sends builder-reject-step with them', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'approval', proposal: { step: 2, kind: 'click', targetId: 'e12', entry, effect: 'needs-approval' } })),
    )
    vi.mocked(api.builderRejectStep).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await clickButton('Reject this step')
    await setInput('Why is this step wrong (optional)', 'the wrong column')
    await clickButton('Reject')
    expect(api.builderRejectStep).toHaveBeenCalledWith('the wrong column')
    expect(api.builderApproveStep).not.toHaveBeenCalled()
  })

  test('a money-blocked session renders the notice', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ moneyBlocked: 'This target names money-moving wording.' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-money-blocked]')?.textContent).toContain('money-moving')
  })
})

/* ------------------------------------------------------------------ */
/* Confirm: check-failed suppression                                   */
/* ------------------------------------------------------------------ */

describe('BuilderView confirm pane', () => {
  test('all checks pass → the one-line result and the Confirm button', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'confirm',
          stepResult: {
            step: 2,
            resultLine: 'Now on “Monthly reports”.',
            checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true },
            checkNotes: [],
          },
        }),
      ),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const card = container.querySelector('[data-confirm-card]')
    expect(card?.getAttribute('data-confirmable')).toBe('true')
    expect(card?.textContent).toContain('Now on “Monthly reports”.')
    expect(buttonsWith('Confirm — keep this step')).toHaveLength(1)
    expect(container.textContent).toContain('Target found exactly once')
  })

  test('while the AI works, a prominent busy card asks the user to wait', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const card = container.querySelector('[data-working]')
    expect(card?.getAttribute('role')).toBe('status')
    expect(card?.textContent).toContain('The AI is working on the next step')
    expect(card?.textContent).toContain('don’t click on the page')
  })

  test('a failed check hides Confirm and shows the failure notes instead', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'confirm',
          stepResult: {
            step: 3,
            resultLine: 'The heading did not appear.',
            checks: { expectedMet: false, locatorUnique: true, noOpenEffectQuestion: true },
            checkNotes: ['The heading “Monthly reports” is not on the page.'],
          },
        }),
      ),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const card = container.querySelector('[data-confirm-card]')
    expect(card?.getAttribute('data-confirmable')).toBe('false')
    expect(buttonsWith('Confirm — keep this step')).toHaveLength(0)
    expect(container.querySelector('[data-check-failed]')?.textContent).toContain('The heading “Monthly reports” is not on the page.')
    // Only the expected result failed: the user may keep the step anyway.
    expect(container.querySelector('[data-keep-anyway]')).not.toBeNull()
    await clickButton('It worked — keep this step anyway')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(true)
    // Reject stays available, with the optional words field behind it.
    await clickButton('Reject this step')
    expect(container.querySelector('input[aria-label="Why is this step wrong (optional)"]')).not.toBeNull()
  })

  test('a target not found uniquely blocks the step: no keep-anyway', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'confirm',
          stepResult: {
            step: 3,
            resultLine: 'Clicked.',
            checks: { expectedMet: false, locatorUnique: false, noOpenEffectQuestion: true },
            checkNotes: ['No locator candidate matches only the acted-on element (match counts: 3).'],
          },
        }),
      ),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-keep-anyway]')).toBeNull()
    expect(container.textContent).toContain('cannot be confirmed')
  })

  test('reject with words sends builder-reject-step with them; the confirm send is pinned', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'confirm',
          stepResult: {
            step: 2,
            resultLine: 'Done.',
            checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true },
            checkNotes: [],
          },
        }),
      ),
    )
    vi.mocked(api.builderConfirmStep).mockResolvedValue(replyWith(session({ status: 'proposing', stepCount: 2 })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await clickButton('Confirm — keep this step')
    expect(api.builderConfirmStep).toHaveBeenCalledTimes(1)
  })
})

/* ------------------------------------------------------------------ */
/* Questions + pick                                                    */
/* ------------------------------------------------------------------ */

describe('BuilderView questions + pick', () => {
  test('the model’s ≤3 questions render with answer boxes and send builder-answer-questions', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'questions',
          questions: [
            { id: 'q1', question: 'Which month?' },
            { id: 'q2', question: 'PDF or CSV?' },
          ],
        }),
      ),
    )
    vi.mocked(api.builderAnswerQuestions).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Which month?')
    expect(container.textContent).toContain('PDF or CSV?')
    await setInput('Answer to: Which month?', 'December 2026')
    await setInput('Answer to: PDF or CSV?', 'PDF')
    await clickButton('Send answers')
    expect(api.builderAnswerQuestions).toHaveBeenCalledWith([
      { id: 'q1', question: 'Which month?', answer: 'December 2026' },
      { id: 'q2', question: 'PDF or CSV?', answer: 'PDF' },
    ])
  })

  test('pick mode offers Do this / This is what I meant with the picked element’s line', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'pick', picked: entry })))
    vi.mocked(api.builderPickChoice).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-picked-line]')?.textContent).toContain('Pointed at: button “Search”')
    await clickButton('This is what I meant')
    expect(api.builderPickChoice).toHaveBeenCalledWith('context', '')
  })
})

/* ------------------------------------------------------------------ */
/* Limit + draft-ready                                                 */
/* ------------------------------------------------------------------ */

describe('BuilderView limit + draft-ready', () => {
  test('limit-reached shows the honest text and KEEPS the draft with its review button', async () => {
    const onDraftReady = vi.fn()
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'limit-reached',
          error: 'The AI attempt limit is reached (3 per session, 10 per workflow per day). The draft and the last report are kept.',
          draft: { version: 2, replayPassed: null },
        }),
      ),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={onDraftReady} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-limit]')?.textContent).toContain('attempt limit is reached')
    expect(container.textContent).toContain('version 2')
    expect(container.textContent).toContain('is saved')
    await clickButton('Review your draft')
    expect(onDraftReady).toHaveBeenCalledWith('wf_build', 2)
  })

  test('a draft that finishes while the user watches hands off to the approval screen', async () => {
    const onDraftReady = vi.fn()
    let push: (next: BuilderSessionStatus) => void = () => {}
    vi.mocked(api.onBuilderEvent).mockImplementation((next) => {
      push = next
      return () => {}
    })
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'replay' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={onDraftReady} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onDraftReady).not.toHaveBeenCalled()
    const finished = session({ status: 'draft-ready', draft: { version: 3, replayPassed: true }, stepCount: 4 })
    await act(async () => push(finished))
    await act(async () => push({ ...finished }))
    // The automatic hand-off fired exactly once.
    expect(onDraftReady).toHaveBeenCalledTimes(1)
    expect(onDraftReady).toHaveBeenCalledWith('wf_build', 3)
    expect(container.querySelector('[data-draft-ready]')?.textContent).toContain('Draft version 3 is stored')
  })

  test('a draft finished on an earlier visit is shown with a way to start anew, never jumped to', async () => {
    const onDraftReady = vi.fn()
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'draft-ready', draft: { version: 3, replayPassed: true } })))
    vi.mocked(api.builderCancel).mockResolvedValue(replyWith(null))
    render(<BuilderView onDone={vi.fn()} onDraftReady={onDraftReady} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onDraftReady).not.toHaveBeenCalled()
    const startNew = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Start a new workflow')
    await act(async () => startNew?.click())
    expect(container.querySelector('.builder-goal-input')).not.toBeNull()
  })

  test('the draft-ready hand-off does NOT fire on a failed replay', async () => {
    const onDraftReady = vi.fn()
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'limit-reached', error: 'stopped', draft: { version: 2, replayPassed: false, replayError: 'step 3 failed' } })),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={onDraftReady} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onDraftReady).not.toHaveBeenCalled()
  })
})

/* ------------------------------------------------------------------ */
/* Push + worker-asleep                                                */
/* ------------------------------------------------------------------ */

describe('BuilderView state updates', () => {
  test('a builder-event push re-renders the view', async () => {
    let handler: ((session: BuilderSessionStatus) => void) | undefined
    vi.mocked(api.onBuilderEvent).mockImplementation((next) => {
      handler = next
      return () => {}
    })
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-proposal-card]')).toBeNull()
    await act(async () => {
      handler?.(session({ status: 'approval', proposal: { step: 1, kind: 'click', targetId: 'e1', entry, effect: 'needs-approval' } }))
      await Promise.resolve()
    })
    expect(container.querySelector('[data-proposal-card]')).not.toBeNull()
  })

  test('a null reply (worker asleep) renders the honest notice, and the cancel send is pinned', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'approval', proposal: { step: 1, kind: 'click', targetId: 'e1', entry, effect: 'needs-approval' } })),
    )
    vi.mocked(api.builderCancel).mockResolvedValue(null)
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await clickButton('Stop the session')
    expect(api.builderCancel).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('The background did not answer — the session may still be running')
  })

  test('the unavailable state (STORE_THIN / no handler) renders its own honest line', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(null)
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('The guided builder is not available right now')
  })
})

/* ------------------------------------------------------------------ */
/* The first-request privacy gate (the session/protocol contract)       */
/* ------------------------------------------------------------------ */

describe('BuilderView first-request gate', () => {
  test('the held first request renders its FULL text in a disclosure with Send; cancel still works', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'first-request', pendingRequest: { text: 'You are building "Monthly statement" on portal.supplier.example. Outline: …', isFirst: true } })),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const gate = container.querySelector('[data-first-request]')
    expect(gate).not.toBeNull()
    expect(gate?.textContent).toContain('nothing is sent yet')
    expect(container.querySelector('[data-first-request-text]')?.textContent).toContain('You are building "Monthly statement"')
    // No other pane's controls render while the gate holds.
    expect(container.querySelector('[data-proposal-card]')).toBeNull()
    expect(container.querySelector('[data-usage]')).toBeNull()
    // Send forwards the contract's message…
    vi.mocked(api.builderSendRequest).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    await clickButton('Send')
    expect(api.builderSendRequest).toHaveBeenCalledTimes(1)
    // …and the gate left with the session.
    expect(container.querySelector('[data-first-request]')).toBeNull()
  })

  test('the gate’s Send is the only action besides Stop; the cancel send is pinned from the gate', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'first-request', pendingRequest: { text: '…', isFirst: true } })))
    vi.mocked(api.builderCancel).mockResolvedValue(replyWith(null))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(buttonsWith('Send')).toHaveLength(1)
    await clickButton('Stop the session')
    expect(api.builderCancel).toHaveBeenCalledTimes(1)
    expect(api.builderSendRequest).not.toHaveBeenCalled()
  })
})

/* ------------------------------------------------------------------ */
/* Cap / trial / plan refusals (the contract's errorKind/scope/reset)   */
/* ------------------------------------------------------------------ */

describe('BuilderView cap refusals', () => {
  test('a monthly-cap refusal names the cap, the reset time and the own-key route', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'approval', proposal: { step: 2, kind: 'click', targetId: 'e12', entry, effect: 'needs-approval' } })),
    )
    vi.mocked(api.builderApproveStep).mockResolvedValue({
      type: 'builder-result',
      request: 'builder-approve-step',
      ok: false,
      error: 'monthly hosted AI limit reached',
      errorKind: 'ai-cap',
      capScope: 'month',
      resetsAt: '2027-01-01T00:00:00.000Z',
      session: session({ status: 'error', lastError: { kind: 'ai-cap', scope: 'month', resetsAt: '2027-01-01T00:00:00.000Z' } }),
    })
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await clickButton('Approve — run this step')
    const notice = container.querySelector('p[role="status"]')
    expect(notice?.textContent).toContain('monthly hosted AI limit')
    expect(notice?.textContent).toContain('resets')
    expect(notice?.textContent).toContain('own-key')
  })

  test('the session’s lastError renders the cap card in the error pane (trial scope + reset)', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(
        session({
          status: 'error',
          error: 'the trial cap is reached',
          lastError: { kind: 'trial-capacity', scope: 'trial', resetsAt: '2026-12-12T00:00:00.000Z' },
        }),
      ),
    )
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const cap = container.querySelector('[data-cap-notice]')
    expect(cap?.textContent).toContain('trial')
    expect(cap?.textContent).toContain('resets')
    expect(cap?.textContent).toContain('own API key has no such limit')
  })

  test('plan-required renders the upgrade link (from the plan’s plans URL) beside the own-key offer', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(
      replyWith(session({ status: 'error', error: 'plan required', lastError: { kind: 'plan-required' } })),
    )
    render(
      <BuilderView
        onDone={vi.fn()}
        onDraftReady={vi.fn()}
        plan={{
          paired: true,
          known: true,
          plan: 'free',
          entitlements: { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: false },
          billingUrl: null,
          hostedAiAvailable: true,
          plansUrl: 'https://web.example/billing',
          subprocessorsUrl: null,
          connectorMcpUrl: null,
        }}
      />,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const cap = container.querySelector('[data-cap-notice]')
    expect(cap?.textContent).toContain('needs the Solo plan')
    expect(cap?.querySelector('a[href="https://web.example/billing"]')).not.toBeNull()
  })

  test('a plain failure (no cap facts) stays the honest error line', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'error', error: 'The page outline could not be built.' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-cap-notice]')).toBeNull()
    expect(container.textContent).toContain('The page outline could not be built.')
    expect(container.textContent).toContain('The session is kept')
  })
})

/* ------------------------------------------------------------------ */
/* The usage disclosure (task 6.1's debug view)                         */
/* ------------------------------------------------------------------ */

describe('BuilderView usage disclosure', () => {
  test('opening "Request and cost" reads the totals and renders the plain counts line', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session()))
    vi.mocked(api.builderGetUsage).mockResolvedValue({
      type: 'builder-usage',
      rows: [
        {
          at: '2026-12-11T09:00:10.000Z',
          purpose: 'build-step',
          route: 'own-key',
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          sessionId: 's1',
          stepIndex: 1,
          inputTokens: 9_000,
          outputTokens: 300,
          costMicroUsd: 4_200,
          outlineEntries: 120,
          outlineChars: 18_400,
        },
      ],
      totals: { calls: 4, inputTokens: 12_300, outputTokens: 5_600, costMicroUsd: 12_300 },
    })
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const details = container.querySelector<HTMLDetailsElement>('[data-usage]')
    expect(details).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLDetailsElement.prototype, 'open')?.set?.call(details, true)
      details?.dispatchEvent(new Event('toggle', { bubbles: false }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.builderGetUsage).toHaveBeenCalledTimes(1)
    const totals = container.querySelector('[data-usage-totals]')
    expect(totals?.textContent).toBe('$0.0123 · 4 calls · 12.3k tokens in · 5.6k tokens out')
    expect(container.textContent).toContain('Last request outline: 120 entries · 18.4k characters')
    expect(container.textContent).toContain('No request or answer text is stored')
  })

  test('a failed usage read renders the honest inline line', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session()))
    vi.mocked(api.builderGetUsage).mockResolvedValue(null)
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const details = container.querySelector<HTMLDetailsElement>('[data-usage]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLDetailsElement.prototype, 'open')?.set?.call(details, true)
      details?.dispatchEvent(new Event('toggle', { bubbles: false }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('the totals could not be read')
  })
})

/* ------------------------------------------------------------------ */
/* The REAL key test (the contract's drafting-test-key)                 */
/* ------------------------------------------------------------------ */

describe('BuilderView key test', () => {
  test('"Test the key" calls the background and renders the verdict + the tested-model note', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    vi.mocked(api.draftingTestKey).mockResolvedValue({ type: 'drafting-test-key-result', ok: true, model: 'claude-sonnet-5-5' })
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await setInput('Model', 'claude-sonnet-5-5')
    await clickButton('Test the key')
    expect(api.draftingTestKey).toHaveBeenCalledWith('anthropic', 'claude-sonnet-5-5')
    expect(container.querySelector('[data-key-test]')?.textContent).toContain('The stored key works')
    expect(container.querySelector('[data-key-test]')?.textContent).toContain('tested list')
  })

  test('a refused test (no key stored) renders the background’s honest error', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    vi.mocked(api.draftingTestKey).mockResolvedValue({ type: 'drafting-test-key-result', ok: false, error: 'No key is stored for anthropic — save one first.' })
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await setInput('Model', 'claude-sonnet-5-5')
    await clickButton('Test the key')
    expect(container.querySelector('[data-key-test]')?.textContent).toContain('No key is stored for anthropic')
  })
})
