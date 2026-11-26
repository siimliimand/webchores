/**
 * Toolbar badge states (task 4.12): idle, running, needs sign-in, needs
 * attention. The derivation is pure so the side panel renders the same state
 * the background applies to `chrome.action`.
 *
 * Priority, highest first: kill-switch hold or an ask-human question → needs
 * attention; a sign-in wait → needs sign-in; an active run → running; else
 * idle.
 */

import type { RunState } from '@bwa/interpreter'
import type { BadgeState } from './protocol'

export type BadgeKind = 'idle' | 'running' | 'needs-signin' | 'needs-attention'

export interface BadgeInput {
  held: boolean
  activeRun: RunState | null
  waitingRuns: RunState[]
  /** Open sign-in requests raise the badge even before a run is waiting (task 6.2). */
  openSignInRequests: number
}

export interface DerivedBadge {
  kind: BadgeKind
  state: BadgeState
}

const COLORS = {
  running: '#1a73e8',
  'needs-signin': '#f9ab00',
  'needs-attention': '#d93025',
} as const

export function deriveBadge(input: BadgeInput): DerivedBadge {
  const asksHuman = input.waitingRuns.some((run) => run.status === 'ask-human')
  const asksSignIn =
    input.waitingRuns.some((run) => run.status === 'sign-in-requested') || input.openSignInRequests > 0

  if (input.held || asksHuman) {
    return {
      kind: 'needs-attention',
      state: {
        text: '!',
        color: COLORS['needs-attention'],
        title: input.held ? 'Runs are on hold' : 'A run needs your answer',
      },
    }
  }
  if (asksSignIn) {
    return {
      kind: 'needs-signin',
      state: { text: '!', color: COLORS['needs-signin'], title: 'A site needs you to sign in' },
    }
  }
  if (input.activeRun !== null) {
    return {
      kind: 'running',
      state: { text: '▶', color: COLORS.running, title: 'A workflow is running' },
    }
  }
  return { kind: 'idle', state: { text: null, color: null, title: null } }
}

/** The slice of `chrome.action` the applier needs (testable without a browser). */
export interface BadgeApplier {
  setBadgeText(details: { text: string }): Promise<void>
  setBadgeBackgroundColor(details: { color: string }): Promise<void>
  setTitle(details: { title: string }): Promise<void>
}

/** Clear the badge by setting empty text and a transparent-ish background. */
export async function applyBadge(action: BadgeApplier, state: BadgeState): Promise<void> {
  await action.setBadgeText({ text: state.text ?? '' })
  if (state.color !== null) {
    await action.setBadgeBackgroundColor({ color: state.color })
  }
  if (state.title !== null) {
    await action.setTitle({ title: state.title })
  } else {
    await action.setTitle({ title: 'Browser Workflow Automation' })
  }
}
