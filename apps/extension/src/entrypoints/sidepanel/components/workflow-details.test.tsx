// @vitest-environment jsdom
/**
 * Component tests for the workflow page: the rename control (the
 * `workflow-rename` direct settings message — the session/protocol task's
 * new seam), following the tiny createRoot harness: the two-step inline
 * affordance (Rename → input + Save/Cancel), the validation gate (Save
 * disabled until the name is non-empty AND changed), and the callback
 * carrying the TRIMMED new name. Purely a UI over callbacks — the send is
 * App's (settings-logic pins the no-AI mapping).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WorkflowDetails, type WorkflowDetailsProps } from './WorkflowDetails'
import type { WorkflowRow } from '../view-model'

// The workflow page renders without the browser; its standing-answers form loads the api only at a click.
vi.mock('../api', () => ({}))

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
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  expect(input, `input "${label}" should render`).not.toBeNull()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input?.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
}

const row = (): WorkflowRow => ({
  workflowId: 'wf_portal',
  name: 'Portal statements',
  level: 2,
  versions: [{ version: 1, approved: true, scheduled: true, active: true, badges: ['active'] }],
  newestUnapprovedVersion: null,
  schedulePaused: false,
  successNotices: false,
  lastRun: null,
})

function details(overrides: Partial<WorkflowDetailsProps> = {}): React.ReactElement {
  return (
    <WorkflowDetails
      row={row()}
      onBack={vi.fn()}
      onRunNow={vi.fn()}
      onApprove={vi.fn()}
      onSetSchedule={vi.fn(async () => null)}
      onResumeSchedule={vi.fn()}
      onToggleSuccessNotices={vi.fn()}
      onHistory={vi.fn()}
      onReadiness={vi.fn()}
      onEdit={vi.fn()}
      onRename={vi.fn()}
      onDelete={vi.fn()}
      onFlagLastRun={vi.fn(async () => null)}
      {...overrides}
    />
  )
}

describe('the workflow page', () => {
  test('Rename opens the inline form prefilled; Save carries the trimmed name and closes', async () => {
    const onRename = vi.fn()
    render(details({ onRename }))
    await clickButton('Rename')
    const form = container.querySelector('[data-rename-form]')
    expect(form).not.toBeNull()
    await setInput('New name for Portal statements', '  Monthly statements  ')
    expect(buttonsWith('Save name')[0]?.disabled).toBe(false)
    await clickButton('Save name')
    expect(onRename).toHaveBeenCalledTimes(1)
    expect(onRename).toHaveBeenCalledWith('wf_portal', 'Monthly statements')
    // The form closed with the row.
    expect(container.querySelector('[data-rename-form]')).toBeNull()
  })

  test('Save stays disabled while the name is empty or unchanged; Cancel discards', async () => {
    const onRename = vi.fn()
    render(details({ onRename }))
    await clickButton('Rename')
    expect(buttonsWith('Save name')[0]?.disabled).toBe(true)
    await setInput('New name for Portal statements', 'Portal statements')
    expect(buttonsWith('Save name')[0]?.disabled).toBe(true)
    await clickButton('Cancel')
    expect(onRename).not.toHaveBeenCalled()
    expect(container.querySelector('[data-rename-form]')).toBeNull()
  })

  test('Delete asks once more before it deletes; Keep closes the question', async () => {
    const onDelete = vi.fn()
    render(details({ onDelete }))
    await clickButton('Delete')
    expect(container.textContent).toContain('It cannot be undone')
    await clickButton('Keep')
    expect(buttonsWith('Delete workflow')).toHaveLength(0)
    await clickButton('Delete')
    expect(onDelete).not.toHaveBeenCalled()
    await clickButton('Delete workflow')
    expect(onDelete).toHaveBeenCalledWith('wf_portal')
  })

  test('Schedule opens in place, and waits for an approved version', async () => {
    render(details())
    expect(container.querySelector('.schedule-form')).toBeNull()
    await clickButton('Schedule')
    expect(container.querySelector('.schedule-form')).not.toBeNull()

    render(details({ row: { ...row(), versions: [{ version: 1, approved: false, scheduled: false, active: false, badges: [] }], newestUnapprovedVersion: 1 } }))
    expect(buttonsWith('Schedule')[0]?.disabled).toBe(true)
    expect(buttonsWith('Run now')).toHaveLength(0)
    expect(buttonsWith('Review and approve')).toHaveLength(1)
  })
})
