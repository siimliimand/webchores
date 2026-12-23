// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, test, vi } from 'vitest'
import type { BuilderSessionStatus } from '../../../lib/protocol'
import type { RunBuilderAction } from './BuilderSteps'

const api = {
  builderApproveStep: vi.fn(async () => null),
  builderRejectStep: vi.fn(async () => null),
  builderConfirmStep: vi.fn(async () => null),
  builderLed: vi.fn(async () => null),
  builderPickStop: vi.fn(async () => null),
  builderPickStart: vi.fn(async () => null),
  requestBuilderSiteAccess: vi.fn(async () => true),
  requestDownloadsAccess: vi.fn(async () => true),
  builderStop: vi.fn(async (): Promise<null> => null),
}
vi.mock('../api', () => api)

const { LedCard, ledHelpHeading } = await import('./LedCard')
const { FINISH_LABEL } = await import('../builder-logic')
const { savingQuestion } = await import('./SavingCard')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const led = (over: Partial<NonNullable<BuilderSessionStatus['led']>> = {}): NonNullable<BuilderSessionStatus['led']> => ({ question: null, say: '', last: null, help: null, noes: 0, ...over })
const session = (over: Partial<BuilderSessionStatus>): BuilderSessionStatus => ({ status: 'pick', proposal: null, picked: null, stepCount: 0, led: led(), ...over }) as BuilderSessionStatus

const run: RunBuilderAction = async (action) => {
  await action()
}

async function show(state: BuilderSessionStatus, busy = false) {
  const host = document.createElement('div')
  const root = createRoot(host)
  await act(async () => root.render(<LedCard session={state} busy={busy} run={run} />))
  const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click())
  return { host, click }
}

const question = session({
  status: 'approval',
  proposal: { step: 1, kind: 'click', targetId: 'e1', entry: null, effect: 'needs-approval' } as never,
  led: led({ question: 'I will open “Reports”. Is this right?', last: { stepId: 's1', line: 'Click “Billing”' } }),
})

describe('the question card (add-ai-led-building 4.5)', () => {
  test('asks the question with "Yes", "No", "Let me show you", the last result and "Undo"', async () => {
    const { host, click } = await show(question)
    expect(host.textContent).toContain('I will open “Reports”. Is this right?')
    expect(host.textContent).toContain('Done: Click “Billing”')
    await click('[data-led-yes]')
    await click('[data-led-no]')
    await click('[data-led-show-me]')
    await click('[data-led-undo]')
    expect(api.builderApproveStep).toHaveBeenCalledTimes(1)
    expect(api.builderRejectStep).toHaveBeenCalledTimes(1)
    expect(api.builderLed.mock.calls).toEqual([['show-me'], ['undo']])
  })

  test('while the AI works the user can take over', async () => {
    const { host } = await show(session({ status: 'proposing' }))
    expect(host.textContent).toContain('I am looking at the page')
    expect(host.querySelector('[data-led-show-me]')).not.toBeNull()
  })
})

describe('the texts to tick (add-ai-led-building 9.4)', () => {
  const choice = session({
    status: 'approval',
    led: led({ question: 'I looked at other items too. Which job type do you want?', ask: 'onlyWhen', choice: { looked: 9, without: 1, texts: [{ text: 'täistööaeg', count: 5, ticked: true }, { text: 'Full-time', count: 2, ticked: true }, { text: 'osaline', count: 1, ticked: false }] } }),
  })

  test('shows every text with its count, and sends the user\'s ticks', async () => {
    api.builderApproveStep.mockClear()
    const { host, click } = await show(choice)
    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes.map((box) => box.checked)).toEqual([true, true, false])
    expect(host.textContent).toContain('Full-time (2)')
    expect(host.textContent).toContain('I looked at 9 items. 1 of them does not say it and will be left out.')
    await act(async () => boxes[1]!.click())
    await click('[data-led-yes]')
    expect(api.builderApproveStep.mock.calls).toEqual([[undefined, undefined, ['täistööaeg']]])
  })

  test('with nothing ticked there is no going on', async () => {
    const { host } = await show(choice)
    for (const box of [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].slice(0, 2)) await act(async () => box.click())
    expect(host.querySelector<HTMLButtonElement>('[data-led-yes]')!.disabled).toBe(true)
  })

  test('says that it looks at other items', async () => {
    const { host } = await show(session({ status: 'proposing', led: led({ looking: true }) }))
    expect(host.textContent).toContain('Nothing is added.')
  })
})

describe('the help card (add-ai-led-building 5.1)', () => {
  test('pointing alone is enough to send', async () => {
    api.builderLed.mockClear()
    const { host, click } = await show(session({ picked: { id: 'e3', role: 'link', name: 'Payments', nearby: '' }, led: led({ help: { reason: 'no' }, noes: 1 }) }))
    expect(host.textContent).toContain('You are pointing at “Payments”.')
    await click('[data-led-send]')
    expect(api.builderLed.mock.calls).toEqual([['send', '']])
  })

  test('words alone are enough to send, and nothing at all is not', async () => {
    api.builderLed.mockClear()
    const { host, click } = await show(session({ led: led({ help: { reason: 'stuck', looked: 'your invoices' } }) }))
    expect(host.textContent).toContain("I can't find your invoices.")
    const send = host.querySelector<HTMLButtonElement>('[data-led-send]')!
    expect(send.disabled).toBe(true)
    const box = host.querySelector<HTMLTextAreaElement>('[data-led-words]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'under My account')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('[data-led-send]')
    expect(api.builderLed.mock.calls).toEqual([['send', 'under My account']])
  })

  test('the heading follows the reason, and after two "No" asks for pointing', () => {
    expect(ledHelpHeading({ reason: 'no' }, 1)).toBe('What should be different?')
    expect(ledHelpHeading({ reason: 'take-over' }, 0)).toBe('Show me the next step')
    expect(ledHelpHeading({ reason: 'undo' }, 0)).toBe('What was wrong with that step?')
    expect(ledHelpHeading({ reason: 'no' }, 2)).toBe('Please click the right place on the page')
  })
})

describe('"Did this work?" (add-ai-led-building 4.6)', () => {
  const failed = (checks: { expectedMet: boolean; locatorUnique: boolean; noOpenEffectQuestion: boolean }) =>
    session({ status: 'confirm', stepResult: { step: 1, resultLine: 'The page now shows “Archive”.', checks, checkNotes: [] } })

  test('a missing expected result is asked about, and "Yes" keeps the step', async () => {
    const { host, click } = await show(failed({ expectedMet: false, locatorUnique: true, noOpenEffectQuestion: true }))
    expect(host.textContent).toContain('Did this work?')
    expect(host.textContent).toContain('The page now shows “Archive”.')
    await click('[data-led-yes]')
    expect(api.builderConfirmStep).toHaveBeenCalledWith(true)
  })

  test.each([
    ['the place cannot be found again', { expectedMet: true, locatorUnique: false, noOpenEffectQuestion: true }],
    ['the question about a change is open', { expectedMet: true, locatorUnique: true, noOpenEffectQuestion: false }],
  ])('there is no "Yes" when %s', async (_why, checks) => {
    const { host } = await show(failed(checks))
    expect(host.querySelector('[data-led-yes]')).toBeNull()
    expect(host.querySelector('[data-led-no]')).not.toBeNull()
  })
})

describe('lists, pages and the end on the card (add-ai-led-building 6)', () => {
  const step = (over: object, ask?: 'finished' | 'nextPages') =>
    session({ status: 'approval', proposal: over === null ? null : ({ kind: 'click', ...over } as never), led: led({ question: 'Is this right?', ...(ask !== undefined ? { ask } : {}) }) })

  test('a repeat offers "Only this one", a single step on a list offers all of them', async () => {
    api.builderApproveStep.mockClear()
    const repeat = await show(step({ each: { count: 30, names: [] } }))
    await repeat.click('[data-led-only-this]')
    const single = await show(step({ similar: { count: 12, names: [] } }))
    expect(single.host.textContent).toContain('All 12 items')
    await single.click('[data-led-all]')
    expect(api.builderApproveStep.mock.calls).toEqual([[undefined, false], [undefined, true]])
  })

  test('result pages can be left at this page', async () => {
    const { host } = await show(step({}, 'nextPages'))
    expect(host.querySelector('[data-led-no]')!.textContent).toBe('Only this page')
  })

  test('at the end it asks whether something is missing', async () => {
    api.builderRejectStep.mockClear()
    const { host, click } = await show(session({ status: 'approval', led: led({ question: 'I think that is everything. Is something missing?', ask: 'finished' }) }))
    expect(host.querySelector('[data-led-finish]')!.textContent).toBe(FINISH_LABEL)
    await click('[data-led-no]')
    expect(api.builderRejectStep).toHaveBeenCalledTimes(1)
  })
})

describe('the saving card asks for the place (add-ai-led-building 6.5)', () => {
  test('it names what is to be kept', () => {
    const value = (column: string, ticked = true) => ({ column, ticked })
    expect(savingQuestion([value('title'), value('salary'), value('URL', false)])).toBe('Where should I save title and salary?')
    expect(savingQuestion([value('total_due')])).toBe('Where should I save total due?')
    expect(savingQuestion([])).toBe('Where should I save the values?')
  })
})

describe('the AI acts on its own (change ai-acts-and-investigates-on-its-own)', () => {
  const stopButton = (host: HTMLElement): HTMLButtonElement | null => host.querySelector('[data-led-stop]')

  test.each(['proposing', 'running', 'confirm'] as const)('"Stop" is offered while the AI works (%s), even while the panel is busy', async (status) => {
    api.builderStop.mockClear()
    const { host, click } = await show(session({ status, stepResult: null }), true)
    expect(stopButton(host)?.textContent).toBe('Stop')
    expect(stopButton(host)?.disabled).toBe(false)
    await click('[data-led-stop]')
    expect(api.builderStop).toHaveBeenCalledTimes(1)
  })

  test('once pressed, "Stop" says that it is stopping', async () => {
    api.builderStop.mockImplementationOnce(() => new Promise<null>(() => {}))
    const { host, click } = await show(session({ status: 'running' }))
    await click('[data-led-stop]')
    expect(stopButton(host)?.textContent).toBe('Stopping…')
    expect(stopButton(host)?.disabled).toBe(true)
  })

  test('there is nothing to stop on the help card', async () => {
    const { host } = await show(session({ status: 'next-step' }))
    expect(stopButton(host)).toBeNull()
  })

  test('a payment: "Yes, press it" or "No"', async () => {
    api.builderApproveStep.mockClear()
    api.builderRejectStep.mockClear()
    const { host, click } = await show(session({ status: 'approval', led: led({ ask: 'pay', question: 'I want to press “Pay now”. This may spend money. Should I?' }) }))
    expect(host.querySelector('[data-led-pay]')?.textContent).toContain('This may spend money.')
    expect([...host.querySelectorAll('.actions button')].map((button) => button.textContent)).toEqual(['Yes, press it', 'No'])
    await click('[data-led-yes]')
    await click('[data-led-no]')
    expect(api.builderApproveStep.mock.calls).toEqual([[]])
    expect(api.builderRejectStep.mock.calls).toEqual([[]])
  })

  test('a download without Chrome’s permission: "Yes" asks Chrome for it first', async () => {
    api.requestDownloadsAccess.mockClear()
    const { click } = await show(session({ status: 'approval', needsDownloads: true, proposal: { step: 1, kind: 'download' } as never, led: led({ question: 'I will download the file. Is this right?' }) }))
    await click('[data-led-yes]')
    expect(api.requestDownloadsAccess).toHaveBeenCalledTimes(1)
  })

  test('what the AI did is listed, changes and tries marked', async () => {
    const done = [
      { line: 'I opened “Reports”.' },
      { line: 'Tried: I pressed “Search”.', tried: true as const },
      { line: 'I pressed “Save”. It changed something on the site.', changed: true as const },
    ]
    const { host } = await show(session({ status: 'proposing', led: led({ done }) }))
    const lines = [...host.querySelectorAll('[data-led-done] li')]
    expect(lines.map((line) => line.textContent)).toEqual(done.map((entry) => entry.line))
    expect(lines.map((line) => line.className)).toEqual(['', 'muted', 'notice notice--warn'])
    expect(host.querySelector('[data-led-done] details')).toBeNull()
  })

  test('older lines are behind "Earlier"', async () => {
    const done = Array.from({ length: 9 }, (_, index) => ({ line: `Line ${index + 1}.` }))
    const { host } = await show(session({ status: 'proposing', led: led({ done }) }))
    expect(host.querySelector('[data-led-done] summary')?.textContent).toBe('Earlier (3)')
    expect([...host.querySelectorAll('[data-led-done] details li')].map((line) => line.textContent)).toEqual(['Line 1.', 'Line 2.', 'Line 3.'])
    expect(host.querySelectorAll('[data-led-done] li')).toHaveLength(9)
  })

  test('"Only this one" is beside the line that reports the repeat', async () => {
    api.builderLed.mockClear()
    const state = session({ status: 'proposing', led: led({ last: { stepId: 's1', line: 'Open “Ad 1” (for each item)' }, onlyThisOne: true }) })
    const { click } = await show(state)
    await click('[data-led-only-this-one]')
    expect(api.builderLed.mock.calls).toEqual([['only-this-one']])
    const single = await show(session({ status: 'proposing', led: led({ last: { stepId: 's1', line: 'Open “Reports”' } }) }))
    expect(single.host.querySelector('[data-led-only-this-one]')).toBeNull()
  })

  test.each(['proposing', 'next-step'] as const)('taking the last step back is offered (%s), and says when something was sent', async (status) => {
    const { host } = await show(session({ status, led: led({ last: { stepId: 's1', line: 'Press “Search”', sent: true } }) }))
    expect(host.querySelector('[data-led-undo]')).not.toBeNull()
    expect(host.textContent).toContain('That step sent something to the site. Taking it back does not undo that.')
  })

  test('after "Stop" the card names what was done last, and does not say it was undone', async () => {
    const { host } = await show(session({ status: 'next-step', led: led({ help: { reason: 'stopped', looked: 'I was opening “Reports”. It may have happened already.' } }) }))
    expect(host.querySelector('h2')?.textContent).toBe('Stopped. What should happen next?')
    expect(host.querySelector('[data-led-stopped]')?.textContent).toBe('I was opening “Reports”. It may have happened already.')
    expect(host.textContent).not.toMatch(/undone/i)
    expect(host.querySelector('[data-led-words]')).not.toBeNull()
    expect(host.querySelector('[data-led-point]')).not.toBeNull()
    expect(host.querySelector('[data-led-go-on]')).not.toBeNull()
  })

  test('the help card says what was tried', async () => {
    const { host } = await show(session({ status: 'next-step', led: led({ help: { reason: 'stuck', looked: 'the salary', tried: 'the link and the menu' } }) }))
    expect(host.querySelector('[data-led-tried]')?.textContent).toBe('I tried: the link and the menu')
  })
})
