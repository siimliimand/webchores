import { PAUSE_UNITS } from './pause'
import './config'
import { z } from 'zod'

/**
 * Structural schema for workflow documents (schema version 1).
 *
 * Deliberately syntax-only: the rules a JSON Schema cannot express — unique
 * step ids, `expect` on page steps, effect rules, locator order, the loop
 * iteration cap, step references, the site boundary and placeholder
 * resolution — live in `validate.ts` as semantic passes. The JSON Schema
 * artifact (`jsonSchema.ts`) is generated from THIS schema, so it accepts a
 * superset of what `validateWorkflow` accepts. That direction is contractual:
 * JSON Schema accepts ⊇ validator accepts.
 */

export const SCHEMA_VERSION = '1.0'

/** The fixed v1 step vocabulary. Anything else (incl. `upload`, `call_server`, `decide`) is rejected. */
export const STEP_TYPES = [
  'navigate',
  'click',
  'type',
  'select',
  'check',
  'wait_for',
  'extract',
  'transform',
  'assert',
  'branch',
  'loop',
  'download',
  'save_page',
  'compare',
  'collect',
  'tab',
  'output',
  'ask_human',
] as const
export type StepType = (typeof STEP_TYPES)[number]

/** Steps that inspect or act on a page and therefore must carry `expect`. */
export const PAGE_STEP_TYPES = [
  'navigate',
  'click',
  'type',
  'select',
  'check',
  'wait_for',
  'extract',
  'assert',
  'download',
  'save_page',
] as const

/** Steps that act on the page and therefore must declare `effect`. Version 1 refuses `write`. */
export const ACTING_STEP_TYPES = ['click', 'type', 'select', 'check', 'download'] as const

/** Step types that may carry a `target`. */
export const TARGET_STEP_TYPES = [
  'click',
  'type',
  'select',
  'check',
  'extract',
  'assert',
  'download',
  'wait_for',
  'save_page',
] as const

export const EFFECTS = ['read', 'write'] as const
export type Effect = (typeof EFFECTS)[number]

export const ON_FAIL_ACTIONS = ['request_sign_in', 'ask_human', 'stop'] as const
export type OnFailAction = (typeof ON_FAIL_ACTIONS)[number]

export const BRANCH_OPS = ['==', '!=', '>', '<', '>=', '<=', 'contains', 'not_contains'] as const
export type BranchOp = (typeof BRANCH_OPS)[number]

export const TRANSFORM_FNS = ['format_date', 'parse_number', 'regex', 'table_lookup'] as const
export type TransformFn = (typeof TRANSFORM_FNS)[number]

export const INPUT_TYPES = ['text', 'email', 'number', 'month', 'date'] as const
export type InputType = (typeof INPUT_TYPES)[number]

export const OUTPUT_KINDS = ['local_file', 'email_notice'] as const
export type OutputKind = (typeof OUTPUT_KINDS)[number]

/** The two v1 workflow kinds (add-watch-workflows): one-shot fetches and scheduled watches. */
export const WORKFLOW_KINDS = ['fetch', 'watch'] as const
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number]

/**
 * What `compare` reports (add-watch-workflows design decision 1): the items
 * that are new since the saved copy, or removals too. Absent means `new`.
 */
export const COMPARE_REPORT_MODES = ['new', 'new_and_removed'] as const
export type CompareReportMode = (typeof COMPARE_REPORT_MODES)[number]

/** What `save_page` serializes: the styled snapshot, or plain text (task 7.7). Defaults to `html`. */
export const SAVE_PAGE_KINDS = ['html', 'text'] as const
export type SavePageKind = (typeof SAVE_PAGE_KINDS)[number]

/** How a collection is saved (add-workflow-memory): one growing file, or a new file per run. Absent means `append`. */
/** Where collected rows are added when not to a file in Downloads (add-condition-paths-tabs-and-google-files, design decision 12). */
export const COLLECT_DESTINATIONS = ['google_sheet', 'google_doc'] as const
export type CollectDestination = (typeof COLLECT_DESTINATIONS)[number]

export const COLLECT_MODES = ['append', 'per_run'] as const
export type CollectMode = (typeof COLLECT_MODES)[number]

/** What a `collect` step does with a list that is found but has no rows. Absent means `stop`. */
export const COLLECT_ON_EMPTY = ['stop', 'accept'] as const
export type CollectOnEmpty = (typeof COLLECT_ON_EMPTY)[number]

export const COLLECT_SEPARATORS = ['comma', 'semicolon'] as const
export type CollectSeparator = (typeof COLLECT_SEPARATORS)[number]

/** What a collected column takes from its element: its text (default) or its link address. */
export const COLUMN_READS = ['text', 'link'] as const
export type ColumnRead = (typeof COLUMN_READS)[number]

export const FAILURE_THENS = ['pause_and_notify', 'stop'] as const
export type FailureThen = (typeof FAILURE_THENS)[number]

/**
 * How a version was built (add-guided-builder task 1.1). Optional so every
 * schema-1 document authored before the field stays valid; a guided session's
 * draft declares `guided` and validation refuses anything outside this
 * vocabulary (the error message names the field).
 */
export const BUILD_MODES = ['guided', 'recorded', 'imported'] as const
export type BuildMode = (typeof BUILD_MODES)[number]

/**
 * Catch-up policies for occurrences missed while the machine was off (design
 * decision 6 of add-offline-aware-scheduling): `each` runs every missed
 * occurrence inside its late-run window, oldest first; `latest` runs only the
 * newest one and supersedes the older ones. Absent on the trigger means
 * derived — see `effectiveCatchUp` in `catchUp.ts`.
 */
export const CATCH_UP_POLICIES = ['each', 'latest'] as const
export type CatchUpPolicy = (typeof CATCH_UP_POLICIES)[number]

/** Default per-step check timeout in ms. */
export const defaultTimeoutMs = 15_000
/**
 * The cap on a document's optional `changeNote` (task 1.1 of
 * add-version-history-and-diff): a short plain-text note from the version's
 * author, shown as text (never markup) next to the computed diff. The limit
 * is a structural rule (`maxLength` in the generated JSON Schema), so both
 * validator ends enforce it identically.
 */
export const CHANGE_NOTE_MAX_LENGTH = 500

/** Names usable as inputs, transform variables and `{{placeholders}}`. */
export const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/

// ---------------------------------------------------------------------------
// Locators
// ---------------------------------------------------------------------------

/** Locator classes in the contractual order: semantic first, structural last. */
export const LOCATOR_CLASSES = ['role', 'label', 'beside', 'attr', 'text', 'css', 'pos'] as const
export type LocatorClass = (typeof LOCATOR_CLASSES)[number]

export const LOCATOR_RANKS: Record<LocatorClass, number> = {
  role: 0,
  label: 1,
  beside: 1,
  attr: 2,
  text: 3,
  css: 4,
  pos: 5,
}

/**
 * Locator syntax per class.
 *
 * PARITY RULE: the validator must accept exactly what the resolver accepts —
 * these patterns mirror the interpreter's resolver patterns one for one
 * (packages/interpreter/src/locators.ts: ROLE/LABEL/ATTR/TEXT/CSS/POS
 * PATTERN), including the dotall `s` flag (capture emits raw `textContent`,
 * which for pretty-printed markup contains newlines) and the resolver's
 * optional EMPTY `[name=]` in the role form. Change the two files together,
 * never one side alone: a divergence either refuses at Stop a recording the
 * interpreter would happily run (LOCATOR_UNKNOWN) or passes a locator the
 * resolver cannot parse.
 */
const LOCATOR_PATTERNS: Record<LocatorClass, RegExp> = {
  // role=<aria-role>[name=<accessible name>]
  role: /^role=[a-z]+(\[name=[^\]]*\])?$/,
  label: /^label=.+$/s,
  // beside=<caption>: the value next to a caption; the caption is never empty.
  beside: /^beside=(?!\s*$).+$/s,
  attr: /^attr:[A-Za-z_][A-Za-z0-9_-]*=.+$/s,
  text: /^text=.+$/s,
  css: /^css=.+$/s,
  pos: /^pos=\d+,\d+$/,
}

export interface ParsedLocator {
  kind: LocatorClass
  rank: number
}

/** One item of a list: `nth=<n>|<locator>`, n from 1, or a placeholder a loop fills in (`nth={{each_item}}|css=…`). */
const ITEM_LOCATOR_PATTERN = /^nth=([1-9]\d*|\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\})\|(.+)$/s

export interface ItemLocator {
  /** The 1-based position, or the placeholder that names it. */
  position: string
  /** The locator that answers every item of the list. */
  list: string
}

/** Splits `nth=<n>|<locator>`; null for any other locator (one item of an item is not a locator). */
export function parseItemLocator(locator: string): ItemLocator | null {
  const match = ITEM_LOCATOR_PATTERN.exec(locator)
  if (match === null || match[1] === undefined || match[2] === undefined) return null
  return match[2].startsWith('nth=') ? null : { position: match[1], list: match[2] }
}

/** Returns the locator class and rank, or null when the locator syntax is unknown. An item locator has its list's class. */
export function parseLocator(locator: string): ParsedLocator | null {
  const item = parseItemLocator(locator)
  if (item !== null) return parseLocator(item.list)
  for (const kind of LOCATOR_CLASSES) {
    if (LOCATOR_PATTERNS[kind].test(locator)) return { kind, rank: LOCATOR_RANKS[kind] }
  }
  return null
}

// ---------------------------------------------------------------------------
// Shared step fragments
// ---------------------------------------------------------------------------

/**
 * A target's container scope (design decision 3 of harden-run-correctness):
 * the locators resolve INSIDE the single visible element with this role whose
 * text contains the interpolated `containsText`. `containsText` is a
 * `{{placeholder}}` template like every other placeholder surface (checked by
 * the placeholder pass in `validate.ts`); the container's uniqueness is the
 * interpreter's job (task 2.3), not a structural rule. One level only: the
 * shape carries no nested target, so a nested scope is structurally
 * impossible.
 */
export const withinSchema = z.strictObject({
  role: z.string().min(1),
  containsText: z.string().min(1),
})
export type Within = z.infer<typeof withinSchema>

export const targetSchema = z.strictObject({
  /** Ordered fallback list: role and accessible name first … CSS path and position last. */
  locators: z.array(z.string()).min(1),
  /** Optional container scope the locators resolve inside (see `withinSchema`). */
  within: withinSchema.optional(),
  /**
   * The id of a loop (over a list on the page) whose CURRENT item this target
   * lies in: the locators then count only inside that item, so a missing value
   * in one row can never take the next row's (add-point-first-building design
   * decision 6). Not together with `within` or an `nth=` locator
   * (TARGET_ITEM_INVALID holds the rules the JSON Schema cannot express).
   */
  item: z.string().min(1).optional(),
})
export type Target = z.infer<typeof targetSchema>

export const expectationsSchema = z.strictObject({
  textVisible: z.string().optional(),
  fieldEquals: z.string().optional(),
  elementPresent: z.string().optional(),
  mime: z.string().optional(),
  minBytes: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(0).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
})
export type Expectations = z.infer<typeof expectationsSchema>

const onFailSchema = z.enum(ON_FAIL_ACTIONS).optional()
const effectSchema = z.enum(EFFECTS).optional()
const expectSchema = expectationsSchema.optional()
const saveAsSchema = z.string().optional()

const branchOperandSchema = z.strictObject({
  left: z.string(),
  op: z.enum(BRANCH_OPS),
  right: z.string(),
})
export type BranchOperand = z.infer<typeof branchOperandSchema>

/**
 * One further comparison of a `branch` (task 2.1 of
 * add-condition-paths-tabs-and-google-files). `as: 'number'` compares both sides
 * as numbers, `decimal` is the page's decimal sign (default "."). The rules the
 * JSON Schema cannot express are `BRANCH_INVALID`.
 */
export const DECIMAL_SIGNS = ['.', ','] as const
export const comparisonSchema = z.strictObject({
  left: z.string(),
  op: z.enum(BRANCH_OPS),
  right: z.string(),
  ignoreCase: z.boolean().optional(),
  as: z.literal('number').optional(),
  decimal: z.enum(DECIMAL_SIGNS).optional(),
})
export type Comparison = z.infer<typeof comparisonSchema>
/** The most further comparisons next to the first (ten in all). */
export const MAX_FURTHER_COMPARISONS = 9

const stepIdSchema = z.string().min(1)

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

const navigateStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('navigate'),
  url: z.string().min(1),
  expect: expectSchema,
  onFail: onFailSchema,
})

/** How a click step acts instead of clicking: it loads the address of the element's link. */
export const CLICK_OPEN_MODES = ['address'] as const
export type ClickOpenMode = (typeof CLICK_OPEN_MODES)[number]

const clickStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('click'),
  effect: effectSchema,
  target: targetSchema,
  /**
   * `address`: no click. The run loads the address of the link the element is
   * in (else of the only link inside it) in its own tab, inside the allowed
   * sites, and checks `expect` there. Absent means an ordinary click.
   */
  open: z.enum(CLICK_OPEN_MODES).optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const typeStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('type'),
  effect: effectSchema,
  target: targetSchema,
  value: z.string().optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const selectStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('select'),
  effect: effectSchema,
  target: targetSchema,
  value: z.string().optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const checkStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('check'),
  effect: effectSchema,
  target: targetSchema,
  value: z.string().optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const waitForStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('wait_for'),
  target: targetSchema.optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const extractStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('extract'),
  set: z
    .string()
    .regex(identifierPattern, 'set must be a variable name (letters, digits, underscore)')
    .optional(),
  target: targetSchema,
  /**
   * True when the value may be missing on the page: a missing value reads as
   * an empty text instead of failing the step. Absent = required, as before.
   */
  optional: z.boolean().optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const transformStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('transform'),
  set: z.string().regex(identifierPattern, 'set must be a variable name (letters, digits, underscore)'),
  fn: z.enum(TRANSFORM_FNS),
  args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  onFail: onFailSchema,
})

const assertStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('assert'),
  target: targetSchema.optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

/**
 * The steps of a condition's two paths (task 2.4 of
 * add-condition-paths-tabs-and-google-files, design decision 3). Both lists
 * stand directly behind the branch in the flat step list, first `then`, then
 * `else`; the steps behind both are the common part. The rules a JSON Schema
 * cannot express are `PATHS_INVALID`.
 */
export const branchPathsSchema = z.strictObject({
  then: z.array(stepIdSchema).min(1),
  else: z.array(stepIdSchema).optional(),
})
export type BranchPaths = z.infer<typeof branchPathsSchema>

const branchStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('branch'),
  left: z.string(),
  op: z.enum(BRANCH_OPS),
  right: z.string(),
  /** Compare without regard to upper and lower case; only with `==`, `!=` and `contains` (BRANCH_INVALID). */
  ignoreCase: z.boolean().optional(),
  /** Compare both sides as numbers; not with `contains` / `not_contains`, and a fixed right side must be a number (BRANCH_INVALID). */
  as: z.literal('number').optional(),
  /** The page's decimal sign for `as: 'number'`; absent means ".". */
  decimal: z.enum(DECIMAL_SIGNS).optional(),
  /** Further comparisons, all of which must be met. Never together with `any`. */
  all: z.array(comparisonSchema).min(1).max(MAX_FURTHER_COMPARISONS).optional(),
  /** Further comparisons, one of which (or the first) is enough. Never together with `all`. */
  any: z.array(comparisonSchema).min(1).max(MAX_FURTHER_COMPARISONS).optional(),
  thenStep: stepIdSchema,
  elseStep: stepIdSchema.optional(),
  /** The two paths as blocks of the flat list; absent for a branch that only jumps. */
  paths: branchPathsSchema.optional(),
  onFail: onFailSchema,
})

/**
 * How a repeat over a page list reaches its next result page. `link`: `target`
 * is the next link or button. `number`: `target` is the pager's container; the
 * run clicks the control whose whole text is the current page number plus one.
 * `max` (2..10000, required by LOOP_PAGES_INVALID) is the most pages opened.
 */
export const loopPagesSchema = z.strictObject({
  by: z.enum(['link', 'number']),
  target: z.array(z.string().min(1)).min(1),
  max: z.number().int().min(2).max(10_000).optional(),
})
export type LoopPages = z.infer<typeof loopPagesSchema>

/** A pause: an amount and a unit, or a range from which a random length is drawn each time (rules: LOOP_PAUSE_INVALID). */
export const pauseSchema = z.strictObject({
  unit: z.enum(PAUSE_UNITS),
  min: z.number().min(0),
  max: z.number().min(0).optional(),
})

const loopStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('loop'),
  over: z.string().optional(),
  while: branchOperandSchema.optional(),
  /**
   * Repeats the body for each item of a list on the page: ranked locators
   * that answer EVERY item. The body reaches the current one through
   * `nth={{<loop id>_item}}|<locator>`. `maxIterations` is how many items are
   * done at most; the rest are left out with a warning (LOOP_EACH_INVALID
   * holds the rules the JSON Schema cannot express).
   */
  each: z.array(z.string().min(1)).min(1).optional(),
  /** Go on to the next result pages after the last item of a page; only with `each`. `maxIterations` then counts items per page. */
  pages: loopPagesSchema.optional(),
  /**
   * Items that an earlier successful run of this workflow did are skipped;
   * they are remembered on the device only when a run succeeds. Only with
   * `each` (LOOP_EACH_INVALID). Absent means every item is done.
   */
  skipKnown: z.boolean().optional(),
  /** Pauses between items and between result pages; a missing one means the default (2 to 6 s, 5 to 15 s). */
  pause: z.strictObject({ items: pauseSchema.optional(), pages: pauseSchema.optional() }).optional(),
  /** Required in practice; enforced semantically (LOOP_CAP_MISSING) so the JSON Schema stays a superset. */
  maxIterations: z.number().int().min(1).max(1000).optional(),
  steps: z.array(stepIdSchema).min(1),
  onFail: onFailSchema,
})

const downloadStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('download'),
  effect: effectSchema,
  target: targetSchema,
  saveAs: saveAsSchema,
  expect: expectSchema,
  onFail: onFailSchema,
})

const savePageStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('save_page'),
  /** `html` (styled snapshot) or `text` (plain text); absent means `html`. */
  kind: z.enum(SAVE_PAGE_KINDS).optional(),
  target: targetSchema.optional(),
  saveAs: saveAsSchema,
  expect: expectSchema,
  onFail: onFailSchema,
})

/**
 * The Watch comparison (add-watch-workflows tasks 1.1; design decisions 1, 4
 * and 6). `source` names the variable an earlier `extract` step filled with a
 * list or table; `key` names the fields that identify one item (the whole
 * normalised item text when absent); `report` selects `new` (default) or
 * `new_and_removed`; `allowEmpty` accepts a legitimately empty source, such
 * as an empty inbox (absent means false).
 *
 * The rules a JSON Schema cannot express stay semantic in `validate.ts`
 * (COMPARE_INVALID, so the generated artifact keeps its superset direction):
 * which document kind may carry the step at all, that a Watch document has
 * exactly one of it, that `source` names an EARLIER list/table extract, and
 * that `key` is only valid for a table source.
 */
const compareStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('compare'),
  /** The variable an earlier extract step filled with a list or table. */
  source: z.string().min(1),
  /** Field names that identify one item; only valid for a table source. */
  key: z.array(z.string().min(1)).min(1).optional(),
  /** Absent means `new`. */
  report: z.enum(COMPARE_REPORT_MODES).optional(),
  /** An empty source is not a broken page. Absent means false. */
  allowEmpty: z.boolean().optional(),
  onFail: onFailSchema,
})

/**
 * One collected column (add-workflow-memory design decision 4): read from a
 * table header (`field`) or from locators that apply INSIDE one row
 * (`locators`). Exactly one of the two, and a unique name, are semantic rules
 * (`COLLECT_INVALID` in `validate.ts`) so the JSON Schema stays a superset.
 */
export const collectColumnSchema = z.strictObject({
  name: z.string().min(1),
  field: z.string().min(1).optional(),
  locators: z.array(z.string()).min(1).optional(),
  /** Absent means `text`. */
  read: z.enum(COLUMN_READS).optional(),
})
export type CollectColumn = z.infer<typeof collectColumnSchema>

/**
 * The `collect` step (add-workflow-memory task 1.1): adds rows from a list or
 * table (`source`, a variable an earlier `extract` filled) or one row of named
 * values per run (`values`) to a collection kept on the device. Which row
 * source is used, the key, columns and the file path are semantic rules
 * (`COLLECT_INVALID`), as for `compare`.
 */
const collectStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('collect'),
  source: z.string().min(1).optional(),
  values: z.record(z.string(), z.string()).optional(),
  columns: z.array(collectColumnSchema).min(1).optional(),
  key: z.array(z.string().min(1)).min(1).optional(),
  mode: z.enum(COLLECT_MODES).optional(),
  onEmpty: z.enum(COLLECT_ON_EMPTY).optional(),
  saveAs: z.string().min(1),
  separator: z.enum(COLLECT_SEPARATORS).optional(),
  /**
   * Rows are added to a Google Sheet or Doc the user picked on this device
   * instead of a CSV file. The file itself (id, name) is never part of the
   * document: only the kind. `line` (a Doc only) is the template of one line,
   * `numbers` names the columns saved as numbers (rules: `COLLECT_INVALID`).
   */
  to: z.enum(COLLECT_DESTINATIONS).optional(),
  line: z.string().min(1).optional(),
  numbers: z.array(z.string().min(1)).min(1).optional(),
  /** Columns of a Google Sheet whose filled cells a run may overwrite; without it no filled cell is changed. */
  overwrite: z.array(z.string().min(1)).min(1).optional(),
  onFail: onFailSchema,
})

const outputStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('output'),
  kind: z.enum(OUTPUT_KINDS),
  to: z.literal('owner').optional(),
  /**
   * Names an earlier `download` or `save_page` step whose captured file the
   * notice email attaches. Structural only: which step it may name (one that
   * exists, captures a file and runs BEFORE this output) and which output
   * kind may carry it (only `email_notice`) are validated semantically in
   * `validate.ts` (ATTACH_INVALID), so the JSON Schema stays a superset.
   */
  attach: stepIdSchema.optional(),
  /**
   * True when the notice email should carry the changed lines themselves
   * (add-watch-workflows design decision 7): a per-workflow choice, off by
   * default. Structural only: only an `email_notice` output may declare it —
   * INCLUDE_CHANGES_INVALID in `validate.ts`, so the JSON Schema stays a
   * superset. The lines are capped and transient on the server; the wording
   * that says so lives in the renderer.
   */
  includeChanges: z.boolean().optional(),
  subject: z.string().optional(),
  path: z.string().optional(),
  onFail: onFailSchema,
})

/** The first tab of a run (design decision 7 of add-condition-paths-tabs-and-google-files). */
export const MAIN_TAB = 'main'
/** The most tabs one run holds, `main` included. */
export const MAX_TABS = 5
export const tabNamePattern = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,29}$/u

/**
 * Opens a named tab (with `url`, or loads it when the tab is open) or goes to a
 * tab opened earlier (without). Rules a JSON Schema cannot express: `TAB_INVALID`.
 */
const tabStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('tab'),
  name: z.string().min(1).max(30),
  url: z.string().min(1).optional(),
  expect: expectSchema,
  onFail: onFailSchema,
})

const askHumanStepSchema = z.strictObject({
  id: stepIdSchema,
  type: z.literal('ask_human'),
  question: z.string().min(1),
  onFail: onFailSchema,
})

/**
 * The 17 schema-1 step schemas, in vocabulary order. Exported additively for
 * the recording document (tasks 1.1 of add-recorder, design decision 1): the
 * recording union extends each member with `capture` metadata, built from
 * THIS array so the two unions cannot drift.
 */
export const workflowStepSchemaMembers = [
  navigateStepSchema,
  clickStepSchema,
  typeStepSchema,
  selectStepSchema,
  checkStepSchema,
  waitForStepSchema,
  extractStepSchema,
  transformStepSchema,
  assertStepSchema,
  branchStepSchema,
  loopStepSchema,
  downloadStepSchema,
  savePageStepSchema,
  compareStepSchema,
  collectStepSchema,
  tabStepSchema,
  outputStepSchema,
  askHumanStepSchema,
] as const

export const stepSchema = z.discriminatedUnion('type', [...workflowStepSchemaMembers])
export type WorkflowStep = z.infer<typeof stepSchema>

/** The Watch comparison step (add-watch-workflows). */
export type CompareStep = Extract<WorkflowStep, { type: 'compare' }>
/** The collecting step (add-workflow-memory). */
export type CollectStep = Extract<WorkflowStep, { type: 'collect' }>
/** The extraction step whose variable a compare's `source` names. */
export type ExtractStep = Extract<WorkflowStep, { type: 'extract' }>

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

/**
 * Lowercase hostnames only (no scheme, path or port). Shared by workflow
 * `permissions.domains` and the recording document's captured `domains`
 * (tasks 1.1 of add-recorder).
 */
export const hostnamePattern =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

export const scheduleTriggerSchema = z.strictObject({
  type: z.literal('schedule'),
  /** Exactly five space-separated fields. Semantic cron validation happens at occurrence time via croner. */
  cron: z.string().regex(/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/, 'cron must be exactly five space-separated fields'),
  timezone: z
    .string()
    .refine(
      (tz) => {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: tz })
          return true
        } catch {
          return false
        }
      },
      'timezone must be a valid IANA time zone',
    ),
  /** Mutually exclusive with `lateRunHours`; enforced semantically (LATE_WINDOW_CONFLICT). */
  lateRunDays: z.number().int().min(0).max(60).optional(),
  /** Mutually exclusive with `lateRunDays`; enforced semantically (LATE_WINDOW_CONFLICT). */
  lateRunHours: z.number().int().min(1).max(168).optional(),
  /**
   * Explicit catch-up policy for occurrences missed while the machine was off
   * (design decision 6 of add-offline-aware-scheduling). Absent means derived
   * from the declared inputs: `each` when any input has a time-relative
   * default (a missed occurrence would produce a DIFFERENT result), otherwise
   * `latest`. Derivation lives in `effectiveCatchUp` (`catchUp.ts`); an
   * explicit value here always wins over it.
   */
  catchUp: z.enum(CATCH_UP_POLICIES).optional(),
  /**
   * The early sign-in check (design decision 10 of harden-run-correctness):
   * on the due day, at the first service-worker start at or after 06:00 in
   * the workflow timezone, one sign-in probe per site before the due time.
   * Absent means on; `false` turns it off for this workflow (suggested for
   * single-session sites, where the check can end the user's own session).
   */
  earlyCheck: z.boolean().optional(),
})
export type ScheduleTrigger = z.infer<typeof scheduleTriggerSchema>

export const permissionsSchema = z.strictObject({
  domains: z
    .array(z.string().regex(hostnamePattern, 'must be a hostname: lowercase, no scheme, path or port'))
    .min(1),
  writes: z.literal(false, {
    error: () => 'permissions.writes must be false; write access is not supported in version 1',
  }),
})
export type Permissions = z.infer<typeof permissionsSchema>

/**
 * A remembered input (add-workflow-memory task 1.1): after each successful
 * run its value either grows by `add` or takes the variable `from`. Exactly
 * one of the two, a fixed default and a number type for `add` are semantic
 * rules (`REMEMBER_INVALID`), so the JSON Schema stays a superset.
 */
export const rememberSchema = z.strictObject({
  add: z.number().int().optional(),
  from: z.string().regex(identifierPattern, 'from must be a variable name (letters, digits, underscore)').optional(),
})
export type Remember = z.infer<typeof rememberSchema>

export const inputSchema = z.strictObject({
  type: z.enum(INPUT_TYPES),
  default: z.union([z.string(), z.number()]).optional(),
  required: z.boolean().optional(),
  remember: rememberSchema.optional(),
})
export type WorkflowInput = z.infer<typeof inputSchema>

export const onFailureSchema = z.strictObject({
  retry: z.number().int().min(0).max(3),
  then: z.enum(FAILURE_THENS),
})
export type OnFailure = z.infer<typeof onFailureSchema>

/**
 * The standing answers (task 1.1 of add-readiness-check): answered once per
 * workflow and stored IN the document, so every later run follows them instead
 * of re-asking. `item` names THE step that picks the item to fetch; it must
 * resolve to an existing download, extract or click step, which
 * `casesItemIssues` in `validate.ts` checks semantically (a JSON Schema cannot
 * express step references). `nothingFound` and `several` say what a run does
 * when that step finds nothing or matches several elements — `stop` keeps the
 * baseline ambiguity failure, `ask` pauses as ask-human, and `succeed_empty`
 * (nothing-found only) ends the run succeeded with no file.
 *
 * Every field is optional because hand-authored documents exist and a partial
 * declaration is still one the readiness checklist can report on field by
 * field (`readiness.ts` requires the answers before scheduling).
 */
export const NOTHING_FOUND_ACTIONS = ['succeed_empty', 'stop', 'ask'] as const
export type NothingFoundAction = (typeof NOTHING_FOUND_ACTIONS)[number]

export const SEVERAL_ACTIONS = ['stop', 'ask'] as const
export type SeveralAction = (typeof SEVERAL_ACTIONS)[number]

export const casesSchema = z.strictObject({
  /** The step that picks the item to fetch (validated in `validate.ts`). */
  item: stepIdSchema.optional(),
  nothingFound: z.enum(NOTHING_FOUND_ACTIONS).optional(),
  several: z.enum(SEVERAL_ACTIONS).optional(),
})
export type CasesDeclaration = z.infer<typeof casesSchema>

export const workflowDocumentSchema = z.strictObject({
  id: z.string().min(1),
  schema: z.literal(SCHEMA_VERSION, {
    error: () =>
      `Unsupported schema version; this build supports "${SCHEMA_VERSION}". Update the extension to open this workflow.`,
  }),
  version: z.number().int().min(1),
  name: z.string().min(1),
  kind: z.enum(WORKFLOW_KINDS, { error: () => 'kind must be "fetch" or "watch" in schema version 1' }),
  trigger: scheduleTriggerSchema.optional(),
  permissions: permissionsSchema,
  inputs: z.record(z.string(), inputSchema),
  idempotencyKey: z.string().optional(),
  /**
   * Optional plain-text note from the author of this version (task 1.1 of
   * add-version-history-and-diff, design decision 4): shown by the extension
   * as TEXT labelled "Note from the author of this version" — never as
   * markup — next to the computed diff, which stays the truth when the two
   * disagree. Hand-authored pilot fixes carry one (docs/soak-findings.md finding 5).
   */
  changeNote: z
    .string()
    .max(CHANGE_NOTE_MAX_LENGTH, { error: () => `changeNote must be at most ${CHANGE_NOTE_MAX_LENGTH} characters` })
    .optional(),
  /**
   * How this version was built (add-guided-builder task 1.1): a version
   * records its own provenance. Optional so pre-field documents stay valid;
   * a value outside `BUILD_MODES` fails here, naming the field.
   */
  buildMode: z.enum(BUILD_MODES, { error: () => 'buildMode must be "guided", "recorded" or "imported"' }).optional(),
  steps: z.array(stepSchema).min(1),
  onFailure: onFailureSchema.optional(),
  /**
   * The workflow's standing answers (task 1.1 of add-readiness-check), optional
   * because hand-authored documents exist — see `casesSchema` above and the
   * `CASES_ITEM_INVALID` pass in `validate.ts` for the rules a JSON Schema
   * cannot express.
   */
  cases: casesSchema.optional(),
})
export type WorkflowDocument = z.infer<typeof workflowDocumentSchema>
