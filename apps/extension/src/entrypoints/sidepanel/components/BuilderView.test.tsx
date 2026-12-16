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
import type { BuilderResultReply, BuilderSessionStatus, BuilderStepBlock, BuilderStepView } from '../../../lib/protocol'
import { BuilderView } from './BuilderView'
import * as api from '../api'

vi.mock('../api', () => ({
  builderGetState: vi.fn(),
  builderPickGroup: vi.fn(),
  builderPickResize: vi.fn(),
  builderAddRow: vi.fn(),
  builderFixReplay: vi.fn(),
  builderPickAction: vi.fn(),
  builderPickCaption: vi.fn(),
  builderStart: vi.fn(),
  builderStartEdit: vi.fn(),
  builderSendRequest: vi.fn(),
  builderCancel: vi.fn(),
  builderApproveStep: vi.fn(),
  builderRejectStep: vi.fn(),
  builderConfirmStep: vi.fn(),
  builderFinish: vi.fn(),
  builderEndRepeat: vi.fn(),
  builderAnswerEffect: vi.fn(),
  builderAnswerQuestions: vi.fn(),
  builderPickStart: vi.fn(),
  builderPickStop: vi.fn(),
  builderPickChoice: vi.fn(),
  builderSetValue: vi.fn(),
  builderEditCondition: vi.fn(),
  builderConditionChoice: vi.fn(),
  builderEndPath: vi.fn(),
  builderOpenTab: vi.fn(),
  builderGoToTab: vi.fn(),
  requestBuilderSiteAccess: vi.fn(async () => true),
  builderRemoveStep: vi.fn(),
  builderTryRepeat: vi.fn(),
  requestDownloadsAccess: vi.fn(async () => true),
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
    container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`) ??
    Array.from(container.querySelectorAll('label')).find((item) => item.textContent?.includes(label))?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea') ??
    null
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
  instruction: null,
  stepList: [],
  openRepeat: null,
  movedByHand: null,
  notice: null,
  ...overrides,
})

const stepView = (number: number, title: string, overrides: Partial<BuilderStepView> = {}): BuilderStepView => ({ id: `s${number}`, number, kind: 'read', title, ...overrides })
const block = (steps: BuilderStepView[], overrides: Partial<BuilderStepBlock> = {}): BuilderStepBlock => ({
  repeatId: steps[0]?.id ?? 's1',
  count: 20,
  pages: false,
  open: true,
  tried: false,
  triable: true,
  opensItems: true,
  steps,
  ...overrides,
})

/* ------------------------------------------------------------------ */
/* Idle: the start screen                                              */
/* ------------------------------------------------------------------ */

describe('BuilderView start screen', () => {
  test('idle state asks for a name, offers an optional goal and asks no standing questions', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('What should happen first?')
    const labels = Array.from(container.querySelectorAll('label')).map((label) => label.textContent ?? '')
    expect(labels.some((label) => label.includes('What should the finished workflow do? (optional)'))).toBe(true)
    expect(labels.some((label) => label.includes('Workflow name'))).toBe(true)
    expect(container.textContent).toContain('Starting sends nothing')
    expect(container.textContent).not.toContain('What should happen when nothing is found on the page?')
    expect(container.querySelector('input[name="builder-nothingFound"]')).toBeNull()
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
    await setInput('What should the finished workflow do? (optional)', 'download the invoice')
    await setInput('Workflow name', 'Invoice')
    await act(async () => {
      const radio = container.querySelector<HTMLInputElement>('input[name="builder-route"][value="anthropic"]')
      expect(radio, 'the anthropic route radio should render and be enabled').not.toBeNull()
      expect(radio?.disabled).toBe(false)
      radio?.click()
      await Promise.resolve()
    })
    await clickButton('Start the session')
    expect(api.builderStart).toHaveBeenCalledTimes(1)
    expect(api.builderStart).toHaveBeenCalledWith({
      goal: 'download the invoice',
      name: 'Invoice',
      provider: 'anthropic',
    })
  })

  test('a name is enough to start; without one the button is off', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(null))
    vi.mocked(api.builderStart).mockResolvedValue(replyWith(session(), true))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="builder-route"][value="hosted"]')?.click()
      await Promise.resolve()
    })
    expect(buttonsWith('Start the session')[0]?.disabled).toBe(true)
    await setInput('Workflow name', 'Invoice')
    expect(buttonsWith('Start the session')[0]?.disabled).toBe(false)
    await clickButton('Start the session')
    expect(api.builderStart).toHaveBeenCalledWith({ name: 'Invoice', provider: 'hosted' })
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
    expect(container.textContent).not.toContain('attempts left')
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
    expect(card?.textContent).toContain('The AI is working on this step')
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
    vi.mocked(api.builderConfirmStep).mockResolvedValue(replyWith(session({ status: 'confirm', stepResult: { step: 3, resultLine: 'The heading did not appear.', checks: { expectedMet: false, locatorUnique: true, noOpenEffectQuestion: true }, checkNotes: ['The heading “Monthly reports” is not on the page.'] } })))
    await clickButton('It worked — keep this step anyway')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(true, undefined)
    // Leaving it out needs no words: the user points again.
    vi.mocked(api.builderRejectStep).mockResolvedValue(replyWith(session({ status: 'pick' })))
    await clickButton('Not right')
    expect(api.builderRejectStep).toHaveBeenCalledWith()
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
    expect(container.textContent).toContain('cannot be kept')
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

  test('a picked element is described in the user’s own words; without words nothing can be sent', async () => {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'pick', picked: entry })))
    vi.mocked(api.builderPickChoice).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-picked-line]')?.textContent).toContain('Pointed at: button “Search”')
    expect(container.querySelector<HTMLButtonElement>('[data-describe]')?.disabled).toBe(true)
    await setInput('What should happen with this element?', '  press it ')
    await clickButton('Do this')
    expect(api.builderPickChoice).toHaveBeenCalledWith('press it')
  })
})

describe('BuilderView: the group chosen while pointing (add-point-first-building 3.4)', () => {
  const group = { count: 30, chosen: false, choosable: true }
  async function showPick(overrides: Partial<BuilderSessionStatus>): Promise<void> {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'pick', picked: entry, ...overrides })))
    vi.mocked(api.builderPickGroup).mockResolvedValue(replyWith(session({ status: 'pick', picked: entry })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const radio = (label: string): HTMLInputElement | undefined =>
    [...container.querySelectorAll<HTMLLabelElement>('[data-group-choice] label')].find((item) => item.textContent === label)?.querySelector('input') ?? undefined

  test('offers "Only this one" (selected) and "All 30 similar", labelled radios that the keyboard can reach', async () => {
    await showPick({ pickedGroup: group })
    expect(radio('Only this one')?.checked).toBe(true)
    expect(radio('All 30 similar')?.checked).toBe(false)
    expect(radio('Only this one')?.type).toBe('radio')
    expect(radio('Only this one')?.name).toBe(radio('All 30 similar')?.name)
    expect(container.querySelector('[data-group-choice] legend')?.textContent).toContain('others like it')
    await act(async () => {
      radio('All 30 similar')?.click()
      await Promise.resolve()
    })
    expect(api.builderPickGroup).toHaveBeenCalledWith('all')
  })

  test('shows the chosen group and says what a click does', async () => {
    await showPick({ pickedGroup: { ...group, chosen: true } })
    expect(radio('All 30 similar')?.checked).toBe(true)
    expect(container.querySelector('[data-group-choice]')?.textContent).toContain('add it, or one in the group to take it out')
  })

  test('cannot choose all when one of them moves money or a repeat is open', async () => {
    await showPick({ pickedGroup: { ...group, choosable: false, blocked: 'money' } })
    expect(radio('All 30 similar')?.disabled).toBe(true)
    expect(container.querySelector('[data-group-choice]')?.textContent).toContain('moves money')
  })

  test('says that the elements cannot be told apart when the last click fitted no rule', async () => {
    await showPick({ pickedGroup: { ...group, chosen: true, lastClick: 'no-rule' } })
    expect(container.querySelector('[data-group-click-note]')?.textContent).toContain('cannot be told apart by one rule')
  })

  test('an element that stands alone offers "Select more like this"', async () => {
    await showPick({ pickedGroup: null })
    await clickButton('Select more like this')
    expect(api.builderPickGroup).toHaveBeenCalledWith('all')
  })
})

describe('BuilderView: suggested actions for the picked element (add-point-first-building 4.2)', () => {
  async function showPick(picked: { id: string; role: string; name: string; nearby: string }, overrides: Partial<BuilderSessionStatus> = {}): Promise<void> {
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'pick', picked, ...overrides })))
    vi.mocked(api.builderPickAction).mockResolvedValue(replyWith(session({ status: 'confirm' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const labels = (): string[] => [...container.querySelectorAll('[data-pick-actions] button')].map((button) => button.textContent ?? '')

  test('a link offers open, download and read; a button the same', async () => {
    await showPick({ id: 'e1', role: 'link', name: 'Reports', nearby: '' })
    expect(labels()).toEqual(['Open', 'Download', 'Read the value', 'Add a condition…'])
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-pick-actions] button')?.click()
      await Promise.resolve()
    })
    expect(api.builderPickAction).toHaveBeenCalledWith('open')
  })

  test('a text offers only reading, with the caption as the name to change', async () => {
    await showPick({ id: 'e5', role: 'generic', name: 'täistööaeg', nearby: '' }, { pickedCaption: 'Töö tüüp' })
    expect(labels()).toEqual(['Read the value', 'Add a condition…'])
    await clickButton('Read the value')
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Name of the value"]')
    expect(input?.value).toBe('too_tuup')
    await setInput('Name of the value', 'type')
    await clickButton('Read it')
    expect(api.builderPickAction).toHaveBeenCalledWith('read', { name: 'type' })
  })

  test('with no caption the name stays empty and reading cannot be sent', async () => {
    await showPick({ id: 'e5', role: 'generic', name: '42 EUR', nearby: '' }, { pickedCaption: null })
    await clickButton('Read the value')
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Name of the value"]')?.value).toBe('')
    expect(buttonsWith('Read it')[0]?.disabled).toBe(true)
  })

  test('a condition is offered for a read, inside a repeat or not', async () => {
    await showPick({ id: 'e5', role: 'generic', name: 'täistööaeg', nearby: '' }, { openRepeat: { count: 30 }, stepList: [block([stepView(1, 'Open the item', { kind: 'open' })])] })
    expect(labels()).toEqual(['Read the value', 'Add a condition…'])
    await clickButton('Add a condition…')
    await setInput('Value the page is compared with', 'osaline')
    await clickButton('Add the condition')
    expect(api.builderPickAction).toHaveBeenCalledWith('condition', { text: 'osaline', is: 'contains' })
  })

  test('a form field offers nothing and asks the user to describe it', async () => {
    await showPick({ id: 'e4', role: 'textbox', name: 'Query', nearby: '' })
    expect(labels()).toEqual([])
    expect(container.querySelector('[data-pick-actions]')?.textContent).toContain('Describe what to do')
  })

  test('a name that is already in use is shown as the error the extension gives', async () => {
    await showPick({ id: 'e5', role: 'generic', name: 'täistööaeg', nearby: '' }, { pickedCaption: 'Töö tüüp' })
    vi.mocked(api.builderPickAction).mockResolvedValue(replyWith(session({ status: 'pick' }), false, 'The name “too_tuup” is already used in this workflow. Choose another.'))
    await clickButton('Read the value')
    await clickButton('Read it')
    expect(container.textContent).toContain('already used')
  })
})

describe('BuilderView: words against the picked element (add-point-first-building 5.1)', () => {
  test('shows both captions with their values, and an answer repeats the choice with the same words', async () => {
    const question = { instruction: 'only if Töö tüüp contains osaline', options: [{ caption: 'Töö tüüp', value: 'täistööaeg' }, { caption: 'Töö aeg', value: 'Päevane vahetus' }] }
    vi.mocked(api.builderGetState).mockResolvedValue(replyWith(session({ status: 'pick', picked: entry, captionQuestion: question })))
    vi.mocked(api.builderPickCaption).mockResolvedValue(replyWith(session({ status: 'pick', picked: entry })))
    vi.mocked(api.builderPickChoice).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const texts = [...container.querySelectorAll('[data-caption-question] button')].map((button) => button.textContent)
    expect(texts).toEqual(['Töö tüüp: täistööaeg', 'Töö aeg: Päevane vahetus'])
    await clickButton('Töö tüüp: täistööaeg')
    expect(api.builderPickCaption).toHaveBeenCalledWith('Töö tüüp')
    expect(api.builderPickChoice).toHaveBeenCalledWith('only if Töö tüüp contains osaline')
  })
})

/* ------------------------------------------------------------------ */
/* Limit + draft-ready                                                 */
/* ------------------------------------------------------------------ */

async function chooseOption(label: string, value: string): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)
  expect(select, `select "${label}" should render`).not.toBeNull()
  await act(async () => {
    if (select !== null) {
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
    await Promise.resolve()
  })
}

async function showSession(status: BuilderSessionStatus): Promise<void> {
  vi.mocked(api.builderGetState).mockResolvedValue(replyWith(status))
  render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('BuilderView questions with options (add-builder-conditions-and-paging 8.2)', () => {
  const asked = session({
    status: 'questions',
    questions: [
      { id: 'q1', question: 'Include part-time ads?', options: ['Yes', 'No'] },
      { id: 'q2', question: 'Which file name?' },
    ],
  })

  test('a question with options is a select: "Choose…" first, the options, "Another answer…" last', async () => {
    await showSession(asked)
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Answer to: Include part-time ads?"]')
    expect(Array.from(select?.options ?? []).map((option) => option.textContent)).toEqual(['Choose…', 'Yes', 'No', 'Another answer…'])
    expect(select?.value).toBe('')
    // A plain question keeps its text box.
    expect(container.querySelector('textarea[aria-label="Answer to: Which file name?"]')).not.toBeNull()
  })

  test('sending stays off until a choice is made, then sends the chosen option', async () => {
    vi.mocked(api.builderAnswerQuestions).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    await showSession(asked)
    expect(buttonsWith('Send answers')[0]?.disabled).toBe(true)
    await chooseOption('Answer to: Include part-time ads?', 'Yes')
    expect(buttonsWith('Send answers')[0]?.disabled).toBe(false)
    await clickButton('Send answers')
    expect(api.builderAnswerQuestions).toHaveBeenCalledWith([
      { id: 'q1', question: 'Include part-time ads?', answer: 'Yes' },
      { id: 'q2', question: 'Which file name?', answer: '' },
    ])
  })

  test('"Another answer…" opens a text box whose text is sent', async () => {
    vi.mocked(api.builderAnswerQuestions).mockResolvedValue(replyWith(session({ status: 'proposing' })))
    await showSession(asked)
    expect(container.querySelector('textarea[aria-label="Another answer to: Include part-time ads?"]')).toBeNull()
    await chooseOption('Answer to: Include part-time ads?', '__other__')
    expect(buttonsWith('Send answers')[0]?.disabled).toBe(true)
    await setInput('Another answer to: Include part-time ads?', 'Only evenings')
    await clickButton('Send answers')
    expect(api.builderAnswerQuestions).toHaveBeenCalledWith([
      { id: 'q1', question: 'Include part-time ads?', answer: 'Only evenings' },
      { id: 'q2', question: 'Which file name?', answer: '' },
    ])
  })
})

describe('BuilderView cards for a condition, a row and result pages (8.3)', () => {
  const confirming = (proposal: NonNullable<BuilderSessionStatus['proposal']>, stepResult: Partial<NonNullable<BuilderSessionStatus['stepResult']>> = {}): BuilderSessionStatus =>
    session({
      status: 'confirm',
      proposal,
      stepResult: { step: 3, resultLine: 'x', checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true }, checkNotes: [], ...stepResult },
    })
  const base = { step: 3, kind: 'extract', targetId: 'e4', entry: null, effect: 'auto' as const }

  test('a condition shows its rule, the verdict on the item, and lets the user change the text', async () => {
    vi.mocked(api.builderEditCondition).mockResolvedValue(replyWith(session({ status: 'next-step' })))
    await showSession(confirming({ ...base, condition: { is: 'contains', value: 'osaline', join: 'all' } }, { conditionMatched: false, readText: 'täistööaeg' }))
    expect(container.textContent).toContain('the value contains “osaline”')
    expect(container.querySelector('[data-condition-verdict]')?.textContent).toContain('not met')
    expect(buttonsWith('Use this value')[0]?.disabled).toBe(true)
    // The shown item would be left out: what stands there is shown, and pointing again comes first.
    expect(container.querySelector('[data-condition-read]')?.textContent).toContain('“täistööaeg”')
    expect(container.querySelector('[data-confirm-card] .btn--primary')?.textContent).toBe('Point somewhere else')
    expect(buttonsWith('Keep it: this item should be left out')).toHaveLength(1)
    await setInput('Condition text', 'täis')
    await clickButton('Use this value')
    expect(api.builderEditCondition).toHaveBeenCalledWith({ text: 'täis' })
  })

  test('a row lists its columns and says nothing is written now', async () => {
    await showSession(
      confirming({ ...base, kind: 'collect', row: { columns: [{ name: 'URL', from: 'page_url' }, { name: 'Title', from: 'title' }], file: 'ads.csv' } }),
    )
    const card = container.querySelector('[data-row-card]')?.textContent ?? ''
    expect(card).toContain('ads.csv')
    expect(card).toContain('URL ← the address of the page')
    expect(card).toContain('Title ← the value “title”')
    expect(card).toContain('Nothing is written now')
  })

  test('result pages show the counts of page 1 and page 2', async () => {
    await showSession(confirming({ ...base, kind: 'click', pages: { by: 'number', itemsOnNextPage: 20, itemsOnFirstPage: 20 } }))
    expect(container.querySelector('[data-pages-card]')?.textContent).toContain('Page 2 opened and shows 20 items (page 1 has 20)')
    expect(container.querySelector('[data-pages-card]')?.textContent).toContain('numbers of the pager')
  })

  test('a condition that did not match can be kept, or pointed at again', async () => {
    vi.mocked(api.builderPickStart).mockResolvedValue(replyWith(session({ status: 'confirm' })))
    vi.mocked(api.builderConfirmStep).mockResolvedValue(replyWith(session({ status: 'pick' })))
    const card = confirming({ ...base, condition: { is: 'contains', value: 'osaline', join: 'all' } }, { conditionMatched: false, readText: '' })
    vi.mocked(api.builderPickStart).mockResolvedValue(replyWith(card))
    await showSession(card)
    expect(container.querySelector('[data-condition-read]')?.textContent).toContain('no text')
    await clickButton('Point somewhere else')
    expect(api.builderPickStart).toHaveBeenCalledWith()
    await clickButton('Keep it: this item should be left out')
    expect(api.builderConfirmStep).toHaveBeenCalledTimes(1)
  })

})

describe('BuilderView trying, removing and loose ends (add-point-first-building 7.2 to 7.4)', () => {
  test('with an open repeat the panel recommends trying; the results show per item, with the failed step', async () => {
    const trial = { repeatId: 's1',
      hasCondition: true,
      ended: 'both-seen' as const,
      limit: 10,
      items: [
        { item: 2, name: 'Row 2', values: [{ name: 'Töö tüüp', value: 'täistööaeg' }], matched: false },
        { item: 3, name: 'Row 3', values: [], matched: null, failed: { step: 'Read “Palk”', reason: 'nothing was found for it in this item' } },
        { item: 4, name: 'Row 4', values: [{ name: 'Töö tüüp', value: 'osaline' }], matched: true },
      ],
    }
    vi.mocked(api.builderTryRepeat).mockResolvedValue(replyWith(session({ status: 'next-step', stepList: [block([stepView(1, 'Read')])], openRepeat: { count: 20 }, trial })))
    await showSession(session({ status: 'next-step', stepList: [block([stepView(1, 'Read')])], openRepeat: { count: 20 }, trial: null }))
    expect(container.querySelector('[data-open-repeat]')?.textContent).toContain('sends no AI request')
    await clickButton('Try on other items')
    expect(api.builderTryRepeat).toHaveBeenCalledWith('s1')
    const lines = [...container.querySelectorAll('[data-trial] li')].map((li) => li.textContent ?? '')
    expect(lines[0]).toBe('Row 2 (Töö tüüp: täistööaeg) — does not meet the condition')
    expect(lines[1]).toContain('“Read “Palk”” failed')
    expect(lines[2]).toContain('meets the condition')
    expect(container.querySelector('[data-trial] p')?.textContent).toContain('1 meets the condition')
  })

  test('no match at all: the panel says so and still shows what was read', async () => {
    const trial = { repeatId: 's1', hasCondition: true, ended: 'limit' as const, limit: 10, items: [{ item: 2, name: 'Row 2', values: [{ name: 'Töö tüüp', value: 'täis' }], matched: false }] }
    await showSession(session({ status: 'next-step', stepList: [block([stepView(1, 'Read')])], openRepeat: { count: 20 }, trial }))
    expect(container.querySelector('[data-trial] p')?.textContent).toContain('None of them meets the condition')
    expect(container.querySelector('[data-trial] li')?.textContent).toContain('täis')
  })

  test('every confirmed step has a remove button; a step that takes later ones asks first, naming them', async () => {
    vi.mocked(api.builderRemoveStep).mockResolvedValue(replyWith(session({ status: 'next-step', stepList: [] })))
    await showSession(session({ status: 'next-step', stepList: [stepView(1, 'Open a page', { kind: 'open' }), stepView(2, 'Read “Palk”')], removeQuestion: { stepId: 's1', steps: ['Read “Palk”'] } }))
    expect(container.querySelectorAll('[data-remove-step]')).toHaveLength(2)
    expect(container.querySelector('[data-remove-question]')?.textContent).toContain('Read “Palk”')
    await clickButton('Remove them too')
    expect(api.builderRemoveStep).toHaveBeenCalledWith('s1', 'yes')
  })

  test('"Keep them" answers no; a step\'s own button asks', async () => {
    vi.mocked(api.builderRemoveStep).mockResolvedValue(replyWith(session({ status: 'next-step', stepList: [] })))
    await showSession(session({ status: 'next-step', stepList: [stepView(1, 'Open a page', { kind: 'open' }), stepView(2, 'Read “Palk”')], removeQuestion: { stepId: 's1', steps: ['Read “Palk”'] } }))
    await clickButton('Keep them')
    expect(api.builderRemoveStep).toHaveBeenCalledWith('s1', 'no')
  })

  test('a step\'s own remove button asks first', async () => {
    vi.mocked(api.builderRemoveStep).mockResolvedValue(replyWith(session({ status: 'next-step', stepList: [] })))
    await showSession(session({ status: 'next-step', stepList: [stepView(1, 'Open a page', { kind: 'open' }), stepView(2, 'Read “Palk”')] }))
    await act(async () => {
      ;(container.querySelectorAll('[data-remove-step]')[1] as HTMLButtonElement).click()
      await Promise.resolve()
    })
    expect(api.builderRemoveStep).toHaveBeenCalledWith('s2', 'ask')
  })

  test('loose ends are named with "Go back" and "Continue anyway"', async () => {
    vi.mocked(api.builderFinish).mockResolvedValue(replyWith(session({ status: 'standing-questions' })))
    await showSession(session({ status: 'next-step', stepList: [stepView(1, 'Read')], looseEnds: [{ text: 'The value “Töö aeg” is read but not saved or used.' }] }))
    expect(container.querySelector('[data-loose-ends]')?.textContent).toContain('Töö aeg')
    await clickButton('Continue anyway')
    expect(api.builderFinish).toHaveBeenCalledWith(true)
  })

  test('"Go back" hides the loose ends and sends nothing', async () => {
    await showSession(session({ status: 'next-step', stepList: [stepView(1, 'Read')], looseEnds: [{ text: 'The repeat for every item is not ended yet.', repeatId: 's1', action: 'end' }] }))
    await clickButton('Go back')
    expect(container.querySelector('[data-loose-ends]')).toBeNull()
    expect(api.builderFinish).not.toHaveBeenCalled()
  })

  test('a loose end is settled with its own button', async () => {
    vi.mocked(api.builderTryRepeat).mockResolvedValue(replyWith(null))
    vi.mocked(api.builderEndRepeat).mockResolvedValue(
      replyWith(session({ status: 'next-step', stepList: [stepView(1, 'Read')], looseEnds: [{ text: 'It was not tried on another item.', repeatId: 's1', action: 'try' }] })),
    )
    await showSession(session({ status: 'next-step', stepList: [stepView(1, 'Read')], looseEnds: [{ text: 'The repeat is not ended yet.', repeatId: 's1', action: 'end' }] }))
    await clickButton('Done with this item')
    expect(api.builderEndRepeat).toHaveBeenCalledTimes(1)
    await clickButton('Try on other items')
    expect(api.builderTryRepeat).toHaveBeenCalledWith('s1')
  })

  test('the list numbers the steps, keeps the repeated ones in one block and marks where the next step goes', async () => {
    await showSession(
      session({
        status: 'pick',
        openRepeat: { count: 20 },
        stepList: [stepView(1, 'Open “Jobs”', { kind: 'open' }), block([stepView(2, 'Open the item', { kind: 'open', detail: 'Kokk' }), stepView(3, 'Read title', { value: 'title' })])],
      }),
    )
    const outer = container.querySelector('[data-step-list]')
    expect([...(outer?.querySelectorAll('[data-step] .steps__number') ?? [])].map((item) => item.textContent)).toEqual(['1', '2', '3'])
    const repeated = container.querySelector('[data-step-block]')
    expect(repeated?.textContent).toContain('For each of 20 items')
    expect(repeated?.querySelectorAll('[data-step]')).toHaveLength(2)
    expect(repeated?.querySelector('[data-next-mark]')?.getAttribute('aria-current')).toBe('step')
    expect(container.querySelector('[data-remove-step="s2"]')?.getAttribute('aria-label')).toBe('Remove: Step 2: Open the item (Kokk)')
  })

  test('an ended repeat says so, and can be reopened and tried', async () => {
    vi.mocked(api.builderRemoveStep).mockResolvedValue(replyWith(null))
    const ended = session({ status: 'pick', stepList: [block([stepView(1, 'Open the item', { kind: 'open' }), stepView(2, 'Read title')], { open: false, pages: true, pagesStepId: 's4', endStepId: 's3' })] })
    vi.mocked(api.builderTryRepeat).mockResolvedValue(replyWith(ended))
    await showSession(ended)
    expect(container.querySelector('[data-step-block]')?.textContent).toContain('on all result pages')
    expect(container.querySelector('[data-step-block]')?.textContent).toContain('Then back to the list')
    expect(container.querySelector('[data-open-repeat]')).toBeNull()
    expect(container.querySelector('[data-step-block] [data-next-mark]')).toBeNull()
    await clickButton('Try on other items')
    expect(api.builderTryRepeat).toHaveBeenCalledWith('s1')
    await clickButton('Reopen the item')
    expect(api.builderRemoveStep).toHaveBeenCalledWith('s3', 'ask')
  })

  test('while a step is open the list stays, without its buttons', async () => {
    await showSession(session({ status: 'questions', questions: [{ id: 'q1', question: 'Which?' }], stepList: [block([stepView(1, 'Read title')])] }))
    expect(container.querySelectorAll('[data-step]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-remove-step], [data-try-repeat], [data-end-repeat]')).toHaveLength(0)
    expect(container.querySelector('[data-next-mark]')?.textContent).toContain('your answer')
  })

  test('"Save a row for each item" names what is saved, and needs something to save', async () => {
    vi.mocked(api.builderAddRow).mockResolvedValue(replyWith(null))
    await showSession(session({ status: 'pick', stepList: [block([stepView(1, 'Open the item', { kind: 'open' }), stepView(2, 'Read title', { value: 'title' })])] }))
    await clickButton('Save a row for each item')
    expect(container.querySelector('[data-add-row]')?.textContent).toContain('Also saved: title.')
    await clickButton('Add the row')
    expect(api.builderAddRow).toHaveBeenCalledWith('items.csv', true, undefined)
    // Without a Google client id there is no Google choice at all.
    expect(container.querySelector('[data-row-destination]')).toBeNull()
  })

  test('with Google in the build the rows can go to a Sheet; the note says when they are added and that the file is chosen later', async () => {
    vi.stubGlobal('GOOGLE_ENABLED', true)
    try {
      vi.mocked(api.builderAddRow).mockResolvedValue(replyWith(null))
      await showSession(session({ status: 'pick', stepList: [block([stepView(1, 'Open the item', { kind: 'open' }), stepView(2, 'Read title', { value: 'title' })])] }))
      await clickButton('Save a row for each item')
      const select = container.querySelector<HTMLSelectElement>('[data-row-destination]')
      expect(select).not.toBeNull()
      await act(async () => {
        if (select !== null) {
          select.value = 'google_sheet'
          select.dispatchEvent(new Event('change', { bubbles: true }))
        }
      })
      expect(container.querySelector('[data-google-row-note]')?.textContent).toContain('only after a run has succeeded')
      await setInput('Name of these rows', 'Job ads')
      await clickButton('Add the row')
      expect(api.builderAddRow).toHaveBeenCalledWith('Job ads', true, 'google_sheet')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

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

/* ------------------------------------------------------------------ */
/* Pointing at the next element (add-pointing-led-steps)                */
/* ------------------------------------------------------------------ */

async function mountWith(status: BuilderSessionStatus): Promise<void> {
  vi.mocked(api.builderGetState).mockResolvedValue(replyWith(status))
  render(<BuilderView onDone={vi.fn()} onDraftReady={vi.fn()} />)
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const waiting = (overrides: Partial<BuilderSessionStatus> = {}) =>
  session({ status: 'pick', stepList: [stepView(1, 'Open “Billing”', { kind: 'open' }), stepView(2, 'Click “Invoices”', { kind: 'click' })], stepCount: 2, ...overrides })

describe('BuilderView: pointing at the next element', () => {
  beforeEach(() => {
    for (const call of [api.builderFinish, api.builderPickStart, api.builderPickStop, api.builderPickResize]) vi.mocked(call).mockResolvedValue(replyWith(null))
  })

  test('the session asks for an element, and nothing can be described without one', async () => {
    await mountWith(session({ status: 'pick' }))
    expect(container.querySelector('[data-pointing="on"] h2')?.textContent).toBe('Point at the first element')
    expect(container.querySelector('[data-describe]')).toBeNull()
    expect(container.querySelector('[data-finish]')).toBeNull() // nothing to finish yet
    expect(container.textContent).not.toContain('Let AI suggest')
    act(() => root.render(null))
    await mountWith(waiting())
    expect(container.querySelector('[data-pointing="on"] h2')?.textContent).toBe('Point at the next element')
    for (const send of [api.builderPickStart, api.builderPickChoice, api.builderFinish]) expect(send).not.toHaveBeenCalled()
  })

  test('pointing can be paused and started again', async () => {
    vi.mocked(api.builderPickStop).mockResolvedValue(replyWith(waiting({ status: 'next-step' })))
    await mountWith(waiting())
    await clickButton('Pause pointing')
    expect(api.builderPickStop).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-pointing="paused"] h2')?.textContent).toBe('Pointing is paused')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-resume-pointing]')?.click()
      await Promise.resolve()
    })
    expect(api.builderPickStart).toHaveBeenCalledWith()
  })

  test('the picked area can be made larger and smaller, and pointed at again', async () => {
    const picked = waiting({ picked: entry })
    for (const call of [api.builderPickResize, api.builderPickStart]) vi.mocked(call).mockResolvedValue(replyWith(picked))
    await mountWith(picked)
    await clickButton('Larger area')
    await clickButton('Smaller area')
    expect(vi.mocked(api.builderPickResize).mock.calls).toEqual([['larger'], ['smaller']])
    await clickButton('Point again')
    expect(api.builderPickStart).toHaveBeenCalledTimes(1)
  })

  test('a pager after an ended repeat can be repeated for all result pages', async () => {
    vi.mocked(api.builderPickAction).mockResolvedValue(replyWith(null))
    await mountWith(waiting({ picked: { id: 'e9', role: 'link', name: '2', nearby: '' }, pickedPager: true }))
    await clickButton('Repeat for all result pages')
    expect(api.builderPickAction).toHaveBeenCalledWith('next-pages')
  })

  test('"That’s everything" sends the finish request and the refusal shows in plain words', async () => {
    await mountWith(waiting({ notice: 'Not finished yet: the workflow does not save or read anything yet.' }))
    expect(container.querySelector('[data-session-notice]')?.textContent).toContain('does not save or read anything yet')
    await clickButton('That’s everything')
    expect(api.builderFinish).toHaveBeenCalledTimes(1)
  })

  test('a page that is not where the last step ended: both ways are offered, and nothing else', async () => {
    const moved = waiting({ status: 'next-step', movedByHand: { from: 'https://portal.example/invoices', to: 'https://portal.example/settings' } })
    vi.mocked(api.builderPickStart).mockResolvedValue(replyWith(moved))
    await mountWith(moved)
    expect(container.querySelector('[data-moved-notice]')?.textContent).toContain('would not repeat that move')
    expect(container.querySelector('[data-resume-pointing]')).toBeNull()
    await clickButton('Go back to that page')
    await clickButton('Continue from here')
    expect(vi.mocked(api.builderPickStart).mock.calls).toEqual([[false, 'go-back'], [false, 'continue']])
  })

  test('a failed test run names the steps that are shown again', async () => {
    vi.mocked(api.builderFixReplay).mockResolvedValue(replyWith(null))
    await mountWith(session({ status: 'replay-failed', draft: { version: 1, replayPassed: false, replayError: 'not there' }, replayRemoves: ['Read title'] }))
    expect(container.querySelector('[data-replay-removes]')?.textContent).toContain('Read title')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-fix-replay]')?.click()
      await Promise.resolve()
    })
    expect(api.builderFixReplay).toHaveBeenCalledTimes(1)
  })
})

/* ------------------------------------------------------------------ */
/* The confirm card's choice + "Point at something else" (task 4.4)           */
/* ------------------------------------------------------------------ */

const proposalView = (overrides: Record<string, unknown> = {}) => ({
  step: 2,
  kind: 'click',
  targetId: 'e12',
  entry,
  effect: 'auto' as const,
  ...overrides,
})

const confirming = (overrides: Partial<BuilderSessionStatus> = {}) =>
  session({
    status: 'confirm',
    instruction: { kind: 'user', text: 'open the first invoice' },
    stepResult: { step: 2, resultLine: 'Now on “Invoice 1”.', checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true }, checkNotes: [] },
    ...overrides,
  })

describe('BuilderView confirm card: only this one or every item', () => {
  beforeEach(() => {
    vi.mocked(api.builderConfirmStep).mockResolvedValue(replyWith(session()))
    vi.mocked(api.builderPickStart).mockResolvedValue(replyWith(waiting()))
  })

  test('both choices are offered with the count; only this one is preselected and sent', async () => {
    await mountWith(confirming({ proposal: proposalView({ similar: { count: 12, names: ['A', 'B', 'C'] } }) }))
    const choice = container.querySelector('[data-similar-choice]')
    expect(choice?.textContent).toContain('Only this one')
    expect(choice?.textContent).toContain('All 12 items')
    const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[name="builder-similar"]'))
    expect(radios.map((radio) => radio.checked)).toEqual([true, false])
    await clickButton('Confirm — keep this step')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(false, false)
  })

  test('choosing every item names the repeat and is sent as each: true', async () => {
    await mountWith(confirming({ proposal: proposalView({ similar: { count: 12, names: ['A', 'B', 'C'] } }) }))
    await act(async () => {
      container.querySelectorAll<HTMLInputElement>('input[name="builder-similar"]')[1]?.click()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-similar-choice]')?.textContent).toContain('12 items like this one')
    await clickButton('Confirm — keep this step')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(false, true)
  })

  test('the AI’s understanding preselects every item', async () => {
    await mountWith(confirming({ proposal: proposalView({ similar: { count: 3, names: [] }, each: { count: 3, names: [] } }) }))
    const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[name="builder-similar"]'))
    expect(radios.map((radio) => radio.checked)).toEqual([false, true])
    await clickButton('Confirm — keep this step')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(false, true)
  })

  test('without similar items there is no choice and no each is sent', async () => {
    await mountWith(confirming({ proposal: proposalView() }))
    expect(container.querySelector('[data-similar-choice]')).toBeNull()
    await clickButton('Confirm — keep this step')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(false, undefined)
  })

  test('"Point at something else" drops the instruction in every status that allows it', async () => {
    for (const status of ['approval', 'confirm', 'questions', 'value', 'screenshot', 'error'] as const) {
      act(() => root.unmount())
      container.remove()
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
      vi.mocked(api.builderPickStart).mockClear()
      await mountWith(
        confirming({
          status,
          proposal: status === 'approval' ? proposalView({ effect: 'needs-approval' }) : null,
          stepResult: status === 'confirm' ? confirming().stepResult : null,
          questions: status === 'questions' ? [{ id: 'q1', question: 'Which?' }] : null,
          pendingValueName: status === 'value' ? 'month' : null,
          screenshotReason: status === 'screenshot' ? 'icons' : null,
          error: status === 'error' ? 'It failed.' : null,
        }),
      )
      await clickButton('Point at something else')
      expect(api.builderPickStart, status).toHaveBeenCalledTimes(1)
    }
  })

  test('it is not offered while the effect question is open, or without an open instruction', async () => {
    await mountWith(confirming({ status: 'effect-question', stepResult: null, effectQuestionStep: 'click on “Search”' }))
    expect(buttonsWith('Point at something else')).toHaveLength(0)
    act(() => root.unmount())
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await mountWith(confirming({ instruction: null }))
    expect(buttonsWith('Point at something else')).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* The final standing questions (task 4.5)                              */
/* ------------------------------------------------------------------ */

describe('BuilderView final standing questions', () => {
  beforeEach(() => {
    vi.mocked(api.builderStandingAnswers).mockResolvedValue(replyWith(session({ status: 'replay' })))
  })

  test('a new workflow starts with nothing preselected and needs both answers', async () => {
    await mountWith(session({ status: 'standing-questions', standingAnswers: null }))
    expect(container.querySelector('[data-standing-questions]')).not.toBeNull()
    expect(Array.from(container.querySelectorAll<HTMLInputElement>('.builder-standing input[type="radio"]')).some((radio) => radio.checked)).toBe(false)
    expect(buttonsWith('Confirm the answers')[0]?.disabled).toBe(true)
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="builder-nothingFound"][value="succeed_empty"]')?.click()
      await Promise.resolve()
    })
    expect(buttonsWith('Confirm the answers')[0]?.disabled).toBe(true)
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="builder-several"][value="ask"]')?.click()
      await Promise.resolve()
    })
    await clickButton('Confirm the answers')
    expect(api.builderStandingAnswers).toHaveBeenCalledWith('succeed_empty', 'ask')
  })

  test('earlier answers (a second test run, an edit) are preselected', async () => {
    await mountWith(session({ status: 'standing-questions', standingAnswers: { nothingFound: 'stop', several: 'ask' } }))
    expect(container.querySelector<HTMLInputElement>('input[name="builder-nothingFound"][value="stop"]')?.checked).toBe(true)
    expect(container.querySelector<HTMLInputElement>('input[name="builder-several"][value="ask"]')?.checked).toBe(true)
    expect(buttonsWith('Confirm the answers')[0]?.disabled).toBe(false)
  })
})

describe('BuilderView conditions with paths (add-condition-paths-tabs-and-google-files 3.2, 3.4, 3.7)', () => {
  const view = (id: string, number: number, title: string, kind: BuilderStepView['kind'] = 'read') => ({ id, number, kind, title })
  const condition = view('s1', 1, 'If the value is less than “1500” and the value equals “Tartu”', 'condition')

  test('the card lists the result of each comparison and the whole', async () => {
    await showSession(
      session({
        status: 'confirm',
        proposal: { step: 2, kind: 'extract', targetId: 'e7', entry: null, effect: 'auto', condition: { is: 'equals', value: 'Tartu', further: true, earlier: ['the value is less than “1500”'], join: 'all' } },
        stepResult: {
          step: 2,
          resultLine: '',
          checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true },
          checkNotes: [],
          conditionMatched: false,
          comparisons: [
            { sentence: 'the value is less than “1500”', met: true },
            { sentence: 'the value equals “Tartu”', met: false },
          ],
        },
      }),
    )
    const items = [...container.querySelectorAll('[data-comparison-results] li')].map((item) => item.textContent)
    expect(items).toEqual(['✓ the value is less than “1500”: met', '✗ the value equals “Tartu”: not met'])
    expect(container.querySelector('[data-condition-verdict]')?.textContent).toContain('not met')
  })

  test('an unclear decimal sign is asked on the card, with two answers', async () => {
    vi.mocked(api.builderEditCondition).mockResolvedValue(replyWith(session({ status: 'confirm' })))
    await showSession(
      session({
        status: 'confirm',
        proposal: { step: 2, kind: 'extract', targetId: 'e7', entry: null, effect: 'auto', condition: { is: 'less', value: '1500', as: 'number', join: 'all' } },
        stepResult: { step: 2, resultLine: '', checks: { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: true }, checkNotes: [], conditionMatched: true, needsDecimal: true, comparisons: [{ sentence: 'the value is less than “1500”', met: true }] },
      }),
    )
    expect(container.querySelector('[data-decimal-question]')).not.toBeNull()
    await clickButton('Thousands sign (1.299 is 1299)')
    expect(api.builderEditCondition).toHaveBeenCalledWith({ as: 'number', decimal: ',' })
  })

  test('after a condition: the choice, and the path blocks with the mark in the open one', async () => {
    vi.mocked(api.builderConditionChoice).mockResolvedValue(replyWith(session({ status: 'pick' })))
    await showSession(
      session({
        status: 'pick',
        stepList: [condition, { conditionId: 's1', side: 'then', name: 'If yes', open: true, steps: [view('s2', 2, 'Read “price” as price')] }],
        openCondition: null,
        openPath: { side: 'then', name: 'If yes', steps: 1 },
      }),
    )
    const block = container.querySelector('[data-path-block="s1:then"]')
    expect(block?.getAttribute('data-open')).toBe('true')
    expect(block?.textContent).toContain('If yes')
    expect(block?.querySelector('[data-next-mark]')).not.toBeNull()
    expect(buttonsWith('End this path')).toHaveLength(1)
  })

  test('the choices appear while no step follows, and ending a path is one button', async () => {
    vi.mocked(api.builderConditionChoice).mockResolvedValue(replyWith(session({ status: 'pick' })))
    vi.mocked(api.builderEndPath).mockResolvedValue(replyWith(session({ status: 'pick' })))
    await showSession(
      session({
        status: 'pick',
        stepList: [condition],
        openCondition: { id: 's1', join: 'all', otherwise: 'skip', comparisons: ['a', 'b'], canChange: true, canAddMore: true },
      }),
    )
    const choice = container.querySelector('[data-condition-choice]')
    expect(choice?.textContent).toContain('Only go on if this is true')
    expect(choice?.textContent).toContain('all of these are met')
    await act(async () => {
      container.querySelector<HTMLInputElement>('[data-condition-choice] input[name="otherwise"]:not(:checked)')?.click()
      await Promise.resolve()
    })
    expect(api.builderConditionChoice).toHaveBeenCalledWith({ otherwise: 'path' })
  })

  test('removing a condition says how many steps go with it', async () => {
    await showSession(
      session({
        status: 'pick',
        stepList: [condition],
        removeQuestion: { stepId: 's1', steps: ['Read “price” as price', 'Open the item', 'Back'], condition: true },
      }),
    )
    expect(container.querySelector('[data-remove-question]')?.textContent).toContain('3 more steps')
  })
})

describe('BuilderView tabs (add-condition-paths-tabs-and-google-files 5.3)', () => {
  const view = (id: string, number: number, title: string, kind: BuilderStepView['kind'], detail?: string) => ({ id, number, kind, title, ...(detail !== undefined ? { detail } : {}) })

  test('the list shows the tab steps, and the panel names the tab being worked in with the way to the others', async () => {
    vi.mocked(api.builderGoToTab).mockResolvedValue(replyWith(session({ status: 'pick' })))
    await showSession(
      session({
        status: 'pick',
        stepList: [view('s1', 1, 'Open the tab “Prices”', 'tab', 'shop.example'), view('s2', 2, 'Read price', 'read')],
        tabs: { names: ['main', 'Prices'], active: 'Prices' },
      }),
    )
    expect(container.querySelector('[data-step="s1"]')?.textContent).toContain('Open the tab “Prices”')
    expect(container.querySelector('[data-active-tab]')?.textContent).toContain('Working in the tab “Prices”')
    await clickButton('Go to main')
    expect(api.builderGoToTab).toHaveBeenCalledWith('main')
  })

  test('"Open another tab…" asks for a name and an address, asks for access first and opens without an AI request', async () => {
    vi.mocked(api.builderOpenTab).mockResolvedValue(replyWith(session({ status: 'pick' })))
    await showSession(session({ status: 'pick', stepList: [view('s1', 1, 'Read price', 'read')] }))
    expect(container.querySelector('[data-active-tab]')).toBeNull()
    await clickButton('Open another tab…')
    await setInput('Name of the tab', 'Prices')
    await setInput('Address', 'https://shop.example/prices')
    await clickButton('Open the tab')
    expect(api.requestBuilderSiteAccess).toHaveBeenCalledWith('shop.example')
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.builderOpenTab).toHaveBeenCalledWith({ name: 'Prices', url: 'https://shop.example/prices' })
  })

  test('the button waits for a name and a real address', async () => {
    await showSession(session({ status: 'pick', stepList: [view('s1', 1, 'Read price', 'read')] }))
    await clickButton('Open another tab…')
    const submit = (): HTMLButtonElement | undefined => buttonsWith('Open the tab')[0] as HTMLButtonElement | undefined
    expect(submit()?.disabled).toBe(true)
    await setInput('Name of the tab', 'Prices')
    await setInput('Address', 'not an address with spaces')
    expect(submit()?.disabled).toBe(true)
  })
})

