import { DEFAULT_ITEM_PAUSE, DEFAULT_PAGE_PAUSE, describePause, type Pause } from './pause'
import type { Comparison } from "./schema"
import {
  parseItemLocator,
  parseLocator,
  type CollectStep,
  type Expectations,
  type NothingFoundAction,
  type SeveralAction,
  type Target,
  type Within,
  type WorkflowDocument,
  type WorkflowStep,
} from './schema'
import { resolveCollectSource, resolveCompareSource } from './watch'
import type { FieldChange, WorkflowChange } from './diff'

/**
 * The plain-language view, built entirely from the document (users never read
 * JSON). Literal text is interpolated into sentences; `{{placeholders}}` stay
 * visible but readable, e.g. `{{month}}` becomes "the month you pick".
 */

export interface RenderedWorkflow {
  summary: string
  /** One plain-language sentence per step, in document order. */
  steps: string[]
  /** The sites the workflow may visit. */
  sites: string[]
  /**
   * The standing answers (task 1.1 of add-readiness-check), one plain-language
   * sentence per declared answer; empty when the document declares no cases.
   * The approval screen states these BEFORE the user approves.
   */
  answers: string[]
  /**
   * What the workflow remembers between runs and collects into files
   * (add-workflow-memory task 1.4), one plain-language sentence each; empty
   * when it has neither. The approval screen states these before the user
   * approves, including that changes made in a growing file are lost.
   */
  memory: string[]
}

const WHOLE_PLACEHOLDER_PATTERN = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/

const INPUT_NOUNS: Record<string, string> = {
  text: 'text',
  email: 'email address',
  number: 'number',
  month: 'month',
  date: 'date',
}

const ROLE_NOUNS: Record<string, string> = {
  button: 'button',
  combobox: 'dropdown',
  link: 'link',
  textbox: 'field',
  checkbox: 'checkbox',
  radio: 'option',
  tab: 'tab',
  menuitem: 'menu item',
}

/** Container roles a `within` scope names (design decision 3). Unknown roles fall back to the raw role. */
const CONTAINER_ROLE_NOUNS: Record<string, string> = {
  row: 'row',
  list: 'list',
  listitem: 'list item',
  table: 'table',
  grid: 'grid',
  cell: 'cell',
  region: 'region',
  form: 'form',
  article: 'article',
  section: 'section',
}

function humanizeInput(name: string, type: string): string {
  const noun = INPUT_NOUNS[type] ?? 'value'
  return name === noun ? `the ${noun}` : `${noun} "${name}"`
}

/** Placeholder phrase, e.g. a declared month input renders as "the month you pick". */
function describePlaceholder(name: string, doc: WorkflowDocument): string {
  const input = doc.inputs[name]
  if (input !== undefined) return `${humanizeInput(name, input.type)} you pick`
  return `the "${name}" value computed earlier`
}

function renderValue(value: string, doc: WorkflowDocument): string {
  const whole = WHOLE_PLACEHOLDER_PATTERN.exec(value)
  if (whole !== null) {
    const name = whole[1]
    return name === undefined ? value : describePlaceholder(name, doc)
  }
  return value.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match: string, name: string) =>
    describePlaceholder(name, doc),
  )
}

function quote(value: string, doc: WorkflowDocument): string {
  return `"${renderValue(value, doc)}"`
}

function describeLocator(locator: string): string {
  const item = parseItemLocator(locator)
  if (item !== null) {
    const which = item.position.startsWith('{{') ? 'the current item' : `item ${item.position}`
    return `${which} of the list (${describeLocator(item.list)})`
  }
  const parsed = parseLocator(locator)
  if (parsed === null) return `the element at "${locator}"`
  const value = locator.slice(locator.indexOf('=') + 1)
  switch (parsed.kind) {
    case 'role': {
      const match = /^([a-z]+)(?:\[name=([^\]]+)\])?$/.exec(value)
      if (match === null) return `the element with role ${value}`
      const role = match[1] ?? value
      const name = match[2]
      const noun = ROLE_NOUNS[role] ?? role
      return name === undefined ? `the ${noun}` : `the "${name}" ${noun}`
    }
    case 'label':
      return `the field labelled "${value}"`
    case 'beside':
      return `the value next to "${value}"`
    case 'attr': {
      const eq = value.indexOf('=')
      return `the element with attribute ${value.slice(0, eq)}="${value.slice(eq + 1)}"`
    }
    case 'text':
      return `the element near "${value}"`
    case 'css':
      return `the element matching "${value}"`
    case 'pos': {
      const comma = value.indexOf(',')
      return `the point (${value.slice(0, comma)}, ${value.slice(comma + 1)})`
    }
  }
}

/**
 * The container scope in plain words (design decision 3 of
 * harden-run-correctness): "in the row that contains …". The text keeps the
 * renderer's placeholder style, so `{{monthLabel}}` reads as the month the
 * user picks or a value computed earlier.
 */
function describeWithin(within: Within, doc: WorkflowDocument): string {
  const noun = CONTAINER_ROLE_NOUNS[within.role] ?? within.role
  return ` in the ${noun} that contains ${quote(within.containsText, doc)}`
}

function describeTarget(target: Target | undefined, doc: WorkflowDocument): string {
  if (target === undefined) return 'the element'
  const within = target.within !== undefined ? describeWithin(target.within, doc) : target.item !== undefined ? ' in each item of the list' : ''
  if (target.locators.length === 0) return `the element${within}`
  return `${describeLocator(target.locators[0] ?? '')}${within}`
}

function renderExpectations(expect: Expectations, doc: WorkflowDocument): string {
  const parts: string[] = []
  if (expect.textVisible !== undefined) parts.push(`${quote(expect.textVisible, doc)} is visible`)
  if (expect.fieldEquals !== undefined) parts.push(`the field shows ${quote(expect.fieldEquals, doc)}`)
  if (expect.elementPresent !== undefined) parts.push(`${describeLocator(expect.elementPresent)} is present`)
  if (expect.mime !== undefined) parts.push(`the file is of type ${expect.mime}`)
  if (expect.minBytes !== undefined) parts.push(`the file is at least ${expect.minBytes} bytes`)
  if (expect.maxBytes !== undefined) parts.push(`the file is at most ${expect.maxBytes} bytes`)
  if (expect.timeoutMs !== undefined) parts.push(`within ${Math.round(expect.timeoutMs / 1000)} seconds`)
  return parts.join(' and ')
}

function renderArgs(args: Record<string, string | number | boolean>, doc: WorkflowDocument): string {
  return Object.entries(args)
    .map(([key, arg]) => `${key}: ${typeof arg === 'string' ? quote(arg, doc) : String(arg)}`)
    .join(', ')
}

/**
 * The watched container in plain words (add-watch-workflows): "the table
 * that contains …". Same noun table as `describeWithin`, phrased as the
 * thing being watched rather than a scope.
 */
function describeWatchedContainer(within: Within, doc: WorkflowDocument): string {
  const noun = CONTAINER_ROLE_NOUNS[within.role] ?? within.role
  return `the ${noun} that contains ${quote(within.containsText, doc)}`
}


/** The file name of a per-run collection: the run's local date goes before `.csv`. */
function perRunFileExample(saveAs: string): string {
  return saveAs.replace(/\.csv$/i, '-YYYY-MM-DD.csv')
}

function columnNames(step: CollectStep): string[] | null {
  if (step.columns !== undefined) return step.columns.map((column) => column.name)
  if (step.values !== undefined) return Object.keys(step.values)
  return null
}

/**
 * A collect step that adds to a Google file. Named separately from the steps
 * that only read (spec: the plain-language view): the exception to "read-only".
 */
function renderGoogleCollect(step: CollectStep, doc: WorkflowDocument): string {
  const names = columnNames(step)
  const columns = names === null ? '' : ` (columns ${names.map((name) => `"${name}"`).join(', ')})`
  const rows =
    step.values !== undefined
      ? `Make one row${columns} from ${Object.entries(step.values).map(([name, value]) => `${name}: ${quote(value, doc)}`).join(', ')}`
      : `Read every row of the saved list "${renderValue(step.source ?? '', doc)}"${columns}`
  const where =
    step.to === 'google_sheet'
      ? 'a Google Sheet that you pick on this computer'
      : `a Google Doc that you pick on this computer${step.line === undefined ? '' : `, one line like ${quote(step.line, doc)} for each row`}`
  if (step.to === 'google_sheet' && step.values !== undefined) {
    const overwrite = step.overwrite ?? []
    const changes =
      overwrite.length === 0
        ? 'A cell that already holds something is never changed.'
        : `A cell that already holds something is not changed, except in ${overwrite.map((name) => `"${name}"`).join(', ')}, where the newest value replaces the old one.`
    return `ADDS TO A GOOGLE FILE: ${rows}, and write it into ${where} while the run goes on, one row for each item, as soon as each value is read. A row of the file is only added to, never removed. ${changes} A repeated attempt adds nothing twice.`
  }
  return `ADDS TO A GOOGLE FILE: ${rows}, and when the run has succeeded add them to the end of ${where}. Nothing already in the file is changed or removed, and a repeated attempt adds nothing twice.`
}

/** The `collect` step in plain words: what rows, which columns, the key, the file and the end of the data. */
function renderCollect(step: CollectStep, doc: WorkflowDocument): string {
  if (step.to !== undefined) return renderGoogleCollect(step, doc)
  const file = (step.mode ?? 'append') === 'per_run' ? perRunFileExample(step.saveAs) : step.saveAs
  const names = columnNames(step)
  const columns = names === null ? '' : ` with the columns ${names.map((name) => `"${name}"`).join(', ')}`
  const perRun = step.mode === 'per_run'
  const them = step.values !== undefined ? 'it' : 'them'
  const destination = perRun
    ? `save ${them} as a new file "${renderValue(file, doc)}" in your Downloads folder`
    : `add ${them} to the collection saved as "${renderValue(file, doc)}" in your Downloads folder`
  let rows: string
  if (step.values !== undefined) {
    const pairs = Object.entries(step.values).map(([name, value]) => `${name}: ${quote(value, doc)}`)
    rows = `Make one row (${pairs.join(', ')}) and ${destination}`
  } else {
    const fill = step.source === undefined ? null : resolveCollectSource(doc, step)
    const watched =
      fill !== null && fill.target.within !== undefined
        ? describeWatchedContainer(fill.target.within, doc)
        : `the saved list "${renderValue(step.source ?? '', doc)}"`
    rows = `Read every row of ${watched}${columns} and ${destination}`
  }
  const key =
    step.key === undefined || perRun
      ? ''
      : `, not adding a row whose ${step.key.map((name) => quote(name, doc)).join(' and ')} ${step.key.length === 1 ? 'is' : 'are'} already there`
  const end =
    step.source === undefined
      ? ''
      : step.onEmpty === 'accept'
        ? ' If the list has no rows, the run still succeeds and the next run tries the same page again.'
        : ' If the list has no rows, the run stops and its schedule pauses.'
  return `${rows}${key}.${end}`
}

/** One sentence per remembered input and per collecting step (add-workflow-memory task 1.4). */
function renderMemory(doc: WorkflowDocument): string[] {
  const sentences: string[] = []
  for (const [name, input] of Object.entries(doc.inputs)) {
    const remember = input.remember
    if (remember === undefined) continue
    const start = input.default === undefined ? 'its starting value' : quote(String(input.default), doc)
    if (remember.add !== undefined) {
      const change = remember.add > 0 ? `grows by ${remember.add}` : `shrinks by ${-remember.add}`
      sentences.push(`Remembers "${name}" on this computer: the first run uses ${start}, and after each successful run it ${change}.`)
    } else if (remember.from !== undefined) {
      sentences.push(
        `Remembers "${name}" on this computer: the first run uses ${start}, and after each successful run it takes the value "${remember.from}" read from the page.`,
      )
    }
  }
  if (doc.steps.some((step) => step.type === 'loop' && step.skipKnown === true)) {
    sentences.push('Only does items that are new since the last successful run. Which items were done is remembered on this computer only.')
  }
  for (const step of doc.steps) {
    if (step.type !== 'collect') continue
    if (step.to !== undefined) {
      sentences.push(
        step.to === 'google_sheet' && step.values !== undefined
          ? `Writes its rows into a Google Sheet you picked while the run goes on, even if the run fails later; filled cells are kept${(step.overwrite ?? []).length > 0 ? ` except in ${(step.overwrite ?? []).map((name) => `"${name}"`).join(', ')}` : ''}. No row or sign-in token passes our server.`
          : `Adds its rows to a Google ${step.to === 'google_sheet' ? 'Sheet' : 'Doc'} you picked, only at the end of a successful run and only at the end of the file. No row or sign-in token passes our server.`,
      )
      continue
    }
    if (step.mode === 'per_run') {
      sentences.push(
        `Each successful run saves its rows as a new file named like "${perRunFileExample(step.saveAs)}" in your Downloads folder; earlier files are never replaced and nothing is kept for the next run.`,
      )
    } else {
      sentences.push(
        `Collects rows on this computer and saves them as "${step.saveAs}" in your Downloads folder. After each successful run the whole file is written again, so changes you make in that file are lost.`,
      )
    }
  }
  return sentences
}

type LoopStep = Extract<WorkflowStep, { type: 'loop' }>

/**
 * The conditions in the body of a repeat, in words: "Töö tüüp" contains
 * "osaline". A condition is a `branch` over a variable that an earlier body
 * step read; when that step names a caption, the caption is what the user sees.
 */
function bodyConditions(loop: LoopStep, doc: WorkflowDocument): string[] {
  const body = loop.steps.map((id) => doc.steps.find((candidate) => candidate.id === id))
  const out: string[] = []
  for (const step of body) {
    if (step === undefined || step.type !== 'branch' || step.paths !== undefined) continue
    // `thenStep` leading away from the rest of the body means "does not match".
    const last = loop.steps[loop.steps.length - 1]
    const negated = step.thenStep === last && step.elseStep !== undefined && step.elseStep !== last
    const comparisons = [step, ...(step.all ?? []), ...(step.any ?? [])].map((comparison) => {
      const variable = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(comparison.left.trim())?.[1]
      const read = variable === undefined ? undefined : body.find((candidate) => candidate?.type === 'extract' && candidate.set === variable)
      let what = quote(comparison.left, doc)
      if (read?.type === 'extract') {
        const caption = read.target.locators.map((locator) => /^beside=(.+)$/s.exec(locator)?.[1]).find((value) => value !== undefined)
        what = caption !== undefined ? quote(caption, doc) : describeTarget(read.target, doc)
      }
      const verb = comparison.op === 'contains' ? 'contains' : comparison.op === '==' ? 'is' : comparison.op === '!=' ? 'is not' : comparison.op
      const sign = negated ? (verb === 'contains' ? 'does not contain' : verb === 'is' ? 'is not' : verb === 'is not' ? 'is' : `not ${verb}`) : verb
      return { start: `${what} ${sign}`, value: quote(comparison.right, doc), note: comparison.ignoreCase === true ? ' (ignoring upper and lower case)' : '' }
    })
    // "Not (a or b)" is "not a, and not b".
    const either = step.any !== undefined ? !negated : step.all !== undefined && negated
    const word = either ? 'or' : 'and'
    const list = (items: string[]): string => (items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1) ?? ''}`)
    const [first] = comparisons
    if (first === undefined) continue
    const phrase = comparisons.every((comparison) => comparison.start === first.start && comparison.note === first.note)
      ? `${first.start} ${list(comparisons.map((comparison) => comparison.value))}${first.note}`
      : comparisons.map((comparison) => `${comparison.start} ${comparison.value}${comparison.note}`).join(` ${word} `)
    out.push(either && comparisons.length > 1 && comparisons.some((comparison) => comparison.start !== first.start) ? `(${phrase})` : phrase)
  }
  return out
}

/** A repeat over the items of a list, with its conditions, result pages and limits. */
function renderEachLoop(step: LoopStep, doc: WorkflowDocument): string {
  const ids = step.steps.map((id) => `"${id}"`).join(', ')
  const perPage = step.maxIterations ?? 'an unspecified number of'
  const conditions = bodyConditions(step, doc)
  const parts = [`For each item of the list (${describeLocator(step.each?.[0] ?? '')}), do the steps ${ids}.`]
  if (step.skipKnown === true) {
    parts.push('Only items that are new since the last successful run are done; the others are skipped. This computer remembers the items done, and only after a run succeeds. A test run does every item and remembers nothing.')
  }
  if (conditions.length > 0) {
    parts.push(`Only items where ${conditions.join(' and ')} are used; the other items are skipped.`)
  }
  if (step.pages !== undefined) {
    const how =
      step.pages.by === 'link'
        ? `the next-page link (${describeLocator(step.pages.target[0] ?? '')})`
        : `the next number in the pager (${describeLocator(step.pages.target[0] ?? '')})`
    const most = step.pages.max
    parts.push(`Then go on to the next result page using ${how}, until there are no more pages${most === undefined ? '' : ` or ${most} pages`}.`)
    const total = typeof step.maxIterations === 'number' && most !== undefined ? ` (at most ${step.maxIterations * most} items in all)` : ''
    parts.push(`At most ${perPage} items on each page${total}.`)
  } else {
    parts.push(`At most ${perPage} items.`)
  }
  const items = step.pause?.items ?? DEFAULT_ITEM_PAUSE
  parts.push(`Pause ${describePause(items)} between items${step.pause?.items === undefined ? ' (the default)' : ''}.`)
  if (step.pages !== undefined) {
    const pages = step.pause?.pages ?? DEFAULT_PAGE_PAUSE
    parts.push(`Pause ${describePause(pages)} between result pages${step.pause?.pages === undefined ? ' (the default)' : ''}.`)
  }
  parts.push('An item that keeps failing is left out and listed at the end; if five fail in a row, or more than a tenth, the run stops and keeps its progress.')
  return parts.join(' ')
}

const OP_WORDS: Record<string, string> = {
  '==': 'is',
  '!=': 'is not',
  '>': 'is larger than',
  '>=': 'is at least',
  '<': 'is less than',
  '<=': 'is at most',
  contains: 'contains',
  not_contains: 'does not contain',
}

/** One comparison in words: `"Hind" is less than "1500" (as numbers, decimal comma)`. */
function comparisonPhrase(c: Comparison, doc: WorkflowDocument): string {
  const left = quote(c.left, doc)
  if (c.as !== 'number' && c.right === '' && (c.op === '==' || c.op === '!=')) {
    return `${left} ${c.op === '==' ? 'is empty' : 'is not empty'}`
  }
  const sign = c.as === 'number' ? ` (as numbers, decimal ${c.decimal === ',' ? 'comma' : 'point'})` : c.ignoreCase === true ? ' (ignoring upper and lower case)' : ''
  return `${left} ${OP_WORDS[c.op] ?? c.op} ${quote(c.right, doc)}${sign}`
}

/** The condition of a branch: one comparison, or all / any of several. */
function conditionPhrase(comparisons: Comparison[], any: boolean, doc: WorkflowDocument): string {
  const phrases = comparisons.map((c) => comparisonPhrase(c, doc))
  if (phrases.length === 1) return `If ${phrases[0]}`
  return `If ${any ? 'any' : 'all'} of these ${any ? 'is' : 'are'} true: ${phrases.join('; ')}`
}

/** The path a step belongs to, as a lead-in: "If yes: " or "Otherwise: ". */
function pathLeadIn(step: WorkflowStep, doc: WorkflowDocument): string {
  for (const branch of doc.steps) {
    if (branch.type !== 'branch' || branch.paths === undefined) continue
    if (branch.paths.then.includes(step.id)) return 'If yes: '
    if ((branch.paths.else ?? []).includes(step.id)) return 'Otherwise: '
  }
  return ''
}

function renderStepInPath(step: WorkflowStep, doc: WorkflowDocument): string {
  return `${pathLeadIn(step, doc)}${renderStep(step, doc)}`
}

function renderStep(step: WorkflowStep, doc: WorkflowDocument): string {
  const expect = 'expect' in step ? step.expect : undefined
  const target = 'target' in step ? step.target : undefined
  const expectText = expect !== undefined ? renderExpectations(expect, doc) : ''

  switch (step.type) {
    case 'navigate':
      return `Open ${renderValue(step.url, doc)}${expectText === '' ? '' : ` and wait until ${expectText}`}.`
    case 'click':
      if (step.open === 'address') {
        return `Open each item's own page: the address of the link in ${describeTarget(target, doc)} (no click, only on the sites listed).`
      }
      return `Click ${describeTarget(target, doc)}.`
    case 'type':
      return `Type ${step.value === undefined ? 'text' : quote(step.value, doc)} into ${describeTarget(target, doc)}.`
    case 'select':
      return `Select ${step.value === undefined ? 'a value' : quote(step.value, doc)} in ${describeTarget(target, doc)}.`
    case 'check':
      return step.value === 'false' ? `Untick ${describeTarget(target, doc)}.` : `Tick ${describeTarget(target, doc)}.`
    case 'wait_for':
      return expectText === '' ? 'Wait for the page.' : `Wait until ${expectText}.`
    case 'extract':
      return `Read ${describeTarget(target, doc)} and remember it${step.optional === true ? '; if it is not on the page, it stays empty' : ''}.`
    case 'transform':
      return `Compute "${step.set}" from ${renderArgs(step.args, doc)} using ${step.fn}.`
    case 'assert':
      return expectText === '' ? `Check ${describeTarget(target, doc)}.` : `Check that ${expectText}.`
    case 'branch': {
      const comparisons: Comparison[] = [step, ...(step.all ?? step.any ?? [])]
      if (step.paths !== undefined) {
        const thenIds = step.paths.then.map((id) => `"${id}"`).join(', ')
        const elseIds = (step.paths.else ?? []).map((id) => `"${id}"`).join(', ')
        const elseText = elseIds === '' ? 'otherwise do nothing' : `otherwise do the steps ${elseIds}`
        return `${conditionPhrase(comparisons, step.any !== undefined, doc)}, do the steps ${thenIds}; ${elseText}. Then go on with the steps after both.`
      }
      const otherwise =
        step.elseStep !== undefined ? `, otherwise continue at step "${step.elseStep}"` : ', otherwise continue'
      if (comparisons.length === 1 && step.as === undefined && step.op !== 'not_contains') {
        const caseNote = step.ignoreCase === true ? ' (ignoring upper and lower case)' : ''
        return `If ${quote(step.left, doc)} ${step.op} ${quote(step.right, doc)}${caseNote}, continue at step "${step.thenStep}"${otherwise}.`
      }
      return `${conditionPhrase(comparisons, step.any !== undefined, doc)}, continue at step "${step.thenStep}"${otherwise}.`
    }
    case 'loop': {
      if (step.each !== undefined) {
        const outer = doc.steps.find((candidate) => candidate.type === 'loop' && candidate.id !== step.id && candidate.steps.includes(step.id))
        return `${outer === undefined ? '' : `Inside the repeat "${outer.id}", on each of its items' page: `}${renderEachLoop(step, doc)}`
      }
      const over = step.over !== undefined ? ` over ${step.over}` : ''
      const condition =
        step.while !== undefined
          ? ` while ${quote(step.while.left, doc)} ${step.while.op} ${quote(step.while.right, doc)}`
          : ''
      return `Repeat the steps ${step.steps.map((id) => `"${id}"`).join(', ')}${over}${condition} up to ${step.maxIterations ?? 'an unspecified number of'} times.`
    }
    case 'download':
      return `Download ${describeTarget(target, doc)}${
        step.saveAs === undefined ? '' : ` and save it as "${renderValue(step.saveAs, doc)}"`
      }${expectText === '' ? '' : `; expect ${expectText}`}.`
    case 'save_page':
      // A `text` save keeps only what the page shows (fix-save-page-visible-text),
      // so the sentence says so; `html`, explicit or the schema default, is the
      // whole-page copy.
      return `${step.kind === 'text' ? "Save the page's visible text" : 'Save the current page'}${
        step.saveAs === undefined ? '' : ` as "${renderValue(step.saveAs, doc)}"`
      }.`
    case 'compare': {
      // What is watched and how items are identified (workflow-schema spec,
      // "Valid Watch without a key"): the watched list or table, then the
      // item key. The source names an earlier extract's variable; when the
      // document does not resolve (a draft mid-edit), the sentence falls
      // back to the named variable.
      const fill = resolveCompareSource(doc, step)
      const watched =
        fill !== null && fill.step.target.within !== undefined
          ? describeWatchedContainer(fill.step.target.within, doc)
          : `the saved list "${renderValue(step.source, doc)}"`
      const report = step.report === 'new_and_removed' ? 'new and removed items' : 'new items'
      const identifiedBy =
        step.key === undefined
          ? 'recognising each item by its whole text'
          : `recognising each item by its ${step.key.map((field) => quote(field, doc)).join(' and ')} field${
              step.key.length === 1 ? '' : 's'
            }`
      const empty = step.allowEmpty === true ? ' An empty list is allowed.' : ''
      return `Report ${report} in ${watched}, ${identifiedBy}.${empty}`
    }
    case 'collect':
      return renderCollect(step, doc)
    case 'output': {
      if (step.kind !== 'email_notice') {
        return `Save the result as a local file${step.path === undefined ? '' : ` at "${renderValue(step.path, doc)}"`}.`
      }
      // Declared changed lines travel through the server like an attachment
      // does (design decision 7 of add-watch-workflows): the sentence says
      // so, because the approval screen must disclose it.
      const subject = step.subject === undefined ? '' : ` with the subject "${renderValue(step.subject, doc)}"`
      if (step.attach !== undefined) {
        const through =
          step.includeChanges === true
            ? ' — the file and the changed lines pass through our server on their way to your email address.'
            : ' — the file passes through our server on its way to your email address.'
        return `Email you the file from step "${step.attach}"${subject}${through}`
      }
      return step.includeChanges === true
        ? `Notify you by email${subject} — the changed lines pass through our server on their way to your email address.`
        : `Notify you by email${subject}.`
    }
    case 'tab':
      return step.url === undefined
        ? `Go to the tab "${step.name}".`
        : `Open ${renderValue(step.url, doc)} in the tab "${step.name}"${expectText === '' ? '' : ` and wait until ${expectText}`}.`
    case 'ask_human':
      return `Ask you: ${quote(step.question, doc)}.`
  }
}

function lateWindowPhrase(doc: WorkflowDocument): string {
  const trigger = doc.trigger
  if (trigger === undefined) return ''
  if (trigger.lateRunHours !== undefined) return `, and may start up to ${trigger.lateRunHours} hours late`
  if (trigger.lateRunDays !== undefined) return `, and may start up to ${trigger.lateRunDays} days late`
  // Default window (design decision 7 of add-offline-aware-scheduling): until
  // the next occurrence is due, at most 7 days.
  return ', and a missed run may still start until the next one is due (at most 7 days late)'
}

/**
 * The early sign-in check in plain words (design decision 10 of
 * harden-run-correctness): on unless the workflow declares
 * `earlyCheck: false`, and the approval screen must say which it is.
 * Meaningless without a schedule (there is no due day to check ahead of), so
 * a trigger-less document says nothing.
 */
function earlyCheckPhrase(doc: WorkflowDocument): string {
  const trigger = doc.trigger
  if (trigger === undefined) return ''
  return trigger.earlyCheck === false
    ? ', and it skips the early sign-in check on the due day'
    : ', and on the due day it checks early that you are signed in'
}

/**
 * The standing answers in plain words (task 1.1 of add-readiness-check),
 * phrased to complete "If nothing is found: …" / "If several match: …".
 * Exported so `readiness.ts` reuses the same wording in its reasons — one
 * vocabulary, so the approval screen and the readiness report cannot drift.
 */
export const NOTHING_FOUND_ANSWERS: Record<NothingFoundAction, string> = {
  succeed_empty: 'finish without a file',
  stop: 'stop the run',
  ask: 'ask me',
}

export const SEVERAL_ANSWERS: Record<SeveralAction, string> = {
  stop: 'stop the run',
  ask: 'pause and ask me',
}

/** Renders the user-facing summary, step sentences and site list from the document itself. */
export function renderWorkflow(doc: WorkflowDocument): RenderedWorkflow {
  const sites = [...doc.permissions.domains]
  const schedule =
    doc.trigger === undefined
      ? 'It runs only when you start it.'
      : `It runs on a schedule (cron "${doc.trigger.cron}", ${doc.trigger.timezone}${lateWindowPhrase(doc)}${earlyCheckPhrase(doc)}).`
  const summary = `${doc.name}: ${doc.kind === 'watch' ? 'watches' : 'fetches data from'} ${sites.join(', ')}. ${schedule}`
  const answers: string[] = []
  const cases = doc.cases
  if (cases !== undefined) {
    if (cases.nothingFound !== undefined) {
      answers.push(`If nothing is found: ${NOTHING_FOUND_ANSWERS[cases.nothingFound]}`)
    }
    if (cases.several !== undefined) {
      answers.push(`If several match: ${SEVERAL_ANSWERS[cases.several]}`)
    }
  }
  return { summary, steps: doc.steps.map((step) => renderStepInPath(step, doc)), sites, answers, memory: renderMemory(doc) }
}
// ---------------------------------------------------------------------------
// Change sentences (add-version-history-and-diff, design decisions 2 and 3):
// one plain-language sentence per diff record, in the same voice as above.
// ---------------------------------------------------------------------------

/** Raw value as display text (documents carry strings; anything else is shown as JSON). */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  return JSON.stringify(value) ?? String(value)
}

/** 1-based position of a step in the newer document, or null when the id is gone. */
function stepPosition(id: string, doc: WorkflowDocument): number | null {
  const index = doc.steps.findIndex((step) => step.id === id)
  return index === -1 ? null : index + 1
}

/** "step 3" when the newer document still has the id, `step "s9"` when it does not. */
function stepName(id: string, doc: WorkflowDocument): string {
  const position = stepPosition(id, doc)
  return position === null ? `step "${id}"` : `step ${position}`
}

/** Sentence-start form of `stepName`. */
function stepLabel(id: string, doc: WorkflowDocument): string {
  const position = stepPosition(id, doc)
  return position === null ? `Step "${id}"` : `Step ${position}`
}

const ON_FAIL_PHRASES: Record<string, string> = {
  request_sign_in: 'asks you to sign in again',
  ask_human: 'asks you for help',
  stop: 'stops',
}

function onFailPhrase(action: unknown): string {
  return ON_FAIL_PHRASES[String(action)] ?? String(action)
}

const FAILURE_THEN_PHRASES: Record<string, string> = {
  pause_and_notify: 'pauses and notifies you',
  stop: 'stops',
}

function failureThenPhrase(then: unknown): string {
  return FAILURE_THEN_PHRASES[String(then)] ?? String(then)
}

function retryPhrase(count: unknown): string {
  if (count === 0) return 'does not retry'
  if (count === 1) return 'retries once'
  return `retries up to ${String(count)} times`
}

/** One fragment per changed step field; locators are handled by the caller (noise rule). */
function describeStepField(
  field: string,
  before: unknown,
  after: unknown,
  doc: WorkflowDocument,
): string {
  switch (field) {
    case 'effect':
      if (after === 'write') return 'it now writes to the page'
      if (after === 'read') return 'it now only reads from the page'
      if (after === undefined) return 'it no longer declares an effect'
      return `its effect changes to ${textOf(after)}`
    case 'value': {
      if (after === undefined) return `it no longer uses the value ${quote(textOf(before), doc)}`
      if (before === undefined) return `it now uses the value ${quote(textOf(after), doc)}`
      return `its value changes from ${quote(textOf(before), doc)} to ${quote(textOf(after), doc)}`
    }
    case 'expect': {
      if (after === undefined) return 'it no longer waits before continuing'
      if (before === undefined)
        return `it now waits until ${renderExpectations(after as Expectations, doc)}`
      return 'what it waits for before continuing changes'
    }
    case 'url': {
      if (after === undefined) return 'its web address is removed'
      if (before === undefined) return `it now opens ${renderValue(textOf(after), doc)}`
      return `it now opens ${renderValue(textOf(after), doc)} instead of ${renderValue(textOf(before), doc)}`
    }
    case 'onFail': {
      if (after === undefined) return `on failure it no longer ${onFailPhrase(before)}`
      if (before === undefined) return `on failure it now ${onFailPhrase(after)}`
      return `on failure it now ${onFailPhrase(after)} instead of ${onFailPhrase(before)}`
    }
    case 'saveAs': {
      if (after === undefined) return 'it no longer chooses a file name'
      if (before === undefined) return `it now saves as ${quote(textOf(after), doc)}`
      return `it now saves as ${quote(textOf(after), doc)} instead of ${quote(textOf(before), doc)}`
    }
    case 'target': {
      if (after === undefined) return 'it no longer names a target'
      if (before === undefined) return `it now targets ${describeTarget(after as Target, doc)}`
      return `its target changes from ${describeTarget(before as Target, doc)} to ${describeTarget(after as Target, doc)}`
    }
    case 'within':
      return 'where it searches for its target changed'
    case 'columns': {
      const names = (value: unknown): string =>
        Array.isArray(value) ? value.map((column) => `"${String((column as { name?: unknown }).name)}"`).join(', ') : ''
      if (after === undefined) return 'it now keeps every column of the table'
      if (before === undefined) return `it now keeps only the columns ${names(after)}`
      return `its columns change from ${names(before)} to ${names(after)}`
    }
    case 'key': {
      const names = (value: unknown): string => (Array.isArray(value) ? value.map((name) => `"${String(name)}"`).join(' and ') : '')
      if (after === undefined) return 'it no longer recognises rows by a key'
      if (before === undefined) return `it now recognises rows by ${names(after)}`
      return `rows are now recognised by ${names(after)} instead of ${names(before)}`
    }
    case 'open':
      return after === 'address' ? "it now opens each item's own page by its address instead of clicking" : 'it now clicks instead of opening the item by its address'
    case 'skipKnown':
      return after === true ? 'it now does only items that are new since the last successful run' : 'it now does every item again, also those done in earlier runs'
    case 'mode':
      return after === 'per_run'
        ? 'each run now saves its rows as a new file'
        : 'it now adds rows to one growing file'
    case 'onEmpty':
      return after === 'accept'
        ? 'an empty list now counts as a successful run'
        : 'an empty list now stops the run and pauses its schedule'
    case 'separator':
      return after === 'semicolon' ? 'the file now separates cells with semicolons' : 'the file now separates cells with commas'
    case 'values':
      return 'the values it saves in each row changed'
    case 'to':
      return after === undefined
        ? 'it no longer adds rows to a Google file; it saves them in your Downloads folder'
        : `it now ADDS rows to a Google ${after === 'google_sheet' ? 'Sheet' : 'Doc'} you pick, when it has something to add; nothing already in the file is changed except in columns you allowed`
    case 'overwrite':
      return after === undefined || (Array.isArray(after) && after.length === 0)
        ? 'it no longer replaces filled cells in the Sheet'
        : `it may now REPLACE filled cells in the Sheet's columns ${(Array.isArray(after) ? after : [after]).map((name) => `"${String(name)}"`).join(', ')}`
    case 'line':
      return 'the line it adds for each row changed'
    case 'numbers':
      return 'the columns it saves as numbers changed'
    case 'pause': {
      const words = (value: unknown): string => {
        const pause = (value ?? {}) as { items?: Pause; pages?: Pause }
        return [pause.items === undefined ? '' : `${describePause(pause.items)} between items`, pause.pages === undefined ? '' : `${describePause(pause.pages)} between result pages`].filter((part) => part !== '').join(' and ')
      }
      return after === undefined ? 'its pauses are back to the default' : `its pauses are now ${words(after)}`
    }
    case 'all':
    case 'any': {
      const word = field === 'all' ? 'all' : 'any'
      if (after === undefined) return `it no longer also needs ${word} of further comparisons`
      return before === undefined
        ? `it now also needs ${word} of ${Array.isArray(after) ? after.length : 'further'} more comparison${Array.isArray(after) && after.length === 1 ? '' : 's'}`
        : `the further comparisons it needs ${word} of changed`
    }
    case 'as':
      return after === 'number' ? 'it now compares the values as numbers' : 'it now compares the values as text'
    case 'decimal':
      return after === ',' ? 'numbers are now read with a decimal comma' : after === '.' ? 'numbers are now read with a decimal point' : 'numbers are now read with the default decimal point'
    case 'paths':
      return after === undefined ? 'it no longer has two paths' : before === undefined ? 'it now has two paths: one for when the condition is met and one for otherwise' : 'the steps of its two paths changed'
    case 'thenStep':
      return `when the condition is met it now continues at step "${textOf(after)}"`
    case 'elseStep':
      return after === undefined ? 'when the condition is not met it now just continues' : `when the condition is not met it now continues at step "${textOf(after)}"`
    case 'ignoreCase':
      return after === true ? 'it now ignores upper and lower case' : 'it no longer ignores upper and lower case'
    case 'includeChanges': {
      // Design decision 7 of add-watch-workflows: the approval screen must
      // disclose that declared changed lines leave the device.
      if (after === true) {
        return 'it now includes the changed lines in the notice email — the changed lines pass through our server'
      }
      return 'it no longer includes the changed lines in the notice email'
    }
    default: {
      const shown = (value: unknown): string =>
        typeof value === 'string' ? quote(value, doc) : textOf(value)
      if (after === undefined) return `${field} is removed`
      if (before === undefined) return `${field} is now ${shown(after)}`
      return `${field} changes from ${shown(before)} to ${shown(after)}`
    }
  }
}

function describeTriggerField(field: string, before: unknown, after: unknown): string {
  switch (field) {
    case 'cron':
      if (after === undefined) return 'it no longer follows a cron schedule'
      if (before === undefined) return `it now follows the cron "${textOf(after)}" schedule`
      return `its schedule changes from cron "${textOf(before)}" to cron "${textOf(after)}"`
    case 'timezone':
      if (after === undefined) return 'it no longer declares a time zone'
      if (before === undefined) return `it moves to the ${textOf(after)} time zone`
      return `its time zone changes from ${textOf(before)} to ${textOf(after)}`
    case 'lateRunDays':
      return lateWindowFieldPhrase(before, after, 'days')
    case 'lateRunHours':
      return lateWindowFieldPhrase(before, after, 'hours')
    case 'earlyCheck':
      if (after === false) return 'it now skips the early sign-in check on the due day'
      if (after === true) return 'it now checks early on the due day that you are signed in'
      return 'it goes back to checking early on the due day'
    default:
      return `the schedule field "${field}" changed`
  }
}

function lateWindowFieldPhrase(before: unknown, after: unknown, unit: string): string {
  if (after === undefined) return `it no longer declares a late window in ${unit}`
  if (before === undefined) return `it may now start up to ${textOf(after)} ${unit} late`
  return `its late window changes from ${textOf(before)} to ${textOf(after)} ${unit}`
}

function describeInputField(
  field: string,
  before: unknown,
  after: unknown,
  doc: WorkflowDocument,
): string {
  switch (field) {
    case 'type': {
      const noun = (value: unknown): string => {
        const name = INPUT_NOUNS[textOf(value)] ?? 'value'
        return `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name}`
      }
      if (after === undefined) return `it no longer asks for ${noun(before)}`
      if (before === undefined) return `it now asks for ${noun(after)}`
      return `it now asks for ${noun(after)} instead of ${noun(before)}`
    }
    case 'default': {
      if (after === undefined) return 'it no longer suggests a value'
      if (before === undefined) return `its suggested value is now ${quote(textOf(after), doc)}`
      return `its suggested value changes from ${quote(textOf(before), doc)} to ${quote(textOf(after), doc)}`
    }
    case 'required':
      return after === true ? 'it can no longer be left empty' : 'it can now be left empty'
    case 'remember': {
      const phrase = (value: unknown): string => {
        const remember = value as { add?: number; from?: string }
        if (remember.add !== undefined) return `grows by ${remember.add} after each successful run`
        return `takes the value "${remember.from ?? ''}" read from the page after each successful run`
      }
      if (after === undefined) return 'it no longer remembers its value between runs'
      if (before === undefined) return `it now remembers its value between runs and ${phrase(after)}`
      return `what it remembers changes: it now ${phrase(after)} instead of ${phrase(before)}`
    }
    default:
      return `the input field "${field}" changed`
  }
}

function describeFailureField(field: string, before: unknown, after: unknown): string {
  switch (field) {
    case 'retry':
      if (after === undefined) return 'it no longer declares a retry count'
      if (before === undefined) return `it now ${retryPhrase(after)}`
      return `its retry count changes from ${textOf(before)} to ${textOf(after)}`
    case 'then':
      if (after === undefined) return 'it no longer declares how a failed run finishes'
      if (before === undefined) return `it then ${failureThenPhrase(after)}`
      return `it then ${failureThenPhrase(after)} instead of ${failureThenPhrase(before)}`
    default:
      return `the failure policy field "${field}" changed`
  }
}

/**
 * The standing answers as verb phrases for the diff voice ("it now …").
 * Separate from the answer completions above: a diff sentence conjugates,
 * an answer sentence does not.
 */
const NOTHING_FOUND_VERBS: Record<NothingFoundAction, string> = {
  succeed_empty: 'finishes without a file',
  stop: 'stops the run',
  ask: 'asks me',
}

const SEVERAL_VERBS: Record<SeveralAction, string> = {
  stop: 'stops the run',
  ask: 'pauses and asks me',
}

/**
 * The standing answers in the diff voice (task 1.1 of add-readiness-check):
 * the two answers use the verb phrases above, `item` names the step that
 * picks the item to fetch the way other sentences name steps.
 */
function nothingFoundPhrase(action: unknown): string {
  return NOTHING_FOUND_VERBS[action as NothingFoundAction] ?? String(action)
}

function severalPhrase(action: unknown): string {
  return SEVERAL_VERBS[action as SeveralAction] ?? String(action)
}

function describeCasesField(
  field: string,
  before: unknown,
  after: unknown,
  doc: WorkflowDocument,
): string {
  switch (field) {
    case 'item':
      if (after === undefined) return `it no longer names ${stepName(textOf(before), doc)} as the item step`
      if (before === undefined) return `it now picks the item at ${stepName(textOf(after), doc)}`
      return `the item step moves from ${stepName(textOf(before), doc)} to ${stepName(textOf(after), doc)}`
    case 'nothingFound':
      if (after === undefined) return `when nothing is found it no longer ${nothingFoundPhrase(before)}`
      if (before === undefined) return `when nothing is found it now ${nothingFoundPhrase(after)}`
      return `when nothing is found it now ${nothingFoundPhrase(after)} instead of ${nothingFoundPhrase(before)}`
    case 'several':
      if (after === undefined) return `when several match it no longer ${severalPhrase(before)}`
      if (before === undefined) return `when several match it now ${severalPhrase(after)}`
      return `when several match it now ${severalPhrase(after)} instead of ${severalPhrase(before)}`
    default:
      return `the standing-answer field "${field}" changed`
  }
}

function describeFieldChanges(
  fields: FieldChange[],
  prefix: (field: FieldChange) => string,
): string {
  return fields.map(prefix).join('; ')
}

/**
 * One plain-language sentence per diff record. `doc` is the NEWER document:
 * sentences are phrased against it (step positions, declared inputs feeding
 * the placeholder wording). The switch is exhaustive over `WorkflowChange` —
 * adding a kind without a sentence fails the typecheck here.
 */
export function describeChange(change: WorkflowChange, doc: WorkflowDocument): string {
  switch (change.kind) {
    case 'site-added':
      return `It may now also open "${change.host}".`
    case 'site-removed':
      return `It no longer opens "${change.host}".`
    case 'step-added':
      return `It adds a step: ${renderStepInPath(change.step, doc)}`
    case 'step-removed':
      return `It removes the step "${change.id}".`
    case 'step-moved':
      return change.from === change.to
        ? `${stepLabel(change.id, doc)} stays in place while the steps around it move.`
        : `${stepLabel(change.id, doc)} moves from position ${change.from + 1} to position ${change.to + 1}.`
    case 'step-changed': {
      // Locator noise rule (design risk note): however many locators differ,
      // the change is summarised as one sentence; the raw lists stay on the
      // FieldChange for the UI to expand.
      if (change.fields.length > 0 && change.fields.every((field) => field.field === 'locators')) {
        return `The way ${stepName(change.id, doc)} finds its target changed.`
      }
      const fragments = describeFieldChanges(change.fields, (field) =>
        field.field === 'locators'
          ? 'the way it finds its target changed'
          : describeStepField(field.field, field.before, field.after, doc),
      )
      return `${stepLabel(change.id, doc)} changes: ${fragments}.`
    }
    case 'trigger-added': {
      const trigger = doc.trigger
      return trigger === undefined
        ? 'It now runs on a schedule.'
        : `It now runs on a schedule (cron "${trigger.cron}", ${trigger.timezone}).`
    }
    case 'trigger-removed':
      return 'It no longer runs on a schedule — it runs only when you start it.'
    case 'trigger-changed': {
      const fragments = describeFieldChanges(change.fields, (field) =>
        describeTriggerField(field.field, field.before, field.after),
      )
      return `The schedule changes: ${fragments}.`
    }
    case 'catch-up-changed':
      return change.to === 'each'
        ? 'If your computer was off, each missed run is fetched.'
        : 'If your computer was off, it now runs once when you return.'
    case 'baseline-reset':
      // Design decision 4 of add-watch-workflows: an approved version that
      // changes what the compare watches (the source extract's target or
      // mode, the key or the report mode) starts over. The sentence is
      // pinned — the approval screen shows it verbatim.
      return 'The next check starts a new baseline.'
    case 'input-added': {
      const input = doc.inputs[change.name]
      return `It now asks you for ${humanizeInput(change.name, input?.type ?? 'text')}.`
    }
    case 'input-removed':
      return `It no longer asks you for the "${change.name}" value.`
    case 'input-changed': {
      const fragments = describeFieldChanges(change.fields, (field) =>
        describeInputField(field.field, field.before, field.after, doc),
      )
      return `The "${change.name}" input changes: ${fragments}.`
    }
    case 'failure-added':
      return `When a run fails, it now ${retryPhrase(change.after.retry)} and then ${failureThenPhrase(change.after.then)}.`
    case 'failure-removed':
      return 'It no longer declares what happens when a run fails.'
    case 'failure-changed': {
      const fragments = describeFieldChanges(change.fields, (field) =>
        describeFailureField(field.field, field.before, field.after),
      )
      return `When a run fails: ${fragments}.`
    }
    case 'cases-added': {
      // Sentence built from the newer document's declaration (same direction
      // as trigger-added): each declared answer becomes one fragment.
      const parts: string[] = []
      if (change.after.item !== undefined) {
        parts.push(`it picks the item at ${stepName(change.after.item, doc)}`)
      }
      if (change.after.nothingFound !== undefined) {
        parts.push(`when nothing is found it now ${nothingFoundPhrase(change.after.nothingFound)}`)
      }
      if (change.after.several !== undefined) {
        parts.push(`when several match it now ${severalPhrase(change.after.several)}`)
      }
      return parts.length === 0
        ? 'It now declares its standing answers.'
        : `It now declares its standing answers: ${parts.join(', ')}.`
    }
    case 'cases-removed':
      return 'It no longer declares what to do when nothing is found or when several match.'
    case 'cases-changed': {
      const fragments = describeFieldChanges(change.fields, (field) =>
        describeCasesField(field.field, field.before, field.after, doc),
      )
      return `The standing answers change: ${fragments}.`
    }
  }
}

