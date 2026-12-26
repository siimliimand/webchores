/**
 * The guided-builder session's persisted state (add-guided-builder task 3.1;
 * design decisions 1 and 6). One storage key in chrome.storage.local behind
 * the injected `StorageDriver` seam — the recorder session store's shape
 * (recorder/store.ts) with a SINGLE live session on the device (one guided
 * session at a time, like the recorder's one recording at a time):
 *
 * - `builderSession` (the key lives in lib/stores.ts's STORAGE_KEYS) — the
 *   full session state, written through on EVERY accepted transition so a
 *   service-worker death loses at most the turn in flight.
 *
 * PRIVACY (privacy-compliance spec, "Page outlines are masked and bounded"):
 * everything this store holds is masked page text (outline entries carry
 * `{{vN}}` placeholders), placeholders and product text. The masking
 * MAPPINGS (`OutlineMasking.value` — the real captured field values) are
 * NEVER stored here: they go straight into the device-only recorder mapping
 * store keyed by the session's workflow id (recorder/store.ts
 * `saveMappingEntry`), the exact store the draft creation and the cold
 * replay resolve placeholders through. Backup/export builders never read
 * either conversational key (keys-exclusion.test.ts).
 */

import { STORAGE_KEYS } from '../lib/stores'
import { getStorageDriver } from '../lib/storage'
import type { CaptureComparison, RecordingStep } from '@bwa/workflow-schema'
import type { StoredCondition } from './condition'
import type { DraftingTurn, GuidedAction, PageOutline as WireOutline } from '@bwa/drafting'
import type { OutlineEntry } from '../content/outline'
import type { SimilarItems } from '../content/similarItems'
import type { BuilderLastError, BuilderLooseEnd, BuilderSessionStatus } from '../lib/protocol'

/**
 * Why the session holds (the state machine's external waits — everything the
 * SERVICE decides between these is derivable, so only the user-visible wait
 * is persisted). Mirrors `BuilderSessionStatus['status']` on the wire; the
 * two transient states ('goal-set' before the first outline, 'running' while
 * a step executes) are re-derived after a worker restart.
 */
export type BuilderPersistedStatus = BuilderSessionStatus['status']

/** The declared goal expectation the done gate checks the log against (task 3.5). */
export type BuilderGoalExpect =
  | { kind: 'download'; mime?: string }
  | { kind: 'extract'; names: readonly string[] }
  /** One row of values is saved for each item (add-builder-conditions-and-paging). */
  | { kind: 'row' }
  | { kind: 'none' }

/**
 * One pending proposal held while the panel decides (approve/reject, value,
 * pick retarget). `locators` are the element's ranked candidates as the
 * frame reported them (recorder locator-candidate shape); `entry` is the
 * masked outline entry.
 */
/** One item a repeat was tried on (add-point-first-building 7.1). Values are page content: device only. */
export interface BuilderTrialItem {
  /** The item's number in the list, from 1. */
  item: number
  name: string
  values: Array<{ name: string; value: string }>
  /** Whether it meets the condition; null when the repeat has none. */
  matched: boolean | null
  /** The step that failed on this item, and why. */
  failed?: { step: string; reason: string; /** Absent in trials stored before it was kept. */ stepId?: string }
}

export interface BuilderTrial {
  /** The repeat that was tried (its first step's id). */
  repeatId: string
  items: BuilderTrialItem[]
  /** Why trying ended. */
  ended: 'limit' | 'both-seen' | 'list-end' | 'stopped'
  hasCondition: boolean
  /** How many items trying could go through. */
  limit: number
}

export interface BuilderPendingProposal {
  step: number
  /** The parsed proposal (the schema step vocabulary — GuidedAction). */
  action: GuidedAction
  /** A navigate step's resolved address (the target link's href). */
  navigateUrl?: string
  /** The OTHER site (hostname) this link opens — the user allows it before the step runs. */
  leavesTo?: string
  /** The step opened a tab whose address the extension cannot read: the user names the site (`siteHint` pre-fills it). */
  siteUnknown?: boolean
  siteHint?: string
  entry: OutlineEntry | null
  locators: Array<{ locator: string; matches: number; within?: string }>
  effect: 'auto' | 'needs-approval'
  /** The steps from this one on are done for each of these items. */
  each?: SimilarItems
  /**
   * The step is one of several similar items and repeating it for every item
   * is allowed (no open repeat, no item that moves money): the confirm card
   * offers "only this one" or "all N items". Kept apart from `each`, which is
   * the choice (add-user-led-builder-steps design decision 5).
   */
  similar?: SimilarItems
  /** The read is a condition on the shown item: the extension compares it, the AI never sees the value. */
  condition?: StoredCondition
  /** The read is a FURTHER comparison of the open condition `of`; `comparison.read` is this step's own id. */
  further?: { of: string; comparison: CaptureComparison }
  /** The step is "on to the next result pages": opening page 2 showed `itemsOnNextPage` items. */
  pages?: { by: 'link' | 'number'; target: string[]; itemsOnNextPage: number; itemsOnFirstPage: number }
  /** The step saves one row per item (nothing runs on the page). */
  row?: { columns: Array<{ name: string; from: string }>; file: string; to?: 'google_sheet' | 'google_doc' }
  /** AI-led: the step presses this payment button, so it waits for one "Yes" and never becomes part of the workflow. */
  payment?: string
  /** AI-led: all the words of that button when it was asked about; the "Yes" is for these. */
  paymentLabel?: string
  /** AI-led: a payment button already pressed (or perhaps) in this session, named in the next question. */
  paidBefore?: string
  /** AI-led: the items are opened by their own address. */
  openAddress?: true
  /** AI-led: the step stays inside the current item's row of the list. */
  currentItem?: true
  /** The user made this step by pointing: no AI request was sent, so the AI is told with the next instruction. */
  userMade?: boolean
  /**
   * The read is inside the current item of a list the page already shows (add-point-first-building decision 6):
   * `locators` are the field's own, relative to a row; `position` is the row the user pointed at.
   */
  inRow?: { rows: { locator: string; count: number }; position: number; presentIn: number }
}

/**
 * One step that RAN and awaits the user's confirm/reject (decision 3's order:
 * the checks ran, the one-line result is shown, only then the user). Held so
 * `builder-confirm-step` can append the log entry and answer the model
 * without re-deriving anything after a worker restart.
 */
export interface BuilderRanStep {
  proposal: BuilderPendingProposal
  /** The page after the step (the result line; a navigate step's address). */
  url: string
  /** The page the step ran ON (the log step's capture.url). */
  fromUrl?: string
  /** The effect question's answer, when it was asked. */
  effectAnswer?: 'show-only'
  /** AI-led: the effect question was answered for the user. */
  answeredBy?: 'ai'
  startedAtIso: string
  /** True when the data-sent observer fired within the window after this step. */
  dataSent: boolean
  checks: { expectedMet: boolean; locatorUnique: boolean; noOpenEffectQuestion: boolean }
  checkNotes: string[]
  resultLine: string
  /** The expect checks' raw results (the one-step run's CheckResults). */
  checkResults: Array<{ check: string; passed: boolean; expected?: string }>
  /** An extract step's captured values (device-side; masked into the log never). */
  extracted: Array<{ name: string; value: string }>
  /** True when the target's candidates matched several elements. */
  ambiguous: boolean
  /** A condition's verdict on the shown item (never the value itself). */
  conditionMatched?: boolean
  /** The result of each comparison of the condition, in order (panel only). */
  comparisonResults?: Array<{ sentence: string; met: boolean; unreadable?: 'left' | 'right'; reason?: 'none' | 'several' | 'unclear' }>
  /** A number comparison on a text whose decimal sign is unclear: the user answers before the step can be confirmed. */
  needsDecimal?: boolean
  /** True once a tab this step opened was followed (or offered): never followed twice. */
  followedTab?: boolean
}

/** The persisted session state (builder/session.ts owns the transitions). */
/** The rule and number of a group, the user's choice, and what the last click did. */
export interface PickedGroup {
  /** The outline id of the picked element: only a step for it uses the group. */
  entryId: string
  locator: string
  count: number
  /** The items' names, kept on the device for the confirm card (never sent to the AI). */
  names: string[]
  /** The names of the items that are clear payment buttons, as the frame found them. */
  paymentButtons?: string[]
  /** True when the user chose all of them; false is "only this one". */
  chosen: boolean
  /** The AI's step for the picked element left the group out once already. */
  refusedOnce?: boolean
  /** What the user's last click in the page did (shown once in the panel). */
  lastClick?: 'added' | 'removed' | 'no-rule' | 'unchanged'
}

/** Where the session stood when a change began: every way out of the change puts this back. */
export type BuilderStanding = Pick<
  BuilderSessionState,
  'tabId' | 'leftTabs' | 'namedTabs' | 'openPath' | 'triedRepeats' | 'goalExpect' | 'eachNames' | 'shownMatched' | 'conditionValues' | 'untestedPaths' | 'trial' | 'restUrl' | 'heldTurn'
>

/** An open change of a confirmed step. */
export interface BuilderChange {
  stepId: string
  index: number
  /** Every step as it was. It stays the workflow until the new step is confirmed and the later ones were checked. */
  logBefore: RecordingStep[]
  before: BuilderStanding
  /** What the AI is told of the change, held for the next request. */
  told: string
  /** The new step is confirmed, but the step at `at` of `log` does not work after it: the user chooses. */
  broken?: { log: RecordingStep[]; at: number; verdicts: Record<string, boolean>; skipped: Array<{ condition: string; side: 'then' | 'else' }>; held: string }
}

/** What the "Save data" card holds while it is open. */
export interface SavingCard {
  destination: 'new_sheet' | 'existing_sheet' | 'google_doc' | 'csv'
  /** The name of a new file, or of the CSV file; empty for a file that exists. */
  name: string
  /** The ids of the ticked values. */
  ticked: string[]
  /** The ids of the ticked values whose filled cells in a Sheet the newest value may replace. */
  overwrite?: string[]
  /** The card changes the saving step that exists. */
  changing: boolean
  /** Why the last confirming did not work. */
  problem?: string
}

export interface BuilderSessionState {
  /** The workflow lineage the session drafts into (the recording's id too). */
  workflowId: string
  /** The session's uuid — every hosted relay call carries it (ledger attribution). */
  sessionId: string
  /** The session tab (the start page's tab; steps act here, navigate updates it). */
  tabId: number
  name: string
  /** The granted origin (bare hostname). */
  origin: string
  /** Further sites the user allowed during the session (a link led there). Absent on older sessions. */
  extraOrigins?: string[]
  /** A tab the last step made the page open, awaiting site access before the session moves into it. */
  pendingNewTab?: { tabId: number; url: string }
  /** Tabs the session left for one a step opened, oldest first: going back returns to them and closes the later ones. */
  leftTabs?: Array<{ tabId: number; url: string }>
  /** The user points in ANOTHER tab that needs site access first (`url` empty: address unreadable). */
  tabMove?: { tabId: number; url: string }
  startUrl: string
  goal: string
  provider: 'hosted' | 'anthropic' | 'google'
  startedAt: string
  status: BuilderPersistedStatus
  /**
   * Which kind of session this is (design decision 8): 'build' drafts a new
   * lineage; 'edit' revises an existing approved workflow — the session's
   * workflowId IS the edited lineage and its draft lands as a new version.
   */
  mode: 'build' | 'edit'
  /** The AI leads this session (add-ai-led-building). */
  led?: true
  /** The user said "Yes" to the step that is running, so passed checks keep it. */
  ledApproved?: boolean
  ledLast?: { stepId: string; line: string }
  /** The question last asked, which a correction is about. */
  ledAbout?: string
  /** What the AI is doing on the page now, for the card after "Stop". */
  ledDoing?: string
  /** A payment button is being pressed; written before the press. `label` is the masked name, for the AI. */
  ledPaying?: { name: string; label: string }
  /** A payment button that was pressed, or may have been. */
  ledPaid?: { name: string; label: string }
  /** The input names whose values the user gave; no other stored value is ever typed. */
  ledUserValues?: string[]
  /** What the AI did, in plain words, oldest first; the panel shows it. */
  ledDone?: Array<{ line: string; tried?: true; changed?: true }>
  /** How often the AI tried without keeping since a step was last kept. */
  ledTries?: number
  /** A failure since the last kept step: the first "stuck" or question after it is sent back. */
  ledFailed?: string
  /** How often the user said "No" since a step was last kept. */
  ledNoes?: number
  /** The user's corrections, oldest first; every turn carries them. */
  corrections?: Array<{ about: string; words?: string; pointed?: string; pointedName?: string }>
  /** Steps answered with "No": they are not shown again for the same page and element. */
  refused?: Array<{ page: string; kind: string; locator: string; sentence: string }>
  /** Why the help card is open; the session rests in 'pick' meanwhile. */
  ledHelp?: { reason: 'no' | 'stuck' | 'take-over' | 'undo' | 'missing' | 'change' | 'stopped'; looked?: string; tried?: string; items?: true }
  /** A question about the whole job that waits for the user, next to the questions about steps. */
  ledPending?: 'itemDone' | 'back' | 'finished' | 'onlyWhen' | 'drop'
  /**
   * What the fields of the items looked at say (design decision 12), for the read step `stepId`. Page content: on the
   * device only, and dropped when the choice is made. `names` are the captions of the field; `n` is the item's number,
   * 0 for one the user showed.
   */
  ledLook?: {
    stepId: string
    names: string[]
    surveyed: boolean
    pages: Array<{ n: number; url: string; fields: Array<{ caption: string; value: string }>; long?: Array<{ caption: string; words: readonly string[] }> }>
    /** Items the last look could not read, by why. */
    failures?: Record<'not-opened' | 'step-failed' | 'no-fields', number>
    /** What went wrong on the last of them that failed. */
    failureWhy?: string
  }
  /** The texts the user ticks from, for the read step `stepId`. */
  ledChoice?: { stepId: string; names: string[]; texts: Array<{ text: string; count: number; ticked: boolean }>; looked: number; without: number }
  /** The step the AI wants taken out. */
  ledDrop?: string
  /** Other items are being looked at right now. */
  ledLooking?: true
  /** What the AI was reminded of already, so that each reminder comes once. */
  ledGuards?: string[]
  /** The user went back by hand from the page the last step opened: the page and the workflow disagree until that step is taken out. */
  ledReturned?: true
  /** The user wants this page only, or the next ones could not be used: they are not proposed again. */
  ledNoPages?: boolean
  /** The AI was told once that read values are not saved. */
  ledFinishWarned?: boolean
  /** EDIT-mode context (design decision 8); present only on edit sessions. */
  edit?: {
    /** The user's change request, in their own words. */
    editRequest: string
    /** Set when the model chose the CONTINUATION: the build resumes after this 1-based step number. */
    continueAfter?: number
  }
  /**
   * The next model request's text (masked) with the first-send gate flag
   * (the privacy spec: the first request is viewable BEFORE it is sent).
   * Never carries the masking value map.
   */
  pendingRequest: { text: string; isFirst: boolean } | null
  /** The last provider-send failure's structured facts; null after a good send. */
  lastError: BuilderLastError | null
  /** The conversation so far (masked content only; providers re-send the whole list). */
  turns: DraftingTurn[]
  /** The latest outline the model was given (ids in `turns` content refer to it). */
  outline: WireOutline | null
  /** CONFIRMED steps only — rejected steps never enter the log (decision 6). */
  log: RecordingStep[]
  /** The declared goal expectation the done gate checks (task 3.5). */
  goalExpect: BuilderGoalExpect
  /** Every AI turn this session sent (bounded by BUILDER_SESSION_MAX_TURNS). Absent on older persisted sessions. */
  turnsUsed?: number
  /** The model's last plain words. */
  say: string
  /** The pending proposal awaiting a decision. */
  pendingProposal: BuilderPendingProposal | null
  /** The step that ran awaiting confirm/reject. */
  ranStep: BuilderRanStep | null
  /** The model's questions with panel-side ids. */
  pendingQuestions: Array<{ id: string; question: string; options?: string[] }> | null
  /** The pending screenshot request's reason. */
  screenshotReason: string | null
  /** The picked element awaiting an action or a description. */
  picked: OutlineEntry | null
  /**
   * The group the picked element belongs to, as the user chose it while
   * pointing (add-point-first-building design decision 3). Lives on after the
   * pick is used, until the step proposed for it is confirmed or the
   * instruction ends. Absent on older sessions: they behave as "only this one".
   */
  pickedGroup?: PickedGroup | null
  /** The picked element belongs to a pager right after a repeat was ended ("Repeat for all result pages"). */
  pickedPager?: boolean
  /** Words and picked element disagree about the caption: the question waiting for the user's answer (device-only). */
  captionQuestion?: { instruction: string; own: string; options: Array<{ caption: string; value: string }> } | null
  /** The comparison of words with captions was made for this pick (it asks once). */
  captionAsked?: boolean
  /** The names of the items of the open repeat's list, in page order (device only; the trial shows them). */
  eachNames?: string[]
  /** Whether the shown item matched the repeat's condition (null: no condition, or not seen). */
  shownMatched?: boolean | null
  /** The last trial of a repeat on other items (values read stay on the device, never in a turn). */
  trial?: BuilderTrial | null
  /** The first step ids of the repeats that were tried on other items. */
  triedRepeats?: string[]
  /** The pauses the user set on a repeat, by the repeat's first step id (add-nested-repeats-pauses-and-live-rows 7.3). */
  repeatPauses?: Record<string, { items?: import('@bwa/workflow-schema').Pause; pages?: import('@bwa/workflow-schema').Pause }>
  /**
   * The open "Save data" card (simplify-saving-data, design decision 2). Kept with the session, so it survives a
   * closed panel and a restarted worker. The file itself waits in the slot of the session's choice, never here.
   */
  saving?: SavingCard | null
  /** What the confirmed reads showed on the page, by value name: only for the card's example row. Device only, never in a turn. */
  shownValues?: Record<string, string>
  /**
   * The path the next steps belong to while two paths are built (add-condition-paths-tabs-and-google-files
   * decision 4): the condition's log step and the side. Null or absent: no path is open.
   */
  openPath?: { condition: string; side: 'then' | 'else' } | null
  /** The tabs the user opened by name, with the browser tab of each (add-condition-paths-tabs-and-google-files, group 5). `main` is the session's first tab. */
  namedTabs?: Array<{ name: string; tabId: number }>
  /** What each open condition read (condition id → read id → value). Device only: it goes to the panel and into no turn. */
  conditionValues?: Record<string, Record<string, string>>
  /** The two paths of these conditions were not shown to work (no fitting page): named in the test result and at approval. */
  untestedPaths?: Array<{ condition: string; side: 'then' | 'else' }>
  /** 'next-step': removing this step also removes the later ones; the panel asks first. */
  removeQuestion?: { stepId: string; steps: string[]; condition?: true } | null
  /** "That's everything" found loose ends; each names what settles it. */
  looseEnds?: BuilderLooseEnd[] | null
  /** The input name awaiting the user's value. */
  pendingValueName: string | null
  /** The effect question's step (plain words) while the data-sent hold is open. */
  effectQuestionStep: string | null
  /** The standing answers: null until the user answers the final questions (edit sessions start with their workflow's). */
  standingAnswers: { nothingFound: 'succeed_empty' | 'stop' | 'ask'; several: 'stop' | 'ask' } | null
  /**
   * Made by the version that starts every step with pointing
   * (add-pointing-led-steps). Absent on an older session: its open
   * instruction has no element and is dropped when the session is loaded.
   */
  pointFirst?: true
  /** What the user wants done with the element they pointed at (the kinds 'suggest' and 'fix' exist only in older sessions). */
  instruction?: { kind: 'user' | 'suggest' | 'fix'; text: string } | null
  /** The outline id of the element the open instruction is about: the AI's step must use it. */
  instructionTarget?: string | null
  /** The open instruction is about a pager right after a repeat was ended: the AI may go on to the result pages. */
  instructionPager?: boolean
  /** Answers of the AI that could not be used in the open instruction: the second one ends it. */
  refusals?: number
  /** The step in progress was made by the user's own button: a failure is told to the user and never sent. */
  ownStep?: boolean
  /** The user paused pointing: the page keeps its clicks until they point again. */
  pickPaused?: boolean
  /** Text the model has not seen yet (the last step's result, or "went back"); sent once, with the next turn. */
  heldTurn?: string | null
  /** The user's words for a step whose question they answer by pointing: offered again with the new element. */
  keptWords?: string
  /** The session tab's address where the last confirmed step ended (null/absent: unknown, the moved-page check is skipped). */
  restUrl?: string | null
  /** Waiting, and the tab is not at `restUrl`: waiting for "go back" or "continue anyway". */
  movedByHand?: { from: string; to: string } | null
  /** The number of confirmed steps when the open instruction began (the "nothing was added" notice compares). */
  instructionStartSteps?: number
  /** What the user wrote this session (instructions, answers), kept to check that a condition's text is theirs. */
  userWords?: string[]
  /** A product notice for the panel (never sent to the AI). */
  notice?: string | null
  /** The stored draft hand-off. */
  draft: { version: number; replayPassed: boolean | null; replayError?: string; changeNote?: string } | null
  /** The honest failure text ('error'/'limit-reached'). */
  error: string | null
  /** The money block notice when the last proposal was refused outright. */
  moneyBlocked: string | null
  /**
   * The request being answered (add-ai-judged-steps design decision 7). Cancelling clears it, and an
   * answer whose id no longer matches changes nothing. Absent on older sessions and between requests.
   */
  requestId?: string
  /** The user turn that opened the instruction, with the held text it carried: cancelled before an answer, both are taken back. */
  openTurn?: { index: number; held: string | null } | null
  /** A confirmed step is being changed (add-ai-judged-steps design decision 8): `log` ends before it until the change is done. */
  change?: BuilderChange | null
  /** Browser tabs this session opened on the start page itself: closed when it no longer needs them. */
  madeTabs?: number[]
  /** True while a provider send is in flight (the restart-resume marker). */
  awaitingReply: boolean
  /** The last failed cold-replay report (kept with the draft at the limit — the 4.2 half). */
  lastReport?: import('@bwa/drafting').SelfTestFailureReport
}

/* ------------------------------------------------------------------ */
/* Mutex (local — stores.ts's lock is private there; recorder pattern) */
/* ------------------------------------------------------------------ */

const locks = new Map<string, Promise<unknown>>()

function withStoreLock<T>(key: string, mutate: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(mutate, mutate)
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

export async function loadBuilderSession(): Promise<BuilderSessionState | null> {
  return (await getStorageDriver().get<BuilderSessionState | null>(STORAGE_KEYS.builderSession)) ?? null
}

export async function saveBuilderSession(session: BuilderSessionState): Promise<void> {
  await withStoreLock(STORAGE_KEYS.builderSession, () => getStorageDriver().set(STORAGE_KEYS.builderSession, session))
}

/** Written from inside `mutateBuilderSession`, which holds the lock, before something that cannot be taken back. */
export async function checkpointBuilderSession(session: BuilderSessionState): Promise<void> {
  await getStorageDriver().set(STORAGE_KEYS.builderSession, session)
}

/** "Stop" for the session: written without its lock, which the action being stopped holds. */
export async function requestBuilderStop(sessionId: string): Promise<void> {
  await getStorageDriver().set(STORAGE_KEYS.builderStop, sessionId)
}

export async function builderStopRequested(sessionId: string): Promise<boolean> {
  return (await getStorageDriver().get(STORAGE_KEYS.builderStop)) === sessionId
}

export async function clearBuilderStop(): Promise<void> {
  await getStorageDriver().remove(STORAGE_KEYS.builderStop)
}

export async function clearBuilderSession(): Promise<void> {
  await withStoreLock(STORAGE_KEYS.builderSession, () => getStorageDriver().remove(STORAGE_KEYS.builderSession))
}

/**
 * Locked read-modify-write over the live session: the mutator receives the
 * current state (null = idle) and returns the next one (`null` clears) plus
 * its result — the recorder session store's exact contract, so every
 * transition is atomic against near-simultaneous panel messages.
 */
export async function mutateBuilderSession<R>(
  mutate: (current: BuilderSessionState | null) => Promise<{ next: BuilderSessionState | null; result: R }>,
): Promise<R> {
  return withStoreLock(STORAGE_KEYS.builderSession, async () => {
    const current = await loadBuilderSession()
    const outcome = await mutate(current)
    if (outcome.next === null) await getStorageDriver().remove(STORAGE_KEYS.builderSession)
    else await getStorageDriver().set(STORAGE_KEYS.builderSession, outcome.next)
    return outcome.result
  })
}
