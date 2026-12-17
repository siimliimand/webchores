/**
 * The effect gate (add-guided-builder task 3.2, design decision 2): EVERY
 * proposed action is classified BEFORE it runs, purely from the action and
 * the outline entry it targets — no model call, no DOM. Three verdicts:
 *
 * - 'auto'            → runs without asking: navigate, wait_for, extract and
 *                       save_page, a download by a link to a web address, and
 *                       a click/select whose outline entry marks NAVIGATION
 *                       (link, tab, menu item, disclosure — the entry's
 *                       role/state). A link that leads to no address runs the
 *                       page's code, so it is asked about like a button, and
 *                       so is a button called a download: an unlisted payment
 *                       button must not run on the AI's word alone
 *                       (add-ai-judged-steps, review of the money check).
 * - 'needs-approval'  → every other click/select and every form control
 *                       (type, check): the panel approves first.
 * - 'blocked-money'   → the step would CLICK a button whose own name is a
 *                       clear payment phrase (lib/paymentNames.ts): refused
 *                       OUTRIGHT, whatever the AI judged. Reading, waiting,
 *                       links to a web address and text near the element are
 *                       never blocked (add-ai-judged-steps decision 2).
 *
 * The classifier is PURE: `(action, entry) => verdict`. The data-sent hold
 * is a SECOND gate applied after an action ran (decision 2): the runner
 * asks the frame whether the page sent data within the observation window
 * (`builder-data-sent-since`) and holds the session for the effect question
 * — that decision lives in session.ts, not here; only the question's
 * contract (`EFFECT_QUESTION`) is shared with the recorder's review screen.
 */

import type { OutlineEntry } from '../content/outline'
import { isClearPaymentName } from '../lib/paymentNames'

/** The verdict for one proposed action (decision 2). */
export type EffectVerdict = 'auto' | 'needs-approval' | 'blocked-money'

/** The step kinds that never ask (decision 2's first bullet). */
const ALWAYS_AUTO_KINDS: ReadonlySet<string> = new Set(['navigate', 'wait_for', 'extract', 'save_page'])

/** The step kinds that press what they are aimed at. */
const CLICKING_KINDS: ReadonlySet<string> = new Set(['click', 'download'])

/**
 * Outline roles that mark a navigation target: activating the element moves
 * the user somewhere or reveals content the site itself offered — the
 * recorder's navigation wording (decision 2: "click and select targets the
 * outline marks as navigation (links, tabs, disclosure buttons)").
 */
const NAVIGATION_ROLES: ReadonlySet<string> = new Set(['link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem'])

/** The outline state words that mark a disclosure (aria-expanded/collapsed). */
const DISCLOSURE_STATES = ['expanded', 'collapsed'] as const

/**
 * Classifies one proposed action against its outline entry (null for a
 * target whose entry is unavailable — the conservative verdict applies).
 * The fixed list of payment buttons is checked FIRST, for every step that
 * clicks — calling a payment button a "download" does not get around it.
 * `webLink`: the target is a link that leads to a web address.
 */
export function classifyEffect(action: { kind: string }, entry: OutlineEntry | null, webLink = false): EffectVerdict {
  if (entry !== null && CLICKING_KINDS.has(action.kind) && !webLink && isClearPaymentName(entry.name)) return 'blocked-money'
  if (ALWAYS_AUTO_KINDS.has(action.kind)) return 'auto'
  if (action.kind === 'download') return webLink ? 'auto' : 'needs-approval'
  if (action.kind === 'click' && entry?.role === 'link') return webLink ? 'auto' : 'needs-approval'
  if (action.kind === 'click' || action.kind === 'select') {
    if (entry !== null && marksNavigation(entry)) return 'auto'
    return 'needs-approval'
  }
  // type / check / everything else in the step vocabulary that touches a
  // form control: approval first (decision 2's third bullet).
  return 'needs-approval'
}

/** True when the entry's role/state marks the target as navigation. */
export function marksNavigation(entry: OutlineEntry): boolean {
  if (NAVIGATION_ROLES.has(entry.role)) return true
  const state = entry.state ?? ''
  return DISCLOSURE_STATES.some((word) => state.split(/[\s,]+/).includes(word))
}

/** What the user is told when a step would press a clear payment button. */
export function moneyBlockNotice(name: string): string {
  return `WebChores does not press payment buttons, and “${name}” is one. The step was refused and nothing ran.`
}
