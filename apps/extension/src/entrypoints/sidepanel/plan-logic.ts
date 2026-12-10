/**
 * The side panel's pure plan logic (add-billing tasks 4.1/4.2): the plan
 * line's wording, the per-entitlement upgrade prompts, and the billing link
 * — every string and every show/hide decision in ONE pure module, pinned by
 * plan-logic.test.ts, so the components (AccountSection, ApprovalScreen,
 * WorkflowList) stay dumb renderers of `PlanPrompt | null`.
 *
 * THE INVARIANT (billing spec + design decision 4): a prompt exists only
 * for a PAIRED device whose cached entitlements say the feature is missing,
 * and only at the moment the paid feature is chosen. An unpaired device is
 * local-only mode: no plan line, no prompts, no links — `planPrompt`
 * answers null and `planLineLabel` is only ever rendered by the paired
 * branch. Local runs are never gated: nothing here blocks any button.
 */

import { resolveWebBillingUrl } from '../../lib/config'
import type { PlanEntitlementName, PlanEntitlements, PlanName } from '../../lib/backend'

/** What App passes down after each poll (`api.readPlan()`). */
export interface PlanPanelState {
  /** False for an unpaired (local-only) device — every prompt goes inert. */
  paired: boolean
  /** The cached plan ('free' until the first contact says otherwise). */
  plan: PlanName
  /** The cached entitlements — the OFFLINE limits (billing spec). */
  entitlements: PlanEntitlements
  /** The web app's Billing page (`<web origin>/billing`), or null when the origin is unusable. */
  billingUrl: string | null
}

/** The plan line's plain label (paired devices only). */
export const PLAN_LINE_LABELS: Record<PlanName, string> = {
  free: 'Free plan',
  solo: 'Solo plan',
  pilot: 'Pilot plan',
}

/** The upgrade link's plain label. */
export const UPGRADE_LINK_LABEL = 'See plans and upgrade'

/**
 * The prompt text per entitlement, in the panel's plain voice (billing
 * spec: "the side panel says notices need the Solo plan and links to the
 * upgrade page"). `hostedAi` has no device choice point yet (the drafting
 * views are a separate change); the text exists so the mapping is total.
 */
export const ENTITLEMENT_PROMPT_TEXTS: Record<PlanEntitlementName, string> = {
  emailNotices: 'Email notices need the Solo plan.',
  backup: 'Account backup needs the Solo plan.',
  attachments: 'Emailing the file needs the Solo plan. The step still runs and the file stays in your Downloads folder.',
  watchEmails: 'Including the changed items in the notice email needs the Solo plan. The notice still sends with the count only.',
  hostedAi: 'AI drafting through our hosted service needs the Solo plan.',
}

/** One upgrade prompt: the plain sentence + the Billing page link (null → the sentence renders without a link). */
export interface PlanPrompt {
  text: string
  url: string | null
}

/**
 * THE one show/hide decision: prompt only when the device is PAIRED and the
 * cached entitlements say the feature is missing. Unpaired → null (local-
 * only mode never prompts); an entitlement present → null (the feature is
 * the user's); `billingUrl` may still be null (an unusable origin renders
 * the honest sentence without a link — never a broken one).
 */
export function planPrompt(state: PlanPanelState | null, entitlement: PlanEntitlementName): PlanPrompt | null {
  if (state === null || !state.paired) return null
  if (!state.entitlements[entitlement]) {
    return { text: ENTITLEMENT_PROMPT_TEXTS[entitlement], url: state.billingUrl }
  }
  return null
}

/** True when the paired plan line should show the upgrade link (only 'free' — solo/pilot show plain). */
export function planLineNeedsUpgradeLink(plan: PlanName): boolean {
  return plan === 'free'
}

/** Build the panel state from storage reads (App's poll calls this via api.readPlan). */
export function toPlanPanelState(input: { paired: boolean; plan: PlanName; entitlements: PlanEntitlements; backendUrl?: string }): PlanPanelState {
  return {
    paired: input.paired,
    plan: input.plan,
    entitlements: input.entitlements,
    billingUrl: input.paired ? resolveWebBillingUrl(input.backendUrl) : null,
  }
}
