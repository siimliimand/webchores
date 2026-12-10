// @vitest-environment jsdom
/**
 * The WorkflowList plan prompts (add-billing task 4.2, jsdom): the
 * email-notices prompt renders under a row whose success-notices toggle is
 * ON, ONLY when the device is PAIRED and the cached entitlements say the
 * plan lacks the entitlement. Pinned here:
 *
 * - paired free + toggle on → the pinned sentence + the Billing link;
 * - paired solo (entitlement present) → no prompt;
 * - unpaired (local-only mode) → no prompt anywhere, toggle on or not;
 * - the toggle OFF (the default) → no prompt even on a free plan — the
 *   prompt lives at the CHOICE, not in every row;
 * - the TENTH-WORKFLOW SPIRIT (billing spec): a free plan does not gate the
 *   list's local actions — every row still renders Run now / Approve, and a
 *   list of ten unapproved+approved rows carries no plan gating of any
 *   button (only the opted-in notices line mentions the plan).
 */

import { act } from 'react'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { WorkflowList } from './WorkflowList'
import type { WorkflowRow } from '../view-model'
import { toPlanPanelState, UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'

const FREE = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }
const FULL = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }

function row(overrides: Partial<WorkflowRow> = {}): WorkflowRow {
  return {
    workflowId: 'wf_notices',
    name: 'Monthly statements',
    versions: [{ version: 1, approved: true, scheduled: true, active: true, badges: ['active', 'scheduled', 'approved'] }],
    newestUnapprovedVersion: null,
    lastRun: null,
    schedulePaused: false,
    successNotices: false,
    ...overrides,
  }
}

function paired(plan: PlanPanelState['plan'], entitlements: typeof FULL): PlanPanelState {
  return toPlanPanelState({ paired: true, plan, entitlements, backendUrl: 'https://backend.example.invalid' })
}

let container: HTMLElement
let root: Root | null = null

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  root?.unmount()
  root = null
  container.remove()
})

function render(ui: React.ReactNode): void {
  root = createRoot(container)
  act(() => {
    root?.render(ui)
  })
}

const NO_ACTIONS = {
  onRunNow: () => {},
  onApprove: () => {},
}

describe('WorkflowList plan prompts (add-billing task 4.2)', () => {
  test('paired free + the toggle ON: the prompt names the Solo plan and links to Billing', () => {
    render(
      createElement(WorkflowList, {
        ...NO_ACTIONS,
        rows: [row({ successNotices: true })],
        planState: paired('free', FREE),
      }),
    )
    const prompt = container.querySelector('[data-plan-prompt="emailNotices"]')
    expect(prompt?.textContent).toContain('Email notices need the Solo plan.')
    const link = prompt?.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://backend.example.invalid/billing')
    expect(link?.textContent).toBe(UPGRADE_LINK_LABEL)
  })

  test('the toggle OFF (the default): no prompt even on a free plan — the prompt lives at the choice', () => {
    render(
      createElement(WorkflowList, {
        ...NO_ACTIONS,
        rows: [row({ successNotices: false })],
        planState: paired('free', FREE),
      }),
    )
    expect(container.querySelector('[data-plan-prompt="emailNotices"]')).toBeNull()
  })

  test('paired solo: no prompt — the entitlement is the user\u2019s', () => {
    render(
      createElement(WorkflowList, {
        ...NO_ACTIONS,
        rows: [row({ successNotices: true })],
        planState: paired('solo', FULL),
      }),
    )
    expect(container.querySelector('[data-plan-prompt="emailNotices"]')).toBeNull()
  })

  test('unpaired (local-only mode): no prompt with the toggle ON — and no plan text anywhere', () => {
    render(
      createElement(WorkflowList, {
        ...NO_ACTIONS,
        rows: [row({ successNotices: true })],
        planState: toPlanPanelState({ paired: false, plan: 'free', entitlements: FREE }),
      }),
    )
    expect(container.querySelector('[data-plan-prompt="emailNotices"]')).toBeNull()
    expect(container.textContent).not.toContain('Solo plan')
    expect(container.querySelector('a[href]')).toBeNull() // no upgrade links unpaired
  })

  test('the tenth-workflow spirit: a free plan never gates the list\u2019s LOCAL actions', () => {
    // Ten rows on a paired FREE plan, mixed approved/unapproved, one with
    // the notices toggle ON: every local action stays present and enabled,
    // and the ONLY plan wording is the opted-in notices prompt.
    const rows = Array.from({ length: 10 }, (_, index) =>
      row({
        workflowId: `wf_${index}`,
        name: `Workflow ${index}`,
        successNotices: index === 0,
        versions: [
          { version: 1, approved: true, scheduled: index % 2 === 0, active: true, badges: index % 2 === 0 ? ['active', 'scheduled', 'approved' as const] : ['active', 'approved' as const] },
        ],
      }),
    )
    render(
      createElement(WorkflowList, {
        ...NO_ACTIONS,
        rows,
        planState: paired('free', FREE),
      }),
    )
    expect(container.querySelectorAll('[data-plan-prompt="emailNotices"]')).toHaveLength(1) // only the opted-in row
    const runButtons = Array.from(container.querySelectorAll('button')).filter((button) => button.textContent === 'Run now')
    expect(runButtons).toHaveLength(10)
    expect(runButtons.every((button) => !button.disabled)).toBe(true) // local runs are never gated
    expect(container.querySelectorAll('.btn--primary')).toHaveLength(0) // no version is awaiting approval in this fixture
    // No prompt names attachments/watchEmails/backup here — those live at
    // their own choice points (approval screen / account section).
    expect(container.querySelector('[data-plan-prompt="attachments"]')).toBeNull()
    expect(container.querySelector('[data-plan-prompt="watchEmails"]')).toBeNull()
    expect(container.querySelector('[data-plan-prompt="backup"]')).toBeNull()
  })
})
