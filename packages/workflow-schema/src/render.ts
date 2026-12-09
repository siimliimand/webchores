import {
  parseLocator,
  type Expectations,
  type Target,
  type Within,
  type WorkflowDocument,
  type WorkflowStep,
} from './schema'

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
  const within = target.within !== undefined ? describeWithin(target.within, doc) : ''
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

function renderStep(step: WorkflowStep, doc: WorkflowDocument): string {
  const expect = 'expect' in step ? step.expect : undefined
  const target = 'target' in step ? step.target : undefined
  const expectText = expect !== undefined ? renderExpectations(expect, doc) : ''

  switch (step.type) {
    case 'navigate':
      return `Open ${renderValue(step.url, doc)}${expectText === '' ? '' : ` and wait until ${expectText}`}.`
    case 'click':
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
      return `Read ${describeTarget(target, doc)} and remember it.`
    case 'transform':
      return `Compute "${step.set}" from ${renderArgs(step.args, doc)} using ${step.fn}.`
    case 'assert':
      return expectText === '' ? `Check ${describeTarget(target, doc)}.` : `Check that ${expectText}.`
    case 'branch': {
      const otherwise =
        step.elseStep !== undefined ? `, otherwise continue at step "${step.elseStep}"` : ', otherwise continue'
      return `If ${quote(step.left, doc)} ${step.op} ${quote(step.right, doc)}, continue at step "${step.thenStep}"${otherwise}.`
    }
    case 'loop': {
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
      return `Save the current page${step.kind === 'text' ? ' as plain text' : ''}${
        step.saveAs === undefined ? '' : ` as "${renderValue(step.saveAs, doc)}"`
      }.`
    case 'compare':
      return 'Compare two saved results side by side (not available in this build).'
    case 'output':
      return step.kind === 'email_notice'
        ? `Notify you by email${step.subject === undefined ? '' : ` with the subject "${renderValue(step.subject, doc)}"`}.`
        : `Save the result as a local file${step.path === undefined ? '' : ` at "${renderValue(step.path, doc)}"`}.`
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

/** Renders the user-facing summary, step sentences and site list from the document itself. */
export function renderWorkflow(doc: WorkflowDocument): RenderedWorkflow {
  const sites = [...doc.permissions.domains]
  const schedule =
    doc.trigger === undefined
      ? 'It runs only when you start it.'
      : `It runs on a schedule (cron "${doc.trigger.cron}", ${doc.trigger.timezone}${lateWindowPhrase(doc)}${earlyCheckPhrase(doc)}).`
  const summary = `${doc.name}: fetches data from ${sites.join(', ')}. ${schedule}`
  return { summary, steps: doc.steps.map((step) => renderStep(step, doc)), sites }
}
