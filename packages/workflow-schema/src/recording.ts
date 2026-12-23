import { z } from 'zod'
import {
  SCHEMA_VERSION,
  hostnamePattern,
  inputSchema,
  workflowStepSchemaMembers,
} from './schema'

/**
 * The recording document (tasks 1.1 of add-recorder; design.md decision 1).
 *
 * A recording is what the capture content scripts produce: the user's actions
 * in the EXACT schema-1 step vocabulary, each step carrying `capture`
 * metadata — every locator candidate in ranked order, per-element
 * accessibility context, the data-sent flag, a typed note, the effect answer
 * and placeholder references. The interpreter consumes recording steps
 * WITHOUT a conversion step: every `RecordingStep` is assignable to its
 * `WorkflowStep` counterpart, so validation is one path for both document
 * kinds (the shared semantic passes live in `validate.ts`).
 *
 * As with the workflow document, the rules a JSON Schema cannot express —
 * unique step ids, locator order on both surfaces, the money-write lock,
 * input names — live in `validate.ts` as semantic passes.
 */

/** Per-locator-candidate capture metadata (tasks 2.3, 2.3a of add-recorder). */
export const locatorCandidateSchema = z.strictObject({
  locator: z.string().min(1),
  /** How many elements matched at capture time (0 = none). */
  matches: z.number().int().min(0),
  /** Present when the candidate matched more than one element: a locator for the row/list-item scope containing the target (proposed `within`). */
  within: z.string().optional(),
})
export type LocatorCandidate = z.infer<typeof locatorCandidateSchema>

/** Per-element accessibility context (task 2.4): computed role, accessible name, nearby text. */
export const a11yContextSchema = z.strictObject({
  role: z.string().optional(),
  name: z.string().optional(),
  nearbyText: z.array(z.string()).max(20).optional(),
})
export type A11yContext = z.infer<typeof a11yContextSchema>

/** Capture metadata carried by every recorded step (design.md decision 1 of add-recorder). */
/** How a comparison of a condition reads: the words of the card, one for each branch operator or emptiness. */
export const CONDITION_IS = ['contains', 'not_contains', 'equals', 'not_equals', 'less', 'less_or_equal', 'greater', 'greater_or_equal', 'empty', 'not_empty'] as const
export type ConditionIs = (typeof CONDITION_IS)[number]

/** One comparison of a condition: `read` is the id of the extract log step that holds the value. */
export const captureComparisonSchema = z.strictObject({
  read: z.string().min(1),
  is: z.enum(CONDITION_IS),
  value: z.string(),
  as: z.literal('number').optional(),
  decimal: z.enum(['.', ',']).optional(),
  caption: z.string().optional(),
})
export type CaptureComparison = z.infer<typeof captureComparisonSchema>

/** The condition as the builder writes it now (add-condition-paths-tabs-and-google-files, decision 4). */
export const captureConditionSchema = z.strictObject({
  join: z.enum(['all', 'any']),
  comparisons: z.array(captureComparisonSchema).min(1).max(10),
  otherwise: z.enum(['skip', 'path']),
})

/** The condition as sessions saved before that change hold it: one text, and the item is skipped. */
export const captureConditionV1Schema = z.strictObject({ is: z.enum(['contains', 'not_contains']), text: z.string().min(1), caption: z.string().optional() })

export const captureMetaSchema = z.strictObject({
  /** Page URL when the action happened (absolute). */
  url: z.string().min(1),
  /** Document title when available. */
  title: z.string().optional(),
  /** True when the action happened in the main frame. */
  mainFrame: z.boolean().optional(),
  /** Every locator candidate class, ranked (role → label → attr → text → css → pos). */
  locators: z.array(locatorCandidateSchema).min(1),
  a11y: a11yContextSchema.optional(),
  /** The data-sent heuristic fired while this step was captured (task 2.5). Informative only — the user's answer decides. */
  dataSent: z.boolean(),
  /** Typed note (task 2.6). */
  note: z.string().optional(),
  /** The user's answer to the effect question (task 3.1). */
  effectAnswer: z.enum(['changes', 'show-only']).optional(),
  /** Final effect classification ('write' forced by money wording, task 3.3). */
  effect: z.enum(['read', 'write']).optional(),
  /** Set only when money-moving wording locked the effect to `write` (task 3.3). */
  moneyLocked: z.literal(true).optional(),
  /** The declared input's name when this step's value is a marked, changing input (task 2.8). */
  valueInput: z.string().optional(),
  /** Guided builder: this step opens one item of a list and the steps from here on are done for each item. `locator` answers every item. */
  each: z.strictObject({ locator: z.string().min(1), count: z.number().int().min(1) }).optional(),
  /**
   * Guided builder: this step is done INSIDE the current item of the list the repeat runs over, on the
   * list's own page (the locators are relative to the item, nothing is opened or loaded again).
   */
  inItem: z.literal(true).optional(),
  /** Guided builder: this step reads or presses inside the current item's row of the list, while items are opened. */
  currentItem: z.literal(true).optional(),
  /** Guided builder: each item of this repeat is opened by its own address, not by the click. */
  openAddress: z.literal(true).optional(),
  /** Guided builder: the repeat does only items no earlier successful run did. */
  newOnly: z.literal(true).optional(),
  /** AI-led building answered the effect question, not the user. */
  answeredBy: z.literal('ai').optional(),
  /** Guided builder: this navigate step goes back to the list and ends the repeated steps. */
  endsEach: z.literal(true).optional(),
  /**
   * Guided builder: this extract step is a CONDITION on the shown item (the
   * extension compared the value it read; `set` names it). The finished
   * workflow turns it into an optional read plus a case-blind branch.
   */
  condition: z.union([captureConditionSchema, captureConditionV1Schema]).optional(),
  /** Guided builder: this extract only reads a further comparison of the condition step named here. */
  conditionOf: z.string().min(1).optional(),
  /** Guided builder: this step belongs to one path of the condition step named here. */
  path: z.strictObject({ condition: z.string().min(1), side: z.enum(['then', 'else']) }).optional(),
  /**
   * Guided builder: this entry is the user's "do the same on the next result pages" for the repeat
   * closed just before it. It is not a step of its own: the loop declares `pages` from it.
   */
  pages: z.strictObject({ by: z.enum(['link', 'number']), count: z.number().int().min(0) }).optional(),
  /** Masked screenshot reference when the user agreed and the structure was ambiguous (task 2.9). */
  screenshot: z.string().optional(),
})
export type CaptureMeta = z.infer<typeof captureMetaSchema>

/**
 * The schema-1 steps again, each extended with its `capture` metadata, built
 * from `workflowStepSchemaMembers` so the recording vocabulary cannot drift
 * from the workflow vocabulary. zod's `discriminatedUnion` needs a tuple of
 * members and `.map` erases tuple-ness, so the members array is destructured
 * and the extended members listed explicitly — the array stays the single
 * source of truth; only the extension is spelled out here.
 */
const [navigate, click, typeStep, select, check, waitFor, extract, transform, assert, branch, loop, download, savePage, compare, collect, tab, output, askHuman] =
  workflowStepSchemaMembers

export const recordingStepSchema = z.discriminatedUnion('type', [
  navigate.extend({ capture: captureMetaSchema }),
  click.extend({ capture: captureMetaSchema }),
  typeStep.extend({ capture: captureMetaSchema }),
  select.extend({ capture: captureMetaSchema }),
  check.extend({ capture: captureMetaSchema }),
  waitFor.extend({ capture: captureMetaSchema }),
  extract.extend({ capture: captureMetaSchema }),
  transform.extend({ capture: captureMetaSchema }),
  assert.extend({ capture: captureMetaSchema }),
  branch.extend({ capture: captureMetaSchema }),
  loop.extend({ capture: captureMetaSchema }),
  download.extend({ capture: captureMetaSchema }),
  savePage.extend({ capture: captureMetaSchema }),
  compare.extend({ capture: captureMetaSchema }),
  collect.extend({ capture: captureMetaSchema }),
  tab.extend({ capture: captureMetaSchema }),
  output.extend({ capture: captureMetaSchema }),
  askHuman.extend({ capture: captureMetaSchema }),
])
/** Assignable to `WorkflowStep & { capture: CaptureMeta }` — the interpreter consumes these without conversion. */
export type RecordingStep = z.infer<typeof recordingStepSchema>

export const recordingDocumentSchema = z.strictObject({
  kind: z.literal('recording'),
  /** Same step and locator vocabulary as workflow schema version 1. */
  schema: z.literal(SCHEMA_VERSION),
  id: z.string().min(1),
  /** The workflow lineage this recording belongs to (its draft's id); the store keys recordings by it. */
  workflowId: z.string().min(1),
  name: z.string().min(1),
  /** Set when the guided AI builder made it (it makes the workflow itself); absent on stand-alone recordings. */
  source: z.literal('guided').optional(),
  /** ISO moment capture stopped. */
  capturedAt: z.string().min(1),
  /** Hosts captured; capture only ever ran on granted origins. */
  domains: z.array(z.string().regex(hostnamePattern, 'must be a hostname')).min(1),
  /** Inputs the user marked as changing during the recording (task 2.8). */
  inputs: z.record(z.string(), inputSchema),
  /** True when capture observed sign-in pages and suspended (task 2.10). */
  signInSuspended: z.boolean().optional(),
  /** Where the user landed after signing in (the draft's first check navigates here). */
  postSignInUrl: z.string().optional(),
  postSignInTitle: z.string().optional(),
  /** Empty is valid: a recording where nothing was captured. */
  steps: z.array(recordingStepSchema),
})
export type RecordingDocument = z.infer<typeof recordingDocumentSchema>
