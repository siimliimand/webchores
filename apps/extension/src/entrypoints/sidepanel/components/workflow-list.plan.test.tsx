// @vitest-environment jsdom
/**
 * The plan prompts of the workflow pages (add-billing task 4.2, jsdom): the
 * email-notices prompt renders on a workflow's page while its success-notices
 * switch is ON, ONLY when the device is PAIRED and the cached entitlements say the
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
 *   button (only the workflow's page mentions the plan).
 */

import { act } from 'react'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WorkflowDetails } from './WorkflowDetails'
import { WorkflowList } from './WorkflowList'
import type { WorkflowRow } from '../view-model'
import { toPlanPanelState, UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'

// The workflow page renders without the browser; its standing-answers form loads the api only at a click.
vi.mock('../api', () => ({}))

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
  onBack: () => {},
  onSetSchedule: async () => null,
  onResumeSchedule: () => {},
  onToggleSuccessNotices: () => {},
  onHistory: () => {},
  onReadiness: () => {},
  onEdit: () => {},
  onRename: () => {},
  onDelete: () => {},
  onFlagLastRun: async () => null,
}

describe('workflow plan prompts (add-billing task 4.2)', () => {
  test('paired free + the toggle ON: the prompt names the Solo plan and links to Billing', () => {
    render(
      createElement(WorkflowDetails, {
        ...NO_ACTIONS,
        row: row({ successNotices: true }),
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
      createElement(WorkflowDetails, {
        ...NO_ACTIONS,
        row: row({ successNotices: false }),
        planState: paired('free', FREE),
      }),
    )
    expect(container.querySelector('[data-plan-prompt="emailNotices"]')).toBeNull()
  })

  test('paired solo: no prompt — the entitlement is the user\u2019s', () => {
    render(
      createElement(WorkflowDetails, {
        ...NO_ACTIONS,
        row: row({ successNotices: true }),
        planState: paired('solo', FULL),
      }),
    )
    expect(container.querySelector('[data-plan-prompt="emailNotices"]')).toBeNull()
  })

  test('unpaired (local-only mode): no prompt with the toggle ON — and no plan text anywhere', () => {
    render(
      createElement(WorkflowDetails, {
        ...NO_ACTIONS,
        row: row({ successNotices: true }),
        planState: toPlanPanelState({ paired: false, plan: 'free', entitlements: FREE }),
      }),
    )
    expect(container.querySelector('[data-plan-prompt="emailNotices"]')).toBeNull()
    expect(container.textContent).not.toContain('Solo plan')
    expect(container.querySelector('a[href]')).toBeNull() // no upgrade links unpaired
  })

  test('the tenth-workflow spirit: a free plan never gates the list\u2019s LOCAL actions', () => {
    // Ten cards, one with the notices switch ON: every local action stays
    // present and enabled, and no card mentions the plan.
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
        onRunNow: () => {},
        onApprove: () => {},
        onOpen: () => {},
        rows,
      }),
    )
    expect(container.querySelector('[data-plan-prompt]')).toBeNull() // plan words live on the workflow's page
    const runButtons = Array.from(container.querySelectorAll('button')).filter((button) => button.textContent === 'Run now')
    expect(runButtons).toHaveLength(10)
    expect(runButtons.every((button) => !button.disabled)).toBe(true) // local runs are never gated
    expect(container.querySelectorAll('.btn--primary')).toHaveLength(0) // no version is awaiting approval in this fixture
  })
})
