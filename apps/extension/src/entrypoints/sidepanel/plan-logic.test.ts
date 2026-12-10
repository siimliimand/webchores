/**
 * The side panel's plan logic (add-billing tasks 4.1/4.2): the pure prompt
 * decisions (plan-logic.ts) over the REAL stores' plan cache (MemoryDriver).
 * Pinned here:
 *
 * - the plan line labels and when the upgrade link shows (only 'free');
 * - the prompt decision: PAIRED + entitlement false ONLY — unpaired
 *   (local-only mode) never prompts, no cached read never prompts, and a
 *   present entitlement never prompts;
 * - the Billing link derives from the SAME backend-url resolution the
 *   fetches use (one origin serves the API and the web app), and an
 *   unusable origin renders the prompt WITHOUT a link (never a broken one);
 * - the tenth-workflow spirit (billing spec "Many local workflows on the
 *   free plan"): approving + scheduling + queueing ten local workflows on a
 *   paired FREE device completes with zero plan prompts recorded — local
 *   runs and the approval path are never gated.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../../lib/storage'
import { DEFAULT_BACKEND_URL } from '../../lib/config'
import { NO_ENTITLEMENTS, loadPlan, loadSettings, enqueueRun, importWorkflow, recordApproval, savePlanCache, saveSchedule, updateSettings } from '../../lib/stores'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  ENTITLEMENT_PROMPT_TEXTS,
  PLAN_LINE_LABELS,
  UPGRADE_LINK_LABEL,
  planLineNeedsUpgradeLink,
  planPrompt,
  toPlanPanelState,
  type PlanPanelState,
} from './plan-logic'

/** The full entitlement set an enforcement-OFF backend answers. */
const FULL = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: true }
const FREE = { emailNotices: false, backup: false, attachments: false, watchEmails: false, hostedAi: false }

/** A paired device whose contact cached exactly these entitlements. */
function pairedState(plan: PlanPanelState['plan'], entitlements: PlanPanelState['entitlements'], backendUrl?: string): PlanPanelState {
  return toPlanPanelState({ paired: true, plan, entitlements, backendUrl })
}

function freeDoc(id: string): WorkflowDocument {
  return {
    id,
    schema: '1.0',
    version: 1,
    name: `Local ${id}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: { textVisible: 'x' }, onFail: 'stop' }],
  }
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
})

describe('planPrompt — the one show/hide decision', () => {
  test('paired + entitlement false: the prompt with the pinned wording and the Billing link', () => {
    const state = pairedState('free', FREE, 'https://backend.example.invalid')
    expect(state.paired).toBe(true)
    const notices = planPrompt(state, 'emailNotices')
    expect(notices?.text).toBe('Email notices need the Solo plan.')
    expect(notices?.url).toBe('https://backend.example.invalid/billing')
    expect(planPrompt(state, 'backup')?.text).toBe('Account backup needs the Solo plan.')
    expect(planPrompt(state, 'attachments')?.text).toContain('The step still runs and the file stays in your Downloads folder.')
    expect(planPrompt(state, 'watchEmails')?.text).toContain('The notice still sends with the count only.')
    expect(ENTITLEMENT_PROMPT_TEXTS.emailNotices).toBe('Email notices need the Solo plan.') // the billing-spec wording, pinned
  })

  test('the connector MCP URL rides the state, derived from the SAME backend origin (add-chat-connector task 4.1)', () => {
    const state = pairedState('free', FREE, 'https://backend.example.invalid')
    expect(state.connectorMcpUrl).toBe('https://backend.example.invalid/mcp')
    // The default resolution matches the device's fetches (config-derived, never a second constant).
    expect(pairedState('free', FREE).connectorMcpUrl).toBe(`${DEFAULT_BACKEND_URL}/mcp`)
    // A trailing slash on the setting resolves to the same origin + path.
    expect(pairedState('free', FREE, 'https://backend.example.invalid/').connectorMcpUrl).toBe('https://backend.example.invalid/mcp')
  })

  test('paired + entitlement present: no prompt (the feature is the user\u2019s)', () => {
    const state = pairedState('solo', FULL, 'https://backend.example.invalid')
    expect(planPrompt(state, 'emailNotices')).toBeNull()
    expect(planPrompt(state, 'backup')).toBeNull()
    expect(planPrompt(state, 'attachments')).toBeNull()
    expect(planPrompt(state, 'watchEmails')).toBeNull()
  })

  test('unpaired (local-only mode): NO prompt for any entitlement — and no read prompts either', () => {
    // null plan state (no storage read yet, or storage unreachable): nothing.
    expect(planPrompt(null, 'emailNotices')).toBeNull()
    expect(planPrompt(null, 'backup')).toBeNull()
    expect(planPrompt(null, 'attachments')).toBeNull()
    expect(planPrompt(null, 'watchEmails')).toBeNull()
    // An unpaired RESOLUTION (paired: false): same inertness even though the
    // entitlements are all false.
    const unpaired = toPlanPanelState({ paired: false, plan: 'free', entitlements: NO_ENTITLEMENTS, backendUrl: 'https://backend.example.invalid' })
    for (const entitlement of ['emailNotices', 'backup', 'attachments', 'watchEmails'] as const) {
      expect(planPrompt(unpaired, entitlement)).toBeNull()
    }
  })

  test('an unusable origin keeps the sentence but drops the link (never a broken one)', () => {
    const state = pairedState('free', FREE, 'not a url')
    const prompt = planPrompt(state, 'backup')
    expect(prompt?.text).toBe('Account backup needs the Solo plan.')
    expect(prompt?.url).toBeNull()
  })

  test('the Billing link follows the settings\u2019 backendUrl override (the same origin the fetches use)', () => {
    expect(toPlanPanelState({ paired: true, plan: 'free', entitlements: FREE }).billingUrl).toBe(`${DEFAULT_BACKEND_URL}/billing`)
    expect(toPlanPanelState({ paired: true, plan: 'free', entitlements: FREE, backendUrl: 'https://api.user.test/v9/' }).billingUrl).toBe('https://api.user.test/billing')
    expect(toPlanPanelState({ paired: true, plan: 'free', entitlements: FREE, backendUrl: 'mailto:someone' }).billingUrl).toBeNull()
  })
})

describe('the plan line', () => {
  test('labels per plan; only free carries the upgrade link', () => {
    expect(PLAN_LINE_LABELS).toEqual({ free: 'Free plan', solo: 'Solo plan', pilot: 'Pilot plan' })
    expect(planLineNeedsUpgradeLink('free')).toBe(true)
    expect(planLineNeedsUpgradeLink('solo')).toBe(false)
    expect(planLineNeedsUpgradeLink('pilot')).toBe(false)
    expect(UPGRADE_LINK_LABEL).toBe('See plans and upgrade')
  })
})

describe('the offline limits hold from the cache (billing spec "Limits hold offline")', () => {
  test('the stores\u2019 resolution feeds the panel state; the backend is never consulted', async () => {
    await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true, backendUrl: 'https://backend.example.invalid' })
    await savePlanCache('dev-1', 'solo', FULL, '2026-11-25T08:00:00.000Z')
    const resolved = await loadPlan()
    const state = toPlanPanelState({ ...resolved, backendUrl: (await loadSettings()).backendUrl })
    // add-hosted-ai-drafting: the panel state also carries the route flag
    // (absent flag → visible) and the pairing-independent plans/subprocessor
    // links for the hosted route's upgrade path.
    expect(state).toEqual({
      paired: true,
      known: true,
      plan: 'solo',
      entitlements: FULL,
      billingUrl: 'https://backend.example.invalid/billing',
      hostedAiAvailable: true,
      plansUrl: 'https://backend.example.invalid/billing',
      subprocessorsUrl: 'https://backend.example.invalid/legal/subprocessors',
      // add-chat-connector (task 4.1): the connector URL, config-derived
      // from the SAME origin as the links above.
      connectorMcpUrl: 'https://backend.example.invalid/mcp',
    })
    expect(planPrompt(state, 'backup')).toBeNull()
  })
})

describe('the tenth local workflow never prompts (billing spec, tenth-workflow spirit)', () => {
  test('approve + schedule + queue ten workflows on a paired FREE device — zero plan prompts recorded', async () => {
    // The harshest cache: paired, free, every entitlement false.
    await updateSettings({ deviceToken: 'tok-1', deviceId: 'dev-1', paired: true })
    await savePlanCache('dev-1', 'free', FREE, '2026-11-25T08:00:00.000Z')

    for (let count = 1; count <= 10; count++) {
      const id = `wf_local_${count}`
      await importWorkflow(freeDoc(id))
      await recordApproval(id, 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
      await saveSchedule(id, { version: 1 })
      await enqueueRun({
        runId: `run_local_${count}`,
        workflowId: id,
        version: 1,
        occurrence: null,
        trigger: 'on-demand',
        resolvedInputs: {},
        enqueuedAt: '2026-11-25T08:00:00.000Z',
      })
    }

    // All ten approved, scheduled and queued locally; the approval path
    // consults NO plan state (it has no seam to) and the only plan-write —
    // the runtime upgrade notice — was never touched, because nothing here
    // contacted a backend.
    expect((await loadSettings()).planUpgradeNotice).toBeUndefined()
    const state = toPlanPanelState(await loadPlan())
    expect(state.paired).toBe(true)
    expect(state.entitlements).toEqual(FREE)
    // The choice points that DO prompt stay quiet about local runs: no
    // entitlement maps to approving/scheduling/running.
    expect(planPrompt(state, 'backup')).not.toBeNull() // the paired backup line may show — but nothing above was blocked
    expect(state.plan).toBe('free')
  })
})
