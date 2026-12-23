import type { $ZodIssue } from 'zod/v4/core'
import { effectiveCatchUp, isTimeRelativeDefault } from './catchUp'
import { extractPlaceholderNames } from './interpolate'
import { readNumber } from './numberReader'
import { MAX_PAUSE_SECONDS, pauseRangeSeconds } from './pause'
import { pathBlocks, stepAfterPath } from './paths'
import { recordingDocumentSchema, type RecordingDocument } from './recording'
import {
  ACTING_STEP_TYPES,
  PAGE_STEP_TYPES,
  parseItemLocator,
  parseLocator,
  MAIN_TAB,
  MAX_TABS,
  tabNamePattern,
  workflowDocumentSchema,
  type CollectStep,
  type CompareStep,
  type Comparison,
  type WorkflowDocument,
  type WorkflowStep,
} from './schema'
import { extractFillName, isTableSource, resolveCompareSource } from './watch'

/**
 * The one validator, shared by extension and backend (design.md decision 3).
 *
 * Two phases:
 * 1. structural — the zod schema in `schema.ts` (or `recording.ts`); its
 *    issues are mapped to named codes where the contract names one, generic
 *    ones keep a `ZOD_` code.
 * 2. semantic — the rules a JSON Schema cannot express, in contractual order:
 *    unique step ids → expect on page steps → effect rules → locator order →
 *    loop cap → step references → compare shape (add-watch-workflows) →
 *    collect shape and remembered inputs (add-workflow-memory) →
 *    attachments → includeChanges → cases.item → site boundary →
 *    placeholders → idempotency key → watch key/catch-up → late window →
 *    input names/defaults.
 *
 * Recordings (add-recorder tasks 1.1, design decision 1) validate through the
 * SAME two phases: `validateRecording` reuses the structural mapping and the
 * semantic passes that apply to both document kinds (unique step ids, locator
 * order over `target.locators`, input names). The workflow-only passes —
 * expect presence, effect rules, site boundary, placeholder resolution, loop
 * cap, step references, attachments — deliberately do NOT run for recordings:
 * capture records what happened on the page, it does not declare a runnable
 * plan. Recording-only passes: locator order over the capture candidates, and
 * the money-write lock (task 3.3).
 */
export interface ValidationIssue {
  code: string
  /** Dotted path into the document, e.g. `steps[2].target.locators[1]`. */
  path: string
  message: string
  /** Set when the issue attaches to a step. */
  stepId?: string
}

export type ValidationResult<T = WorkflowDocument> =
  | { ok: true; doc: T }
  | { ok: false; errors: ValidationIssue[] }

export const VALIDATION_CODES = {
  SCHEMA_VERSION_UNSUPPORTED: 'SCHEMA_VERSION_UNSUPPORTED',
  WRITES_FORBIDDEN: 'WRITES_FORBIDDEN',
  STEP_TYPE_UNKNOWN: 'STEP_TYPE_UNKNOWN',
  COMPARE_INVALID: 'COMPARE_INVALID',
  COLLECT_INVALID: 'COLLECT_INVALID',
  REMEMBER_INVALID: 'REMEMBER_INVALID',
  INCLUDE_CHANGES_INVALID: 'INCLUDE_CHANGES_INVALID',
  IDEMPOTENCY_KEY_FORBIDDEN: 'IDEMPOTENCY_KEY_FORBIDDEN',
  CATCH_UP_FORBIDDEN: 'CATCH_UP_FORBIDDEN',
  LATE_WINDOW_CONFLICT: 'LATE_WINDOW_CONFLICT',
  ATTACH_INVALID: 'ATTACH_INVALID',
  DUPLICATE_STEP_ID: 'DUPLICATE_STEP_ID',
  EXPECT_MISSING: 'EXPECT_MISSING',
  EFFECT_MISSING: 'EFFECT_MISSING',
  EFFECT_WRITE: 'EFFECT_WRITE',
  MONEY_WRITE_LOCKED: 'MONEY_WRITE_LOCKED',
  LOCATOR_UNKNOWN: 'LOCATOR_UNKNOWN',
  LOCATOR_ORDER: 'LOCATOR_ORDER',
  LOOP_CAP_MISSING: 'LOOP_CAP_MISSING',
  LOOP_EACH_INVALID: 'LOOP_EACH_INVALID',
  LOOP_PAGES_INVALID: 'LOOP_PAGES_INVALID',
  LOOP_PAUSE_INVALID: 'LOOP_PAUSE_INVALID',
  LOOP_NESTED_INVALID: 'LOOP_NESTED_INVALID',
  TARGET_ITEM_INVALID: 'TARGET_ITEM_INVALID',
  BRANCH_INVALID: 'BRANCH_INVALID',
  PATHS_INVALID: 'PATHS_INVALID',
  TAB_INVALID: 'TAB_INVALID',
  STEP_REF_UNKNOWN: 'STEP_REF_UNKNOWN',
  CASES_ITEM_INVALID: 'CASES_ITEM_INVALID',
  DOMAIN_MISMATCH: 'DOMAIN_MISMATCH',
  PLACEHOLDER_UNKNOWN: 'PLACEHOLDER_UNKNOWN',
  IDEMPOTENCY_KEY_NOT_TIME_RELATIVE: 'IDEMPOTENCY_KEY_NOT_TIME_RELATIVE',
  INPUT_DEFAULT_INVALID: 'INPUT_DEFAULT_INVALID',
  INPUT_NAME_INVALID: 'INPUT_NAME_INVALID',
} as const

function formatPath(path: readonly (string | number | symbol)[]): string {
  let out = ''
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`
    else out += out === '' ? String(segment) : `.${String(segment)}`
  }
  return out === '' ? '(root)' : out
}

/** Resolves the raw document value at an issue path (some issues don't carry their input). */
function rawValueAt(root: unknown, path: readonly (string | number | symbol)[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string | number | symbol, unknown>)[segment]
  }
  return current
}

function mapStructuralIssue(issue: $ZodIssue, root: unknown): ValidationIssue {
  const path = formatPath(issue.path)

  // Named structural codes.
  const segments = issue.path
  if (segments.length === 1 && segments[0] === 'schema' && issue.code === 'invalid_value') {
    return { code: 'SCHEMA_VERSION_UNSUPPORTED', path, message: issue.message }
  }
  if (
    segments.length === 2 &&
    segments[0] === 'permissions' &&
    segments[1] === 'writes' &&
    issue.code === 'invalid_value'
  ) {
    return { code: 'WRITES_FORBIDDEN', path, message: issue.message }
  }
  if (segments.length === 3 && segments[0] === 'steps' && segments[2] === 'type') {
    const rawType = rawValueAt(root, segments)
    const named = typeof rawType === 'string' ? `"${rawType}"` : '(missing)'
    return {
      code: 'STEP_TYPE_UNKNOWN',
      path,
      message: `Unknown step type ${named}. Schema version 1 allows only the fixed 17-step vocabulary.`,
    }
  }
  return {
    code: `ZOD_${issue.code.toUpperCase()}`,
    path,
    message: issue.message,
  }
}

/**
 * The `{ steps, inputs }` slice both document kinds provide (workflow and
 * recording), so the semantic passes shared between `validateWorkflow` and
 * `validateRecording` run over either without caring which one is validated.
 * Every `RecordingStep` is assignable to `WorkflowStep`, so a recording
 * document satisfies this fragment too.
 */
type ValidationFragment = Pick<WorkflowDocument, 'steps' | 'inputs'>

type PageStep = Extract<WorkflowStep, { type: (typeof PAGE_STEP_TYPES)[number] }>
type ActingStep = Extract<WorkflowStep, { type: (typeof ACTING_STEP_TYPES)[number] }>

function isPageStep(step: WorkflowStep): step is PageStep {
  return (PAGE_STEP_TYPES as readonly string[]).includes(step.type)
}

function isActingStep(step: WorkflowStep): step is ActingStep {
  return (ACTING_STEP_TYPES as readonly string[]).includes(step.type)
}

function pageStepIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (isPageStep(step) && step.expect === undefined) {
      issues.push({
        code: 'EXPECT_MISSING',
        path: `steps[${index}]`,
        stepId: step.id,
        message: `Step "${step.id}" (${step.type}) must declare "expect": a page step must say what it waits for or checks.`,
      })
    }
  })
  return issues
}

function effectIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (!isActingStep(step)) return
    if (step.effect === undefined) {
      issues.push({
        code: 'EFFECT_MISSING',
        path: `steps[${index}]`,
        stepId: step.id,
        message: `Acting step "${step.id}" (${step.type}) must declare its effect as "read" or "write".`,
      })
    } else if (step.effect === 'write') {
      issues.push({
        code: 'EFFECT_WRITE',
        path: `steps[${index}].effect`,
        stepId: step.id,
        message: `Step "${step.id}" declares effect "write"; the version 1 interpreter refuses write steps.`,
      })
    }
  })
  return issues
}

/**
 * Shared pass: the `target.locators` of each step must be parseable and in
 * ranked order, for workflows and recordings alike. Recordings additionally
 * check their capture candidates — see `captureLocatorIssues`.
 */
function locatorIssues(doc: ValidationFragment): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    const target = 'target' in step ? step.target : undefined
    if (target === undefined) return
    let previousRank = -1
    target.locators.forEach((locator, locatorIndex) => {
      const parsed = parseLocator(locator)
      if (parsed === null) {
        issues.push({
          code: 'LOCATOR_UNKNOWN',
          path: `steps[${index}].target.locators[${locatorIndex}]`,
          stepId: step.id,
          message: `Step "${step.id}" uses unknown locator "${locator}". Supported classes: role=, label=, beside=, attr:<name>=, text=, css=, pos=.`,
        })
        return
      }
      if (parsed.rank < previousRank) {
        issues.push({
          code: 'LOCATOR_ORDER',
          path: `steps[${index}].target.locators[${locatorIndex}]`,
          stepId: step.id,
          message: `Step "${step.id}" lists structural locator "${locator}" (${parsed.kind}) after a more semantic one; reorder them: role, then label, then attributes, then nearby text, then CSS path and position last.`,
        })
        return
      }
      previousRank = parsed.rank
    })
  })
  return issues
}

function loopCapIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'loop') return
    if (step.maxIterations === undefined) {
      issues.push({
        code: 'LOOP_CAP_MISSING',
        path: `steps[${index}]`,
        stepId: step.id,
        message: `Loop step "${step.id}" must declare "maxIterations" (1..1000); an unbounded loop must not run.`,
      })
    }
  })
  return issues
}

/**
 * LOOP_EACH_INVALID: a loop over the items of a page list names that list
 * with known locators, has no second condition, and its body really reaches
 * the current item — a body without `nth={{<id>_item}}|…` would do the same
 * item every time.
 */
function loopEachIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'loop') return
    if (step.each === undefined) {
      if (step.skipKnown === true) {
        issues.push({ code: 'LOOP_EACH_INVALID', path: `steps[${index}].skipKnown`, stepId: step.id, message: `Loop step "${step.id}" skips items done before but does not repeat for each item of a page list; "skipKnown" needs "each".` })
      }
      return
    }
    const fail = (message: string): void => {
      issues.push({ code: 'LOOP_EACH_INVALID', path: `steps[${index}].each`, stepId: step.id, message })
    }
    if (step.over !== undefined || step.while !== undefined) {
      fail(`Loop step "${step.id}" declares "each" together with "over" or "while"; declare exactly one.`)
    }
    for (const locator of step.each) {
      if (parseLocator(locator) === null || parseItemLocator(locator) !== null) {
        fail(`Loop step "${step.id}" names its items with "${locator}", which is not a locator for a whole list.`)
      }
    }
    const item = `${step.id}_item`
    const reachesItem = doc.steps.some(
      (body) =>
        step.steps.includes(body.id) &&
        'target' in body &&
        body.target !== undefined &&
        (body.target.item === step.id ||
          body.target.locators.every((locator) => {
            const position = parseItemLocator(locator)?.position
            return position !== undefined && extractPlaceholderNames(position).includes(item)
          })),
    )
    if (!reachesItem) {
      fail(`Loop step "${step.id}" repeats for each item, but no step it repeats acts on the current one; give one a target of "nth={{${item}}}|<list locator>".`)
    }
  })
  return issues
}

/**
 * TARGET_ITEM_INVALID: a target inside the current item names a loop over a
 * list on the page that repeats the step, and carries neither a container
 * scope nor a numbered-item locator (both would say which item twice).
 */
function targetItemIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    const target = 'target' in step ? step.target : undefined
    if (target?.item === undefined) return
    const fail = (message: string): void => {
      issues.push({ code: 'TARGET_ITEM_INVALID', path: `steps[${index}].target.item`, stepId: step.id, message })
    }
    const loop = doc.steps.find((candidate) => candidate.id === target.item)
    if (loop === undefined || loop.type !== 'loop' || loop.each === undefined) {
      fail(`Step "${step.id}" reads inside the current item of "${target.item}", which is not a loop over a list on the page (a loop with "each").`)
    } else if (!loop.steps.includes(step.id)) {
      fail(`Step "${step.id}" reads inside the current item of loop "${loop.id}" but is not one of the steps the loop repeats; it has no current item.`)
    }
    if (target.within !== undefined) fail(`Step "${step.id}" declares "item" together with "within"; declare exactly one scope.`)
    if (target.locators.some((locator) => parseItemLocator(locator) !== null)) {
      fail(`Step "${step.id}" declares "item" together with a numbered-item locator ("nth=…"); the item already says which one.`)
    }
  })
  return issues
}

/** The address of the result page a repeat is on; the body returns to it instead of to a fixed address. */
export const PAGE_URL_VARIABLE_SUFFIX = '_page_url'
/** The page's own address in a row (`collect.values`); no input or variable may take the name. */
export const PAGE_URL_PLACEHOLDER = 'page_url'
/** The day the run started, in a row (`collect.values`) or a Doc line; no input or variable may take the name. */
export const RUN_DATE_PLACEHOLDER = 'run_date'
const RESERVED_ROW_NAMES: readonly string[] = [PAGE_URL_PLACEHOLDER, RUN_DATE_PLACEHOLDER]

/**
 * LOOP_PAGES_INVALID: result pages only on a loop over a page list, with the
 * most pages declared, and a body that returns to the CURRENT result page —
 * a fixed address would send every item after the first page back to page 1.
 */
function loopPagesIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'loop' || step.pages === undefined) return
    const fail = (path: string, message: string): void => {
      issues.push({ code: 'LOOP_PAGES_INVALID', path: `steps[${index}]${path}`, stepId: step.id, message })
    }
    if (step.each === undefined) {
      fail('.pages', `Loop step "${step.id}" declares result pages but does not repeat for each item of a page list; result pages need "each".`)
    }
    if (step.pages.max === undefined) {
      fail('.pages.max', `Loop step "${step.id}" declares result pages without "max", the most pages it opens (2..10000).`)
    }
    for (const locator of step.pages.target) {
      if (parseLocator(locator) === null || parseItemLocator(locator) !== null) {
        fail('.pages.target', `Loop step "${step.id}" names its pager with "${locator}", which is not a locator.`)
      }
    }
    const lastId = step.steps[step.steps.length - 1]
    const last = doc.steps.find((candidate) => candidate.id === lastId)
    if (last?.type === 'navigate' && !extractPlaceholderNames(last.url).includes(`${step.id}${PAGE_URL_VARIABLE_SUFFIX}`)) {
      issues.push({
        code: 'LOOP_PAGES_INVALID',
        path: `steps[${doc.steps.indexOf(last)}].url`,
        stepId: last.id,
        message: `Step "${last.id}" ends the body of loop "${step.id}" by opening a fixed address; with result pages it must open {{${step.id}${PAGE_URL_VARIABLE_SUFFIX}}}.`,
      })
    }
  })
  return issues
}

/** LOOP_PAUSE_INVALID: pauses belong to a repeat over a page list, have a range the right way up, and are at most 365 days. */
function loopPauseIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'loop' || step.pause === undefined) return
    const fail = (path: string, message: string): void => {
      issues.push({ code: 'LOOP_PAUSE_INVALID', path: `steps[${index}].pause${path}`, stepId: step.id, message })
    }
    if (step.each === undefined) fail('', `Loop step "${step.id}" declares pauses but does not repeat for each item of a page list.`)
    if (step.pause.pages !== undefined && step.pages === undefined) fail('.pages', `Loop step "${step.id}" declares a pause between result pages but has no result pages.`)
    for (const [which, pause] of [['items', step.pause.items], ['pages', step.pause.pages]] as const) {
      if (pause === undefined) continue
      if (pause.max !== undefined && pause.min > pause.max) {
        fail(`.${which}`, `Loop step "${step.id}" has a pause "${which}" whose lowest amount (${pause.min}) is above its highest (${pause.max}).`)
      }
      if (pauseRangeSeconds(pause).high > MAX_PAUSE_SECONDS) {
        fail(`.${which}`, `Loop step "${step.id}" has a pause "${which}" longer than 365 days.`)
      }
    }
  })
  return issues
}

/**
 * LOOP_NESTED_INVALID: a repeat inside a repeat is a repeat over a page list,
 * wholly and contiguously inside the outer one, at most three levels deep.
 */
function loopNestedIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const loops = new Map<string, { step: Extract<WorkflowStep, { type: 'loop' }>; index: number }>()
  doc.steps.forEach((step, index) => {
    if (step.type === 'loop') loops.set(step.id, { step, index })
  })
  for (const { step: outer } of loops.values()) {
    for (const ref of outer.steps) {
      const inner = loops.get(ref)
      if (inner === undefined) continue
      const fail = (message: string): void => {
        issues.push({ code: 'LOOP_NESTED_INVALID', path: `steps[${inner.index}]`, stepId: inner.step.id, message })
      }
      if (inner.step.each === undefined) fail(`Repeat "${inner.step.id}" is inside repeat "${outer.id}" but does not repeat for each item of a page list.`)
      const at = outer.steps.indexOf(ref)
      const body = inner.step.steps
      const together = body.every((id, offset) => outer.steps[at + 1 + offset] === id)
      if (!together) {
        fail(`Repeat "${inner.step.id}" is only partly inside repeat "${outer.id}"; its steps must stand together inside the outer repeat's steps.`)
      }
    }
  }
  // The way back of an inner repeat returns to the inner list's current page, never to a fixed address.
  const inners = new Set([...loops.values()].flatMap(({ step }) => step.steps.filter((ref) => loops.has(ref))))
  for (const id of inners) {
    const inner = loops.get(id)
    const lastId = inner?.step.steps[inner.step.steps.length - 1]
    const last = doc.steps.find((candidate) => candidate.id === lastId)
    if (inner !== undefined && last?.type === 'navigate' && !extractPlaceholderNames(last.url).includes(`${id}${PAGE_URL_VARIABLE_SUFFIX}`)) {
      issues.push({
        code: 'LOOP_NESTED_INVALID',
        path: `steps[${doc.steps.indexOf(last)}].url`,
        stepId: last.id,
        message: `Step "${last.id}" ends the body of the inner repeat "${id}" by opening a fixed address; it must open {{${id}${PAGE_URL_VARIABLE_SUFFIX}}}.`,
      })
    }
  }
  // Depth: the repeat that is the fourth level down.
  const levelOf = (id: string, seen: Set<string> = new Set()): number => {
    if (seen.has(id)) return 1
    const parents = [...loops.values()].filter(({ step }) => step.id !== id && step.steps.includes(id))
    return 1 + Math.max(0, ...parents.map(({ step }) => levelOf(step.id, new Set([...seen, id]))))
  }
  for (const { step, index } of loops.values()) {
    if (levelOf(step.id) > 3) {
      issues.push({ code: 'LOOP_NESTED_INVALID', path: `steps[${index}]`, stepId: step.id, message: `Repeat "${step.id}" is the fourth repeat inside others; at most three levels are possible.` })
    }
  }
  return issues
}

/** No step may fill a variable called `page_url`: the name belongs to the open page's address in a row. */
function reservedVariableIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if ((step.type === 'extract' || step.type === 'transform') && step.set !== undefined && RESERVED_ROW_NAMES.includes(step.set)) {
      issues.push({
        code: 'PLACEHOLDER_UNKNOWN',
        path: `steps[${index}].set`,
        stepId: step.id,
        message: `Step "${step.id}" sets a variable called "${step.set}", a reserved name: {{${PAGE_URL_PLACEHOLDER}}} is the address of the open page and {{${RUN_DATE_PLACEHOLDER}}} the day the run started, in a row.`,
      })
    }
  })
  return issues
}

/**
 * BRANCH_INVALID: `ignoreCase` only where comparing text makes sense, a number
 * comparison only with operators that compare values and a fixed right side that
 * is a number, `decimal` only with `as`, and never "all" together with "any".
 */
function branchIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'branch') return
    const fail = (path: string, message: string): void => {
      issues.push({ code: 'BRANCH_INVALID', path: `steps[${index}]${path}`, stepId: step.id, message })
    }
    if (step.all !== undefined && step.any !== undefined) {
      fail('.any', `Branch step "${step.id}" joins its comparisons with "all" and with "any"; a condition uses one of them.`)
    }
    const comparisons: { at: string; c: Comparison }[] = [
      { at: '', c: step },
      ...(step.all ?? []).map((c, i) => ({ at: `.all[${i}]`, c })),
      ...(step.any ?? []).map((c, i) => ({ at: `.any[${i}]`, c })),
    ]
    for (const { at, c } of comparisons) {
      const label = at === '' ? 'its comparison' : `its comparison ${at.slice(1)}`
      if (c.ignoreCase === true && !['==', '!=', 'contains', 'not_contains'].includes(c.op)) {
        fail(`${at}.ignoreCase`, `Branch step "${step.id}" ignores case but compares with "${c.op}"; case is only ignored with ==, !=, contains and not_contains.`)
      }
      if (c.decimal !== undefined && c.as !== 'number') {
        fail(`${at}.decimal`, `Branch step "${step.id}" gives a decimal sign in ${label} without comparing as a number.`)
      }
      if (c.as === 'number') {
        if (c.op === 'contains' || c.op === 'not_contains') {
          fail(`${at}.op`, `Branch step "${step.id}" compares as a number in ${label} but uses "${c.op}"; a number is compared with ==, !=, >, <, >= or <=.`)
        }
        if (c.ignoreCase === true) {
          fail(`${at}.ignoreCase`, `Branch step "${step.id}" ignores case in ${label}, which compares numbers.`)
        }
        if (!c.right.includes('{{') && !readNumber(c.right, c.decimal ?? '.').ok) {
          fail(`${at}.right`, `Branch step "${step.id}" compares as a number in ${label} with "${c.right}", which is not a number.`)
        }
      }
    }
  })
  return issues
}

/** Where a step's templates are read, and whether an empty text is fine there (a saved row, a comparison). */
function templateSurfaces(step: WorkflowStep): { path: string; template: string; allowsEmpty: boolean }[] {
  const out: { path: string; template: string; allowsEmpty: boolean }[] = []
  const add = (path: string, template: string | undefined, allowsEmpty = false): void => {
    if (template !== undefined) out.push({ path, template, allowsEmpty })
  }
  if (step.type === 'navigate' || step.type === 'tab') add('.url', step.url)
  if (step.type === 'type' || step.type === 'select' || step.type === 'check') add('.value', step.value)
  if (step.type === 'download' || step.type === 'save_page') add('.saveAs', step.saveAs)
  if (step.type === 'collect') {
    add('.saveAs', step.saveAs)
    for (const [column, template] of Object.entries(step.values ?? {})) add(`.values.${column}`, template, true)
  }
  if (step.type === 'output') {
    add('.subject', step.subject)
    add('.path', step.path)
  }
  if (step.type === 'branch') {
    add('.left', step.left, true)
    add('.right', step.right, true)
    for (const join of ['all', 'any'] as const) {
      ;(step[join] ?? []).forEach((c, i) => {
        add(`.${join}[${i}].left`, c.left, true)
        add(`.${join}[${i}].right`, c.right, true)
      })
    }
  }
  if (step.type === 'loop' && step.while !== undefined) {
    add('.while.left', step.while.left, true)
    add('.while.right', step.while.right, true)
  }
  if (step.type === 'transform') {
    for (const [key, arg] of Object.entries(step.args)) add(`.args.${key}`, typeof arg === 'string' ? arg : undefined)
  }
  const expect = 'expect' in step ? step.expect : undefined
  if (expect !== undefined) {
    add('.expect.textVisible', expect.textVisible)
    add('.expect.fieldEquals', expect.fieldEquals)
    add('.expect.elementPresent', expect.elementPresent)
  }
  return out
}

/** The variable a step sets, if any. */
function setVariable(step: WorkflowStep): string | undefined {
  if (step.type === 'extract' || step.type === 'transform') return step.set
  return undefined
}

/**
 * PATHS_INVALID (task 2.4 of add-condition-paths-tabs-and-google-files, design
 * decision 3): the two paths of a branch are contiguous blocks directly behind
 * it, share no step, hold no other branch with paths, stay inside the repeat
 * that holds the branch, and no jump enters them from outside. A value that
 * only one path sets may be used afterwards only where an empty text is fine.
 */
function pathsIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const indexOf = new Map(doc.steps.map((step, index) => [step.id, index]))
  const loops = doc.steps.flatMap((step, index) => (step.type === 'loop' ? [{ step, index }] : []))
  const blocksOf = new Map<number, ReturnType<typeof pathBlocks>>()

  doc.steps.forEach((step, index) => {
    if (step.type !== 'branch' || step.paths === undefined) return
    const fail = (path: string, message: string): void => {
      issues.push({ code: 'PATHS_INVALID', path: `steps[${index}]${path}`, stepId: step.id, message })
    }
    const thenIds = step.paths.then
    const elseIds = step.paths.else ?? []
    const seen = new Set<string>()
    let listsFine = true
    for (const [side, ids] of [['then', thenIds], ['else', elseIds]] as const) {
      ids.forEach((id, at) => {
        if (!indexOf.has(id)) {
          fail(`.paths.${side}[${at}]`, `Branch step "${step.id}" lists unknown step "${id}" in its "${side}" path.`)
          listsFine = false
        } else if (seen.has(id)) {
          const other = thenIds.includes(id) && elseIds.includes(id) ? 'both paths' : 'its paths twice'
          fail(`.paths.${side}[${at}]`, `Branch step "${step.id}" lists step "${id}" in ${other}; a step belongs to one path only.`)
          listsFine = false
        }
        seen.add(id)
      })
    }
    if (!listsFine) return
    const blocks = pathBlocks(doc, index)
    blocksOf.set(index, blocks)
    if (blocks === undefined) {
      fail('.paths', `Branch step "${step.id}" lists path steps that do not directly follow it in order: first the "then" path, then the "else" path.`)
      return
    }
    if (step.thenStep !== thenIds[0]) {
      fail('.thenStep', `Branch step "${step.id}" jumps to "${step.thenStep}" but its first path starts with "${thenIds[0]}".`)
    }
    if (elseIds.length > 0 && step.elseStep !== elseIds[0]) {
      fail('.elseStep', `Branch step "${step.id}" must jump to "${elseIds[0]}", the first step of its other path.`)
    }
    if (elseIds.length === 0 && step.elseStep !== undefined) {
      fail('.elseStep', `Branch step "${step.id}" has no other path but jumps to "${step.elseStep}" when the condition is not met.`)
    }
    const inside = new Set([...thenIds, ...elseIds])
    // A repeat that holds the branch holds its paths too.
    for (const { step: loop } of loops) {
      if (loop.steps.includes(step.id)) {
        const outside = [...inside].find((id) => !loop.steps.includes(id))
        if (outside !== undefined) {
          fail('.paths', `Branch step "${step.id}" is in the repeat "${loop.id}" but its path step "${outside}" is not.`)
        }
      } else if (inside.has(loop.id) || loop.steps.some((id) => inside.has(id))) {
        // A repeat inside a path: wholly inside one block, and not inside another repeat.
        const whole = [thenIds, elseIds].some((ids) => ids.includes(loop.id) && loop.steps.every((id) => ids.includes(id)))
        if (!whole) {
          fail('.paths', `Branch step "${step.id}" has a path that holds only a part of the repeat "${loop.id}".`)
        }
        if (loops.some(({ step: outer }) => outer.steps.includes(step.id))) {
          fail('.paths', `Branch step "${step.id}" has a repeat ("${loop.id}") in a path inside another repeat; a run holds one repeat at a time.`)
        }
      }
    }
  })

  // No branch with paths inside a path, and no jump into a path.
  const entries = [...blocksOf.entries()].flatMap(([branchIndex, blocks]) => (blocks === undefined ? [] : [{ branchIndex, blocks }]))
  for (const { branchIndex, blocks } of entries) {
    const first = branchIndex + 1
    const last = blocks.exit - 1
    doc.steps.forEach((other, otherIndex) => {
      if (other.type !== 'branch') return
      if (other.paths !== undefined && otherIndex >= first && otherIndex <= last) {
        issues.push({
          code: 'PATHS_INVALID',
          path: `steps[${otherIndex}].paths`,
          stepId: other.id,
          message: `Branch step "${other.id}" has two paths inside a path of "${(doc.steps[branchIndex] as { id: string }).id}"; a condition with two paths cannot sit inside another one.`,
        })
      }
      if (otherIndex === branchIndex) return
      for (const key of ['thenStep', 'elseStep'] as const) {
        const target = other[key]
        const targetIndex = target === undefined ? undefined : indexOf.get(target)
        if (targetIndex === undefined || targetIndex < first || targetIndex > last) continue
        const sameBlock = (blockRange: [number, number] | undefined): boolean =>
          blockRange !== undefined &&
          otherIndex >= blockRange[0] && otherIndex <= blockRange[1] &&
          targetIndex >= blockRange[0] && targetIndex <= blockRange[1]
        if (!sameBlock(blocks.thenRange) && !sameBlock(blocks.elseRange)) {
          issues.push({
            code: 'PATHS_INVALID',
            path: `steps[${otherIndex}].${key}`,
            stepId: other.id,
            message: `Branch step "${other.id}" jumps to "${target}", which is inside a path of "${(doc.steps[branchIndex] as { id: string }).id}"; a path is entered only through its condition.`,
          })
        }
      }
    })
  }

  // A value only one path sets is empty after the other: fine in a row or a comparison, nowhere else.
  for (const { branchIndex, blocks } of entries) {
    const branch = doc.steps[branchIndex] as { id: string }
    const setsIn = (range: [number, number] | undefined): Set<string> => {
      const names = new Set<string>()
      if (range === undefined) return names
      for (let i = range[0]; i <= range[1]; i++) {
        const name = setVariable(doc.steps[i] as WorkflowStep)
        if (name !== undefined) names.add(name)
      }
      return names
    }
    const before = new Set<string>()
    for (let i = 0; i < branchIndex; i++) {
      const name = setVariable(doc.steps[i] as WorkflowStep)
      if (name !== undefined) before.add(name)
    }
    const fromThen = setsIn(blocks.thenRange)
    const fromElse = setsIn(blocks.elseRange)
    const onlyOne = new Set([...fromThen, ...fromElse].filter((name) => !before.has(name) && !(fromThen.has(name) && fromElse.has(name))))
    for (let i = blocks.exit; i < doc.steps.length && onlyOne.size > 0; i++) {
      const later = doc.steps[i] as WorkflowStep
      for (const surface of templateSurfaces(later)) {
        if (surface.allowsEmpty) continue
        for (const name of extractPlaceholderNames(surface.template)) {
          if (!onlyOne.has(name)) continue
          issues.push({
            code: 'PATHS_INVALID',
            path: `steps[${i}]${surface.path}`,
            stepId: later.id,
            message: `Step "${later.id}" uses {{${name}}}, which only one path of "${branch.id}" sets; after the paths it may be empty, so it can only be used in a saved row or a comparison.`,
          })
        }
      }
      const name = setVariable(later)
      if (name !== undefined) onlyOne.delete(name)
    }
  }
  return issues
}

/**
 * TAB_INVALID (task 4.1 of add-condition-paths-tabs-and-google-files, design
 * decision 7): tab names are plain and at most five in all; a switch without an
 * address needs the tab opened on EVERY way to it; and a repeat or the paths of
 * a condition end in the tab they began in. Computed over the flat list in one
 * forward pass (a repeat's way back is not followed: its end is compared with
 * its start instead).
 */
function tabIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const names = new Set<string>([MAIN_TAB])
  doc.steps.forEach((step, index) => {
    if (step.type !== 'tab') return
    if (!tabNamePattern.test(step.name)) {
      issues.push({ code: 'TAB_INVALID', path: `steps[${index}].name`, stepId: step.id, message: `Tab step "${step.id}" names its tab "${step.name}"; a name is 1 to 30 letters, digits, spaces, "_" or "-".` })
    }
    names.add(step.name)
  })
  if (names.size > MAX_TABS) {
    const extra = doc.steps.find((step) => step.type === 'tab' && ![...names].slice(0, MAX_TABS).includes(step.name))
    issues.push({ code: 'TAB_INVALID', path: 'steps', stepId: extra?.id, message: `The workflow uses ${names.size} tabs; at most ${MAX_TABS} (including "${MAIN_TAB}") are allowed.` })
  }
  if (!doc.steps.some((step) => step.type === 'tab')) return issues

  type Flow = { opened: Set<string>; active: string | null }
  const indexOf = new Map(doc.steps.map((step, index) => [step.id, index]))
  const inFlow: (Flow | undefined)[] = doc.steps.map(() => undefined)
  const outFlow: (Flow | undefined)[] = doc.steps.map(() => undefined)
  const merge = (to: number, flow: Flow): void => {
    const current = inFlow[to]
    if (current === undefined) {
      inFlow[to] = { opened: new Set(flow.opened), active: flow.active }
      return
    }
    current.opened = new Set([...current.opened].filter((name) => flow.opened.has(name)))
    if (current.active !== flow.active) current.active = null
  }
  inFlow[0] = { opened: new Set([MAIN_TAB]), active: MAIN_TAB }
  const reported = new Set<string>()
  doc.steps.forEach((step, index) => {
    const flow = inFlow[index]
    if (flow === undefined) return
    let out: Flow = { opened: new Set(flow.opened), active: flow.active }
    if (step.type === 'tab') {
      if (step.url === undefined && !flow.opened.has(step.name) && !reported.has(step.id)) {
        reported.add(step.id)
        issues.push({ code: 'TAB_INVALID', path: `steps[${index}].name`, stepId: step.id, message: `Tab step "${step.id}" goes to the tab "${step.name}", which is not opened on every way to this step.` })
      }
      if (step.url !== undefined) out.opened.add(step.name)
      out = { opened: out.opened, active: step.name }
    }
    outFlow[index] = out
    const next = stepAfterPath(doc, index, index + 1)
    const targets = new Set<number>()
    if (step.type === 'branch') {
      for (const id of [step.thenStep, step.elseStep]) {
        const at = id === undefined ? undefined : indexOf.get(id)
        if (at !== undefined && at > index) targets.add(at)
      }
      if (step.elseStep === undefined) targets.add(next)
    } else {
      targets.add(next)
      if (step.type === 'loop') {
        let exit = index + 1
        while (exit < doc.steps.length && step.steps.includes((doc.steps[exit] as WorkflowStep).id)) exit += 1
        targets.add(exit)
      }
    }
    for (const target of targets) if (target < doc.steps.length) merge(target, out)
  })

  const label = (flow: Flow | undefined): string | null | undefined => flow?.active
  doc.steps.forEach((step, index) => {
    const start = inFlow[index]
    if (step.type === 'loop') {
      const last = indexOf.get(step.steps[step.steps.length - 1] ?? '')
      if (last !== undefined && last > index && label(outFlow[last]) !== undefined && label(start) !== undefined && label(outFlow[last]) !== label(start)) {
        issues.push({ code: 'TAB_INVALID', path: `steps[${index}]`, stepId: step.id, message: `The repeat "${step.id}" ends in another tab than it began in; the next item would start in the wrong tab.` })
      }
    }
    if (step.type === 'branch' && step.paths !== undefined) {
      const blocks = pathBlocks(doc, index)
      if (blocks === undefined) return
      const endThen = label(outFlow[blocks.thenRange[1]])
      const endElse = blocks.elseRange === undefined ? label(outFlow[index]) : label(outFlow[blocks.elseRange[1]])
      if (endThen !== undefined && endElse !== undefined && endThen !== endElse) {
        issues.push({ code: 'TAB_INVALID', path: `steps[${index}].paths`, stepId: step.id, message: `The paths of "${step.id}" end in different tabs; the steps after them need one known tab.` })
      }
    }
  })
  return issues
}

function stepRefIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const ids = new Set(doc.steps.map((step) => step.id))
  doc.steps.forEach((step, index) => {
    if (step.type === 'branch') {
      if (!ids.has(step.thenStep)) {
        issues.push({
          code: 'STEP_REF_UNKNOWN',
          path: `steps[${index}].thenStep`,
          stepId: step.id,
          message: `Branch step "${step.id}" jumps to unknown step "${step.thenStep}".`,
        })
      }
      if (step.elseStep !== undefined && !ids.has(step.elseStep)) {
        issues.push({
          code: 'STEP_REF_UNKNOWN',
          path: `steps[${index}].elseStep`,
          stepId: step.id,
          message: `Branch step "${step.id}" jumps to unknown step "${step.elseStep}".`,
        })
      }
    }
    if (step.type === 'loop') {
      step.steps.forEach((ref, refIndex) => {
        if (!ids.has(ref)) {
          issues.push({
            code: 'STEP_REF_UNKNOWN',
            path: `steps[${index}].steps[${refIndex}]`,
            stepId: step.id,
            message: `Loop step "${step.id}" references unknown step "${ref}".`,
          })
        }
      })
    }
  })
  return issues
}

/** The step types whose captured file an email notice may attach. */
const ATTACHABLE_STEP_TYPES = ['download', 'save_page'] as const

function isAttachableStep(step: WorkflowStep): boolean {
  return (ATTACHABLE_STEP_TYPES as readonly string[]).includes(step.type)
}

/**
 * ATTACH_INVALID: an `output` step's `attach` must name one EARLIER
 * `download` or `save_page` step whose file the notice email carries, and
 * only an `email_notice` output may declare it at all. The JSON Schema keeps
 * `attach` a plain optional string (superset direction), so all four ways to
 * get this wrong — a non-email output, an unknown id, a step of another type,
 * a later or self reference — are caught here.
 */
function attachIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const indexById = new Map<string, number>()
  doc.steps.forEach((step, index) => {
    indexById.set(step.id, index)
  })
  doc.steps.forEach((step, index) => {
    if (step.type !== 'output' || step.attach === undefined) return
    const path = `steps[${index}].attach`
    if (step.kind !== 'email_notice') {
      issues.push({
        code: 'ATTACH_INVALID',
        path,
        stepId: step.id,
        message: `Output step "${step.id}" declares attach "${step.attach}" but its kind is "${step.kind}"; only an email_notice output attaches a file to the notice email.`,
      })
      return
    }
    const attachIndex = indexById.get(step.attach)
    if (attachIndex === undefined) {
      issues.push({
        code: 'ATTACH_INVALID',
        path,
        stepId: step.id,
        message: `Output step "${step.id}" attaches "${step.attach}", but no step with that id exists; an attachment must name one download or save_page step of this workflow.`,
      })
      return
    }
    const referenced = doc.steps[attachIndex]
    if (referenced === undefined || !isAttachableStep(referenced)) {
      issues.push({
        code: 'ATTACH_INVALID',
        path,
        stepId: step.id,
        message: `Output step "${step.id}" attaches "${step.attach}", which is not a download or save_page step; an attachment must name one download or save_page step that captured a file.`,
      })
      return
    }
    if (attachIndex >= index) {
      issues.push({
        code: 'ATTACH_INVALID',
        path,
        stepId: step.id,
        message: `Output step "${step.id}" attaches "${step.attach}", which is not an earlier download or save_page step; an attachment must name one download or save_page step that runs before the email notice.`,
      })
    }
  })
  return issues
}

/** The step types `cases.item` may name: the steps that can pick an item off the page (task 1.1 of add-readiness-check). */
const ITEM_STEP_TYPES = ['download', 'extract', 'click'] as const

function isItemStep(step: WorkflowStep): boolean {
  return (ITEM_STEP_TYPES as readonly string[]).includes(step.type)
}

/**
 * CASES_ITEM_INVALID (task 1.1 of add-readiness-check): `cases.item` names THE
 * step that picks the item to fetch, so it must point at one EXISTING
 * download, extract or click step. A navigate step only opens a page — it
 * cannot find nothing or find several — and a missing id answers nothing at
 * all. Like ATTACH_INVALID, this is a step-reference rule, so it stays out of
 * the generated JSON Schema (superset direction).
 */
function casesItemIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const item = doc.cases?.item
  if (item === undefined) return issues
  const index = doc.steps.findIndex((step) => step.id === item)
  if (index === -1) {
    issues.push({
      code: 'CASES_ITEM_INVALID',
      path: 'cases.item',
      message: `cases.item names "${item}", but no step with that id exists; the item must name one download, extract or click step of this workflow.`,
    })
    return issues
  }
  const referenced = doc.steps[index]
  if (referenced === undefined || !isItemStep(referenced)) {
    issues.push({
      code: 'CASES_ITEM_INVALID',
      path: 'cases.item',
      message: `cases.item names "${item}", which is not a download, extract or click step; the item must name the step that picks the item to fetch.`,
    })
  }
  return issues
}

/** Strips `{{...}}` tokens, then checks the URL's host against the declared domains. */
function domainIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const domains = doc.permissions.domains.map((domain) => domain.toLowerCase())
  const hostAllowed = (host: string): boolean =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`))

  doc.steps.forEach((step, index) => {
    if (step.type !== 'navigate' && !(step.type === 'tab' && step.url !== undefined)) return
    const stepUrl = step.url as string
    // The way back to the current result page: the address is only known at run
    // time, where the site boundary applies as for every navigate.
    if (/^\{\{\s*[A-Za-z_][A-Za-z0-9_]*_page_url\s*\}\}$/.test(stepUrl.trim())) return
    const stripped = stepUrl.replace(/\{\{\s*[^{}]*\s*\}\}/g, '')
    let host = ''
    try {
      host = new URL(stripped).hostname.toLowerCase()
    } catch {
      host = ''
    }
    if (host === '' || !hostAllowed(host)) {
      issues.push({
        code: 'DOMAIN_MISMATCH',
        path: `steps[${index}].url`,
        stepId: step.id,
        message: `Step "${step.id}" navigates to "${stepUrl}", whose host is not declared in permissions.domains (${domains.join(', ')}).`,
      })
    }
  })
  return issues
}

/** Every `{{name}}` on the contract's scan surfaces must resolve to a declared input or an earlier `transform` variable. */
function placeholderIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const scan = (value: string | undefined, path: string, stepId: string | undefined, available: Set<string>) => {
    if (value === undefined) return
    for (const name of extractPlaceholderNames(value)) {
      if (!available.has(name)) {
        issues.push({
          code: 'PLACEHOLDER_UNKNOWN',
          path,
          stepId,
          message: `Placeholder {{${name}}} at ${path} does not name a declared input or a value set by an earlier transform step.`,
        })
      }
    }
  }

  const available = new Set(Object.keys(doc.inputs))
  scan(doc.idempotencyKey, 'idempotencyKey', undefined, available)

  doc.steps.forEach((step, index) => {
    const at = (suffix: string) => `steps[${index}]${suffix}`
    // `target.within.containsText` is a placeholder surface too (design
    // decision 3 of harden-run-correctness): the container's text is built
    // from the same inputs as everything else.
    const target = 'target' in step ? step.target : undefined
    if (target?.within !== undefined) {
      scan(target.within.containsText, at('.target.within.containsText'), step.id, available)
    }
    target?.locators.forEach((locator, locatorIndex) => {
      const item = parseItemLocator(locator)
      if (item !== null) scan(item.position, at(`.target.locators[${locatorIndex}]`), step.id, available)
    })
    if (step.type === 'loop' && (step.over !== undefined || step.each !== undefined)) available.add(`${step.id}_item`)
    if (step.type === 'loop' && step.each !== undefined) available.add(`${step.id}${PAGE_URL_VARIABLE_SUFFIX}`)
    if (step.type === 'navigate' || step.type === 'tab') scan(step.url, at('.url'), step.id, available)
    if (step.type === 'type' || step.type === 'select' || step.type === 'check') {
      scan(step.value, at('.value'), step.id, available)
    }
    if (step.type === 'download' || step.type === 'save_page') {
      scan(step.saveAs, at('.saveAs'), step.id, available)
    }
    if (step.type === 'collect') {
      scan(step.saveAs, at('.saveAs'), step.id, available)
      // `{{page_url}}` is the open page's address and is valid in a row only.
      const inRow = new Set([...available, PAGE_URL_PLACEHOLDER, RUN_DATE_PLACEHOLDER])
      // A Sheet is filled while the run goes on: a row may name a value a LATER step reads.
      if (step.to === 'google_sheet') {
        for (const later of doc.steps.slice(index + 1)) {
          if (later.type === 'extract') inRow.add(later.set ?? later.id)
          else if (later.type === 'transform') inRow.add(later.set)
        }
      }
      for (const [column, template] of Object.entries(step.values ?? {})) {
        scan(template, at(`.values.${column}`), step.id, inRow)
      }
    }
    if (step.type === 'output') {
      scan(step.subject, at('.subject'), step.id, available)
      scan(step.path, at('.path'), step.id, available)
    }
    if (step.type === 'branch') {
      scan(step.left, at('.left'), step.id, available)
      scan(step.right, at('.right'), step.id, available)
      for (const join of ['all', 'any'] as const) {
        ;(step[join] ?? []).forEach((c, i) => {
          scan(c.left, at(`.${join}[${i}].left`), step.id, available)
          scan(c.right, at(`.${join}[${i}].right`), step.id, available)
        })
      }
    }
    if (step.type === 'loop' && step.while !== undefined) {
      scan(step.while.left, at('.while.left'), step.id, available)
      scan(step.while.right, at('.while.right'), step.id, available)
    }
    if (step.type === 'transform') {
      for (const [key, arg] of Object.entries(step.args)) {
        scan(typeof arg === 'string' ? arg : undefined, at(`.args.${key}`), step.id, available)
      }
      // The variable becomes available to steps after this one, not to its own args.
      available.add(step.set)
    }
    const expect = 'expect' in step ? step.expect : undefined
    if (expect !== undefined) {
      scan(expect.textVisible, at('.expect.textVisible'), step.id, available)
      scan(expect.fieldEquals, at('.expect.fieldEquals'), step.id, available)
      scan(expect.elementPresent, at('.expect.elementPresent'), step.id, available)
    }
    // The extracted value becomes available to steps after this one (the
    // engine stores it under `set` when declared, under the step id otherwise).
    if (step.type === 'extract' && step.set !== undefined) {
      available.add(step.set)
    }
  })
  return issues
}

/**
 * IDEMPOTENCY_KEY_NOT_TIME_RELATIVE (design decision 4 of
 * harden-run-correctness): a key exists to tell one occurrence's result from
 * the next, so at least one of its placeholders must name an input whose
 * default changes with the due time (`previous_month` today — one registry
 * with `isTimeRelativeDefault`, the same set the catch-up derivation reads).
 * A key built only from fixed values is the SAME key every month, so the
 * first success would silently suppress every later run. A workflow that
 * fetches "the current report" simply declares no key.
 */
function idempotencyKeyIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  // The time-relative key rule is a FETCH rule (add-watch-workflows: it must
  // not apply to Watch). A Watch document may not declare a key at all —
  // IDEMPOTENCY_KEY_FORBIDDEN covers that, so this pass stays out of the way.
  if (doc.kind === 'watch') return issues
  const key = doc.idempotencyKey
  if (key === undefined) return issues
  const changesWithTime = extractPlaceholderNames(key).some((name) => {
    const input = doc.inputs[name]
    return input !== undefined && isTimeRelativeDefault(input)
  })
  if (!changesWithTime) {
    issues.push({
      code: 'IDEMPOTENCY_KEY_NOT_TIME_RELATIVE',
      path: 'idempotencyKey',
      message: `Idempotency key "${key}" does not change with the due time: none of its placeholders names an input with a time-relative default (today that is "previous_month" on a month input). Declare no idempotencyKey, or build the key from a time-relative input so each occurrence gets its own.`,
    })
  }
  return issues
}

function lateWindowIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const trigger = doc.trigger
  if (trigger !== undefined && trigger.lateRunDays !== undefined && trigger.lateRunHours !== undefined) {
    issues.push({
      code: 'LATE_WINDOW_CONFLICT',
      path: 'trigger',
      message:
        'trigger declares both lateRunDays and lateRunHours; declare exactly one of the two (neither means a window until the next occurrence, at most 7 days).',
    })
  }
  return issues
}

/** Shared pass: declared input names and defaults, for workflows and recordings alike. */
function inputIssues(doc: ValidationFragment): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const [name, input] of Object.entries(doc.inputs)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      issues.push({
        code: 'INPUT_NAME_INVALID',
        path: `inputs.${name}`,
        message: `Input name "${name}" must be a placeholder-safe name (letters, digits, underscore).`,
      })
    }
    if (RESERVED_ROW_NAMES.includes(name)) {
      issues.push({
        code: 'INPUT_NAME_INVALID',
        path: `inputs.${name}`,
        message: `Input name "${name}" is reserved: {{${PAGE_URL_PLACEHOLDER}}} is the address of the open page and {{${RUN_DATE_PLACEHOLDER}}} the day the run started, in a row.`,
      })
    }
    if (input.default === 'previous_month' && input.type !== 'month') {
      issues.push({
        code: 'INPUT_DEFAULT_INVALID',
        path: `inputs.${name}.default`,
        message: `Input "${name}" is of type "${input.type}"; the default "previous_month" is only valid for month inputs.`,
      })
    }
  }
  return issues
}

/**
 * COMPARE_INVALID (add-watch-workflows tasks 1.2; design decisions 1, 4 and
 * 6). A `fetch` document must not contain a `compare` step; a `watch`
 * document must contain exactly one, whose `source` names a variable an
 * EARLIER `extract` step filled with a list or table — a scoped extract,
 * whose `target.within` container is the list/table marker the interpreter
 * reads rows from. A `key` naming item fields is only valid for a TABLE
 * source (a `table`/`grid` container, whose rows carry named fields); a list
 * source identifies items by their whole text. Whether each named key field
 * exists in the read table is a property of the page (its column headers),
 * not of the document, so the compare executor checks it at run time (task
 * 2.2); everything the document itself can know is checked here, naming the
 * compare step.
 */
function compareIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const compares = doc.steps
    .map((step, index) => ({ step, index }))
    .filter((entry): entry is { step: CompareStep; index: number } => entry.step.type === 'compare')

  if (doc.kind === 'fetch') {
    compares.forEach(({ step, index }) => {
      issues.push({
        code: 'COMPARE_INVALID',
        path: `steps[${index}]`,
        stepId: step.id,
        message: `Step "${step.id}" is a compare step, but only a watch workflow compares what it reads with a saved copy; a fetch workflow must not contain one.`,
      })
    })
    return issues
  }

  if (compares.length === 0) {
    issues.push({
      code: 'COMPARE_INVALID',
      path: 'steps',
      message: 'A watch workflow must contain exactly one compare step; this document has none.',
    })
    return issues
  }
  compares.slice(1).forEach(({ step, index }) => {
    issues.push({
      code: 'COMPARE_INVALID',
      path: `steps[${index}]`,
      stepId: step.id,
      message: `Step "${step.id}" is a second compare step; a watch workflow must contain exactly one.`,
    })
  })

  compares.forEach(({ step, index }) => {
    const fill = resolveCompareSource(doc, step)
    if (fill === null) {
      issues.push({
        code: 'COMPARE_INVALID',
        path: `steps[${index}].source`,
        stepId: step.id,
        message: `Compare step "${step.id}" reads source "${step.source}", which no earlier extract step fills; a compare must watch a list or table that an earlier extract step reads.`,
      })
      return
    }
    if (fill.step.target.within === undefined) {
      issues.push({
        code: 'COMPARE_INVALID',
        path: `steps[${index}].source`,
        stepId: step.id,
        message: `Compare step "${step.id}" reads source "${step.source}" from extract step "${fill.step.id}", which reads a single value; a compare must watch a list or table, so give that extract step a container scope (target.within).`,
      })
      return
    }
    if (step.key !== undefined && !isTableSource(fill.step.target.within)) {
      issues.push({
        code: 'COMPARE_INVALID',
        path: `steps[${index}].key`,
        stepId: step.id,
        message: `Compare step "${step.id}" declares key fields, but its source "${step.source}" is a list (a ${fill.step.target.within.role} container) whose items are plain text; a key naming fields is only valid for a table source (a table or grid container, whose rows carry named fields).`,
      })
    }
  })
  return issues
}

/**
 * The collection's column names as the document declares them: the named
 * `columns`, or the keys of `values`. Null for a table source without
 * `columns` — its headers are a property of the page, not of the document.
 */
export function declaredCollectColumns(step: CollectStep): string[] | null {
  if (step.columns !== undefined) return step.columns.map((column) => column.name)
  if (step.values !== undefined) return Object.keys(step.values)
  return null
}

/** True when `saveAs` is a plain relative path inside Downloads: no drive, no leading slash, no `..`. */
function isRelativeDownloadsPath(path: string): boolean {
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return false
  return !path.split(/[\\/]/).some((part) => part === '..')
}

/**
 * COLLECT_INVALID (add-workflow-memory task 1.2; design decision 4). A
 * `collect` step belongs to a `fetch` document, has exactly one row source
 * (`source`, a list or table an earlier `extract` read, or `values`), declares
 * columns that are readable (a table header or row locators, never both), a
 * `key` that names declared columns, and a `saveAs` that stays inside
 * Downloads. What only the page knows (that a key header exists in a table
 * with no declared `columns`) is checked at run time.
 */
function collectIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const seenFiles = new Map<string, string>()
  doc.steps.forEach((step, index) => {
    if (step.type !== 'collect') return
    const fail = (suffix: string, message: string): void => {
      issues.push({ code: 'COLLECT_INVALID', path: `steps[${index}]${suffix}`, stepId: step.id, message })
    }
    if (doc.kind !== 'fetch') {
      fail('', `Step "${step.id}" is a collect step, but only a fetch workflow collects data; a watch workflow must not contain one.`)
      return
    }
    if ((step.source === undefined) === (step.values === undefined)) {
      fail(
        '',
        step.source === undefined
          ? `Collect step "${step.id}" declares no row source; declare exactly one of "source" (a list or table) or "values".`
          : `Collect step "${step.id}" declares both "source" and "values"; declare exactly one row source.`,
      )
      return
    }

    let tableSource = false
    if (step.source !== undefined) {
      const fills = doc.steps.slice(0, index).filter(
        (candidate): candidate is Extract<WorkflowStep, { type: 'extract' }> =>
          candidate.type === 'extract' && extractFillName(candidate) === step.source,
      )
      const fill = fills[fills.length - 1]
      if (fill === undefined) {
        fail('.source', `Collect step "${step.id}" reads source "${step.source}", which no earlier extract step fills; a collect must read a list or table that an earlier extract step reads.`)
      } else if (fill.target.within === undefined) {
        fail('.source', `Collect step "${step.id}" reads source "${step.source}" from extract step "${fill.id}", which reads a single value; give that extract step a container scope (target.within) so it reads a list or table.`)
      } else {
        tableSource = isTableSource(fill.target.within)
        if (!tableSource && step.columns === undefined) {
          fail('.columns', `Collect step "${step.id}" reads a list (a ${fill.target.within.role} container) without "columns"; a list must declare columns, each read from locators inside one row.`)
        }
      }
    } else if (step.columns !== undefined) {
      fail('.columns', `Collect step "${step.id}" declares "values", which names its own columns; remove "columns".`)
    }

    const names = new Set<string>()
    step.columns?.forEach((column, columnIndex) => {
      const at = `.columns[${columnIndex}]`
      if (names.has(column.name)) {
        fail(`${at}.name`, `Collect step "${step.id}" names the column "${column.name}" twice; column names must be unique.`)
      }
      names.add(column.name)
      if ((column.field === undefined) === (column.locators === undefined)) {
        fail(at, `Column "${column.name}" of collect step "${step.id}" must declare exactly one of "field" (a table header) or "locators" (inside one row).`)
      }
      if (column.field !== undefined && step.source !== undefined && !tableSource) {
        fail(`${at}.field`, `Column "${column.name}" of collect step "${step.id}" reads a table header, but its source is a list; read it with locators inside one row.`)
      }
      let previousRank = -1
      column.locators?.forEach((locator, locatorIndex) => {
        const parsed = parseLocator(locator)
        if (parsed === null) {
          fail(`${at}.locators[${locatorIndex}]`, `Column "${column.name}" of collect step "${step.id}" uses unknown locator "${locator}". Supported classes: role=, label=, beside=, attr:<name>=, text=, css=, pos=.`)
        } else if (parsed.rank < previousRank) {
          fail(`${at}.locators[${locatorIndex}]`, `Column "${column.name}" of collect step "${step.id}" lists structural locator "${locator}" after a more semantic one; reorder them: role, then label, then attributes, then nearby text, then CSS path and position last.`)
        } else {
          previousRank = parsed.rank
        }
      })
    })

    const declared = declaredCollectColumns(step)
    if (declared !== null) {
      step.key?.forEach((keyName, keyIndex) => {
        if (!declared.includes(keyName)) {
          fail(`.key[${keyIndex}]`, `Collect step "${step.id}" has the key "${keyName}", which is not one of its columns (${declared.join(', ')}).`)
        }
      })
    }

    if (step.to !== undefined) {
      // A Google destination (design decision 12): only the kind is in the document, rows are only added.
      if ((step.mode ?? 'append') !== 'append') {
        fail('.mode', `Collect step "${step.id}" adds its rows to a Google file, which only works in "append" mode; one new file for each run is not possible there.`)
      }
      if (/^[a-z]+:\/\//i.test(step.saveAs) || /google\.com|[/\\]/i.test(step.saveAs)) {
        fail('.saveAs', `Collect step "${step.id}" names its collection "${step.saveAs}"; with a Google destination the name is plain text, never an address or file id (the file is chosen on the device).`)
      }
      if (step.line !== undefined && step.to !== 'google_doc') {
        fail('.line', `Collect step "${step.id}" gives a line template, which only a Google Doc uses.`)
      }
      if (step.line !== undefined && step.to === 'google_doc') {
        const known = new Set([...(declared ?? []), PAGE_URL_PLACEHOLDER])
        for (const name of extractPlaceholderNames(step.line)) {
          if (!known.has(name)) fail('.line', `Collect step "${step.id}" uses {{${name}}} in its line, which is not one of its columns (${(declared ?? []).join(', ')}).`)
        }
      }
      step.numbers?.forEach((name, numberIndex) => {
        if (declared !== null && !declared.includes(name)) {
          fail(`.numbers[${numberIndex}]`, `Collect step "${step.id}" saves "${name}" as a number, which is not one of its columns (${declared.join(', ')}).`)
        }
      })
      step.overwrite?.forEach((name, overwriteIndex) => {
        if (step.to !== 'google_sheet') {
          fail(`.overwrite[${overwriteIndex}]`, `Collect step "${step.id}" may overwrite columns, which only a Google Sheet allows.`)
        } else if (declared !== null && !declared.includes(name)) {
          fail(`.overwrite[${overwriteIndex}]`, `Collect step "${step.id}" may overwrite "${name}", which is not one of its columns (${declared.join(', ')}).`)
        }
      })
      if (step.to === 'google_doc' && step.numbers !== undefined) {
        fail('.numbers', `Collect step "${step.id}" adds lines to a Google Doc, where every value is text; "numbers" is only for a Google Sheet.`)
      }
      return
    }
    if (step.overwrite !== undefined) {
      fail('.overwrite', `Collect step "${step.id}" may overwrite columns, which only a Google Sheet allows.`)
    }
    if (step.line !== undefined || step.numbers !== undefined) {
      fail(step.line !== undefined ? '.line' : '.numbers', `Collect step "${step.id}" declares a Google-only field without a Google destination ("to").`)
    }
    if (!step.saveAs.toLowerCase().endsWith('.csv') || !isRelativeDownloadsPath(step.saveAs)) {
      fail('.saveAs', `Collect step "${step.id}" saves to "${step.saveAs}"; it must be a relative path inside Downloads that ends in .csv, with no ".." part.`)
    }
    if ((step.mode ?? 'append') === 'append' && extractPlaceholderNames(step.saveAs).length > 0) {
      fail('.saveAs', `Collect step "${step.id}" appends to one file, so its saveAs "${step.saveAs}" must not contain a placeholder; use mode "per_run" for a file named by a value.`)
    }
    const other = seenFiles.get(step.saveAs)
    if (other !== undefined) {
      fail('.saveAs', `Collect steps "${other}" and "${step.id}" both save to "${step.saveAs}"; each collect step needs its own file.`)
    } else {
      seenFiles.set(step.saveAs, step.id)
    }
  })
  return issues
}

/** The variables a step can set for `remember.from`: an extract's fill name or a transform's `set`. */
function remembersFromVariable(doc: WorkflowDocument, name: string): boolean {
  return doc.steps.some(
    (step) => (step.type === 'extract' && extractFillName(step) === name) || (step.type === 'transform' && step.set === name),
  )
}

/**
 * REMEMBER_INVALID (add-workflow-memory task 1.2): a remembered input has a
 * fixed default and exactly one way to get its next value; `add` is for
 * number inputs and `from` names a variable some step sets. It lives only in
 * a fetch workflow, and replaces the idempotency key and `catchUp: each`.
 */
function rememberIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const [name, input] of Object.entries(doc.inputs)) {
    const remember = input.remember
    if (remember === undefined) continue
    const path = `inputs.${name}`
    const fail = (suffix: string, message: string): void => {
      issues.push({ code: 'REMEMBER_INVALID', path: `${path}${suffix}`, message })
    }
    if (doc.kind !== 'fetch') {
      fail('.remember', `Input "${name}" is remembered, but only a fetch workflow remembers values; a watch workflow keeps its seen items instead.`)
      continue
    }
    if ((remember.add === undefined) === (remember.from === undefined)) {
      fail('.remember', `Input "${name}" must remember with exactly one of "add" (grow by a whole number) or "from" (a variable a step reads).`)
    }
    if (input.default === undefined || isTimeRelativeDefault(input)) {
      fail('.default', `Remembered input "${name}" needs a fixed default: the value the first run starts with.`)
    }
    if (remember.add !== undefined) {
      if (remember.add === 0) fail('.remember.add', `Input "${name}" adds 0 after each run, which never moves; use a whole number other than 0.`)
      if (input.type !== 'number') fail('.remember.add', `Input "${name}" is of type "${input.type}"; "add" is only valid for number inputs.`)
    }
    if (remember.from !== undefined && !remembersFromVariable(doc, remember.from)) {
      fail('.remember.from', `Input "${name}" remembers the variable "${remember.from}", which no extract or transform step sets.`)
    }
  }
  return issues
}

/** A remembered input replaces the idempotency key and the catch-up of every missed run. */
function rememberCatchUpIssues(doc: WorkflowDocument): ValidationIssue[] {
  if (doc.kind !== 'fetch') return []
  const remembered = Object.entries(doc.inputs).find(([, input]) => input.remember !== undefined)
  if (remembered === undefined) return []
  const issues: ValidationIssue[] = []
  if (doc.idempotencyKey !== undefined) {
    issues.push({
      code: 'IDEMPOTENCY_KEY_FORBIDDEN',
      path: 'idempotencyKey',
      message: `A workflow with the remembered input "${remembered[0]}" must not declare an idempotencyKey ("${doc.idempotencyKey}"); the remembered value tells one run from the next.`,
    })
  }
  if (doc.trigger?.catchUp === 'each') {
    issues.push({
      code: 'CATCH_UP_FORBIDDEN',
      path: 'trigger.catchUp',
      message: `The trigger declares catchUp "each", but the workflow remembers the input "${remembered[0]}"; every missed run would read the same page. Remove the declaration: it catches up once.`,
    })
  }
  return issues
}

/**
 * INCLUDE_CHANGES_INVALID (design decision 7 of add-watch-workflows): only an
 * `email_notice` output may declare `includeChanges` — the changed lines
 * travel inside the notice email; a local file never carries them.
 */
function includeChangesIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'output' || step.includeChanges === undefined) return
    if (step.kind !== 'email_notice') {
      issues.push({
        code: 'INCLUDE_CHANGES_INVALID',
        path: `steps[${index}].includeChanges`,
        stepId: step.id,
        message: `Output step "${step.id}" declares includeChanges but its kind is "${step.kind}"; only an email_notice output may include the changed lines in the notice email.`,
      })
    }
  })
  return issues
}

/**
 * IDEMPOTENCY_KEY_FORBIDDEN (design decision 6 of add-watch-workflows): a
 * Watch workflow must not declare an idempotencyKey — the seen-items store
 * replaces it. Every new item is reported exactly once without one, and a
 * baseline or no-change check is not duplicate work to suppress.
 */
function watchKeyIssues(doc: WorkflowDocument): ValidationIssue[] {
  if (doc.kind !== 'watch' || doc.idempotencyKey === undefined) return []
  return [
    {
      code: 'IDEMPOTENCY_KEY_FORBIDDEN',
      path: 'idempotencyKey',
      message: `A watch workflow must not declare an idempotencyKey ("${doc.idempotencyKey}"); the seen-items store replaces it — each new item is reported exactly once without one.`,
    },
  ]
}

/**
 * CATCH_UP_FORBIDDEN (design decision 6 of add-watch-workflows): a Watch
 * workflow's catch-up policy is always `latest` — a check of a past due time
 * reads today's page anyway, so re-running every missed occurrence is
 * meaningless. Both ways to end up with `each` are rejected: an explicit
 * `trigger.catchUp: "each"` (the issue names the trigger) and the derived
 * `each` a time-relative input default would produce.
 */
function watchCatchUpIssues(doc: WorkflowDocument): ValidationIssue[] {
  if (doc.kind !== 'watch') return []
  const issues: ValidationIssue[] = []
  if (doc.trigger?.catchUp === 'each') {
    issues.push({
      code: 'CATCH_UP_FORBIDDEN',
      path: 'trigger.catchUp',
      message:
        'The trigger declares catchUp "each"; a watch workflow always catches up latest — a check of a past due time reads today\'s page anyway, so missed occurrences must not each run. Remove the declaration.',
    })
    return issues
  }
  if (effectiveCatchUp(doc) === 'each') {
    const name = Object.keys(doc.inputs).find((candidate) => {
      const input = doc.inputs[candidate]
      return input !== undefined && isTimeRelativeDefault(input)
    })
    issues.push({
      code: 'CATCH_UP_FORBIDDEN',
      path: `inputs.${name ?? ''}`,
      message: `Input "${name}" defaults to a time-relative value, which derives the catch-up policy "each"; a watch workflow always catches up latest — a check of a past due time reads today's page anyway. Give the input a fixed default or none.`,
    })
  }
  return issues
}

/** Shared pass: unique step ids, for workflows and recordings alike. */
function duplicateIdIssues(doc: ValidationFragment): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const seen = new Set<string>()
  doc.steps.forEach((step, index) => {
    if (seen.has(step.id)) {
      issues.push({
        code: 'DUPLICATE_STEP_ID',
        path: `steps[${index}].id`,
        stepId: step.id,
        message: `Step id "${step.id}" is used more than once; step ids must be unique.`,
      })
    }
    seen.add(step.id)
  })
  return issues
}

function semanticIssues(doc: WorkflowDocument): ValidationIssue[] {
  return [
    ...compareIssues(doc),
    ...collectIssues(doc),
    ...rememberIssues(doc),
    ...rememberCatchUpIssues(doc),
    ...duplicateIdIssues(doc),
    ...pageStepIssues(doc),
    ...effectIssues(doc),
    ...locatorIssues(doc),
    ...loopCapIssues(doc),
    ...loopEachIssues(doc),
    ...loopPagesIssues(doc),
    ...loopPauseIssues(doc),
    ...loopNestedIssues(doc),
    ...targetItemIssues(doc),
    ...branchIssues(doc),
    ...pathsIssues(doc),
    ...tabIssues(doc),
    ...reservedVariableIssues(doc),
    ...stepRefIssues(doc),
    ...attachIssues(doc),
    ...includeChangesIssues(doc),
    ...casesItemIssues(doc),
    ...domainIssues(doc),
    ...placeholderIssues(doc),
    ...idempotencyKeyIssues(doc),
    ...watchKeyIssues(doc),
    ...watchCatchUpIssues(doc),
    ...lateWindowIssues(doc),
    ...inputIssues(doc),
  ]
}

/** Validates a workflow document: structural (zod) first, then the semantic passes. */
export function validateWorkflow(input: unknown): ValidationResult {
  const parsed = workflowDocumentSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((issue) => mapStructuralIssue(issue, input)) }
  }
  const errors = semanticIssues(parsed.data)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, doc: parsed.data }
}

// ---------------------------------------------------------------------------
// Recording validation (add-recorder tasks 1.1; design decision 1)
// ---------------------------------------------------------------------------

/**
 * The capture candidates (`capture.locators[].locator`) follow the SAME
 * locator classes and ranked order as `target.locators`; `locatorIssues`
 * above already covers the target surface.
 */
function captureLocatorIssues(doc: RecordingDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    let previousRank = -1
    step.capture.locators.forEach((candidate, locatorIndex) => {
      const parsed = parseLocator(candidate.locator)
      if (parsed === null) {
        issues.push({
          code: 'LOCATOR_UNKNOWN',
          path: `steps[${index}].capture.locators[${locatorIndex}].locator`,
          stepId: step.id,
          message: `Step "${step.id}" captured unknown locator "${candidate.locator}". Supported classes: role=, label=, beside=, attr:<name>=, text=, css=, pos=.`,
        })
        return
      }
      if (parsed.rank < previousRank) {
        issues.push({
          code: 'LOCATOR_ORDER',
          path: `steps[${index}].capture.locators[${locatorIndex}].locator`,
          stepId: step.id,
          message: `Step "${step.id}" captured structural locator "${candidate.locator}" (${parsed.kind}) after a more semantic one; candidates are stored in ranked order: role, then label, then attributes, then nearby text, then CSS path and position last.`,
        })
        return
      }
      previousRank = parsed.rank
    })
  })
  return issues
}

/**
 * MONEY_WRITE_LOCKED (task 3.3): money-moving wording locked the effect to
 * "write" at capture time, so a stored step cannot claim another effect.
 */
function moneyWriteLockedIssues(doc: RecordingDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step, index) => {
    if (step.capture.moneyLocked !== true || step.capture.effect === 'write') return
    issues.push({
      code: 'MONEY_WRITE_LOCKED',
      path: `steps[${index}].capture.effect`,
      stepId: step.id,
      message: `Step "${step.id}" moved money, which locked its effect to "write"; the stored effect must be "write", not "${step.capture.effect ?? 'none'}".`,
    })
  })
  return issues
}

/**
 * Semantic passes for a recording. Deliberately NOT enforced here (capture
 * records what happened, it does not declare a runnable plan — design
 * decision 1):
 *
 * - EXPECT_MISSING / EFFECT_MISSING / EFFECT_WRITE: a recording carries no
 *   synthesized `expect` — that happens at draft creation (task 4.3) — and no
 *   final effect beyond the stored user answer (task 3.1).
 * - DOMAIN_MISMATCH: capture only ever ran on granted origins; the stored
 *   `domains` list records what was captured, not a permission declaration.
 * - PLACEHOLDER_UNKNOWN: masked values (`{{name}}`) may resolve through the
 *   device-only mapping store (design decision 6), which is invisible to the
 *   stored document.
 * - LOOP_CAP_MISSING / STEP_REF_UNKNOWN: recordings capture linear user
 *   actions, so branch, loop and transform steps never occur. Recordings
 *   never contain a compare step either, so the compare passes
 *   (COMPARE_INVALID, add-watch-workflows) stay workflow-only here.
 */
function recordingSemanticIssues(doc: RecordingDocument): ValidationIssue[] {
  return [
    ...duplicateIdIssues(doc),
    ...locatorIssues(doc),
    ...captureLocatorIssues(doc),
    ...moneyWriteLockedIssues(doc),
    ...inputIssues(doc),
  ]
}

/** Validates a recording document: structural (zod) first, then the shared semantic passes. */
export function validateRecording(input: unknown): ValidationResult<RecordingDocument> {
  const parsed = recordingDocumentSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((issue) => mapStructuralIssue(issue, input)) }
  }
  const errors = recordingSemanticIssues(parsed.data)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, doc: parsed.data }
}
