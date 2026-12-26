/**
 * The question on the card for the step that waits (add-ai-led-building design
 * decision 2). Names taken from the page may hold placeholders; the card shows
 * the real text, which never leaves the device.
 */

import { toCondition } from './condition'
import { MAX_RESULT_PAGES } from './repeat'
import { ledDid, ledDoingText, ledQuestion, type LedQuestionInput } from './ledSentence'
import type { BuilderPendingProposal, BuilderRanStep } from './store'

function unmasked(text: string, values: Readonly<Record<string, { value: string } | undefined>>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => values[name]?.value ?? whole)
}

const bare = (value: string | undefined): string => (value ?? 'value').replace(/^\{\{|\}\}$/g, '')

type Values = Readonly<Record<string, { value: string } | undefined>>

export function ledQuestionOf(proposal: BuilderPendingProposal, ran: BuilderRanStep | null, values: Values): string {
  if (proposal.payment !== undefined) {
    const again = proposal.paidBefore === undefined ? '' : ` I already pressed “${unmasked(proposal.paidBefore, values)}” once, or tried to, so check that nothing is paid twice.`
    return `I want to press “${unmasked(proposal.payment, values)}”. This may spend money.${again} Should I?`
  }
  return ledQuestion(inputOf(proposal, ran, values))
}

/** The line for the list of what the AI did. */
export function ledDoneOf(proposal: BuilderPendingProposal, ran: BuilderRanStep | null, values: Values): string {
  if (proposal.payment !== undefined) return `I pressed “${unmasked(proposal.payment, values)}”, as you allowed.`
  return ledDid(inputOf(proposal, ran, values))
}

export function ledDoingOf(proposal: BuilderPendingProposal, values: Values): string {
  if (proposal.payment !== undefined) return `pressing “${unmasked(proposal.payment, values)}”`
  return ledDoingText(inputOf(proposal, null, values))
}

function inputOf(proposal: BuilderPendingProposal, ran: BuilderRanStep | null, values: Values): LedQuestionInput {
  const name = unmasked(proposal.entry?.name ?? '', values)
  const each = proposal.each === undefined ? {} : { each: proposal.each.count }
  const read = ran?.extracted.map((item) => item.value).join(' ') ?? ''
  const { action } = proposal
  const stored = proposal.condition
  const further = proposal.further
  return ((): LedQuestionInput => {
    if (proposal.pages !== undefined) return { kind: 'nextPages', items: proposal.pages.itemsOnNextPage, most: MAX_RESULT_PAGES }
    if (stored !== undefined || further !== undefined) {
      const condition = stored === undefined ? undefined : toCondition(`s${proposal.step}`, stored)
      const comparisons = further !== undefined ? [further.comparison] : (condition?.comparisons ?? [])
      // A condition's read has a name of the extension's own (`cond_1`): the field is called by its caption.
      const own = bare(action.value)
      const value = !/^cond_\d+$/.test(own) ? own : proposal.entry?.role === 'caption' && name !== '' ? name : 'value'
      return { kind: 'condition', value, comparisons, ...(condition === undefined ? {} : { join: condition.join }), holds: ran?.conditionMatched === true }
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
        return { kind: action.kind, name, input: bare(action.value), ...(action.text !== undefined ? { text: action.text } : {}), ...each }
      case 'check':
        return { kind: 'check', name, ...each }
      default:
        return { kind: 'wait_for', name }
    }
  })()
}
