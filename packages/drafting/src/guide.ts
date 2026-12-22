import { VALIDATION_CODES } from '@bwa/workflow-schema'
import { ANSWER_FORMAT_CONTRACT } from './answerFormat'

/**
 * The schema guide builder (design.md decision 2): a compact plain-text guide
 * for the drafting model, GENERATED from the committed `schema.v1.json`
 * artifact — never hand-written, so it cannot drift from the schema the
 * validator enforces. `scripts/generate-schema-guide.ts` runs it at build
 * time and freezes the output into `schema-guide.generated.ts`; a freshness
 * test (`guide.test.ts`) fails when the artifact changes without
 * regeneration.
 *
 * The `cases` section is passed through when the artifact declares it and
 * omitted gracefully when it does not (`cases` lands in schema.v1.json via
 * the parallel add-readiness-check change; the prompt states the
 * `cases.item` expectation as a rule either way).
 */

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Resolves a local `#/$defs/<name>` reference one hop. */
function resolveRef(root: JsonRecord, node: JsonRecord): JsonRecord | null {
  const ref = node.$ref
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null
  // `#/$defs/<name>` → ['', '$defs', '<name>']; only top-level defs are used.
  const name = ref.slice(2).split('/')[1]
  if (name === undefined) return null
  const defs = root.$defs
  if (!isRecord(defs)) return null
  const target = defs[name]
  return isRecord(target) ? target : null
}

function formatRange(min: unknown, max: unknown): string {
  const parts: string[] = []
  if (typeof min === 'number') parts.push(`at least ${min}`)
  // zod caps integers at MAX_SAFE_INTEGER; that bound carries no information for the model.
  if (typeof max === 'number' && max !== Number.MAX_SAFE_INTEGER) parts.push(`at most ${max}`)
  return parts.length > 0 ? ` (${parts.join(', ')})` : ''
}

/** One-line description of a schema node; `depth` caps nested-object detail. */
function describeNode(root: JsonRecord, node: unknown, depth: number, seen: Set<string>): string {
  if (!isRecord(node)) return 'any'
  if (typeof node.$ref === 'string') {
    if (seen.has(node.$ref)) return '…'
    seen.add(node.$ref)
    const target = resolveRef(root, node)
    const description = target === null ? 'object' : describeNode(root, target, depth, seen)
    seen.delete(node.$ref)
    return description
  }
  if (Array.isArray(node.enum)) {
    return node.enum.map((value) => JSON.stringify(value)).join(' | ')
  }
  if (node.const !== undefined) return `exactly ${JSON.stringify(node.const)}`
  if (Array.isArray(node.oneOf)) {
    return `one of the step objects listed under STEP TYPES (${node.oneOf.length} allowed shapes)`
  }
  const type = node.type
  if (Array.isArray(type)) {
    return type.map((t) => String(t)).join(' or ')
  }
  switch (type) {
    case 'string': {
      let out = 'string'
      if (typeof node.minLength === 'number') out += `, at least ${node.minLength} character${node.minLength === 1 ? '' : 's'}`
      if (typeof node.maxLength === 'number') out += `, at most ${node.maxLength} characters`
      if (typeof node.pattern === 'string') out += ', matching a fixed pattern'
      return out
    }
    case 'integer':
    case 'number':
      return `${type}${formatRange(node.minimum, node.maximum)}`
    case 'boolean':
      return 'boolean'
    case 'array': {
      const item = describeNode(root, node.items, depth - 1, seen)
      let out = `array of ${item}`
      if (typeof node.minItems === 'number') out += `, at least ${node.minItems} item${node.minItems === 1 ? '' : 's'}`
      if (typeof node.maxItems === 'number') out += `, at most ${node.maxItems} items`
      return out
    }
    case 'object':
      if (depth > 0) return describeObjectInline(root, node, depth, seen)
      // Map-style objects stay cheap to render even collapsed.
      if (!isRecord(node.properties) && isRecord(node.additionalProperties)) {
        return `object mapping names to ${describeNode(root, node.additionalProperties, depth - 1, seen)}`
      }
      return 'object'
    default:
      return 'any'
  }
}

/** Fields of an object rendered inline as `name: description`, depth-capped. */
function describeObjectInline(root: JsonRecord, node: JsonRecord, depth: number, seen: Set<string>): string {
  const properties = isRecord(node.properties) ? node.properties : {}
  const required = Array.isArray(node.required) ? node.required.filter((key): key is string => typeof key === 'string') : []
  const keys = Object.keys(properties).filter((key) => key !== 'id' && key !== 'type')
  if (keys.length === 0) {
    // Map-style object (e.g. `inputs`): names map to an additionalProperties schema.
    if (isRecord(node.additionalProperties)) {
      return `object mapping names to ${describeNode(root, node.additionalProperties, depth - 1, seen)}`
    }
    return 'object'
  }
  if (keys.length > 9) return `object with ${keys.length} fields`
  const rendered = keys.map((key) => {
    const description = describeNode(root, properties[key], depth - 1, seen)
    return `${key}${required.includes(key) ? '' : ' (optional)'}: ${description}`
  })
  const tail = node.additionalProperties === false ? '; no extra fields' : ''
  return `object (${rendered.join('; ')}${tail})`
}

/** Collects every `enum` in the schema as `path: "a" | "b"` lines, in schema order. */
function collectEnums(
  root: JsonRecord,
  node: unknown,
  path: string,
  out: string[],
  seen: Set<string>,
): void {
  if (!isRecord(node)) return
  if (typeof node.$ref === 'string') {
    if (seen.has(node.$ref)) return
    seen.add(node.$ref)
    const target = resolveRef(root, node)
    if (target !== null) collectEnums(root, target, path, out, seen)
    seen.delete(node.$ref)
    return
  }
  if (Array.isArray(node.enum)) {
    const line = `${path}: ${node.enum.map((value) => JSON.stringify(value)).join(' | ')}`
    if (!out.includes(line)) out.push(line)
    return
  }
  if (Array.isArray(node.oneOf)) {
    for (const branch of node.oneOf) collectEnums(root, branch, path, out, seen)
    return
  }
  if (node.type === 'object') {
    if (isRecord(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        collectEnums(root, child, path === '' ? key : `${path}.${key}`, out, seen)
      }
    }
    if (isRecord(node.additionalProperties)) {
      collectEnums(root, node.additionalProperties, path === '' ? '*' : `${path}.*`, out, seen)
    }
  }
  if (node.type === 'array' && node.items !== undefined) {
    collectEnums(root, node.items, `${path}[]`, out, seen)
  }
}

/**
 * One-line meaning per validator code, rendered into the guide's rules list
 * so the model knows exactly WHY a draft is rejected. `guide.test.ts` fails
 * when VALIDATION_CODES grows without a meaning added here.
 */
export const CODE_MEANINGS: Record<string, string> = {
  SCHEMA_VERSION_UNSUPPORTED: 'the document must declare schema "1.0" exactly',
  WRITES_FORBIDDEN: 'permissions.writes must be false; write access does not exist in version 1',
  STEP_TYPE_UNKNOWN: 'only the fixed step vocabulary listed above is allowed — no other step types',
  COMPARE_INVALID:
    'a fetch workflow must not contain compare steps (a watch workflow must contain exactly one, reading a list or table an earlier extract step fills)',
  INCLUDE_CHANGES_INVALID: 'only an email_notice output may declare includeChanges',
  IDEMPOTENCY_KEY_FORBIDDEN: 'a watch workflow must not declare an idempotencyKey',
  CATCH_UP_FORBIDDEN:
    'a watch workflow always catches up latest — never catchUp "each" or a time-relative input default on a watch',
  LATE_WINDOW_CONFLICT: 'declare at most one of trigger.lateRunDays and trigger.lateRunHours, never both',
  ATTACH_INVALID:
    'only an email_notice output may attach, and only to an EARLIER download or save_page step of the same document',
  DUPLICATE_STEP_ID: 'step ids must be unique across the document',
  EXPECT_MISSING:
    'every page step (navigate, click, type, select, check, wait_for, extract, assert, download, save_page) must declare "expect" — what it waits for or checks',
  EFFECT_MISSING: 'every acting step (click, type, select, check, download) must declare its effect',
  EFFECT_WRITE: 'effect "write" is refused in version 1 — every acting step uses effect "read"',
  MONEY_WRITE_LOCKED: '(recordings only) a step that moved money is locked to effect "write"',
  LOCATOR_UNKNOWN: 'locators must use the supported syntax: role=, label=, beside=, attr:<name>=, text=, css=, pos=',
  LOCATOR_ORDER:
    'target.locators are an ordered fallback list: role first, then label, then attr, then text, then css, pos last — never out of order',
  LOOP_CAP_MISSING: 'every loop step must declare maxIterations (1..1000)',
  TARGET_ITEM_INVALID:
    'target.item names a loop over a list on the page that repeats the step, and is not combined with "within" or an "nth=" locator',
  LOOP_EACH_INVALID:
    'a loop over the items of a page list names them in "each" (locators that match every item), without "over" or "while", and a step it repeats targets the current item with "nth={{<loop id>_item}}|<list locator>"',
  LOOP_PAGES_INVALID:
    'result pages ("pages") belong to a loop over a page list ("each"), declare the most pages ("max", 2 to 10000), name the pager, and the last body step must open {{<loop id>_page_url}}, not a fixed address',
  LOOP_PAUSE_INVALID:
    'a repeat over a page list may declare "pause": {"items": {unit, min, max?}, "pages": {...}} with unit seconds, minutes, hours, days, weeks or months (a month is 30 days), the lowest amount not above the highest, at most 365 days; "pages" only with result pages; a missing pause means the default (2 to 6 seconds between items, 5 to 15 between pages)',
  LOOP_NESTED_INVALID:
    'a repeat may hold another repeat over a page list, at most three levels: the inner repeat and its steps stand together inside the outer repeat\'s "steps", and the inner way back opens {{<inner loop id>_page_url}}',
  BRANCH_INVALID:
    'a branch may ignore case ("ignoreCase") only with ==, !=, contains or not_contains; a number comparison ("as": "number") uses ==, !=, >, <, >= or <= with a number on the right; "all" and "any" are never both in one branch',
  TAB_INVALID:
    'tab names are plain and at most five tabs are used (main included); a tab step without an address goes to a tab opened earlier on every way; a repeat and the paths of a condition end in the tab they began in',
  PATHS_INVALID:
    'a branch "paths" ({"then": [ids], "else": [ids]}) lists the steps of its two paths directly behind the branch (first "then", then "else"), starts them with thenStep/elseStep, shares no step, never sits inside another path, stays inside its repeat, and a value only one path sets is used afterwards only in a saved row or a comparison',
  STEP_REF_UNKNOWN: 'branch thenStep/elseStep and loop steps entries must name step ids that exist',
  CASES_ITEM_INVALID: 'cases.item must name an existing download, extract or click step',
  DOMAIN_MISMATCH:
    'every navigate URL\'s host must be covered by permissions.domains (lowercase hostnames, no scheme, path or port)',
  PLACEHOLDER_UNKNOWN:
    'every {{placeholder}} must name a declared input or a variable an earlier extract/transform step set; in the values of a collect step {{page_url}} (the open page\'s address) and {{run_date}} (the day the run started, year-month-day) are also known, and no input or variable may take those two names',
  IDEMPOTENCY_KEY_NOT_TIME_RELATIVE:
    'an idempotencyKey on a fetch must contain a placeholder naming an input with a time-relative default (e.g. a month input defaulting to previous_month) — or be omitted',
  INPUT_DEFAULT_INVALID: 'the default "previous_month" is only valid on a month input',
  COLLECT_INVALID:
    'a collect step gives exactly one of source (a list or table an earlier extract step fills) or values; a list needs named columns, key names must be columns, saveAs is a .csv path inside Downloads, and collect belongs only in a fetch workflow',
  REMEMBER_INVALID:
    'an input\'s remember declares exactly one of add (a whole number other than 0, number inputs only) or from (a variable an earlier extract or transform step sets), and the input needs a fixed default',
  INPUT_NAME_INVALID: 'input names must be placeholder-safe: letters, digits, underscore, starting with a letter or underscore',
}

/** Rule bullets derived from the artifact's own structural constraints. */
function structuralRuleLines(root: JsonRecord): string[] {
  const lines: string[] = []
  if (root.additionalProperties === false) {
    lines.push('The document has exactly the envelope fields above; every object rejects unknown (extra) fields.')
  }
  const steps = isRecord(root.properties) ? root.properties.steps : undefined
  if (
    isRecord(steps) &&
    typeof steps.minItems === 'number' &&
    steps.minItems > 0
  ) {
    lines.push(`steps must contain at least ${steps.minItems} step${steps.minItems === 1 ? '' : 's'}.`)
  }
  const permissions = isRecord(root.properties) ? isRecord(root.properties.permissions) ? root.properties.permissions : undefined : undefined
  const writes = isRecord(permissions) && isRecord(permissions.properties) ? permissions.properties.writes : undefined
  if (isRecord(writes) && writes.const === false) {
    lines.push('permissions.writes is always false — version 1 reads, it never writes.')
  }
  return lines
}

/** Builds the guide text from a parsed `schema.v1.json` (deterministic output). */
export function buildSchemaGuide(schema: unknown): string {
  const root: JsonRecord = isRecord(schema) ? schema : {}
  const properties = isRecord(root.properties) ? root.properties : {}
  const required = Array.isArray(root.required)
    ? root.required.filter((key): key is string => typeof key === 'string')
    : []
  const schemaConst = isRecord(properties.schema) ? properties.schema.const : undefined
  const version = typeof schemaConst === 'string' ? schemaConst : '1'

  const lines: string[] = []
  lines.push(`WORKFLOW DOCUMENT GUIDE (schema version ${version})`)
  lines.push('')

  // Envelope: required fields first, then optional ones.
  const optionalKeys = Object.keys(properties).filter((key) => !required.includes(key))
  lines.push('DOCUMENT ENVELOPE — the draft is one JSON object:')
  if (required.length > 0) lines.push('Required fields:')
  for (const key of required) {
    if (key === 'steps') {
      const stepsNode = properties.steps
      const atLeast = isRecord(stepsNode) && typeof stepsNode.minItems === 'number' ? `, at least ${stepsNode.minItems}` : ''
      lines.push(`- steps — array of step objects${atLeast}; every allowed step type is listed under STEP TYPES`)
      continue
    }
    lines.push(`- ${key} — ${describeNode(root, properties[key], 2, new Set())}`)
  }
  if (optionalKeys.length > 0) lines.push('Optional fields (omit unless needed):')
  for (const key of optionalKeys) {
    lines.push(`- ${key} — ${describeNode(root, properties[key], 2, new Set())}`)
  }
  lines.push('')

  // Step types, resolved through steps.items.$ref.
  const stepsNode = properties.steps
  const stepUnion = resolveStepsUnion(root, stepsNode)
  lines.push(
    'STEP TYPES — each step is an object with id (string, unique) and type set to exactly one of the types below:',
  )
  if (stepUnion.length > 0) {
    for (const step of stepUnion) lines.push(describeStepType(root, step))
    const shared = collectSharedObjects(root, stepUnion)
    if (shared.length > 0) {
      lines.push('')
      lines.push('SHARED FIELD OBJECTS — the objects named by step fields above:')
      for (const { label, node } of shared) {
        lines.push(`- ${label} — ${describeNode(root, node, 2, new Set())}`)
      }
    }
  } else {
    lines.push('(step vocabulary unavailable)')
  }
  lines.push('')

  // Enums collected from the whole document shape.
  const enumLines: string[] = []
  collectEnums(root, { type: 'object', properties }, '', enumLines, new Set())
  if (enumLines.length > 0) {
    lines.push('ENUMS — exact allowed values:')
    for (const line of enumLines) lines.push(`- ${line}`)
    lines.push('')
  }

  // Rules: structure-derived bullets, then every validator code with its meaning.
  lines.push('RULES — the validator rejects the document when any of these fail:')
  for (const line of structuralRuleLines(root)) lines.push(`- ${line}`)
  for (const code of Object.values(VALIDATION_CODES)) {
    const meaning = CODE_MEANINGS[code]
    if (meaning !== undefined) lines.push(`- ${code}: ${meaning}`)
  }
  lines.push('')

  lines.push(ANSWER_FORMAT_CONTRACT)
  return lines.join('\n')
}

/** The step oneOf branches from `steps.items.$ref`, in vocabulary order. */
function resolveStepsUnion(root: JsonRecord, stepsNode: unknown): JsonRecord[] {
  if (!isRecord(stepsNode)) return []
  const items = isRecord(stepsNode.items) ? stepsNode.items : undefined
  if (items === undefined) return []
  const target = resolveRef(root, items)
  if (target === null || !Array.isArray(target.oneOf)) return []
  return target.oneOf.filter(isRecord)
}

function describeStepType(root: JsonRecord, step: JsonRecord): string {
  const type = isRecord(step.properties) ? step.properties.type : undefined
  const typeName = isRecord(type) && typeof type.const === 'string' ? type.const : '?'
  const properties = isRecord(step.properties) ? step.properties : {}
  const required = Array.isArray(step.required)
    ? step.required.filter((key): key is string => typeof key === 'string')
    : []
  const fieldKeys = Object.keys(properties).filter((key) => key !== 'id' && key !== 'type')
  const requiredFields = fieldKeys.filter((key) => required.includes(key))
  const optionalFields = fieldKeys.filter((key) => !required.includes(key))
  // Depth 0: shared $ref objects (target, expect, …) collapse to `object`
  // here and are described once under SHARED FIELD OBJECTS.
  const parts: string[] = []
  if (requiredFields.length > 0) {
    parts.push(
      `required ${requiredFields.map((key) => `${key} (${describeNode(root, properties[key], 0, new Set())})`).join(', ')}`,
    )
  }
  if (optionalFields.length > 0) {
    parts.push(
      `optional ${optionalFields.map((key) => `${key} (${describeNode(root, properties[key], 0, new Set())})`).join(', ')}`,
    )
  }
  return parts.length > 0 ? `- ${typeName}: ${parts.join('; ')}` : `- ${typeName}: (no fields beyond id and type)`
}

/**
 * The distinct $ref objects reachable from step fields (target, expect,
 * within, …), each labelled by its first property name, in first-use order.
 */
function collectSharedObjects(root: JsonRecord, steps: readonly JsonRecord[]): Array<{ label: string; node: JsonRecord }> {
  const out: Array<{ label: string; node: JsonRecord }> = []
  const seenRefs = new Set<string>()
  const visit = (node: unknown, hint: string): void => {
    if (!isRecord(node)) return
    if (typeof node.$ref === 'string') {
      if (seenRefs.has(node.$ref)) return
      const target = resolveRef(root, node)
      if (target === null || target.type !== 'object') return
      seenRefs.add(node.$ref)
      out.push({ label: hint, node: target })
      visit(target, hint)
      return
    }
    if (isRecord(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) visit(child, key)
    }
  }
  for (const step of steps) {
    if (isRecord(step.properties)) {
      for (const [key, child] of Object.entries(step.properties)) visit(child, key)
    }
  }
  return out
}
