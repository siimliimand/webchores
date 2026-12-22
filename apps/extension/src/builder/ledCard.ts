/**
 * The question on the card for the step that waits (add-ai-led-building design
 * decision 2). Names taken from the page may hold placeholders; the card shows
 * the real text, which never leaves the device.
 */

import { toCondition } from './condition'
import { MAX_RESULT_PAGES } from './repeat'
import { ledQuestion, type LedQuestionInput } from './ledSentence'
import type { BuilderPendingProposal, BuilderRanStep } from './store'

function unmasked(text: string, values: Readonly<Record<string, { value: string } | undefined>>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => values[name]?.value ?? whole)
}

const bare = (value: string | undefined): string => (value ?? 'value').replace(/^\{\{|\}\}$/g, '')

export function ledQuestionOf(proposal: BuilderPendingProposal, ran: BuilderRanStep | null, values: Readonly<Record<string, { value: string } | undefined>>): string {
  const name = unmasked(proposal.entry?.name ?? '', values)
  const each = proposal.each === undefined ? {} : { each: proposal.each.count }
  const read = ran?.extracted.map((item) => item.value).join(' ') ?? ''
  const { action } = proposal
  const stored = proposal.condition
  const further = proposal.further
  const input = ((): LedQuestionInput => {
    if (proposal.pages !== undefined) return { kind: 'nextPages', items: proposal.pages.itemsOnNextPage, most: MAX_RESULT_PAGES }
    if (stored !== undefined || further !== undefined) {
      const condition = stored === undefined ? undefined : toCondition(`s${proposal.step}`, stored)
      const comparisons = further !== undefined ? [further.comparison] : (condition?.comparisons ?? [])
      return { kind: 'condition', value: bare(action.value), comparisons, holds: ran?.conditionMatched === true }
    }
    switch (action.kind) {
      case 'click':
      case 'navigate':
        return { kind: action.kind, name, ...(proposal.entry?.role !== undefined ? { role: proposal.entry.role } : {}), ...each }
      case 'download':
      case 'save_page':
        return { kind: action.kind, name, ...each }
      case 'extract':
        return { kind: 'extract', value: bare(action.value), read, ...each }
      case 'type':
      case 'select':
        return { kind: action.kind, name, input: bare(action.value), ...each }
      case 'check':
        return { kind: 'check', name, ...each }
      default:
        return { kind: 'wait_for', name }
    }
  })()
  return ledQuestion(input)
}
