// @vitest-environment jsdom
/**
 * The words no card uses (add-ai-led-building design decision 11), checked on
 * the cards a new user meets, as they are rendered. A new card for new users
 * belongs in `CARDS`. The older building cards (pointing, approval of a step)
 * are replaced by the AI-led ones and join the list with them.
 */
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { onboardingCopy } from '../../../onboarding/copy'
import { standingLines } from '../approval-logic'
import { BuilderView } from './BuilderView'
import { ConnectAccount } from './ConnectAccount'
import { EarlyCheckSwitch } from './EarlyCheckSwitch'
import { ledQuestion } from '../../../builder/ledSentence'
import type { BuilderSessionStatus } from '../../../lib/protocol'
import { LedCard } from './LedCard'
import { OnboardingView } from './OnboardingView'

const panel = vi.hoisted(() => ({
  builderGetState: vi.fn(),
  onBuilderEvent: vi.fn(() => () => {}),
  watchStartPage: vi.fn(),
  builderStart: vi.fn(),
  requestBuilderSiteAccess: vi.fn(async () => true),
  requestBackendAccess: vi.fn(async () => true),
  openConnectPage: vi.fn(),
  readDraftingKeys: vi.fn(async () => ({})),
}))
vi.mock('../api', () => panel)
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const FORBIDDEN = /\b(element|outline|locator|session|turn|route|hosted|key|draft|replay|background|pair)(s|ed|ing)?\b/i
const forbiddenIn = (text: string): string | null => FORBIDDEN.exec(text)?.[0] ?? null

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

/** Everything a user can read on the card: its text, placeholders and labels. */
async function read(card: ReactElement, then?: (host: HTMLElement) => Promise<void>): Promise<string> {
  const host = document.createElement('div')
  const root = createRoot(host)
  await act(async () => root.render(card))
  await settle()
  await then?.(host)
  const extra = Array.from(host.querySelectorAll('[placeholder], [aria-label]')).flatMap((node) => [node.getAttribute('placeholder') ?? '', node.getAttribute('aria-label') ?? ''])
  const text = [host.textContent ?? '', ...extra].join(' ')
  act(() => root.unmount())
  return text
}

const builder = <BuilderView onDone={() => {}} onDraftReady={() => {}} />

const ledCard = (status: string, help: NonNullable<BuilderSessionStatus['led']>['help'], noes = 0) => (
  <LedCard
    session={{ status, proposal: status === 'approval' ? { kind: 'click' } : null, picked: null, stepCount: 1, led: { question: ledQuestion({ kind: 'click', name: 'Invoices' }), say: '', last: { stepId: 's1', line: 'Click “Billing”' }, help, noes } } as unknown as BuilderSessionStatus}
    busy={false}
    run={async () => {}}
  />
)

const CARDS: Record<string, () => Promise<string>> = {
  'first run': () => read(<OnboardingView firstRun onDone={() => {}} />),
  'start screen': () => read(builder),
  'start screen without an account': () => {
    panel.builderStart.mockResolvedValue({ ok: false, errorKind: 'not-connected', session: null })
    return read(builder, async (host) => {
      const input = host.querySelector('textarea')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'get my invoice')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => host.querySelector<HTMLButtonElement>('[data-start-builder]')!.click())
      await settle()
      expect(host.querySelector('[data-needs-account]')).not.toBeNull()
    })
  },
  'connect account': () => read(<ConnectAccount />),
  'question for a step': () => read(ledCard('approval', null)),
  'working': () => read(ledCard('proposing', null)),
  'help after "No"': () => read(ledCard('pick', { reason: 'no' })),
  'help when stuck': () => read(ledCard('pick', { reason: 'stuck', looked: 'your invoices' })),
  'help after two "No"': () => read(ledCard('next-step', { reason: 'no' }, 2)),
  'early check switch and its note': async () => `${await read(<EarlyCheckSwitch workflowId="wf_1" />)} ${onboardingCopy.singleSessionNote}`,
  'what a run does when something is off': async () =>
    standingLines({ cases: { nothingFound: 'ask', several: 'ask' } }).join(' '),
}

describe('the words a new user does not meet', () => {
  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    panel.builderGetState.mockResolvedValue({ ok: true, session: null })
    panel.watchStartPage.mockImplementation((onPage: (page: { tabId: number; host: string }) => void) => {
      onPage({ tabId: 1, host: 'a.example' })
      return () => {}
    })
  })

  test('the check finds them', () => {
    expect(forbiddenIn('Point at the first element')).toBe('element')
    expect(forbiddenIn('Stop the session')).toBe('session')
    expect(forbiddenIn('Your own keys')).toBe('keys')
    expect(forbiddenIn('Return to the list, then repair it')).toBeNull()
  })

  test.each(Object.keys(CARDS))('%s', async (name) => {
    const text = await CARDS[name]!()
    expect(text.trim()).not.toBe('')
    expect(forbiddenIn(text), text).toBeNull()
  })
})
