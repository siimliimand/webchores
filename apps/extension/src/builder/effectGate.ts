/**
 * The effect gate (add-guided-builder task 3.2, design decision 2): EVERY
 * proposed action is classified BEFORE it runs, purely from the action and
 * the outline entry it targets — no model call, no DOM. Three verdicts:
 *
 * - 'auto'            → runs without asking: navigate, wait_for, extract,
 *                       save_page and download, and a click/select whose
 *                       outline entry marks NAVIGATION (link, tab, menu
 *                       item, disclosure — the entry's role/state).
 * - 'needs-approval'  → every other click/select and every form control
 *                       (type, check): the panel approves first.
 * - 'blocked-money'   → money wording (recorder/moneyWording.ts) on the
 *                       entry's name/nearby blocks the step OUTRIGHT, as in
 *                       the recorder — the notice is the recorder review
 *                       screen's MONEY_LOCK_NOTICE wording so the two
 *                       surfaces say the same thing.
 *
 * The classifier is PURE: `(action, entry) => verdict`. The data-sent hold
 * is a SECOND gate applied after an action ran (decision 2): the runner
 * asks the frame whether the page sent data within the observation window
 * (`builder-data-sent-since`) and holds the session for the effect question
 * — that decision lives in session.ts, not here; only the question's
 * contract (`EFFECT_QUESTION`) is shared with the recorder's review screen.
 */

import type { OutlineEntry } from '../content/outline'
import { matchesMoneyWording } from '../recorder/moneyWording'
import { MONEY_LOCK_NOTICE } from '../recorder/review'

/** The verdict for one proposed action (decision 2). */
export type EffectVerdict = 'auto' | 'needs-approval' | 'blocked-money'

/** The step kinds that never ask (decision 2's first bullet). */
const ALWAYS_AUTO_KINDS: ReadonlySet<string> = new Set(['navigate', 'wait_for', 'extract', 'save_page', 'download'])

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
 * Money wording is checked FIRST: a money-named target is blocked whatever
 * its role, exactly like the recorder's capture-time lock.
 */
export function classifyEffect(action: { kind: string }, entry: OutlineEntry | null): EffectVerdict {
  if (entry !== null && matchesMoneyWording(moneyTextsOf(entry))) return 'blocked-money'
  if (ALWAYS_AUTO_KINDS.has(action.kind)) return 'auto'
  if (action.kind === 'click' || action.kind === 'select') {
    if (entry !== null && marksNavigation(entry)) return 'auto'
    return 'needs-approval'
  }
  // type / check / everything else in the step vocabulary that touches a
  // form control: approval first (decision 2's third bullet).
  return 'needs-approval'
}

/** The texts the money-wording matcher sees: the entry's name + nearby. */
function moneyTextsOf(entry: OutlineEntry): string[] {
  const texts: string[] = []
  if (entry.name !== '') texts.push(entry.name)
  if (entry.nearby !== '') texts.push(entry.nearby)
  return texts
}

/** True when the entry's role/state marks the target as navigation. */
export function marksNavigation(entry: OutlineEntry): boolean {
  if (NAVIGATION_ROLES.has(entry.role)) return true
  const state = entry.state ?? ''
  return DISCLOSURE_STATES.some((word) => state.split(/[\s,]+/).includes(word))
}

/** The money block notice, with the entry's name where the recorder names the capture. */
export function moneyBlockNotice(entry: OutlineEntry | null): string {
  const named = entry !== null && entry.name !== '' ? ` (“${entry.name}”)` : ''
  return `${MONEY_LOCK_NOTICE}${named} The step was refused and nothing ran.`
}
