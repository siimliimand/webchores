import type { $ZodIssue } from 'zod/v4/core'
import { isTimeRelativeDefault } from './catchUp'
import { extractPlaceholderNames } from './interpolate'
import { recordingDocumentSchema, type RecordingDocument } from './recording'
import {
  ACTING_STEP_TYPES,
  PAGE_STEP_TYPES,
  parseLocator,
  workflowDocumentSchema,
  type WorkflowDocument,
  type WorkflowStep,
} from './schema'

/**
 * The one validator, shared by extension and backend (design.md decision 3).
 *
 * Two phases:
 * 1. structural — the zod schema in `schema.ts` (or `recording.ts`); its
 *    issues are mapped to named codes where the contract names one, generic
 *    ones keep a `ZOD_` code.
 * 2. semantic — the rules a JSON Schema cannot express, in contractual order:
 *    unique step ids → expect on page steps → effect rules → locator order →
 *    loop cap → step references → attachments → site boundary → placeholders →
 *    idempotency key → late window → input names/defaults.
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
  STEP_TYPE_REJECTED: 'STEP_TYPE_REJECTED',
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
  STEP_REF_UNKNOWN: 'STEP_REF_UNKNOWN',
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
      message: `Unknown step type ${named}. Schema version 1 allows only the fixed 16-step vocabulary.`,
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
          message: `Step "${step.id}" uses unknown locator "${locator}". Supported classes: role=, label=, attr:<name>=, text=, css=, pos=.`,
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

/** Strips `{{...}}` tokens, then checks the URL's host against the declared domains. */
function domainIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const domains = doc.permissions.domains.map((domain) => domain.toLowerCase())
  const hostAllowed = (host: string): boolean =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`))

  doc.steps.forEach((step, index) => {
    if (step.type !== 'navigate') return
    const stripped = step.url.replace(/\{\{\s*[^{}]*\s*\}\}/g, '')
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
        message: `Step "${step.id}" navigates to "${step.url}", whose host is not declared in permissions.domains (${domains.join(', ')}).`,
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
    if (step.type === 'navigate') scan(step.url, at('.url'), step.id, available)
    if (step.type === 'type' || step.type === 'select' || step.type === 'check') {
      scan(step.value, at('.value'), step.id, available)
    }
    if (step.type === 'download' || step.type === 'save_page') {
      scan(step.saveAs, at('.saveAs'), step.id, available)
    }
    if (step.type === 'output') {
      scan(step.subject, at('.subject'), step.id, available)
      scan(step.path, at('.path'), step.id, available)
    }
    if (step.type === 'branch') {
      scan(step.left, at('.left'), step.id, available)
      scan(step.right, at('.right'), step.id, available)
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

function rejectedTypeIssues(doc: WorkflowDocument): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  doc.steps.forEach((step: WorkflowStep, index) => {
    if (step.type === 'compare') {
      issues.push({
        code: 'STEP_TYPE_REJECTED',
        path: `steps[${index}]`,
        stepId: step.id,
        message: `Step "${step.id}" uses type "compare", which is not supported by this build.`,
      })
    }
  })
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
    ...rejectedTypeIssues(doc),
    ...duplicateIdIssues(doc),
    ...pageStepIssues(doc),
    ...effectIssues(doc),
    ...locatorIssues(doc),
    ...loopCapIssues(doc),
    ...stepRefIssues(doc),
    ...attachIssues(doc),
    ...domainIssues(doc),
    ...placeholderIssues(doc),
    ...idempotencyKeyIssues(doc),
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
          message: `Step "${step.id}" captured unknown locator "${candidate.locator}". Supported classes: role=, label=, attr:<name>=, text=, css=, pos=.`,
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
 *   actions, so branch, loop and transform steps never occur. The corpus's
 *   forward-compat `compare` step type stays structurally allowed, but the
 *   STEP_TYPE_REJECTED pass is left OUT of this validator all the same —
 *   recordings never contain compare.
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
