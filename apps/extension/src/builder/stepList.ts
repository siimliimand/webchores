/**
 * The confirmed steps as the panel lists them (add-pointing-led-steps design
 * decision 9): numbered, verb first, with the steps done for each item
 * together in one block. Going back to the list and the result pages are no
 * steps of their own there, but parts of the block. Pure: the log in, plain
 * data out, masked names only and never a locator.
 */

import type { RecordingStep } from '@bwa/workflow-schema'
import type { BuilderStepBlock, BuilderStepView } from '../lib/protocol'
import { canBeTried, repeatsOf } from './repeat'

/** The longest name a title holds; a longer one goes to the muted line below it. */
const NAME_IN_TITLE = 40

function viewOf(step: RecordingStep, number: number, opensItem: boolean): BuilderStepView {
  const name = (step.capture.a11y?.name ?? '').replace(/\s+/g, ' ').trim()
  const base = { id: step.id, number }
  /** "Open “Billing”", or "Open a link" with the long name below. */
  const named = (kind: BuilderStepView['kind'], verb: string, without: string): BuilderStepView =>
    name === ''
      ? { ...base, kind, title: without }
      : name.length <= NAME_IN_TITLE
        ? { ...base, kind, title: `${verb} “${name}”` }
        : { ...base, kind, title: without, detail: name }

  const condition = step.capture.condition
  if (condition !== undefined) {
    return {
      ...base,
      kind: 'condition',
      title: `Only if it ${condition.is === 'contains' ? 'contains' : 'does not contain'} “${condition.text}”`,
      ...(name !== '' ? { detail: name } : {}),
    }
  }
  if (opensItem) {
    const title = step.type === 'download' ? 'Download the file of the item' : 'Open the item'
    return { ...base, kind: step.type === 'download' ? 'download' : 'open', title, ...(name !== '' ? { detail: name } : {}) }
  }
  switch (step.type) {
    case 'navigate':
      return named('open', 'Open', 'Open a page')
    case 'click':
      return step.capture.a11y?.role === 'link' ? named('open', 'Open', 'Open a link') : named('click', 'Click', 'Click an element')
    case 'download':
      return named('download', 'Download', 'Download a file')
    case 'extract': {
      const as = step.set ?? 'value'
      return name !== '' && name.length <= NAME_IN_TITLE && name.toLowerCase() !== as.toLowerCase()
        ? { ...base, kind: 'read', title: `Read “${name}” as ${as}`, value: as }
        : { ...base, kind: 'read', title: `Read ${as}`, value: as, ...(name.length > NAME_IN_TITLE ? { detail: name } : {}) }
    }
    case 'collect': {
      const columns = Object.keys(step.values ?? {})
      return { ...base, kind: 'row', title: `Save a row to ${step.saveAs ?? 'a file'}`, ...(columns.length > 0 ? { detail: columns.join(', ') } : {}) }
    }
    case 'type':
      return named('type', 'Type into', 'Type into a field')
    case 'select':
      return named('choose', 'Choose in', 'Choose in a list')
    case 'check':
      return named('tick', 'Tick', 'Tick a box')
    case 'save_page':
      return { ...base, kind: 'save', title: 'Save the page' }
    default:
      return named('wait', 'Wait for', 'Wait for the page')
  }
}

/** `tried`: the first step ids of the repeats that were tried on other items. */
export function stepListOf(log: ReadonlyArray<RecordingStep>, tried: readonly string[] = []): Array<BuilderStepView | BuilderStepBlock> {
  const repeats = repeatsOf(log)
  const list: Array<BuilderStepView | BuilderStepBlock> = []
  const blocks = new Map<string, BuilderStepBlock>()
  let last: BuilderStepBlock | null = null
  let number = 0
  for (const step of log) {
    if (step.capture.pages !== undefined) {
      if (last !== null) {
        last.pages = true
        last.pagesStepId = step.id
      }
      continue
    }
    const repeat = repeats.find((candidate) => candidate.steps.some((other) => other.id === step.id))
    if (repeat === undefined) {
      list.push(viewOf(step, ++number, false))
      continue
    }
    let block = blocks.get(repeat.firstId)
    if (block === undefined) {
      block = {
        repeatId: repeat.firstId,
        count: repeat.each.count,
        pages: false,
        open: !repeat.closed,
        tried: tried.includes(repeat.firstId),
        triable: canBeTried(repeat),
        opensItems: !repeat.inItem && step.type !== 'download',
        steps: [],
      }
      blocks.set(repeat.firstId, block)
      list.push(block)
      last = block
    }
    if (step.capture.endsEach === true) block.endStepId = step.id
    else block.steps.push(viewOf(step, ++number, step.id === repeat.firstId && !repeat.inItem))
  }
  return list
}

/** The steps from this one on, in the list's own words (named before they are taken out). */
export function titlesFrom(log: ReadonlyArray<RecordingStep>, index: number): string[] {
  const ids = new Set(log.slice(index).map((step) => step.id))
  const out: string[] = []
  for (const entry of stepListOf(log)) {
    if (!('steps' in entry)) {
      if (ids.has(entry.id)) out.push(entry.title)
      continue
    }
    for (const step of entry.steps) if (ids.has(step.id)) out.push(step.title)
    if (entry.endStepId !== undefined && ids.has(entry.endStepId) && entry.opensItems) out.push('Back to the list')
    if (entry.pagesStepId !== undefined && ids.has(entry.pagesStepId)) out.push('All result pages')
  }
  return out
}
