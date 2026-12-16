/**
 * "For each item" in the guided builder: the session does the work for ONE
 * item (open it, read or download, go back) and the finished workflow
 * repeats those steps for every item of the list.
 *
 * The session log is the only record of it: the step that opened the item
 * carries `capture.each`, the step that went back to the list carries
 * `capture.endsEach`. This module answers the session's questions about that
 * log and writes the loop into the document.
 */

import type { RecordingStep, WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { withNextTargetExpects } from './log'

/** The most result pages one run opens. */
export const MAX_RESULT_PAGES = 100

/** The most items one run does; the workflow says so, and a longer list is cut with a warning. */
export const MAX_REPEATED_ITEMS = 100

const LOOP_PREFIX = 'repeat_'
const BACK_PREFIX = 'back_'
const ROWS_PREFIX = 'rows_'

interface RepeatSpan {
  first: RecordingStep
  each: { locator: string; count: number }
  /** Ids of the repeated steps, the one that opens the item first. */
  ids: string[]
  /** True when the log itself goes back to the list. */
  closed: boolean
  /** The steps read inside the current item of the list the page already shows; nothing is opened. */
  inItem: boolean
}

function repeatSpans(log: ReadonlyArray<RecordingStep>): RepeatSpan[] {
  const spans: RepeatSpan[] = []
  let open: RepeatSpan | null = null
  for (const step of log) {
    const each = step.capture.each
    if (open === null && each !== undefined) {
      open = { first: step, each, ids: [step.id], closed: false, inItem: step.capture.inItem === true }
      spans.push(open)
      // A download in a row never leaves the list: it is the whole repeat.
      if (step.type === 'download') {
        open.closed = true
        open = null
      }
      continue
    }
    if (open === null) continue
    open.ids.push(step.id)
    if (step.capture.endsEach === true) {
      open.closed = true
      open = null
    }
  }
  return spans
}

/** One repeat of the log: the step that starts it, the steps it repeats (the start included), and whether it was ended. */
export interface Repeat {
  firstId: string
  steps: RecordingStep[]
  closed: boolean
  inItem: boolean
  each: { locator: string; count: number }
  /** The address of the list its items are on. */
  listUrl: string
}

export function repeatsOf(log: ReadonlyArray<RecordingStep>): Repeat[] {
  const byId = new Map(log.map((step) => [step.id, step]))
  return repeatSpans(log).map((span) => ({
    firstId: span.first.id,
    steps: span.ids.map((id) => byId.get(id)).filter((step): step is RecordingStep => step !== undefined),
    closed: span.closed,
    inItem: span.inItem,
    each: span.each,
    listUrl: span.first.capture.url,
  }))
}

/** The repeat the log has just closed (its last entry goes back to the list), when no result pages follow it yet. */
export function closedRepeatAtEnd(log: ReadonlyArray<RecordingStep>): { listUrl: string; each: { locator: string; count: number } } | null {
  const last = repeatSpans(log).at(-1)
  const end = log.at(-1)
  if (last === undefined || !last.closed || end === undefined || last.ids.at(-1) !== end.id) return null
  return { listUrl: last.first.capture.url, each: last.each }
}

/** The repeat the session is in the middle of, or null. */
export function openRepeat(log: ReadonlyArray<RecordingStep>): Repeat | null {
  const last = repeatsOf(log).at(-1)
  return last === undefined || last.closed ? null : last
}

/** True when the repeat opens its items and does nothing there (a read or a download in the list itself is something). */
export function onlyOpensItems(repeat: Repeat): boolean {
  return !repeat.inItem && repeat.steps[0]?.type !== 'download' && repeat.steps.filter((step) => step.capture.endsEach !== true).length === 1
}

/** True when trying the repeat on other items shows something: a download is never tried, and one item has no others. */
export function canBeTried(repeat: Repeat): boolean {
  return repeat.each.count > 1 && repeat.steps.some((step) => step.type === 'extract' || step.type === 'click')
}

/** The log step a document step came from: the loop, the way back and the rows were made from the step that opens an item. */
export function logStepIdOf(stepId: string): string {
  for (const prefix of [LOOP_PREFIX, BACK_PREFIX, ROWS_PREFIX]) {
    if (stepId.startsWith(prefix)) return stepId.slice(prefix.length)
  }
  return stepId
}

/** True when the workflow saves the values it reads for each item as a file. */
export function savesRepeatedRows(log: ReadonlyArray<RecordingStep>): boolean {
  return repeatSpans(log).some((span) => log.some((step) => (step.type === 'collect' || (step.type === 'extract' && step.set !== undefined)) && span.ids.includes(step.id)))
}

/**
 * The locators of a step on an item's page that hold for the OTHER items
 * too. What names this one item (its address, its id, its own words) goes;
 * a value that is read is different by nature, so only where it stands
 * counts. When nothing is left the list stays as it was.
 */
export function locatorsForEveryItem(step: RecordingStep, itemName: string): string[] {
  if (!('target' in step) || step.target === undefined) return []
  const all = step.target.locators
  const reads = step.type === 'extract' || step.type === 'save_page'
  const kept = all.filter((locator) => {
    // A value found by its caption stands in the same place on every item.
    if (locator.startsWith('beside=')) return true
    if (locator.startsWith('css=')) return !/#[^ >]*\d|\[id="[^"]*\d/.test(locator)
    if (locator.startsWith('attr:')) return /^attr:(name|data-testid|data-test|data-cy|data-qa|placeholder)=/.test(locator)
    if (reads || locator.startsWith('pos=') || locator.startsWith('text=')) return false
    return itemName === '' || !locator.includes(itemName)
  })
  return kept.length > 0 ? kept : all
}

/** A file name from the workflow's own name. */
function fileNameFrom(name: string): string {
  const clean = name.replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return clean === '' ? 'items' : clean
}

/**
 * The draft with its expected results and, for every "for each item" part,
 * the loop: `repeat_s2` over the list, the step that opens an item aimed at
 * the current one, and the way back to the list at the end. Values read for
 * each item become the rows of one CSV file — a variable alone would keep
 * the last item only.
 */
export function withRepeats(document: WorkflowDocument, fullLog: ReadonlyArray<RecordingStep>): WorkflowDocument {
  // "On to the next result pages" is an entry of its own in the log; the
  // loop it belongs to carries it as `pages`, so it is no step of the document.
  const pageEntries = fullLog.filter((step) => step.capture.pages !== undefined)
  const log = fullLog.filter((step) => step.capture.pages === undefined)
  const doc: WorkflowDocument = pageEntries.length === 0 ? document : { ...document, steps: document.steps.filter((step) => !pageEntries.some((entry) => entry.id === step.id)) }
  const spans = repeatSpans(log).filter((span) => doc.steps.some((step) => step.id === span.first.id))
  if (spans.length === 0) return withNextTargetExpects(doc)

  const recorded = new Map(log.map((step) => [step.id, step]))
  let steps: WorkflowStep[] = doc.steps.map((step) => {
    const span = spans.find((candidate) => candidate.ids.includes(step.id))
    const source = recorded.get(step.id)
    if (span === undefined || source === undefined || !('target' in step) || step.target === undefined) return step
    // Read inside the item on the list's own page: the locators are the item's own, the target names the repeat.
    // The marker that ends such a repeat only checks that the list is there; it is not inside an item.
    if (span.inItem) {
      if (step.type === 'wait_for' && source.capture.endsEach === true) return step
      // A field an item lacks is an empty value, not a failed item.
      return { ...step, ...(step.type === 'extract' ? { optional: true as const } : {}), target: { ...step.target, item: `${LOOP_PREFIX}${span.first.id}` } } as WorkflowStep
    }
    const locators = step.id === span.first.id ? [span.each.locator] : locatorsForEveryItem({ ...source, target: step.target } as RecordingStep, span.first.capture.a11y?.name ?? '')
    return { ...step, target: { ...step.target, locators } } as WorkflowStep
  })

  // The way back, when the session was finished on the item's page.
  for (const span of spans) {
    if (span.closed) continue
    const back: WorkflowStep = span.inItem
      ? { id: `${BACK_PREFIX}${span.first.id}`, type: 'wait_for', expect: {} }
      : { id: `${BACK_PREFIX}${span.first.id}`, type: 'navigate', url: span.first.capture.url }
    const at = steps.findIndex((step) => step.id === span.ids.at(-1))
    steps = [...steps.slice(0, at + 1), back, ...steps.slice(at + 1)]
    span.ids.push(back.id)
  }

  // What each step waits for is decided before the loop stands between them.
  steps = withNextTargetExpects({ ...doc, steps }).steps

  let files = 0
  for (const span of spans) {
    const loopId = `${LOOP_PREFIX}${span.first.id}`
    const ownRows = span.ids.some((id) => steps.find((candidate) => candidate.id === id)?.type === 'collect')
    const rows: Record<string, string> = {}
    for (const id of span.ids) {
      const step = steps.find((candidate) => candidate.id === id)
      if (step?.type === 'extract' && step.set !== undefined) rows[step.set] = `{{${step.set}}}`
    }
    if (!ownRows && Object.keys(rows).length > 0) {
      files += 1
      const collect: WorkflowStep = {
        id: `${ROWS_PREFIX}${span.first.id}`,
        type: 'collect',
        values: rows,
        mode: 'per_run',
        saveAs: `${fileNameFrom(doc.name)}${files > 1 ? ` ${files}` : ''}.csv`,
      }
      const backId = span.ids.at(-1) as string
      const at = steps.findIndex((step) => step.id === backId)
      steps = [...steps.slice(0, at), collect, ...steps.slice(at)]
      span.ids.splice(-1, 0, collect.id)
    }
    const backId = span.ids.length > 1 ? span.ids.at(-1) : undefined
    // A condition: the read is followed by the check that skips the other items.
    for (const id of [...span.ids]) {
      const condition = recorded.get(id)?.capture.condition
      const read = steps.find((candidate) => candidate.id === id)
      if (condition === undefined || read?.type !== 'extract' || read.set === undefined || backId === undefined) continue
      const next = span.ids[span.ids.indexOf(id) + 1] ?? backId
      const check: WorkflowStep = {
        id: `check_${id}`,
        type: 'branch',
        left: `{{${read.set}}}`,
        op: 'contains',
        right: condition.text,
        ignoreCase: true,
        thenStep: condition.is === 'contains' ? next : backId,
        elseStep: condition.is === 'contains' ? backId : next,
      }
      const readAt = steps.findIndex((candidate) => candidate.id === id)
      steps = [...steps.slice(0, readAt + 1), check, ...steps.slice(readAt + 1)]
      span.ids.splice(span.ids.indexOf(id) + 1, 0, check.id)
    }
    // Result pages: the loop goes on with the next page, and the way back returns to the page it is on.
    const lastAt = fullLog.findIndex((step) => step.id === span.ids.at(-1))
    const afterSpan = span.closed && lastAt >= 0 ? fullLog[lastAt + 1] : undefined
    const pageEntry = afterSpan !== undefined && afterSpan.capture.pages !== undefined ? afterSpan : undefined
    const pages = pageEntry !== undefined && pageEntry.capture.pages !== undefined && 'target' in pageEntry && pageEntry.target !== undefined
      ? { by: pageEntry.capture.pages.by, target: pageEntry.target.locators, max: MAX_RESULT_PAGES }
      : undefined
    const at = steps.findIndex((step) => step.id === span.first.id)
    const loop: WorkflowStep = {
      id: loopId,
      type: 'loop',
      each: [span.each.locator],
      ...(pages !== undefined ? { pages } : {}),
      maxIterations: MAX_REPEATED_ITEMS,
      steps: span.ids,
    }
    steps = [...steps.slice(0, at), loop, ...steps.slice(at)].map((step) => {
      if (span.inItem && step.id === backId && step.type === 'wait_for') {
        const { target: _target, ...bare } = step
        void _target
        return { ...bare, expect: { elementPresent: span.each.locator, timeoutMs: 30_000 } } as WorkflowStep
      }
      if (!span.inItem && step.id === span.first.id && 'target' in step && step.target !== undefined) {
        return { ...step, target: { locators: [`nth={{${loopId}_item}}|${span.each.locator}`] } } as WorkflowStep
      }
      // Back on the list: the list is there again.
      if (step.id === backId && step.type === 'navigate') {
        return {
          ...step,
          ...(pages !== undefined ? { url: `{{${loopId}_page_url}}` } : {}),
          expect: { elementPresent: span.each.locator, timeoutMs: 30_000 },
        }
      }
      return step
    })
  }
  return { ...doc, steps }
}

/** Gives steps new ids, and the loops and current-item targets that name them. */
export function renameSteps(steps: readonly WorkflowStep[], ids: ReadonlyMap<string, string>): WorkflowStep[] {
  const idOf = (id: string): string => ids.get(id) ?? id
  return steps.map((step) => {
    let renamed: WorkflowStep = { ...step, id: idOf(step.id) }
    if (renamed.type === 'loop') renamed = { ...renamed, steps: renamed.steps.map(idOf) }
    if (renamed.type === 'branch') {
      renamed = {
        ...renamed,
        thenStep: idOf(renamed.thenStep),
        ...(renamed.elseStep !== undefined ? { elseStep: idOf(renamed.elseStep) } : {}),
        ...(renamed.paths !== undefined
          ? { paths: { then: renamed.paths.then.map(idOf), ...(renamed.paths.else !== undefined ? { else: renamed.paths.else.map(idOf) } : {}) } }
          : {}),
      }
    }
    if ('target' in renamed && renamed.target !== undefined) {
      const locators = renamed.target.locators.map((locator) =>
        locator.replace(/^nth=\{\{([A-Za-z0-9_]+)_item\}\}/, (_match, loopId: string) => `nth={{${idOf(loopId)}_item}}`),
      )
      renamed = { ...renamed, target: { ...renamed.target, locators, ...(renamed.target.item !== undefined ? { item: idOf(renamed.target.item) } : {}) } } as WorkflowStep
    }
    return renamed
  })
}

/**
 * The step `cases.item` names for a built workflow: the last download, else the
 * last read, else the last click. A workflow that only reads (or saves rows) has
 * no download, and the readiness checks still need an item step to approve it.
 * An item that already names an existing step stays.
 */
export function withItemStep(document: WorkflowDocument): WorkflowDocument {
  const named = document.cases?.item
  if (named !== undefined && document.steps.some((step) => step.id === named)) return document
  const last = (type: WorkflowStep['type']): string | undefined => [...document.steps].reverse().find((step) => step.type === type)?.id
  const item = last('download') ?? last('extract') ?? last('click')
  if (item === undefined) return document
  return { ...document, cases: { ...document.cases, item } }
}
