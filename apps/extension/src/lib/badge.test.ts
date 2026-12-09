/**
 * Toolbar badge derivation tests: the priority chain with the away mark
 * (task 2.3 — design decision 5 of add-offline-aware-scheduling). Pure over
 * `deriveBadge` — no browser, no stores.
 */

import { describe, expect, test } from 'vitest'
import { createRunState, type RunState } from '@bwa/interpreter'
import { deriveBadge } from './badge'

function run(status: RunState['status']): RunState {
  const base = createRunState({ runId: 'run-1', workflowId: 'wf', trigger: 'on-demand', startedAtDueRef: 'ref' })
  return { ...base, status }
}

const base = { held: false, activeRun: null, waitingRuns: [], openSignInRequests: 0, awayUnseen: false }

describe('deriveBadge with the away mark (task 2.3)', () => {
  test('an unopened away summary shows the gray dot; a seen one does not', () => {
    const away = deriveBadge({ ...base, awayUnseen: true })
    expect(away.kind).toBe('away')
    expect(away.state.text).toBe('•')
    expect(away.state.color).toBe('#5f6368')
    expect(away.state.title).toContain('computer was off')

    const seen = deriveBadge(base)
    expect(seen.kind).toBe('idle')
  })

  test('priority: needs-attention > away > needs-signin > running > idle', () => {
    // Away loses to attention (a question must never be masked by a dot).
    const held = deriveBadge({ ...base, held: true, awayUnseen: true })
    expect(held.kind).toBe('needs-attention')
    const asked = deriveBadge({ ...base, waitingRuns: [run('ask-human')], awayUnseen: true })
    expect(asked.kind).toBe('needs-attention')

    // Away wins over sign-in and running.
    const signin = deriveBadge({
      ...base,
      waitingRuns: [run('sign-in-requested')],
      activeRun: run('running'),
      openSignInRequests: 1,
      awayUnseen: true,
    })
    expect(signin.kind).toBe('away')

    // Sign-in beats running when no away summary is pending.
    const signinOnly = deriveBadge({ ...base, waitingRuns: [run('sign-in-requested')], activeRun: run('running') })
    expect(signinOnly.kind).toBe('needs-signin')
    const runningOnly = deriveBadge({ ...base, activeRun: run('running'), awayUnseen: true })
    expect(runningOnly.kind).toBe('away')
  })
})
