// @vitest-environment jsdom
/** The schedule setting warns when the workflow's longest pause is longer than the interval (add-nested-repeats-pauses-and-live-rows 5.4). */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { longestPauseSeconds } from '@bwa/workflow-schema'
import { ScheduleForm, intervalSeconds } from './ScheduleForm'

let container: HTMLElement
let root: Root
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function show(seconds: number): Promise<void> {
  await act(async () => {
    root.render(<ScheduleForm name="Ads" trigger={undefined} longestPauseSeconds={seconds} onSave={async () => null} onClose={() => undefined} />)
  })
}

describe('the pause warning', () => {
  test('a pause of 2 days under "Every day" warns; the same under "Every week" does not', async () => {
    await show(2 * 86_400)
    // The form starts on "Every month": 2 days is shorter than a month.
    expect(container.querySelector('[data-pause-warning]')).toBeNull()
    const select = container.querySelector('select') as HTMLSelectElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'day')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(container.querySelector('[data-pause-warning]')?.textContent).toContain('2 day(s)')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'week')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(container.querySelector('[data-pause-warning]')).toBeNull()
  })

  test('no pause, no warning; the intervals are a day, a week and 28 days', async () => {
    await show(0)
    expect(container.querySelector('[data-pause-warning]')).toBeNull()
    expect([intervalSeconds('day'), intervalSeconds('week'), intervalSeconds('month')]).toEqual([86_400, 604_800, 2_419_200])
  })
})

describe('the longest pause of a document', () => {
  test('is the highest end of the pauses, the defaults standing in', () => {
    expect(longestPauseSeconds({ steps: [{ type: 'navigate' }] })).toBe(0)
    expect(longestPauseSeconds({ steps: [{ type: 'loop', each: ['x'] }] })).toBe(6)
    expect(longestPauseSeconds({ steps: [{ type: 'loop', each: ['x'], pages: {} }] })).toBe(15)
    expect(longestPauseSeconds({ steps: [{ type: 'loop', each: ['x'], pause: { items: { unit: 'hours', min: 1, max: 2 } } }] })).toBe(7200)
  })
})
