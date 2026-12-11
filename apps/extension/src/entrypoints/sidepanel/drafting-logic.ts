/**
 * Pure drafting-view logic (add-own-ai-drafting, panel half): which pane the
 * drafting view shows, the standing questions' option↔value maps, the copy
 * strings for statuses/limits/the disclosure, and the small views the
 * component renders (attempt counter, key settings, the kept draft at the
 * limit).
 *
 * No react, no `chrome.*`, no messaging — every mapping is a function of its
 * inputs so vitest can pin it in plain Node (same rule as view-model.ts and
 * approval-logic.ts). Types come from the REAL protocol (src/lib/protocol.ts,
 * the integration contract) plus type-only imports from the drafting core;
 * no import of the component or the api layer.
 */

import type { DraftingProviderId, MarkedInput, SelfTestFailureReport } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import type { DraftingKeyStatus, DraftingSessionStatus } from '../../lib/protocol'

/* ------------------------------------------------------------------ */
/* Attempt limits (task 4.2, design decision 6)                        */
/* ------------------------------------------------------------------ */

export const SESSION_ATTEMPT_LIMIT = 3
export const DAY_ATTEMPT_LIMIT = 10

/** The always-visible counter during a session: "X of 3 attempts left this session · Y of 10 left today". */
export function attemptCounterText(attempts: { session: number; day: number }): string {
  const session = Math.max(0, attempts.session)
  const day = Math.max(0, attempts.day)
  return `${session} of ${SESSION_ATTEMPT_LIMIT} attempts left this session · ${day} of ${DAY_ATTEMPT_LIMIT} left today`
}

/** Route D: every submitted paste is an attempt — the box says so up front. */
export const PASTE_ATTEMPT_NOTE = `Each paste counts as one of your ${SESSION_ATTEMPT_LIMIT} attempts this session.`

/** The limit pane's headline (task 4.2: shown plainly, with both budgets named). */
export const LIMIT_REACHED_COPY = `Drafting stopped — attempt limit reached (${SESSION_ATTEMPT_LIMIT} per session, ${DAY_ATTEMPT_LIMIT} per workflow per day).`

/** The last draft is KEPT at the limit — never a discard (spec: "the last draft MUST be kept and shown"). */
export const DRAFT_KEPT_COPY = 'Your latest draft is saved.'

/* ------------------------------------------------------------------ */
/* Standing questions (task 3.1, panel half)                           */
/* ------------------------------------------------------------------ */

/** One radio option of a standing question: schema value ↔ the label the panel renders. */
export interface StandingOption {
  value: NothingFoundAction
  label: string
}

/** The `several` options are typed to their OWN enum (no `succeed_empty` — schema: SEVERAL_ACTIONS). */
export interface SeveralOption {
  value: SeveralAction
  label: string
}

export const NOTHING_FOUND_OPTIONS: readonly StandingOption[] = [
  { value: 'succeed_empty', label: 'End the run without a file' },
  { value: 'ask', label: 'Stop and ask me' },
  { value: 'stop', label: 'Stop the run' },
]

export const SEVERAL_OPTIONS: readonly SeveralOption[] = [
  { value: 'ask', label: 'Ask me each run' },
  { value: 'stop', label: 'Stop the run' },
]

/** The value's label, or null for an unknown value (round-trip with the option maps). */
export function standingOptionLabel(options: readonly { value: string; label: string }[], value: string): string | null {
  return options.find((option) => option.value === value)?.label ?? null
}

/* ------------------------------------------------------------------ */
/* Model questions (task 3.2)                                          */
/* ------------------------------------------------------------------ */

/** Shown when `questionsTruncated` (the background kept only the first three). */
export const QUESTIONS_TRUNCATED_NOTE = 'The model sent more than three questions — only these three are allowed.'

/** The self-testing beat (task 4.1): shown between turns while the replay runs. */
export const SELF_TESTING_COPY = 'Testing the draft on your recording…'

/**
 * The answer text sent back for the pending questions, positionally joined
 * (the background knows the question order, so no labels are needed).
 */
export function joinModelAnswers(answers: readonly string[]): string {
  return answers.map((answer) => answer.trim()).join('\n\n')
}

/* ------------------------------------------------------------------ */
/* Key settings (route B, design decision 5)                           */
/* ------------------------------------------------------------------ */

/** The plain warning for a model that is not on the tested list (tested=false). */
export const UNTESTED_MODEL_WARNING = 'This model is not on our tested list — drafts may be worse.'

export interface KeySettingsView {
  provider: DraftingProviderId
  model: string
  tested: boolean
  /** The untested-model warning, or null when the model is tested. */
  warning: string | null
}

/** One configured key as the settings section renders it — provider, model, tested; NEVER the key. */
export function toKeySettingsView(provider: DraftingProviderId, key: { model: string; tested: boolean }): KeySettingsView {
  return {
    provider,
    model: key.model,
    tested: key.tested,
    warning: key.tested ? null : UNTESTED_MODEL_WARNING,
  }
}

/** Both configured keys, in provider order, for the settings list. */
export function toKeySettingsViews(keys: Partial<Record<DraftingProviderId, DraftingKeyStatus | null>>): KeySettingsView[] {
  const views: KeySettingsView[] = []
  const anthropic = keys.anthropic
  if (anthropic != null) views.push(toKeySettingsView('anthropic', anthropic))
  const google = keys.google
  if (google != null) views.push(toKeySettingsView('google', google))
  return views
}

/* ------------------------------------------------------------------ */
/* Disclosure (task 5.2)                                               */
/* ------------------------------------------------------------------ */

/**
 * The first-draft disclosure's paragraphs (task 5.2): the provider is the
 * user's choice under their own agreement and billing, not our subprocessor;
 * only the masked recording (placeholders, never the values), the notes and
 * the answers are sent; the exact text is viewable before sending; a route-B
 * key never leaves the device except inside the request to the provider.
 * Fresh array per call — the component must not be able to mutate the copy.
 */
export function disclosureCopy(): string[] {
  return [
    'The AI provider is your choice: you use it under your own agreement and billing with it. It is not our subprocessor.',
    'Only the masked recording — placeholders like {{v1}}, never the values behind them — plus your notes and your answers are sent.',
    'The exact text is viewable before sending, with “Show what is sent”.',
    'If you draft with your own API key, the key never leaves this device except inside the request to the provider.',
  ]
}

/* ------------------------------------------------------------------ */
/* Hosted route A (add-hosted-ai-drafting tasks 3.1/3.2)               */
/* ------------------------------------------------------------------ */

/** The hosted route's picker label. */
export const HOSTED_ROUTE_LABEL = 'Hosted AI — Included with Solo'

/** The hosted route's picker hint — the value AND the honest data path. */
export const HOSTED_ROUTE_HINT =
  'AI included with Solo — no key or chat needed. The masked recording passes through our server to our AI vendor.'

/** The hosted route's hint for a user without the entitlement (design decision 7: never hidden, the value visible). */
export const HOSTED_UPGRADE_HINT = 'Included with Solo — upgrade to use it.'

/** True when the picker may show the hosted entry: hidden ONLY on a KNOWN backend answer of off. */
export function hostedRouteVisible(hostedAiAvailable: boolean): boolean {
  return hostedAiAvailable
}

/**
 * The hosted route's FIRST-USE disclosure paragraphs (privacy-compliance
 * spec: "Before the first hosted draft, the extension MUST say that the
 * masked recording passes through our server to our AI vendor, named as a
 * subprocessor"). Unlike the own-AI disclosure, here the vendor IS our
 * subprocessor and the trip has two legs (device → our server → vendor).
 * Fresh array per call, like `disclosureCopy`.
 */
export function hostedDisclosureCopy(): string[] {
  return [
    'Drafting with hosted AI sends the masked recording — placeholders like {{v1}}, never the values behind them — from this browser to our server, and from there to our AI vendor (OpenRouter), who processes it for us in the European Union as a named subprocessor.',
    'The request is sent with zero-data-retention routing: your conversation is not stored by our vendor after the request, and it is never used for training.',
    'Your conversation is never stored on our server: the request is forwarded, the answer returned, and only usage metadata (token counts, cost) is recorded.',
    'The vendor list with locations and retention terms is published before any data flows: see the subprocessor list (linked below).',
    'This is different from drafting with your own key or copy and paste, where nothing passes through our server.',
  ]
}

/** The subprocessor list's link text under the hosted disclosure. */
export const HOSTED_DISCLOSURE_LINK_LABEL = 'Open the subprocessor list'

/**
 * The `429 ai-cap` notice (task 3.2, teaching-loop spec: the panel "MUST
 * state which cap was reached and when it resets, and MUST offer the other
 * routes"). `resetsAtIso` is the relay's reset instant; formatted for the
 * user's locale. The kept draft is never lost at a cap — the sentence says
 * so, like the device limit pane does.
 */
export function aiCapNoticeCopy(capScope: 'workflow' | 'month', resetsAtIso: string | undefined): string {
  const which =
    capScope === 'month'
      ? 'monthly hosted AI limit for your account'
      : 'daily hosted AI limit for this workflow'
  const reset = resetsAtIso !== undefined && resetsAtIso !== '' ? ` It resets ${formatResetTime(resetsAtIso)}.` : ''
  return (
    `Drafting stopped — the ${which} is reached.${reset} ` +
    'Your latest draft is saved. You can still draft with your own API key or with copy and paste.'
  )
}

/** The reset instant in the panel's plain voice: the local date and time. */
function formatResetTime(resetsAtIso: string): string {
  const at = new Date(resetsAtIso)
  if (Number.isNaN(at.getTime())) return 'later'
  return at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/**
 * The `402 plan-required` notice for the hosted route (task 3.2): names the
 * plan and keeps every local fact intact. The upgrade LINK is plan-logic's
 * `planPrompt(state, 'hostedAi')` — this is the standalone sentence.
 */
export const HOSTED_PLAN_NOTICE =
  'AI drafting through our hosted service needs the Solo plan. Nothing was sent — your pairing and everything on this computer are untouched.'

/* ------------------------------------------------------------------ */
/* Chat-connector route C (add-chat-connector task 4.1)                */
/* ------------------------------------------------------------------ */

/** Route C's picker label. */
export const CONNECTOR_ROUTE_LABEL = 'Draft in my chat'

/**
 * Route C's picker hint — the value AND the honest data path, naming the
 * chat apps route C serves (add-chatgpt-connector task 3.2). ChatGPT is
 * named with its workspace plans (Business, Enterprise, Edu — the admin-
 * gated, web-only surfaces, decision-log 019) and WITHOUT any consumer-
 * account promise: custom MCP on consumer ChatGPT remains undocumented.
 */
export const CONNECTOR_ROUTE_HINT =
  'Claude or ChatGPT (Business, Enterprise, Edu) drafts it in your chat — no key, no copy and paste. The masked recording is uploaded to our server for your connected chat to read.'

/**
 * Route C is PAIRED-ONLY (privacy-compliance spec: the recording passes
 * through our server under the user's account, so there is nothing to share
 * it FROM without a pairing). True only on a KNOWN paired answer — an
 * unpaired device (and an unreadable plan state) never sees the entry.
 */
export function connectorRouteVisible(plan: { paired: boolean } | null | undefined): boolean {
  return plan?.paired === true
}

/** The upload state, shown plainly after the share succeeds. */
export const CONNECTOR_SHARED_COPY = 'Shared with your chat app — deleted as soon as your draft arrives, or after 30 days.'

/** The preview line above route C's "Show what is sent" block. */
export const CONNECTOR_PREVIEW_COPY = 'This exact text will be uploaded — nothing else leaves this device.'

/** The preview pane's primary action. */
export const CONNECTOR_SHARE_BUTTON_LABEL = 'Share with your chat app'

/** The setup card's title, shown after sharing. */
export const CONNECTOR_SETUP_TITLE = 'Connect your chat app'

/** The label above the paste-into-Claude URL. */
export const CONNECTOR_SETUP_URL_LABEL = 'The connector URL to paste:'

/**
 * The setup steps (task 4.1's panel copy — the same text
 * `docs/connector/claude-setup.md` documents; keep the two in step). Fresh
 * array per call, like `disclosureCopy` — the component must not be able to
 * mutate the copy.
 */
export function connectorSetupSteps(): string[] {
  return [
    'In Claude: Settings → Connectors → Add custom connector → paste the URL, then sign in when Claude asks.',
    'Then just ask Claude to draft the workflow; it will appear here for your approval.',
  ]
}

/* ------------------------------------------------------------------ */
/* The pane state machine                                              */
/* ------------------------------------------------------------------ */

/** Which pane the drafting view renders (a function of the background state only). */
export type DraftingPane =
  /** State not loaded yet. */
  | 'loading'
  /** First-draft disclosure (task 5.2) — blocking, before anything else. */
  | 'disclosure'
  /** No session: route choice + standing questions + notes + Start. */
  | 'setup'
  /** Route B: the model is thinking / the draft's self-test replay runs (task 4.1). */
  | 'thinking'
  /** Route B: the model asked questions (at most three). */
  | 'questions'
  /** Route D: copy the text, paste the answer. */
  | 'paste'
  /** Attempt limit reached (task 4.2): report + kept draft. */
  | 'limit'
  /** Self-test passed — the component navigates to the approval screen. */
  | 'complete'

/**
 * The pane for the background's state (the real `DraftingSessionStatus`).
 * Disclosure gates EVERY pane while unseen (task 5.2). An 'active' session
 * splits by WHAT it waits for: the model's questions (route B), the copy/
 * paste round (route D — its pending turn is always the copy text), or a
 * send/reply mid-flight ('thinking'). 'self_testing' (task 4.1) is its own
 * waiting state on the same pane — the view labels it distinctly.
 */
export function draftingPane(disclosureSeen: boolean, session: DraftingSessionStatus | null): DraftingPane {
  if (!disclosureSeen) return 'disclosure'
  if (session === null) return 'setup'
  switch (session.status) {
    case 'complete':
      return 'complete'
    case 'limit_reached':
      return 'limit'
    case 'self_testing':
      return 'thinking'
    case 'active':
      if (session.provider === 'manual') return session.copyText !== null ? 'paste' : 'thinking'
      return session.questions !== null && session.questions.length > 0 ? 'questions' : 'thinking'
  }
}

/* ------------------------------------------------------------------ */
/* The limit view (task 4.2)                                           */
/* ------------------------------------------------------------------ */

export interface DraftingLimitView {
  headline: string
  /** The failure report to show (step + check + message), or null. */
  report: SelfTestFailureReport | null
  /** The kept draft's version, or null when none validated yet. */
  keptDraftVersion: number | null
  /** The kept-draft copy — null (and never a discard offer) without a draft. */
  keptDraftCopy: string | null
}

/** The limit pane's content: plain headline, the report, and the KEPT draft. */
export function toLimitView(session: DraftingSessionStatus): DraftingLimitView {
  return {
    headline: LIMIT_REACHED_COPY,
    report: session.lastReport,
    keptDraftVersion: session.lastVersion,
    keptDraftCopy: session.lastVersion === null ? null : DRAFT_KEPT_COPY,
  }
}

/* ------------------------------------------------------------------ */
/* Marked inputs (drafting-start's `markedInputs`)                     */
/* ------------------------------------------------------------------ */

/**
 * The recording's declared inputs as the start message's array: placeholder
 * name + declared type (`v1` → `month`). Pure over the recording's
 * `inputs` record — the recording document need not be imported here.
 */
export function markedInputsFromRecording(inputs: Record<string, { type: string }>): MarkedInput[] {
  return Object.entries(inputs).map(([name, input]) => ({ name, type: input.type }))
}
