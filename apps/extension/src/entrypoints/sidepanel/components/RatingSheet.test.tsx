// @vitest-environment jsdom
/**
 * Component tests for the rating sheet (add-ratings-and-autonomy task
 * 3.1), following the StatusSections.stop.test.tsx pattern: the tiny
 * createRoot render harness, no testing-library. The api module is mocked
 * (the sheet lazy-loads the run's step log via `get-run-log`); the SENDS
 * are pinned through the injected callbacks' pure contract — a stored
 * rating (null error) calls onDismiss, a failed one renders the error
 * inline — while App owns the api + refresh wiring.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { RatingSheet, ratingSheetCopy } from './RatingSheet'
import * as api from '../api'

vi.mock('../api', () => ({
  getRunLog: vi.fn(async () => ({ type: 'run-log', runId: 'run-1', found: true, log: [] })),
}))

const NOW = new Date('2026-03-01T12:00:00.000Z')

/* ------------------------------------------------------------------ */
/* Tiny render harness (no testing-library dependency)                 */
/* ------------------------------------------------------------------ */

let container: HTMLElement
let root: Root

beforeEach(() => {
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

function sheet(overrides: Partial<Parameters<typeof RatingSheet>[0]> = {}): React.ReactElement {
  return (
    <RatingSheet
      workflowId="wf-portal"
      workflowName="Portal statements"
      runId="run-1"
      reason="trial-run"
      now={NOW}
      onRate={vi.fn(async () => null)}
      onFlag={vi.fn(async () => null)}
      onDismiss={() => undefined}
      {...overrides}
    />
  )
}

describe('ratingSheetCopy', () => {
  test('the title is honest per reason: trial run vs flagged run', () => {
    expect(ratingSheetCopy('trial-run').title).toBe('Rate this trial run')
    expect(ratingSheetCopy('flagged').title).toBe('A flag marked this run — what went wrong?')
    expect(ratingSheetCopy('trial-run').intro).toContain('on trial')
    expect(ratingSheetCopy('flagged').intro).toContain('dropped one level')
  })
})

describe('RatingSheet', () => {
  test('renders the title, the run reference, the three verdict buttons and Not now', async () => {
    vi.mocked(api.getRunLog).mockResolvedValueOnce({
      type: 'run-log',
      runId: 'run-1',
      found: true,
      log: [{ stepId: 'open', type: 'navigate', status: 'passed', startedAt: '2026-03-01T11:59:00.000Z', endedAt: '2026-03-01T11:59:02.000Z' }],
    })
    render(sheet())
    await act(async () => {
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Rate this trial run')
    expect(container.textContent).toContain('Portal statements')
    expect(container.textContent).toContain('run-1')
    expect(container.textContent).toContain('open')
    for (const label of ['Good', 'Needs a fix', 'Wrong', 'Not now']) {
      expect(buttonsWith(label).length).toBeGreaterThan(0)
    }
    // The Flag action rides along (two-step confirm, not open by default).
    expect(buttonsWith('Flag').length).toBeGreaterThan(0)
    expect(container.textContent).not.toContain('Confirm flag')
  })

  test('a stored rating (null error) calls onDismiss; the sheet leaves the DOM with the parent', async () => {
    const onRate = vi.fn(async () => null as string | null)
    const onDismiss = vi.fn()
    render(sheet({ onRate, onDismiss }))
    const good = buttonsWith('Good')[0]
    expect(good).toBeDefined()
    await act(async () => {
      good?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onRate).toHaveBeenCalledWith('good', undefined)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  test('the optional note travels with the verdict', async () => {
    const onRate = vi.fn(async () => null as string | null)
    render(sheet({ onRate }))
    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    await act(async () => {
      if (textarea !== null) {
        // React's controlled-input tracker: go through the NATIVE value
        // setter, or the input event carries the stale value.
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
        setter?.call(textarea, 'the wrong column')
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    const wrong = buttonsWith('Wrong')[0]
    await act(async () => {
      wrong?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onRate).toHaveBeenCalledWith('wrong', 'the wrong column')
  })

  test('a failed rating renders the returned error inline and keeps the sheet', async () => {
    const onRate = vi.fn(async () => 'The background did not answer — the rating was not saved.')
    const onDismiss = vi.fn()
    render(sheet({ onRate, onDismiss }))
    const good = buttonsWith('Good')[0]
    await act(async () => {
      good?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('The background did not answer')
    expect(onDismiss).not.toHaveBeenCalled()
  })

  test('the Flag action uses its two-step confirm and reports inline errors', async () => {
    const onFlag = vi.fn(async () => null as string | null)
    render(sheet({ onFlag }))
    const flag = buttonsWith('Flag')[0]
    await act(async () => {
      flag?.click()
    })
    expect(container.textContent).toContain('Confirm flag')
    const confirm = buttonsWith('Confirm flag')[0]
    await act(async () => {
      confirm?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onFlag).toHaveBeenCalledWith(undefined)
    expect(container.textContent).toContain('Flagged')
  })
})
