/**
 * The recording session (tasks 2.1, 2.2, 2.7, 2.8, 2.9, 2.10 of add-recorder;
 * design decisions 2, 6, 10, 11, 12).
 *
 * Service-worker side owner of one recording: starts capture on a granted
 * origin and the site's own tab, aggregates `CapturedAction`s from the
 * capture frames into the recording store (masked, design 6), suspends for
 * sign-in pages (design 10) and assembles the final `RecordingDocument`.
 * Everything here runs through injected deps — the module never touches
 * `chrome.*` — so unit tests drive it over MemoryDriver + fakes in plain
 * Node.
 *
 * Registration mechanism (the entrypoint headers' documented choice): the
 * two UNLISTED capture scripts (`recorder-capture.js` ISOLATED/document_idle,
 * `recorder-observe.js` MAIN/document_start) are registered PROGRAMMATICALLY
 * via `chrome.scripting.registerContentScripts`, scoped to the granted
 * origin's per-scheme pattern pair (`http://*.host/*` + `https://*.host/*`)
 * with `persistAcrossSessions: false` — nothing is injected outside approved
 * origins, and the registration dies with the session (stop/cancel
 * unregister; `reattach()` re-asserts after a worker restart, where
 * registrations actually survive — the re-assert is the honest belt).
 *
 * Crash tolerance: every accepted action is written through to the persisted
 * session immediately (design 2: "written to the recording store"), so a
 * service-worker death loses at most the action in flight.
 *
 * Nothing sensitive is ever stored (design 6): `sensitive: true` actions are
 * dropped WHOLE — no step, no mapping entry — and every other non-empty
 * value is masked into a `{{vN}}` placeholder whose real value lives only in
 * the device-only mapping store (recorder/store.ts).
 */

import { isGuidedRecording } from '../builder/log'
import {
  extractPlaceholderNames,
  hostnamePattern,
  identifierPattern,
  validateRecording,
  type CaptureMeta,
  type RecordingDocument,
  type RecordingStep,
} from '@bwa/workflow-schema'
import { newRunId } from '../host/ids'
import type { BadgeApplier } from '../lib/badge'
import { isOffscreenToBackground } from '../lib/protocol'
import type { RecorderListRow, RecorderStepUpdate } from '../lib/protocol'
import type { CapturedAction } from './captureTypes'
import { createPlaceholderNamer, maskValue } from './mask'
import type { RecorderFrameToBackground } from './messages'
import { isClearPaymentName } from '../lib/paymentNames'
import {
  clearRecorderSession,
  deleteMapping,
  deleteRecording,
  loadMappingEntries,
  loadRecording,
  loadRecordings,
  loadRecorderSession,
  mutateRecording,
  mutateRecorderSession,
  RecorderStoreError,
  saveMappingEntry,
  saveRecorderSession,
  saveRecording,
} from './store'
import type { RecorderSessionState } from './store'

/* ------------------------------------------------------------------ */
/* Deps                                                                */
/* ------------------------------------------------------------------ */

/** One dynamic content-script registration (the `chrome.scripting` shape). */
export interface RecorderScriptRegistration {
  id: string
  matches: string[]
  js: string[]
  allFrames: boolean
  runAt: 'document_idle' | 'document_start'
  /** Absent → ISOLATED; the observer runs in MAIN (entrypoint header). */
  world?: 'ISOLATED' | 'MAIN'
  /** Always false for recorder scripts: capture dies with the session. */
  persistAcrossSessions: false
}

export interface RecorderSessionScripting {
  registerContentScripts(scripts: RecorderScriptRegistration[]): Promise<void>
  unregisterContentScripts(filter: { ids: string[] }): Promise<void>
}

/**
 * The tabs slice the session reads through. NO `tabs` permission exists, so
 * `url`/`title` are only visible for tabs on GRANTED origins — exactly the
 * situation after the per-origin grant (a granted host permission makes the
 * URL visible without the `tabs` permission).
 */
export interface RecorderSessionTabs {
  query(queryInfo: { active: true; lastFocusedWindow: true }): Promise<
    Array<{ id?: number; url?: string; title?: string; windowId?: number }>
  >
  get(tabId: number): Promise<{ id?: number; url?: string; title?: string; windowId?: number }>
}

/** The driver-backed store functions the session acts through. */
export interface RecorderSessionStore {
  loadRecorderSession: typeof loadRecorderSession
  saveRecorderSession: typeof saveRecorderSession
  clearRecorderSession: typeof clearRecorderSession
  mutateRecorderSession: typeof mutateRecorderSession
  loadRecordings: typeof loadRecordings
  loadRecording: typeof loadRecording
  saveRecording: typeof saveRecording
  deleteRecording: typeof deleteRecording
  mutateRecording: typeof mutateRecording
  saveMappingEntry: typeof saveMappingEntry
  loadMappingEntries: typeof loadMappingEntries
  deleteMapping: typeof deleteMapping
}

export interface RecorderSessionDeps {
  store: RecorderSessionStore
  /** Injected clock — every timestamp comes from here. */
  now(): Date
  permissions: {
    /** Checked with the origin's per-scheme pattern pair before capture starts. */
    contains(request: { origins: string[] }): Promise<boolean>
  }
  tabs: RecorderSessionTabs
  scripting: RecorderSessionScripting
  /** Best-effort command channel to the session tab (`recorder-stop-capture`). */
  sendMessageToTab(tabId: number, message: unknown): Promise<unknown>
  /** `chrome.action` slice — the REC badge. */
  badge: BadgeApplier
  /** The host's badge recompute: stop/cancel restore the derived state. */
  restoreBadge(): Promise<void>
  /** Whether a workflow (draft) exists for a lineage — the recorder list's hasDraft. */
  workflowHasVersions(workflowId: string): Promise<boolean>
  /** Visible-tab capture (needs the granted origin host permission). Absent → refused honestly. */
  captureVisibleTab?(windowId: number): Promise<string>
  /** The offscreen masker channel. Absent → screenshots refused honestly. */
  sendToOffscreen?(message: unknown): Promise<unknown>
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

export type RecorderStartResult =
  | { ok: true; workflowId: string }
  | { ok: false; code: 'already-recording' | 'origin-not-granted' | 'no-active-tab' | 'invalid-origin'; error: string }

export type RecorderStopResult =
  | { ok: true; doc: RecordingDocument; /** True when nothing was captured (valid per schema; the review screen shows zero steps). */ empty: boolean }
  | { ok: false; error: string }

export type RecorderOutcome = { ok: true } | { ok: false; error: string }

/** Why `recordAction` ignored an action (all reasons are honest, none are errors). */
export type RecordActionIgnoreReason = 'no-session' | 'wrong-tab' | 'sensitive' | 'no-locators'
export type RecordActionResult = { ok: true; ignored?: RecordActionIgnoreReason }

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

/** The unlisted capture script WXT builds from `entrypoints/recorder-capture.ts`. */
export const RECORDER_CAPTURE_SCRIPT_ID = 'bwa-recorder-capture'
export const RECORDER_CAPTURE_SCRIPT_PATH = 'recorder-capture.js'
/** The MAIN-world observer WXT builds from `entrypoints/recorder-observe.ts`. */
export const RECORDER_OBSERVE_SCRIPT_ID = 'bwa-recorder-observe'
export const RECORDER_OBSERVE_SCRIPT_PATH = 'recorder-observe.js'

/** Repo-consistent badge colors (badge.ts's red / grey). */
const REC_COLOR_RED = '#d93025'
const REC_COLOR_GREY = '#5f6368'

/**
 * Masked-screenshot rect (task 2.9): the CapturedAction carries no element
 * size, so the mask is a CONSERVATIVE 160×48 rect centred on the recorded
 * `pos=x,y` point — enough to cover typical buttons and fields without
 * pretending to know the element's real box.
 */
const MASK_RECT_WIDTH = 160
const MASK_RECT_HEIGHT = 48

/* ------------------------------------------------------------------ */
/* Guards                                                              */
/* ------------------------------------------------------------------ */

/**
 * True for the three spontaneous frame messages (capture, suspend, resume).
 * `recorder/messages.ts` ships no guard of its own yet, and it is not this
 * unit's file — this local discriminator check mirrors its shapes.
 */
export function isRecorderFrameMessage(value: unknown): value is RecorderFrameToBackground {
  if (typeof value !== 'object' || value === null) return false
  const type = (value as { type?: unknown }).type
  return type === 'recorder-capture' || type === 'recorder-suspended' || type === 'recorder-resumed'
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** The per-scheme pattern pair for one granted hostname (the repo's convention). */
function originPatterns(origin: string): string[] {
  return [`http://*.${origin}/*`, `https://*.${origin}/*`]
}

function applyRecorderBadge(badge: BadgeApplier, status: 'recording' | 'suspended-sign-in', name: string): Promise<void> {
  const suspended = status === 'suspended-sign-in'
  return (async () => {
    await badge.setBadgeText({ text: 'REC' })
    await badge.setBadgeBackgroundColor({ color: suspended ? REC_COLOR_GREY : REC_COLOR_RED })
    await badge.setTitle({ title: suspended ? `Recording "${name}" — paused for sign-in` : `Recording "${name}"` })
  })()
}

/** Registers (after an idempotent unregister) the capture + observe pair. */
async function registerCaptureScripts(scripting: RecorderSessionScripting, patterns: string[]): Promise<void> {
  // Unregister first: `persistAcrossSessions: false` registrations survive
  // service-worker restarts, so a re-start's reattach would collide with a
  // live registration otherwise.
  await scripting.unregisterContentScripts({ ids: [RECORDER_CAPTURE_SCRIPT_ID, RECORDER_OBSERVE_SCRIPT_ID] }).catch(() => {})
  await scripting.registerContentScripts([
    {
      id: RECORDER_CAPTURE_SCRIPT_ID,
      matches: patterns,
      js: [RECORDER_CAPTURE_SCRIPT_PATH],
      allFrames: true,
      runAt: 'document_idle',
      persistAcrossSessions: false,
    },
    {
      id: RECORDER_OBSERVE_SCRIPT_ID,
      matches: patterns,
      js: [RECORDER_OBSERVE_SCRIPT_PATH],
      allFrames: true,
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: false,
    },
  ])
}

async function unregisterCaptureScripts(scripting: RecorderSessionScripting): Promise<void> {
  await scripting.unregisterContentScripts({ ids: [RECORDER_CAPTURE_SCRIPT_ID, RECORDER_OBSERVE_SCRIPT_ID] }).catch(() => {})
}

/** The active tab of the last focused window whose host is the origin (or a subdomain). */
async function findTabForOrigin(deps: RecorderSessionDeps, origin: string): Promise<number | null> {
  const candidates = await deps.tabs.query({ active: true, lastFocusedWindow: true })
  for (const tab of candidates) {
    let url = tab.url
    // Without the `tabs` permission `query` may omit `url`; one `tabs.get`
    // per candidate is the fallback read (visible post-grant).
    if (url === undefined && tab.id !== undefined) {
      try {
        url = (await deps.tabs.get(tab.id)).url
      } catch {
        continue
      }
    }
    if (url === undefined || tab.id === undefined) continue
    let host: string
    try {
      host = new URL(url).hostname.toLowerCase()
    } catch {
      continue
    }
    if (host === origin || host.endsWith(`.${origin}`)) return tab.id
  }
  return null
}

/** First-recorded page, or the page the recording moved to: the navigate stand-in step. */
function navigateStepFor(action: CapturedAction, stepNumber: number): RecordingStep {
  return {
    id: `s${stepNumber}`,
    type: 'navigate',
    url: action.url,
    capture: {
      url: action.url,
      ...(action.title !== undefined ? { title: action.title } : {}),
      mainFrame: true,
      // `css=body`: a navigate has NO target element, but the capture-locator
      // pass requires at least one candidate — the body always exists and
      // matches exactly one element, so this is the honest stand-in.
      locators: [{ locator: 'css=body', matches: 1 }],
      dataSent: false,
    },
  }
}

function cleanA11y(action: CapturedAction): CaptureMeta['a11y'] {
  const a11y = action.a11y
  if (a11y === undefined) return undefined
  const nearby = a11y.nearbyText
  return {
    ...(a11y.role !== undefined ? { role: a11y.role } : {}),
    ...(a11y.name !== undefined ? { name: a11y.name } : {}),
    ...(nearby !== undefined && nearby.length > 0 ? { nearbyText: [...nearby] } : {}),
  }
}

/**
 * Whether the action pressed a clear payment button. Only the button's own
 * name counts, never text near it, and a link to a web address never does
 * (add-ai-judged-steps design decision 5). Without the page side's answer
 * the stored name and role decide.
 */
function pressesPayment(action: CapturedAction): boolean {
  if (action.kind !== 'click') return false
  return action.paymentButton ?? (action.a11y?.role !== 'link' && isClearPaymentName(action.a11y?.name ?? ''))
}

function buildActionStep(action: CapturedAction, stepNumber: number, value: string | undefined, moneyLocked: boolean): RecordingStep {
  const capture: CaptureMeta = {
    url: action.url,
    ...(action.title !== undefined ? { title: action.title } : {}),
    mainFrame: action.mainFrame,
    locators: action.locators.map((candidate) => ({
      locator: candidate.locator,
      matches: candidate.matches,
      ...(candidate.within !== undefined ? { within: candidate.within } : {}),
    })),
    ...(cleanA11y(action) !== undefined ? { a11y: cleanA11y(action) } : {}),
    dataSent: action.dataSent,
    // A clear payment button locks the effect to `write` at capture time (task 3.3):
    // the review can never answer this step read-only.
    ...(moneyLocked ? { effect: 'write' as const, moneyLocked: true as const } : {}),
    // `valueInput` stays UNSET here — marking a value as a changing input
    // happens in review (task 2.8, `updateStep`).
  }
  const target = { locators: action.locators.map((candidate) => candidate.locator) }
  switch (action.kind) {
    case 'click':
      return { id: `s${stepNumber}`, type: 'click', target, capture }
    case 'type':
      return { id: `s${stepNumber}`, type: 'type', target, ...(value !== undefined ? { value } : {}), capture }
    case 'select':
      return { id: `s${stepNumber}`, type: 'select', target, ...(value !== undefined ? { value } : {}), capture }
    case 'check':
      return { id: `s${stepNumber}`, type: 'check', target, ...(value !== undefined ? { value } : {}), capture }
  }
}

/** Parses a `pos=x,y` locator candidate into viewport coordinates. */
function parsePosCandidate(locator: string): { x: number; y: number } | null {
  const match = /^pos=(\d+),(\d+)$/.exec(locator)
  if (match === null) return null
  return { x: Number(match[1]), y: Number(match[2]) }
}

function clampMaskRect(x: number, y: number): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width: MASK_RECT_WIDTH,
    height: MASK_RECT_HEIGHT,
  }
}

function validationErrorText(errors: Array<{ code: string; path: string; message: string }>): string {
  return errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`).join('; ')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The resume transition (task 2.10): back to `recording`, and the FIRST
 * resumed page is remembered — the draft's post-sign-in check navigates
 * here. `suspendedAt` is deliberately KEPT: it is the proof a suspension
 * happened, which the saved recording's `signInSuspended` derives from.
 */
function resumeSession(
  current: RecorderSessionState,
  url: string,
  title: string | undefined,
): RecorderSessionState {
  return {
    ...current,
    status: 'recording',
    ...(current.postSignInUrl === undefined ? { postSignInUrl: url } : {}),
    ...(current.postSignInTitle === undefined && title !== undefined ? { postSignInTitle: title } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* The session                                                         */
/* ------------------------------------------------------------------ */

export interface RecorderSession {
  /** Start capture on the granted origin and the site's active tab. */
  start(input: { workflowId?: string; name: string; origin: string }): Promise<RecorderStartResult>
  /** Route one spontaneous frame message (capture / suspend / resume). */
  handleFrameMessage(message: RecorderFrameToBackground, sender: { tab?: { id?: number } | null } | undefined): Promise<void>
  /** Aggregate one captured action into the live session (masked, design 6). */
  recordAction(action: CapturedAction, tabId: number): Promise<RecordActionResult>
  /** Stop capture, assemble + validate + save the recording, restore the badge. */
  stop(): Promise<RecorderStopResult>
  /** Throw the recording away: unregister, clear the session, drop the mappings. */
  cancel(): Promise<RecorderOutcome>
  /** Review-time step edit (task 2.6 note, 3.1 effect answer, 2.8 input marking). */
  updateStep(workflowId: string, stepId: string, update: RecorderStepUpdate): Promise<RecorderOutcome>
  /** One masked screenshot for an ambiguous step (task 2.9). */
  requestScreenshot(workflowId: string, stepId: string): Promise<RecorderOutcome>
  /** The recorder-list rows. */
  listSummaries(): Promise<RecorderListRow[]>
  /** Remove a recording + its device-only mappings (pre-workflow-delete path). */
  deleteRecording(workflowId: string): Promise<RecorderOutcome>
  /** Worker-restart recovery: re-assert registrations + badge from the persisted session. */
  reattach(): Promise<void>
}

export function createRecorderSession(deps: RecorderSessionDeps): RecorderSession {
  /* ---------------- start ---------------- */

  async function start(input: { workflowId?: string; name: string; origin: string }): Promise<RecorderStartResult> {
    const name = input.name.trim()
    if (name === '') return { ok: false, code: 'invalid-origin', error: 'A recording needs a name.' }
    const origin = input.origin.trim().toLowerCase()
    if (!hostnamePattern.test(origin)) {
      return {
        ok: false,
        code: 'invalid-origin',
        error: `"${input.origin}" is not a bare hostname (lowercase, no scheme, path or port).`,
      }
    }

    const current = await deps.store.loadRecorderSession()
    if (current !== null) {
      return {
        ok: false,
        code: 'already-recording',
        error: `A recording is already in progress ("${current.name}"). Stop or cancel it before starting another.`,
      }
    }

    // Per-scheme pattern pair (the repo's convention — a `*://` scheme-star
    // pattern throws on current Chrome). Capture runs ONLY on granted origins.
    const patterns = originPatterns(origin)
    const granted = await deps.permissions.contains({ origins: patterns })
    if (!granted) {
      return {
        ok: false,
        code: 'origin-not-granted',
        error: `Site access for "${origin}" is not granted — approve the origin first; the recorder never captures ungranted sites.`,
      }
    }

    const tabId = await findTabForOrigin(deps, origin)
    if (tabId === null) {
      return {
        ok: false,
        code: 'no-active-tab',
        error: `Open the ${origin} tab first — the recorder captures the active tab of the focused window.`,
      }
    }

    // One recording per workflow lineage (design 12): a caller may pin the
    // lineage id (re-record replaces), otherwise a fresh one is minted —
    // `newRunId`-style opaque id from the host's identity helper.
    const workflowId = input.workflowId?.trim() !== undefined && input.workflowId.trim() !== '' ? input.workflowId.trim() : newRunId(deps.now())

    const session: RecorderSessionState = {
      workflowId,
      name,
      origin,
      startedAt: deps.now().toISOString(),
      status: 'recording',
      tabId,
      steps: [],
      placeholders: [],
    }
    // Persist BEFORE registering: a crash in between leaves an idle session
    // whose scripts may inject one page early — cleaned up by stop/cancel,
    // and arriving actions without a session are ignored anyway.
    await deps.store.saveRecorderSession(session)
    await registerCaptureScripts(deps.scripting, patterns)
    await applyRecorderBadge(deps.badge, 'recording', name)
    return { ok: true, workflowId }
  }

  /* ---------------- frame messages ---------------- */

  async function handleFrameMessage(
    message: RecorderFrameToBackground,
    sender: { tab?: { id?: number } | null } | undefined,
  ): Promise<void> {
    const tabId = sender?.tab?.id
    if (tabId === undefined) return
    switch (message.type) {
      case 'recorder-capture':
        await recordAction(message.action, tabId)
        return
      case 'recorder-suspended':
        await mutateRecorderSession(async (current) => {
          if (current === null || current.tabId !== tabId) return { next: current, result: undefined }
          const next: RecorderSessionState = {
            ...current,
            status: 'suspended-sign-in',
            suspendedAt: deps.now().toISOString(),
          }
          await applyRecorderBadge(deps.badge, 'suspended-sign-in', next.name)
          return { next, result: undefined }
        })
        return
      case 'recorder-resumed':
        await mutateRecorderSession(async (current) => {
          if (current === null || current.tabId !== tabId) return { next: current, result: undefined }
          const next = resumeSession(current, message.url, message.title)
          await applyRecorderBadge(deps.badge, 'recording', next.name)
          return { next, result: undefined }
        })
        return
    }
  }

  /* ---------------- recordAction ---------------- */

  async function recordAction(action: CapturedAction, tabId: number): Promise<RecordActionResult> {
    return deps.store.mutateRecorderSession<RecordActionResult>(async (current) => {
      if (current === null) return { next: current, result: { ok: true, ignored: 'no-session' } }
      if (current.tabId !== tabId) return { next: current, result: { ok: true, ignored: 'wrong-tab' } }

      // Implicit resume (the capture entrypoint's documented seam): a full
      // page navigation out of the sign-in flow destroys the frame, so the
      // resume message may never fire — an ARRIVING action is proof capture
      // is live again. The action's page is the first resumed page.
      let next: RecorderSessionState = current
      if (current.status === 'suspended-sign-in') {
        next = resumeSession(current, action.url, action.title)
        await applyRecorderBadge(deps.badge, 'recording', next.name)
      }

      // Sensitive actions are dropped ENTIRELY (design 6): no step, no
      // mapping entry — the value must not reach any storage key.
      if (action.sensitive) return { next, result: { ok: true, ignored: 'sensitive' } }
      // Nothing replayable without a single locator candidate.
      if (action.locators.length === 0) return { next, result: { ok: true, ignored: 'no-locators' } }

      const steps = [...next.steps]

      // Navigate synthesis: the recording must show the page an action
      // happened on. First step, or the page changed since the last step
      // (SPA navigations included).
      const last = steps.at(-1)
      if (last === undefined || last.capture.url !== action.url) {
        steps.push(navigateStepFor(action, steps.length + 1))
      }

      // Masking before storage (design 6): non-empty values become `{{vN}}`
      // placeholders; the real value lands ONLY in the device-only mapping
      // store. An empty final value has nothing to replay — nothing masked.
      let value: string | undefined
      let placeholders = next.placeholders
      if (action.value !== undefined) {
        const masked = maskValue(action.value, createPlaceholderNamer(next.placeholders))
        if (!('dropped' in masked)) {
          value = `{{${masked.placeholderName}}}`
          placeholders = [...next.placeholders, masked.placeholderName]
          await deps.store.saveMappingEntry(next.workflowId, masked.placeholderName, masked.mapping)
        }
      }

      const moneyLocked = pressesPayment(action)
      steps.push(buildActionStep(action, steps.length + 1, value, moneyLocked))

      next = { ...next, steps, placeholders }
      return { next, result: { ok: true } }
    })
  }

  /* ---------------- stop ---------------- */

  async function stop(): Promise<RecorderStopResult> {
    const inProgress = await deps.store.loadRecorderSession()
    if (inProgress === null) return { ok: false, error: 'No recording is in progress.' }

    // Best-effort stop: each frame's controller flushes its pending actions
    // before replying; those flush messages race this round-trip, so the
    // session is RE-READ afterwards to pick up whatever landed in between.
    // (The remaining race is accepted — capture itself documents stop as
    // best-effort.)
    try {
      await deps.sendMessageToTab(inProgress.tabId, { type: 'recorder-stop-capture' })
    } catch {
      // The tab may already be gone; the scripts are unregistered below.
    }
    const state = await deps.store.loadRecorderSession()
    if (state === null) return { ok: false, error: 'No recording is in progress.' }

    await unregisterCaptureScripts(deps.scripting)

    // `suspendedAt` is kept after resume, so it marks "capture observed a
    // sign-in flow" (design 10) even when the user resumed and went on.
    const suspended = state.suspendedAt !== undefined
    const candidate: RecordingDocument = {
      kind: 'recording',
      schema: '1.0',
      id: state.workflowId,
      workflowId: state.workflowId,
      name: state.name,
      capturedAt: deps.now().toISOString(),
      domains: [state.origin],
      inputs: {},
      ...(suspended ? { signInSuspended: true } : {}),
      ...(suspended && state.postSignInUrl !== undefined ? { postSignInUrl: state.postSignInUrl } : {}),
      ...(suspended && state.postSignInTitle !== undefined ? { postSignInTitle: state.postSignInTitle } : {}),
      steps: state.steps,
    }
    // The one validator (design 1). An empty recording is VALID (the review
    // screen handles zero steps) — it is saved like any other.
    const validation = validateRecording(candidate)
    if (!validation.ok) {
      // Honest refusal; the session stays so nothing is lost — the user can
      // cancel instead.
      return { ok: false, error: `The recording does not validate: ${validationErrorText(validation.errors)}` }
    }
    try {
      await deps.store.saveRecording(validation.doc)
    } catch (error) {
      // `recording-too-large` (design 12) and driver failures — honest, and
      // the session stays so the user can cancel or retry.
      return { ok: false, error: `${errorText(error)} You can cancel the recording instead.` }
    }
    await deps.store.clearRecorderSession()
    await deps.restoreBadge()
    return { ok: true, doc: validation.doc, empty: validation.doc.steps.length === 0 }
  }

  /* ---------------- cancel ---------------- */

  async function cancel(): Promise<RecorderOutcome> {
    const state = await deps.store.loadRecorderSession()
    if (state === null) return { ok: false, error: 'No recording is in progress.' }
    await unregisterCaptureScripts(deps.scripting)
    await deps.store.clearRecorderSession()
    // The placeholders recorded THIS session were all written under this
    // lineage (a re-record replaces them with the session's own) — drop the
    // workflow's whole mapping record.
    await deps.store.deleteMapping(state.workflowId)
    await deps.restoreBadge()
    return { ok: true }
  }

  /* ---------------- updateStep ---------------- */

  async function updateStep(workflowId: string, stepId: string, update: RecorderStepUpdate): Promise<RecorderOutcome> {
    return deps.store.mutateRecording<RecorderOutcome>(workflowId, async (recording) => {
      // Refusal paths return `next: undefined` — the stored recording stays
      // EXACTLY as it was; only a validated edit is persisted.
      if (recording === undefined) {
        return { next: undefined, result: { ok: false, error: `No recording exists for workflow "${workflowId}".` } }
      }
      const index = recording.steps.findIndex((step) => step.id === stepId)
      if (index === -1) {
        return { next: undefined, result: { ok: false, error: `Step "${stepId}" is not part of this recording.` } }
      }
      const step = recording.steps[index]
      if (step === undefined) {
        return { next: undefined, result: { ok: false, error: `Step "${stepId}" is not part of this recording.` } }
      }

      const capture: CaptureMeta = { ...step.capture }
      let inputs = recording.inputs
      let failure: string | undefined

      // Note (task 2.6): an empty string clears the note.
      if (update.note !== undefined && failure === undefined) {
        if (update.note === '') delete capture.note
        else capture.note = update.note
      }

      // Effect answer (task 3.1). Money-locked steps are refused outright:
      // their effect is already locked to `write` and the read-only answer
      // must never become available for them (spec: money-moving actions).
      if (update.effectAnswer !== undefined && failure === undefined) {
        if (capture.moneyLocked === true) {
          failure = 'the read-only answer is not available for money-moving actions'
        } else {
          capture.effectAnswer = update.effectAnswer
          capture.effect = update.effectAnswer === 'changes' ? 'write' : 'read'
        }
      }

      // Input marking (task 2.8). `null` clears a previous marking.
      if (update.markInput !== undefined && failure === undefined) {
        if (update.markInput === null) {
          const marked = capture.valueInput
          if (marked !== undefined) {
            delete capture.valueInput
            inputs = { ...inputs }
            delete inputs[marked]
          }
        } else {
          const { name, type } = update.markInput
          if (capture.moneyLocked === true) {
            failure = 'a money-moving step cannot be marked as a changing input'
          } else {
            const stepValue = 'value' in step ? step.value : undefined
            const hasPlaceholder = stepValue !== undefined && extractPlaceholderNames(stepValue).length > 0
            if (!hasPlaceholder) {
              failure = 'this step has no masked value to mark as a changing input'
            } else if (!identifierPattern.test(name)) {
              failure = `"${name}" is not a valid input name (letters, digits, underscore; must not start with a digit)`
            } else if (name in inputs) {
              failure = `an input named "${name}" is already declared on this recording`
            } else if (
              recording.steps.some((other) => other.id !== stepId && other.capture.valueInput === name)
            ) {
              failure = `the input name "${name}" is already used by another step`
            } else {
              capture.valueInput = name
              inputs = { ...inputs, [name]: { type } }
            }
          }
        }
      }

      if (failure !== undefined) return { next: undefined, result: { ok: false, error: failure } }

      const steps = [...recording.steps]
      steps[index] = { ...step, capture }
      const candidate: RecordingDocument = { ...recording, steps, inputs }
      const validation = validateRecording(candidate)
      if (!validation.ok) {
        return { next: undefined, result: { ok: false, error: `The edit would make the recording invalid: ${validationErrorText(validation.errors)}` } }
      }
      return { next: validation.doc, result: { ok: true } }
    })
  }

  /* ---------------- requestScreenshot ---------------- */

  async function requestScreenshot(workflowId: string, stepId: string): Promise<RecorderOutcome> {
    if (deps.captureVisibleTab === undefined || deps.sendToOffscreen === undefined) {
      return { ok: false, error: 'Screen capture is unavailable in this build.' }
    }
    const recording = await deps.store.loadRecording(workflowId)
    if (recording === undefined) {
      return { ok: false, error: `No recording exists for workflow "${workflowId}".` }
    }
    const step = recording.steps.find((candidate) => candidate.id === stepId)
    if (step === undefined) {
      return { ok: false, error: `Step "${stepId}" is not part of this recording.` }
    }
    if (step.capture.screenshot !== undefined) {
      return { ok: false, error: 'This step already has its one masked screenshot.' }
    }
    // Spec 2.9: a screenshot only when the structure IS ambiguous — when
    // every candidate matches exactly one element there is nothing to
    // disambiguate.
    const unambiguous = step.capture.locators.every((candidate) => candidate.matches === 1)
    if (unambiguous) {
      return {
        ok: false,
        error: 'Every locator candidate of this step matches exactly one element — the structure is not ambiguous, so no screenshot is needed.',
      }
    }
    const point = step.capture.locators.map((candidate) => parsePosCandidate(candidate.locator)).find((pos) => pos !== null)
    if (point === undefined || point === null) {
      return {
        ok: false,
        error: 'This step recorded no position candidate (pos=x,y) — there is no recorded point to place the mask around.',
      }
    }

    // The visible tab: the recorded session's tab while it is still live,
    // otherwise the focused window's active tab (review happens after stop,
    // with the user usually still on the site). Capture needs the granted
    // origin host permission — present for recorded steps' pages.
    let windowId: number | null = null
    const live = await deps.store.loadRecorderSession()
    if (live !== null && live.workflowId === workflowId) {
      try {
        const tab = await deps.tabs.get(live.tabId)
        if (typeof tab.windowId === 'number') windowId = tab.windowId
      } catch {
        // The recording tab is gone — fall through to the focused window.
      }
    }
    if (windowId === null) {
      const active = await deps.tabs.query({ active: true, lastFocusedWindow: true })
      const candidate = active[0]?.windowId
      if (typeof candidate === 'number') windowId = candidate
    }
    if (windowId === null) {
      return { ok: false, error: 'No browser window to capture — open the recorded site and try again.' }
    }

    let dataUrl: string
    try {
      dataUrl = await deps.captureVisibleTab(windowId)
    } catch (error) {
      return {
        ok: false,
        error: `Screen capture failed: ${errorText(error)}. Open the recorded site tab (capture works only on its granted origin) and retry.`,
      }
    }

    // Mask BEFORE storage (design 6): the offscreen document paints the
    // conservative rect black and downscales; only the masked JPEG returns.
    const rects = [clampMaskRect(point.x - MASK_RECT_WIDTH / 2, point.y - MASK_RECT_HEIGHT / 2)]
    const reply: unknown = await deps.sendToOffscreen({ type: 'mask-screenshot', dataUrl, rects })
    if (!isOffscreenToBackground(reply) || reply.type !== 'mask-screenshot-result') {
      return { ok: false, error: 'The offscreen masker did not answer.' }
    }
    if (!reply.ok || reply.dataUrl === undefined) {
      return { ok: false, error: reply.error ?? 'Masking the screenshot failed.' }
    }

    return deps.store.mutateRecording<RecorderOutcome>(workflowId, async (current) => {
      if (current === undefined) {
        return { next: undefined, result: { ok: false, error: 'The recording was deleted while masking.' } }
      }
      const index = current.steps.findIndex((candidate) => candidate.id === stepId)
      if (index === -1) {
        return { next: undefined, result: { ok: false, error: 'The step disappeared from the recording.' } }
      }
      const target = current.steps[index]
      if (target === undefined) {
        return { next: undefined, result: { ok: false, error: 'The step disappeared from the recording.' } }
      }
      const masked = reply.dataUrl
      const steps = [...current.steps]
      steps[index] = { ...target, capture: { ...target.capture, screenshot: masked } }
      const candidate: RecordingDocument = { ...current, steps }
      const validation = validateRecording(candidate)
      if (!validation.ok) {
        return { next: undefined, result: { ok: false, error: `The screenshot attach would make the recording invalid: ${validationErrorText(validation.errors)}` } }
      }
      return { next: validation.doc, result: { ok: true } }
    })
  }

  /* ---------------- list / delete ---------------- */

  async function listSummaries(): Promise<RecorderListRow[]> {
    const recordings = await deps.store.loadRecordings()
    return Promise.all(
      Object.values(recordings).map(async (doc) => ({
        workflowId: doc.workflowId,
        name: doc.name,
        capturedAt: doc.capturedAt,
        domains: doc.domains,
        stepCount: doc.steps.length,
        signInSuspended: doc.signInSuspended === true,
        hasDraft: await deps.workflowHasVersions(doc.workflowId),
        guided: isGuidedRecording(doc),
      })),
    )
  }

  async function deleteRecordingById(workflowId: string): Promise<RecorderOutcome> {
    // The with-workflow delete path is `deleteWorkflowRecord` in lib/stores
    // (the review unit's) — this is the standalone recorder-delete path.
    return deps.store.mutateRecording<RecorderOutcome>(workflowId, async (recording) => {
      if (recording === undefined) {
        return { next: undefined, result: { ok: false, error: `No recording exists for workflow "${workflowId}".` } }
      }
      // The deliberate removal: null drops the stored recording.
      await deps.store.deleteMapping(workflowId)
      return { next: null, result: { ok: true } }
    })
  }

  /* ---------------- reattach (worker restart) ---------------- */

  async function reattach(): Promise<void> {
    const state = await deps.store.loadRecorderSession()
    if (state === null) return
    await registerCaptureScripts(deps.scripting, originPatterns(state.origin))
    await applyRecorderBadge(deps.badge, state.status, state.name)
  }

  return {
    start,
    handleFrameMessage,
    recordAction,
    stop,
    cancel,
    updateStep,
    requestScreenshot,
    listSummaries,
    deleteRecording: deleteRecordingById,
    reattach,
  }
}

/** Re-exported so the mapping-entry error type is reachable from the session's consumers. */
export { RecorderStoreError }
