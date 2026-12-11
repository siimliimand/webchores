/**
 * Pure tests for the drafting-view logic (add-own-ai-drafting, panel half):
 * pane gating (disclosure) over the REAL protocol session shape, attempt-
 * limit copy, the standing questions' option↔value round-trip, the
 * untested-model warning, the questions-truncated note, the self-testing
 * beat and the kept draft at the limit. Plain Node — no react, no browser
 * runtime (vitest.config.ts default environment).
 */

import { describe, expect, test } from 'vitest'
import { NOTHING_FOUND_ACTIONS, SEVERAL_ACTIONS } from '@bwa/workflow-schema'
import type { DraftingProviderId, SelfTestFailureReport } from '@bwa/drafting'
import type { DraftingKeyStatus, DraftingSessionStatus } from '../../lib/protocol'
import {
  CONNECTOR_PREVIEW_COPY,
  CONNECTOR_ROUTE_HINT,
  CONNECTOR_ROUTE_LABEL,
  CONNECTOR_SETUP_TITLE,
  CONNECTOR_SHARE_BUTTON_LABEL,
  CONNECTOR_SHARED_COPY,
  DAY_ATTEMPT_LIMIT,
  DRAFT_KEPT_COPY,
  HOSTED_PLAN_NOTICE,
  LIMIT_REACHED_COPY,
  NOTHING_FOUND_OPTIONS,
  PASTE_ATTEMPT_NOTE,
  QUESTIONS_TRUNCATED_NOTE,
  SELF_TESTING_COPY,
  SEVERAL_OPTIONS,
  SESSION_ATTEMPT_LIMIT,
  UNTESTED_MODEL_WARNING,
  aiCapNoticeCopy,
  attemptCounterText,
  connectorRouteVisible,
  connectorSetupSteps,
  disclosureCopy,
  draftingPane,
  hostedDisclosureCopy,
  hostedRouteVisible,
  joinModelAnswers,
  markedInputsFromRecording,
  standingOptionLabel,
  toKeySettingsView,
  toKeySettingsViews,
  toLimitView,
} from './drafting-logic'

/** A protocol-shaped session with every field the panel renders. */
function session(overrides: Partial<DraftingSessionStatus> = {}): DraftingSessionStatus {
  return {
    workflowId: 'wf_ai',
    provider: 'anthropic',
    status: 'active',
    startedAt: '2026-01-01T00:00:00.000Z',
    attemptsUsed: 0,
    attemptsRemaining: { session: SESSION_ATTEMPT_LIMIT, day: DAY_ATTEMPT_LIMIT },
    questions: null,
    questionsTruncated: false,
    copyText: null,
    lastVersion: null,
    lastReport: null,
    ...overrides,
  }
}

/** The keys record exactly as the `drafting-state` reply carries it. */
const NO_KEYS: Record<DraftingProviderId, DraftingKeyStatus | null> = { anthropic: null, google: null }

describe('draftingPane', () => {
  test('disclosure gating: shown iff disclosureSeen is false, regardless of the session', () => {
    expect(draftingPane(false, session())).toBe('disclosure')
    expect(draftingPane(false, session({ status: 'limit_reached' }))).toBe('disclosure')
    expect(draftingPane(true, session())).toBe('thinking')
  })

  test('terminal statuses map to their panes', () => {
    expect(draftingPane(true, session({ status: 'limit_reached' }))).toBe('limit')
    expect(draftingPane(true, session({ status: 'complete' }))).toBe('complete')
  })

  test('an active route-B session splits by what it waits for', () => {
    expect(draftingPane(true, session({ status: 'active', questions: ['q?'] }))).toBe('questions')
    expect(draftingPane(true, session({ status: 'active', questions: [], copyText: 'a pending retry turn' }))).toBe('thinking')
    expect(draftingPane(true, session({ status: 'active' }))).toBe('thinking')
  })

  test('an active route-D session pastes whenever a copy text waits', () => {
    expect(draftingPane(true, session({ provider: 'manual', copyText: 'the request' }))).toBe('paste')
    expect(draftingPane(true, session({ provider: 'manual', questions: ['q?'], copyText: 'the relay block' }))).toBe('paste')
  })

  test('self_testing is the thinking pane (task 4.1 — the view labels it)', () => {
    expect(draftingPane(true, session({ status: 'self_testing' }))).toBe('thinking')
    expect(draftingPane(true, session({ status: 'self_testing', provider: 'manual' }))).toBe('thinking')
  })

  test('no session lands on setup', () => {
    expect(draftingPane(true, null)).toBe('setup')
  })
})

describe('attempt counter and limit copy (task 4.2)', () => {
  test('the counter names both budgets', () => {
    expect(attemptCounterText({ session: 3, day: 10 })).toBe(
      '3 of 3 attempts left this session · 10 of 10 left today',
    )
  })

  test('limit copy at 0 remaining', () => {
    expect(attemptCounterText({ session: 0, day: 0 })).toBe(
      '0 of 3 attempts left this session · 0 of 10 left today',
    )
  })

  test('negative remaining never renders below zero', () => {
    expect(attemptCounterText({ session: -1, day: -2 })).toBe(
      '0 of 3 attempts left this session · 0 of 10 left today',
    )
  })

  test('the route-D paste note counts pastes as attempts', () => {
    expect(PASTE_ATTEMPT_NOTE).toBe('Each paste counts as one of your 3 attempts this session.')
  })

  test('the limit headline names both limits plainly', () => {
    expect(LIMIT_REACHED_COPY).toBe(
      'Drafting stopped — attempt limit reached (3 per session, 10 per workflow per day).',
    )
  })
})

describe('standing questions (task 3.1)', () => {
  test('option values stay inside the schema enums', () => {
    for (const option of NOTHING_FOUND_OPTIONS) expect(NOTHING_FOUND_ACTIONS).toContain(option.value)
    for (const option of SEVERAL_OPTIONS) expect(SEVERAL_ACTIONS).toContain(option.value)
  })

  test('option↔value round-trip', () => {
    for (const option of NOTHING_FOUND_OPTIONS) {
      expect(standingOptionLabel(NOTHING_FOUND_OPTIONS, option.value)).toBe(option.label)
    }
    for (const option of SEVERAL_OPTIONS) {
      expect(standingOptionLabel(SEVERAL_OPTIONS, option.value)).toBe(option.label)
    }
  })

  test('unknown values label as null', () => {
    expect(standingOptionLabel(NOTHING_FOUND_OPTIONS, 'explode')).toBeNull()
    expect(standingOptionLabel(SEVERAL_OPTIONS, 'succeed_empty')).toBeNull()
  })
})

describe('model questions (task 3.2)', () => {
  test('the truncated note is the dictated wording', () => {
    expect(QUESTIONS_TRUNCATED_NOTE).toBe('The model sent more than three questions — only these three are allowed.')
  })

  test('the self-testing beat copy names the replay (task 4.1)', () => {
    expect(SELF_TESTING_COPY).toBe('Testing the draft on your recording…')
  })

  test('answers join positionally, trimmed', () => {
    expect(joinModelAnswers([' first answer ', 'second', ''])).toBe('first answer\n\nsecond\n\n')
  })
})

describe('key settings (route B)', () => {
  test('tested=false raises the warning, tested=true does not', () => {
    const untested = toKeySettingsView('anthropic', { model: 'claude-experimental', tested: false })
    expect(untested.tested).toBe(false)
    expect(untested.warning).toBe(UNTESTED_MODEL_WARNING)
    expect(UNTESTED_MODEL_WARNING).toContain('not on our tested list')

    const tested = toKeySettingsView('anthropic', { model: 'claude-sonnet-5-5', tested: true })
    expect(tested.warning).toBeNull()
  })

  test('both configured keys list, in provider order; nulls read as unconfigured', () => {
    const configured: Record<DraftingProviderId, DraftingKeyStatus | null> = {
      anthropic: { provider: 'anthropic', model: 'a', tested: true },
      google: { provider: 'google', model: 'g', tested: false },
    }
    expect(toKeySettingsViews(configured).map((key) => key.provider)).toEqual(['anthropic', 'google'])
    expect(toKeySettingsViews(NO_KEYS)).toEqual([])
    expect(toKeySettingsViews({})).toEqual([])
  })
})

describe('disclosure copy (task 5.2)', () => {
  test('names the provider choice, the masked payload, the viewable text and the key', () => {
    const copy = disclosureCopy().join('\n')
    expect(copy).toContain('your own agreement and billing')
    expect(copy).toContain('not our subprocessor')
    expect(copy).toContain('{{v1}}')
    expect(copy).toContain('Show what is sent')
    expect(copy).toContain('never leaves this device')
  })

  test('a fresh array each call (the component cannot mutate the copy)', () => {
    const first = disclosureCopy()
    first.push('tampered')
    expect(disclosureCopy()).toHaveLength(4)
  })
})

describe('limit view (task 4.2)', () => {
  const report: SelfTestFailureReport = { stepId: 's3', step: 'Open the search results', check: 'expects', message: 'The heading said “No results”.' }

  test('limit_reached with a draft keeps it: copy present, version carried, no discard anywhere', () => {
    const view = toLimitView(session({ status: 'limit_reached', lastVersion: 2, lastReport: report }))
    expect(view.headline).toBe(LIMIT_REACHED_COPY)
    expect(view.report?.stepId).toBe('s3')
    expect(view.keptDraftVersion).toBe(2)
    expect(view.keptDraftCopy).toBe(DRAFT_KEPT_COPY)
    expect(JSON.stringify(view)).not.toContain('discard')
  })

  test('limit_reached without a draft: no kept-draft copy, report still shown', () => {
    const view = toLimitView(session({ status: 'limit_reached', lastVersion: null, lastReport: report }))
    expect(view.keptDraftVersion).toBeNull()
    expect(view.keptDraftCopy).toBeNull()
    expect(view.report?.check).toBe('expects')
  })
})

describe('marked inputs', () => {
  test('maps placeholder name + declared type, in record order', () => {
    expect(markedInputsFromRecording({ v1: { type: 'month' }, v2: { type: 'email' } })).toEqual([
      { name: 'v1', type: 'month' },
      { name: 'v2', type: 'email' },
    ])
    expect(markedInputsFromRecording({})).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Hosted route A (add-hosted-ai-drafting tasks 3.1/3.2)               */
/* ------------------------------------------------------------------ */

describe('hosted route copy', () => {
  test('the picker entry is visible unless a KNOWN backend answer says off', () => {
    expect(hostedRouteVisible(true)).toBe(true)
    expect(hostedRouteVisible(false)).toBe(false) // AI_VENDOR unset, reported by the heartbeat
  })

  test('the route-A disclosure names our server AND the vendor as subprocessor, before anything is sent', () => {
    const copy = hostedDisclosureCopy()
    expect(copy.length).toBeGreaterThan(2)
    const joined = copy.join('\n')
    expect(joined).toContain('our server')
    expect(joined).toContain('subprocessor')
    expect(joined).toContain('OpenRouter')
    expect(joined).toContain('European Union')
    expect(joined).toContain('zero-data-retention')
    expect(joined).toContain('{{v1}}')
    // Fresh array per call — the component cannot mutate the module copy.
    expect(hostedDisclosureCopy()).not.toBe(copy)
  })

  test('the cap notice names which cap, when it resets, and the other routes', () => {
    const workflow = aiCapNoticeCopy('workflow', '2026-12-11T08:00:00.000Z')
    expect(workflow).toContain('daily hosted AI limit for this workflow')
    expect(workflow).toContain('resets')
    expect(workflow).toContain('saved')
    expect(workflow).toContain('own API key')
    expect(workflow).toContain('copy and paste')
    const month = aiCapNoticeCopy('month', '2027-01-01T00:00:00.000Z')
    expect(month).toContain('monthly hosted AI limit for your account')
    // A missing reset instant stays honest (no fabricated time).
    expect(aiCapNoticeCopy('workflow', undefined)).not.toContain('resets')
  })

  test('the plan notice keeps the nothing-was-sent line', () => {
    expect(HOSTED_PLAN_NOTICE).toContain('needs the Solo plan')
    expect(HOSTED_PLAN_NOTICE).toContain('Nothing was sent')
  })
})

/* ------------------------------------------------------------------ */
/* Chat-connector route C (add-chat-connector task 4.1)                */
/* ------------------------------------------------------------------ */

describe('connector route copy', () => {
  test('route C is PAIRED-ONLY: only a known paired plan state shows the entry', () => {
    expect(connectorRouteVisible({ paired: true })).toBe(true)
    expect(connectorRouteVisible({ paired: false })).toBe(false) // an unpaired device never sees it
    expect(connectorRouteVisible(null)).toBe(false) // unknown/failed plan read → hidden, never guessed visible
    expect(connectorRouteVisible(undefined)).toBe(false)
  })

  test('the picker hint names the honest data path (the upload passes through our server)', () => {
    expect(CONNECTOR_ROUTE_LABEL).toBe('Draft in my chat')
    expect(CONNECTOR_ROUTE_HINT).toContain('our server')
    expect(CONNECTOR_ROUTE_HINT).toContain('masked recording')
    expect(CONNECTOR_ROUTE_HINT).toContain('no key')
    // add-chatgpt-connector task 3.2: the picker names the chat vendors —
    // Claude and ChatGPT — and ChatGPT only with its workspace plans, never
    // a consumer-account promise (decision-log 019: Business/Enterprise/Edu
    // web, admin-gated; consumer EU/plan availability undocumented).
    expect(CONNECTOR_ROUTE_HINT).toContain('Claude')
    expect(CONNECTOR_ROUTE_HINT).toContain('ChatGPT (Business, Enterprise, Edu)')
    expect(CONNECTOR_ROUTE_HINT).not.toContain('Plus')
  })

  test('the upload state is plain about retention (deleted on draft arrival or after 30 days)', () => {
    expect(CONNECTOR_SHARED_COPY).toContain('deleted as soon as your draft arrives')
    expect(CONNECTOR_SHARED_COPY).toContain('30 days')
  })

  test('the preview line and button label name the share explicitly', () => {
    expect(CONNECTOR_PREVIEW_COPY).toContain('exact text')
    expect(CONNECTOR_SHARE_BUTTON_LABEL).toContain('Share')
  })

  test('the setup steps are the documented Claude connector steps (shared with docs/connector/claude-setup.md)', () => {
    expect(CONNECTOR_SETUP_TITLE).toBe('Connect your chat app')
    const steps = connectorSetupSteps()
    expect(steps).toHaveLength(2)
    expect(steps[0]).toContain('Settings → Connectors → Add custom connector')
    expect(steps[0]).toContain('paste the URL')
    expect(steps[0]).toContain('sign in')
    expect(steps[1]).toContain('it will appear here for your approval')
    // Fresh array per call — the component cannot mutate the module copy.
    expect(connectorSetupSteps()).not.toBe(steps)
  })
})
