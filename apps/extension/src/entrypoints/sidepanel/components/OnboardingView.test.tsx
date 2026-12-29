// @vitest-environment jsdom
/**
 * Component tests for the first-run guide (task 2.1 of add-onboarding),
 * following the RatingSheet.test.tsx pattern: the tiny createRoot render
 * harness, no testing-library, and the MemoryDriver swapped in so the
 * guide's ONE write (`markOnboardingSeen`, onboarding/state.ts) is
 * observable through `driver.dump()`.
 *
 * There is NO api mock — on purpose. OnboardingView imports no api module
 * and no `#imports` (the structural no-network guarantee, see its header):
 * if that ever regresses, this file's import chain fails to resolve (the
 * vitest config does not know the WXT alias). The last test pins the
 * runtime side too: fetch is stubbed, every card is walked, fetch is never
 * called, and the seen marker is the only storage write.
 *
 * Help-reopen semantics live at the App level (focusCard absent → first
 * card); here they are covered by the startCard-ABSENT cases, which all
 * start at card 1.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { onboardingCopy as copy } from '../../../onboarding/copy'
import type { RestrictedSitesList } from '../../../lib/restrictedSites'
import { loadOnboardingSeen } from '../../../onboarding/state'
import { OnboardingView } from './OnboardingView'

/* ------------------------------------------------------------------ */
/* Tiny render harness (no testing-library dependency)                 */
/* ------------------------------------------------------------------ */

let container: HTMLElement
let root: Root
let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui)
  })
}

/** The buttons whose text matches, in document order. */
function buttonsWith(text: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button')).filter((button) => button.textContent?.includes(text))
}

/** Clicks the first button matching `text` inside act (flushes one microtask). */
async function clickButton(text: string): Promise<void> {
  const button = buttonsWith(text)[0]
  expect(button, `button "${text}" should render`).toBeDefined()
  await act(async () => {
    button?.click()
    await Promise.resolve()
  })
}

/** Sets a controlled input's value through React's native value setter. */
async function setInput(label: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  expect(input, `input "${label}" should render`).not.toBeNull()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input?.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
}

/** Advances to the profile card (index 2) from a fresh render. */
async function gotoProfileCard(): Promise<void> {
  await clickButton(copy.guide.nextLabel)
  await clickButton(copy.guide.nextLabel)
}

/** Advances to the first-site card (index 3) from a fresh render. */
async function gotoFirstSiteCard(): Promise<void> {
  await gotoProfileCard()
  await clickButton(copy.guide.nextLabel)
}

describe('OnboardingView', () => {
  test('Help says that the AI leads and what is sent, only while that is switched on (add-ai-led-building 8.3)', () => {
    render(<OnboardingView onDone={vi.fn()} />)
    expect(container.textContent).not.toContain(copy.ledFlow.sent)
    render(<OnboardingView onDone={vi.fn()} ledBuilding />)
    expect(container.textContent).toContain(copy.ledFlow.leads)
    expect(container.textContent).toContain(copy.ledFlow.sent)
  })

  test('a fresh guide renders card 1 (intro) with the card-count line and writes nothing', () => {
    render(<OnboardingView onDone={vi.fn()} />)
    expect(container.textContent).toContain(copy.guide.intro.title)
    expect(container.textContent).toContain(copy.guide.intro.readOnly)
    expect(container.textContent).toContain('Card 1 of 5')
    expect(Object.keys(driver.dump())).toHaveLength(0)
  })

  test('Next walks intro → when-it-runs → profile; the storage driver stays empty', async () => {
    render(<OnboardingView onDone={vi.fn()} />)
    await clickButton(copy.guide.nextLabel)
    expect(container.textContent).toContain(copy.guide.whenItRuns.title)
    expect(container.textContent).toContain(copy.guide.whenItRuns.catchesUp)
    await clickButton(copy.guide.nextLabel)
    expect(container.textContent).toContain(copy.profile.question)
    expect(container.textContent).toContain('Card 3 of 5')
    // Mounting cards writes nothing (spec: only skip/finish mark seen).
    expect(Object.keys(driver.dump())).toHaveLength(0)
  })

  test('the profile question answered YES: the dedicated answer, all four costs and the Chrome Help link', async () => {
    render(<OnboardingView onDone={vi.fn()} />)
    await gotoProfileCard()
    await clickButton('Yes')
    expect(container.textContent).toContain(copy.profile.dedicatedAnswer)
    for (const cost of [
      copy.profile.costInstallAgain,
      copy.profile.costSignInAgain,
      copy.profile.costKeepWindowOpen,
      copy.profile.costSingleSession,
    ]) {
      expect(container.textContent).toContain(cost)
    }
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe(copy.profile.howToUrl)
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toBe('noreferrer')
    expect(link?.textContent).toBe(copy.profile.howToLinkLabel)
  })

  test('answering NO instead shows the normal-profile answer — and still nothing is stored', async () => {
    render(<OnboardingView onDone={vi.fn()} />)
    await gotoProfileCard()
    await clickButton('No')
    expect(container.textContent).toContain(copy.profile.normalAnswer)
    expect(container.textContent).not.toContain(copy.profile.dedicatedAnswer)
    expect(container.querySelector('a')).toBeNull()
    // Decision 2: NOTHING about the answer is stored — the driver is empty.
    expect(Object.keys(driver.dump())).toHaveLength(0)
  })

  test('the first-site card: an invalid hostname shows the inline error and never requests', async () => {
    const requestSiteAccess = vi.fn(async () => true)
    render(<OnboardingView onDone={vi.fn()} requestSiteAccess={requestSiteAccess} />)
    await gotoFirstSiteCard()
    expect(container.textContent).toContain(copy.guide.firstSite.title)
    expect(container.textContent).toContain(copy.firstSite.helperText)
    await setInput('Site to allow', 'not a host!')
    await clickButton(copy.firstSite.buttonLabel)
    expect(container.textContent).toContain('is not a bare hostname')
    expect(requestSiteAccess).not.toHaveBeenCalled()
  })

  test('a valid hostname granted: the injected callback receives the host and the card confirms honestly', async () => {
    const requestSiteAccess = vi.fn(async () => true)
    render(<OnboardingView onDone={vi.fn()} requestSiteAccess={requestSiteAccess} />)
    await gotoFirstSiteCard()
    await setInput('Site to allow', 'portal.supplier.example')
    await clickButton(copy.firstSite.buttonLabel)
    expect(requestSiteAccess).toHaveBeenCalledTimes(1)
    expect(requestSiteAccess).toHaveBeenCalledWith('portal.supplier.example')
    expect(container.textContent).toContain('Chrome granted access to portal.supplier.example')
    // No navigation away: the card is still the first-site card.
    expect(container.textContent).toContain(copy.guide.firstSite.title)
  })

  test('a valid hostname refused: the honest inline error, no confirmation', async () => {
    const requestSiteAccess = vi.fn(async () => false)
    render(<OnboardingView onDone={vi.fn()} requestSiteAccess={requestSiteAccess} />)
    await gotoFirstSiteCard()
    await setInput('Site to allow', 'portal.supplier.example')
    await clickButton(copy.firstSite.buttonLabel)
    expect(container.textContent).toContain('Chrome did not grant access to portal.supplier.example')
    expect(container.textContent).not.toContain('Chrome granted access')
  })

  describe('restricted sites', () => {
    const SITES: RestrictedSitesList = {
      updatedAt: '2026-12-10',
      sites: [{ domain: 'linkedin.com', source: 'https://www.linkedin.com/legal/user-agreement', addedAt: '2026-12-10', note: 'No bots.' }],
    }
    const TERMS = 'https://web.example/terms'

    test('a restricted host shows the warning first; Cancel requests nothing', async () => {
      const requestSiteAccess = vi.fn(async () => true)
      render(<OnboardingView onDone={vi.fn()} requestSiteAccess={requestSiteAccess} restrictedSites={SITES} termsUrl={TERMS} />)
      await gotoFirstSiteCard()
      await setInput('Site to allow', 'www.linkedin.com')
      const warning = container.querySelector('[data-restricted-warning="linkedin.com"]')
      expect(warning).not.toBeNull()
      expect(warning?.textContent).toContain('No bots.')
      expect(warning?.querySelector('a[href="https://www.linkedin.com/legal/user-agreement"]')).not.toBeNull()
      expect(warning?.querySelector(`a[href="${TERMS}"]`)).not.toBeNull()
      expect(requestSiteAccess).not.toHaveBeenCalled()
      await clickButton('Cancel')
      expect(requestSiteAccess).not.toHaveBeenCalled()
      expect(container.querySelector('[data-restricted-warning]')).toBeNull()
    })

    test('Continue (Allow anyway) requests access for the restricted host', async () => {
      const requestSiteAccess = vi.fn(async () => true)
      render(<OnboardingView onDone={vi.fn()} requestSiteAccess={requestSiteAccess} restrictedSites={SITES} termsUrl={TERMS} />)
      await gotoFirstSiteCard()
      await setInput('Site to allow', 'www.linkedin.com')
      expect(buttonsWith(copy.firstSite.buttonLabel)).toHaveLength(0)
      await clickButton('Allow anyway')
      expect(requestSiteAccess).toHaveBeenCalledTimes(1)
      expect(requestSiteAccess).toHaveBeenCalledWith('www.linkedin.com')
    })

    test('an unrestricted host shows no warning and requests as before', async () => {
      const requestSiteAccess = vi.fn(async () => true)
      render(<OnboardingView onDone={vi.fn()} requestSiteAccess={requestSiteAccess} restrictedSites={SITES} termsUrl={TERMS} />)
      await gotoFirstSiteCard()
      await setInput('Site to allow', 'portal.supplier.example')
      expect(container.querySelector('[data-restricted-warning]')).toBeNull()
      await clickButton(copy.firstSite.buttonLabel)
      expect(requestSiteAccess).toHaveBeenCalledWith('portal.supplier.example')
    })
  })

  test('Skip on card 1 ends the guide AND marks it seen through the driver', async () => {
    const onDone = vi.fn()
    render(<OnboardingView onDone={onDone} />)
    await clickButton(copy.guide.skipLabel)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(await loadOnboardingSeen()).toBeDefined()
    expect(Object.keys(driver.dump())).toContain('onboardingSeenAt')
  })

  test('leaving via "← Back" also marks the guide seen (Back counts as skip)', async () => {
    const onDone = vi.fn()
    render(<OnboardingView onDone={onDone} />)
    await clickButton('← Back')
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(await loadOnboardingSeen()).toBeDefined()
  })

  test("startCard 'whatVersion1CanDo' lands directly on that card with its five lines", () => {
    render(<OnboardingView startCard="whatVersion1CanDo" onDone={vi.fn()} />)
    expect(container.textContent).toContain(copy.whatVersion1CanDo.title)
    for (const line of [
      copy.whatVersion1CanDo.readsAndDownloads,
      copy.whatVersion1CanDo.neverWrites,
      copy.whatVersion1CanDo.oneSiteAtATime,
      copy.whatVersion1CanDo.asksYouToSignIn,
      copy.whatVersion1CanDo.nothingOnServers,
    ]) {
      expect(container.textContent).toContain(line)
    }
    expect(container.textContent).toContain('Card 5 of 5')
  })

  test('NO NETWORK: walking every card and clicking every button never calls fetch', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    ;(window as unknown as { fetch?: unknown }).fetch = fetchSpy
    const onDone = vi.fn()
    const requestSiteAccess = vi.fn(async () => true)
    try {
      render(<OnboardingView onDone={onDone} requestSiteAccess={requestSiteAccess} />)
      // Cards 1→3: Next twice, then BOTH answers of the profile question.
      await gotoProfileCard()
      await clickButton('Yes')
      await clickButton('No')
      // Card 4: the site grant through the INJECTED callback (no fetch).
      await clickButton(copy.guide.nextLabel)
      expect(container.textContent).toContain(copy.guide.firstSite.title)
      await setInput('Site to allow', 'portal.supplier.example')
      await clickButton(copy.firstSite.buttonLabel)
      // Card 5, then Skip ends the guide (the finish path is the same
      // endGuide; Skip exercises it here, on the last card).
      await clickButton(copy.guide.nextLabel)
      expect(container.textContent).toContain(copy.whatVersion1CanDo.title)
      await clickButton(copy.guide.skipLabel)
      expect(onDone).toHaveBeenCalledTimes(1)
      // The guide made no network call at all — its only write went through
      // the storage driver seam.
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(await loadOnboardingSeen()).toBeDefined()
    } finally {
      vi.unstubAllGlobals()
      delete (window as unknown as { fetch?: unknown }).fetch
    }
  })
})

describe('a first run (add-ai-led-building 3.4)', () => {
  test('one card with one button, at most 40 words, marked seen when pressed', async () => {
    const onDone = vi.fn()
    render(<OnboardingView firstRun onDone={onDone} />)
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(container.querySelectorAll('.card')).toHaveLength(1)
    const words = [copy.firstRun.title, copy.firstRun.body, copy.firstRun.buttonLabel].join(' ').split(/\s+/)
    expect(words.length).toBeLessThanOrEqual(40)
    expect(container.textContent).toContain('never sees your passwords')
    await clickButton(copy.firstRun.buttonLabel)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(await loadOnboardingSeen()).toBeDefined()
  })

  test('the store build does not speak of showing a chore on a website', () => {
    render(<OnboardingView firstRun storeBuild onDone={vi.fn()} />)
    const words = [copy.firstRun.title, copy.firstRun.storeBody, copy.firstRun.buttonLabel].join(' ').split(/\s+/)
    expect(words.length).toBeLessThanOrEqual(40)
    expect(container.textContent).toContain(copy.firstRun.storeBody)
    expect(container.textContent).not.toContain('Show a chore')
  })

  test('Help recommends the normal profile before any answer', async () => {
    render(<OnboardingView onDone={vi.fn()} />)
    await gotoProfileCard()
    expect(container.textContent).toContain(copy.profile.normalAnswer)
  })
})
