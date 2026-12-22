/**
 * The confirmed steps as the panel lists them (add-pointing-led-steps design
 * decision 9): numbered, verb first, with the steps done for each item
 * together in one block. Going back to the list and the result pages are no
 * steps of their own there, but parts of the block. Pure: the log in, plain
 * data out, masked names only and never a locator.
 */

import type { CaptureComparison, RecordingStep } from '@bwa/workflow-schema'
import type { BuilderPathBlock, BuilderStepBlock, BuilderStepView } from '../lib/protocol'
import { editableOf, isChangeable } from './change'
import { comparisonSentence, conditionSentence, toCondition } from './condition'
import { canBeTried, repeatsOf } from './repeat'

/** The site of an address, for the muted line. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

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

  if (step.capture.conditionOf !== undefined) {
    return { ...base, kind: 'comparison', title: `Read a further value for the condition`, ...(name !== '' ? { detail: name } : {}) }
  }
  const condition = step.capture.condition
  if (condition !== undefined) {
    return {
      ...base,
      kind: 'condition',
      title: `${toCondition(step.id, condition).otherwise === 'path' ? 'If' : 'Only if'} ${conditionSentence(toCondition(step.id, condition), () => 'it')}`,
      ...(name !== '' ? { detail: name } : {}),
    }
  }
  if (opensItem) {
    const title = step.type === 'download' ? 'Download the file of the item' : 'Open the item'
    return { ...base, kind: step.type === 'download' ? 'download' : 'open', title, ...(name !== '' ? { detail: name } : {}) }
  }
  switch (step.type) {
    case 'tab':
      return step.url !== undefined ? { ...base, kind: 'tab', title: `Open the tab “${step.name}”`, detail: hostOf(step.url) } : { ...base, kind: 'tab', title: `Go to the tab “${step.name}”` }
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

/**
 * The sentence of one comparison, named by the log step that holds its value. Several comparisons may share one read
 * (one field, several texts), so the comparison itself is passed, never looked up by its read.
 */
function sentenceOf(log: ReadonlyArray<RecordingStep>, conditionStep: RecordingStep, comparison: CaptureComparison): string | null {
  if (conditionStep.capture.condition === undefined) return null
  const read = log.find((entry) => entry.id === comparison.read)
  const caption = read !== undefined && 'target' in read ? read.target?.locators.find((locator) => locator.startsWith('beside='))?.slice('beside='.length) : undefined
  const several = toCondition(conditionStep.id, conditionStep.capture.condition).comparisons.length > 1
  return `${caption ?? (several ? 'the value' : 'it')} ${comparisonSentence(comparison)}`
}

/**
 * The condition's title with all its comparisons, and a further read's title with its own comparison.
 */
function titled(log: ReadonlyArray<RecordingStep>, step: RecordingStep, plain: BuilderStepView): BuilderStepView {
  const edit = editableOf(log, step)
  const comparison = edit?.comparison
  const view: BuilderStepView = {
    ...plain,
    ...(isChangeable(step) ? { canChange: true as const } : {}),
    ...(edit === null
      ? {}
      : {
          edit:
            comparison === undefined
              ? { ...(edit.name !== undefined ? { name: edit.name } : {}), ...(edit.file !== undefined ? { file: edit.file } : {}) }
              : {
                  comparison: {
                    is: comparison.is,
                    value: comparison.value,
                    ...(comparison.as === 'number' ? { as: 'number' as const } : {}),
                    ...(comparison.decimal !== undefined ? { decimal: comparison.decimal } : {}),
                  },
                },
        }),
  }
  if (step.capture.condition !== undefined) {
    const condition = toCondition(step.id, step.capture.condition)
    const parts = condition.comparisons.map((comparison) => sentenceOf(log, step, comparison) ?? '')
    const text = parts.join(condition.join === 'all' ? ' and ' : ' or ')
    const detail = condition.comparisons.length > 1 ? parts.map((part, at) => (at === 0 ? part : `${condition.join === 'all' ? 'and' : 'or'} ${part}`)).join(' · ') : view.detail
    return { ...view, title: `${condition.otherwise === 'path' ? 'If' : 'Only if'} ${text}`, ...(detail !== undefined ? { detail } : {}) }
  }
  if (step.capture.conditionOf !== undefined) {
    const owner = log.find((entry) => entry.id === step.capture.conditionOf)
    const own = owner?.capture.condition === undefined ? undefined : toCondition(owner.id, owner.capture.condition).comparisons.find((entry) => entry.read === step.id)
    const sentence = owner === undefined || own === undefined ? null : sentenceOf(log, owner, own)
    if (sentence !== null) return { ...view, title: sentence }
  }
  return view
}

/**
 * `tried`: the first step ids of the repeats that were tried on other items.
 * `openPath`: the path the next step is made in; its block is shown even while it has no step.
 */
export function stepListOf(
  log: ReadonlyArray<RecordingStep>,
  tried: readonly string[] = [],
  openPath: { condition: string; side: 'then' | 'else' } | null = null,
): Array<BuilderStepView | BuilderStepBlock | BuilderPathBlock> {
  const repeats = repeatsOf(log)
  const list: Array<BuilderStepView | BuilderStepBlock | BuilderPathBlock> = []
  const blocks = new Map<string, BuilderStepBlock>()
  const paths = new Map<string, BuilderPathBlock>()
  let last: BuilderStepBlock | null = null
  let number = 0
  const pathBlockFor = (condition: string, side: 'then' | 'else'): BuilderPathBlock => {
    const key = `${condition}:${side}`
    let block = paths.get(key)
    if (block === undefined) {
      block = { conditionId: condition, side, name: side === 'then' ? 'If yes' : 'Otherwise', open: openPath?.condition === condition && openPath.side === side, steps: [] }
      paths.set(key, block)
      list.push(block)
    }
    return block
  }
  for (const step of log) {
    if (step.capture.pages !== undefined) {
      if (last !== null) {
        last.pages = true
        last.pagesStepId = step.id
      }
      continue
    }
    const repeat = repeats.find((candidate) => candidate.steps.some((other) => other.id === step.id))
    const path = step.capture.path
    if (repeat === undefined) {
      const view = titled(log, step, viewOf(step, ++number, false))
      if (path !== undefined) pathBlockFor(path.condition, path.side).steps.push(view)
      else list.push(view)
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
    // The deepest repeat the step is in: the one a "back to the list" ends, and the level the step is shown at.
    const deepest = repeats.filter((candidate) => candidate.steps.some((other) => other.id === step.id)).sort((a, b) => b.depth - a.depth)[0] ?? repeat
    if (step.capture.endsEach === true && deepest.depth === 0) block.endStepId = step.id
    else {
      const view = titled(log, step, viewOf(step, ++number, step.id === deepest.firstId && !deepest.inItem))
      const leveled = deepest.depth > 0 ? { ...view, level: deepest.depth + 1 } : view
      block.steps.push(path === undefined ? leveled : { ...leveled, title: `${path.side === 'then' ? 'If yes' : 'Otherwise'}: ${leveled.title}` })
    }
  }
  // The open path is shown before it has a step, so the user sees where the next one goes.
  if (openPath !== null) pathBlockFor(openPath.condition, openPath.side)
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
    if ('conditionId' in entry) {
      for (const step of entry.steps) if (ids.has(step.id)) out.push(step.title)
      continue
    }
    for (const step of entry.steps) if (ids.has(step.id)) out.push(step.title)
    if (entry.endStepId !== undefined && ids.has(entry.endStepId) && entry.opensItems) out.push('Back to the list')
    if (entry.pagesStepId !== undefined && ids.has(entry.pagesStepId)) out.push('All result pages')
  }
  return out
}
