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

import { resolveConnectorMcpUrl, resolveWebBillingUrl, resolveWebSubprocessorsUrl } from '../../lib/config'
import type { PlanEntitlementName, PlanEntitlements, PlanName } from '../../lib/backend'

/** What App passes down after each poll (`api.readPlan()`). */
export interface PlanPanelState {
  /** False for an unpaired (local-only) device — every prompt goes inert. */
  paired: boolean
  /**
   * True when a cache from THIS pairing exists (a contact answered). The
   * hosted route's upgrade gate reads it: an UNKNOWN plan never blocks the
   * choice (the backend's 402 is the honest teacher — resolvePlan's own
   * rule); only a KNOWN free answer blocks at the choice moment.
   */
  known: boolean
  /** The cached plan ('free' until the first contact says otherwise). */
  plan: PlanName
  /** The cached entitlements — the OFFLINE limits (billing spec). */
  entitlements: PlanEntitlements
  /** The web app's Billing page (`<web origin>/billing`), or null when the origin is unusable. */
  billingUrl: string | null
  /**
   * add-hosted-ai-drafting (task 3.1): whether the backend reported the
   * hosted drafting route as switched on. False (a KNOWN off answer) hides
   * the route picker entry; true/unknown keeps it visible ("Included with
   * Solo" — design decision 7), with the relay's 503 as the backstop.
   */
  hostedAiAvailable: boolean
  /**
   * add-hosted-ai-drafting (task 3.2): the plans/billing URL for the hosted
   * upgrade link, resolved WITHOUT the pairing gate — design decision 7
   * shows route A's value to unpaired users too, so the link exists even
   * when `planPrompt` stays inert (its own invariant: unpaired → null).
   */
  plansUrl: string | null
  /** The published subprocessor list (`<web origin>/legal/subprocessors`), or null when unusable. */
  subprocessorsUrl: string | null
  /**
   * add-chat-connector (task 4.1): the MCP endpoint the "Draft in my chat"
   * route's setup steps tell the user to paste into their chat app
   * (`<backend origin>/mcp`, config-derived), or null when the origin is
   * unusable — the steps then render without a copyable URL, never a broken
   * one.
   */
  connectorMcpUrl: string | null
  /**
   * add-guided-builder (task 4.4): the account's hosted-trial state from
   * the heartbeat's plan cache, when the heartbeat chain carries it.
   * OPTIONAL: absent (an older cache, or before the heartbeat lands the
   * field) degrades the builder's trial line to the honest unknown wording
   * — never a wrong plan. The device never invents a state.
   */
  trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd?: number }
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
export function toPlanPanelState(input: {
  paired: boolean
  known?: boolean
  plan: PlanName
  entitlements: PlanEntitlements
  hostedAiAvailable?: boolean
  backendUrl?: string
  trial?: { state: 'unused' | 'in-progress' | 'used'; costUsd?: number }
}): PlanPanelState {
  return {
    paired: input.paired,
    known: input.known === true,
    plan: input.plan,
    entitlements: input.entitlements,
    billingUrl: input.paired ? resolveWebBillingUrl(input.backendUrl) : null,
    // Route-A visibility (add-hosted-ai-drafting): hidden only on a KNOWN
    // off answer; unknown keeps the entry visible (the spec offers the
    // route to every user).
    hostedAiAvailable: input.hostedAiAvailable !== false,
    // The hosted upgrade link exists unpaired too (design decision 7).
    plansUrl: resolveWebBillingUrl(input.backendUrl),
    subprocessorsUrl: resolveWebSubprocessorsUrl(input.backendUrl),
    // The connector URL (add-chat-connector task 4.1): config-derived, so
    // the panel's setup steps and the device's fetches share one origin.
    connectorMcpUrl: resolveConnectorMcpUrl(input.backendUrl),
    // The hosted trial (add-guided-builder task 4.4): passes through when
    // the cache carries it; absent stays absent (the honest degradation).
    ...(input.trial !== undefined ? { trial: input.trial } : {}),
  }
}
