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

import type { Pause, RecordingStep, WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { branchComparisons, toCondition } from './condition'
import { withNextTargetExpects } from './log'

/** The pauses the user set that the loop can hold: pages only with result pages. */
function pauseOf(set: { items?: Pause; pages?: Pause } | undefined, hasPages: boolean): { items?: Pause; pages?: Pause } | undefined {
  if (set === undefined) return undefined
  const out: { items?: Pause; pages?: Pause } = {
    ...(set.items !== undefined ? { items: set.items } : {}),
    ...(hasPages && set.pages !== undefined ? { pages: set.pages } : {}),
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** The most result pages one run opens. */
export const MAX_RESULT_PAGES = 10_000

/** The most items one result page gives a run (the most iterations the schema allows); a longer list is cut with a warning. */
export const MAX_REPEATED_ITEMS = 1000

/** The most repeats inside one another (a list on an item's page of a list on an item's page...). */
export const MAX_REPEAT_LEVELS = 3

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
  /** 0 for a repeat of the workflow's own page, 1 for one inside an item, and so on. */
  depth: number
}

function repeatSpans(log: ReadonlyArray<RecordingStep>): RepeatSpan[] {
  const spans: RepeatSpan[] = []
  // The repeats that are open, the outermost first; a step belongs to every one of them.
  const stack: RepeatSpan[] = []
  for (const step of log) {
    // "On to the next result pages" is an entry of its own, never a step of the repeat that is still open.
    if (stack.length > 0 && step.capture.pages !== undefined) continue
    const each = step.capture.each
    if (each !== undefined && stack.length < MAX_REPEAT_LEVELS && !(stack.at(-1)?.inItem === true)) {
      const span: RepeatSpan = { first: step, each, ids: [step.id], closed: false, inItem: step.capture.inItem === true, depth: stack.length }
      for (const outer of stack) outer.ids.push(step.id)
      spans.push(span)
      stack.push(span)
      // A download in a row never leaves the list: it is the whole repeat.
      if (step.type === 'download') {
        span.closed = true
        stack.pop()
      }
      continue
    }
    if (stack.length === 0) continue
    for (const open of stack) open.ids.push(step.id)
    if (step.capture.endsEach === true) {
      const ended = stack.pop()
      if (ended !== undefined) ended.closed = true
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
  depth: number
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
    depth: span.depth,
  }))
}

/** The repeat the log has just closed (its last entry goes back to the list), when no result pages follow it yet. */
export function closedRepeatAtEnd(log: ReadonlyArray<RecordingStep>): { listUrl: string; each: { locator: string; count: number } } | null {
  const end = log.at(-1)
  const last = repeatSpans(log).filter((span) => span.closed && end !== undefined && span.ids.at(-1) === end.id).at(-1)
  if (last === undefined) return null
  return { listUrl: last.first.capture.url, each: last.each }
}

/** The repeat the session is in the middle of, or null. */
export function openRepeat(log: ReadonlyArray<RecordingStep>): Repeat | null {
  return repeatsOf(log).filter((repeat) => !repeat.closed).at(-1) ?? null
}

/** How many repeats are open inside one another (0 when none). */
export function openRepeatLevels(log: ReadonlyArray<RecordingStep>): number {
  return repeatsOf(log).filter((repeat) => !repeat.closed).length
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
export function withRepeats(
  document: WorkflowDocument,
  fullLog: ReadonlyArray<RecordingStep>,
  pauses: Readonly<Record<string, { items?: Pause; pages?: Pause }>> = {},
): WorkflowDocument {
  // "On to the next result pages" is an entry of its own in the log; the
  // loop it belongs to carries it as `pages`, so it is no step of the document.
  const pageEntries = fullLog.filter((step) => step.capture.pages !== undefined)
  const log = fullLog.filter((step) => step.capture.pages === undefined)
  const doc: WorkflowDocument = pageEntries.length === 0 ? document : { ...document, steps: document.steps.filter((step) => !pageEntries.some((entry) => entry.id === step.id)) }
  // The deepest repeats first: an inner loop is made before the loop around it.
  const spans = repeatSpans(log).filter((span) => doc.steps.some((step) => step.id === span.first.id)).sort((a, b) => b.depth - a.depth)
  if (spans.length === 0) return withOutsideConditions(withNextTargetExpects(doc), log)
  // The repeats around a repeat, by what each one held when the log was read.
  const enclosingOf = new Map(spans.map((span) => [span, spans.filter((other) => other !== span && other.ids.includes(span.first.id))] as const))
  const syncEnclosing = (span: RepeatSpan, stepsNow: readonly WorkflowStep[], extra: readonly string[] = []): void => {
    for (const outer of enclosingOf.get(span) ?? []) {
      const at = (id: string): number => stepsNow.findIndex((candidate) => candidate.id === id)
      const start = at(outer.first.id)
      const end = Math.max(...[...outer.ids, ...span.ids, ...extra].map(at))
      if (start >= 0 && end >= start) outer.ids = stepsNow.slice(start, end + 1).map((candidate) => candidate.id)
    }
  }
  const deepestFor = (id: string): RepeatSpan | undefined => spans.filter((candidate) => candidate.ids.includes(id)).sort((a, b) => b.depth - a.depth)[0]

  const recorded = new Map(log.map((step) => [step.id, step]))
  let steps: WorkflowStep[] = doc.steps.map((step) => {
    const span = deepestFor(step.id)
    const source = recorded.get(step.id)
    if (span === undefined || source === undefined || !('target' in step) || step.target === undefined) return step
    // Read inside the item on the list's own page: the locators are the item's own, the target names the repeat.
    // The marker that ends such a repeat only checks that the list is there; it is not inside an item.
    if (span.inItem) {
      if (step.type === 'wait_for' && source.capture.endsEach === true) return step
      // A field an item lacks is an empty value, not a failed item.
      return { ...step, ...(step.type === 'extract' ? { optional: true as const } : {}), target: { ...step.target, item: `${LOOP_PREFIX}${span.first.id}` } } as WorkflowStep
    }
    // Inside the current item's row of the list: the locators are the row's own.
    if (source.capture.currentItem === true && step.id !== span.first.id) return { ...step, target: { ...step.target, item: `${LOOP_PREFIX}${span.first.id}` } } as WorkflowStep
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
    syncEnclosing(span, steps)
  }

  // What each step waits for is decided before the loop stands between them.
  steps = withNextTargetExpects({ ...doc, steps }).steps

  let files = 0
  for (const span of spans) {
    const loopId = `${LOOP_PREFIX}${span.first.id}`
    const ownRows = span.ids.some((id) => steps.find((candidate) => candidate.id === id)?.type === 'collect')
    const rows: Record<string, string> = {}
    // What the repeats around it read before it began belongs to its rows too.
    const startAt = steps.findIndex((candidate) => candidate.id === span.first.id)
    const before = (enclosingOf.get(span) ?? []).flatMap((outer) => outer.ids).filter((id) => steps.findIndex((candidate) => candidate.id === id) < startAt)
    for (const id of [...new Set([...before, ...span.ids])]) {
      const step = steps.find((candidate) => candidate.id === id)
      // A value read on one path only is empty on the other: it is no column of its own accord.
      if (step?.type === 'extract' && step.set !== undefined && recorded.get(id)?.capture.path === undefined) rows[step.set] = `{{${step.set}}}`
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
    // Conditions inside the repeat: the check skips the item, or splits the item's steps into two paths.
    for (const id of [...span.ids]) {
      const placed = placeCondition(steps, recorded, id, span.ids, backId)
      if (placed === undefined) continue
      steps = placed.steps
      span.ids.splice(0, span.ids.length, ...placed.ids)
    }
    syncEnclosing(span, steps)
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
      ...(span.first.capture.newOnly === true ? { skipKnown: true as const } : {}),
      ...(pauseOf(pauses[span.first.id], pages !== undefined) !== undefined ? { pause: pauseOf(pauses[span.first.id], pages !== undefined) } : {}),
      steps: span.ids,
    }
    syncEnclosing(span, [...steps.slice(0, at), loop, ...steps.slice(at)], [loopId])
    steps = [...steps.slice(0, at), loop, ...steps.slice(at)].map((step) => {
      if (span.inItem && step.id === backId && step.type === 'wait_for') {
        const { target: _target, ...bare } = step
        void _target
        return { ...bare, expect: { elementPresent: span.each.locator, timeoutMs: 30_000 } } as WorkflowStep
      }
      if (!span.inItem && step.id === span.first.id && 'target' in step && step.target !== undefined) {
        const address = span.first.capture.openAddress === true && step.type === 'click' ? { open: 'address' as const } : {}
        // A page loaded by its address is there once it has loaded: a missing value must not fail the item.
        const waitsFor = 'expect' in step ? step.expect?.elementPresent : undefined
        const onMissing = address.open !== undefined && steps.some((other) => other.type === 'extract' && other.optional === true && other.target.locators[0] === waitsFor)
        return { ...step, ...address, ...(onMissing ? { expect: { ...('expect' in step ? step.expect : {}), elementPresent: 'css=body' } } : {}), target: { locators: [`nth={{${loopId}_item}}|${span.each.locator}`] } } as WorkflowStep
      }
      // Back on the list: the list is there again.
      if (step.id === backId && step.type === 'navigate') {
        return {
          ...step,
          // An inner list is found again on the page it was on, whatever its address was when it was recorded.
          ...(pages !== undefined || span.depth > 0 ? { url: `{{${loopId}_page_url}}` } : {}),
          expect: { elementPresent: span.each.locator, timeoutMs: 30_000 },
        }
      }
      return step
    })
  }
  return withOutsideConditions({ ...doc, steps }, log)
}

type Recorded = ReadonlyMap<string, RecordingStep>

/** The comparisons' reads of a condition step: itself first, then the extracts tied to it, in log order. */
function conditionReads(recorded: Recorded, ids: readonly string[], id: string): string[] {
  return ids.filter((other) => other === id || recorded.get(other)?.capture.conditionOf === id)
}

/**
 * Turns one condition of the log into its `branch`. `ids` is the list the condition lives in (an item's
 * steps, or the whole workflow). `backId` is the way back that ends an item; it is absent outside a repeat.
 * Returns undefined when `id` is no condition of that list.
 */
function placeCondition(
  steps: WorkflowStep[],
  recorded: Recorded,
  id: string,
  ids: readonly string[],
  backId: string | undefined,
): { steps: WorkflowStep[]; ids: string[] } | undefined {
  const stored = recorded.get(id)?.capture.condition
  const read = steps.find((candidate) => candidate.id === id)
  if (stored === undefined || read?.type !== 'extract' || read.set === undefined) return undefined
  const condition = toCondition(id, stored)
  if (condition.otherwise === 'skip' && backId === undefined) return undefined
  const reads = conditionReads(recorded, ids, id)
  const last = reads.at(-1) as string
  const lastAt = ids.indexOf(last)
  const setOf = (readId: string): string => {
    const step = steps.find((candidate) => candidate.id === readId)
    return step?.type === 'extract' && step.set !== undefined ? step.set : readId
  }
  const sideIds = (side: 'then' | 'else'): string[] => ids.filter((other) => {
    const path = recorded.get(other)?.capture.path
    return path?.condition === id && path.side === side
  })
  const checkId = `check_${id}`
  let check: WorkflowStep
  if (condition.otherwise === 'skip') {
    const next = ids[lastAt + 1] ?? (backId as string)
    check = { id: checkId, type: 'branch', ...branchComparisons(condition, setOf), thenStep: next, elseStep: backId as string }
  } else {
    const thenIds = sideIds('then')
    const elseIds = sideIds('else')
    const first = thenIds[0] ?? elseIds[0] ?? ids[lastAt + 1] ?? backId
    if (first === undefined) return undefined
    check = {
      id: checkId,
      type: 'branch',
      ...branchComparisons(condition, setOf),
      thenStep: thenIds[0] ?? first,
      ...(elseIds[0] !== undefined ? { elseStep: elseIds[0] } : {}),
      paths: { then: thenIds, ...(elseIds.length > 0 ? { else: elseIds } : {}) },
    }
  }
  const at = steps.findIndex((candidate) => candidate.id === last)
  return { steps: [...steps.slice(0, at + 1), check, ...steps.slice(at + 1)], ids: [...ids.slice(0, lastAt + 1), checkId, ...ids.slice(lastAt + 1)] }
}

/**
 * Conditions outside a repeat (task 3.3): with two paths they split the steps behind them; with "go on only
 * if" everything that follows becomes the first path, and the other way ends the workflow.
 */
function withOutsideConditions(doc: WorkflowDocument, log: ReadonlyArray<RecordingStep>): WorkflowDocument {
  const recorded: Recorded = new Map(log.map((step) => [step.id, step]))
  const inLoop = new Set(doc.steps.filter((step) => step.type === 'loop').flatMap((step) => (step.type === 'loop' ? step.steps : [])))
  let steps = doc.steps
  for (const entry of log) {
    if (entry.capture.condition === undefined || inLoop.has(entry.id)) continue
    const top = steps.filter((step) => !inLoop.has(step.id)).map((step) => step.id)
    const stored = toCondition(entry.id, entry.capture.condition)
    if (stored.otherwise === 'skip') {
      // Everything behind the condition is its first path.
      const lastRead = conditionReads(recorded, top, entry.id).at(-1) as string
      const rest = top.slice(top.indexOf(lastRead) + 1)
      const read = steps.find((candidate) => candidate.id === entry.id)
      if (read?.type !== 'extract' || read.set === undefined || rest.length === 0) continue
      const setOf = (readId: string): string => {
        const step = steps.find((candidate) => candidate.id === readId)
        return step?.type === 'extract' && step.set !== undefined ? step.set : readId
      }
      const check: WorkflowStep = { id: `check_${entry.id}`, type: 'branch', ...branchComparisons(stored, setOf), thenStep: rest[0] as string, paths: { then: rest } }
      const at = steps.findIndex((candidate) => candidate.id === lastRead)
      steps = [...steps.slice(0, at + 1), check, ...steps.slice(at + 1)]
      continue
    }
    const placed = placeCondition(steps, recorded, entry.id, top, undefined)
    if (placed !== undefined) steps = placed.steps
  }
  return steps === doc.steps ? doc : { ...doc, steps }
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
