/**
 * The DownloadHooks implementation (tasks 7.1–7.5, design.md decision 11).
 *
 * One arm/await pair per download step. Arm-time method selection:
 * the content script classifies the target (plain link vs not), and the
 * per-site method table (task 7.4 — an optimization hint, never a hard
 * gate) narrows the armed set when a method previously worked for this
 * site+target. The hook OWNS delivery to disk: byte captures (fetch /
 * blob-catch) go through `saveCapturedFile` (offscreen blob bridge +
 * `chrome.downloads`, conflictAction overwrite) BEFORE the outcome resolves,
 * so a resolved outcome always reports a file already on disk. The watch
 * method reports metadata only and renames in `onDeterminingFilename`.
 *
 * SINGLE-CLAIM ASSUMPTION: `chrome.downloads.onDeterminingFilename` accepts
 * ONE handler per extension. The claim is asserted here (a second concurrent
 * arm fails with a typed error) — sound because the run queue holds ONE
 * active run at a time; a download step is the only thing that arms this
 * hook. The handler unloads when the last arm disarms.
 *
 * Blob-catch (task 7.2): the MAIN-world script (`content/blobCatch.ts`)
 * hooks `URL.createObjectURL` and reports captures on `window`; the isolated
 * in-page script forwards them here tagged with the arm id. The catcher is
 * armed BEFORE the click (the click usually creates the blob immediately —
 * the race window is in the hook's late load, where the watch method,
 * armed together, is the net).
 */
import type { ArmToken, DownloadArmOptions, DownloadHooks, DownloadMethod, DownloadOutcome } from '@bwa/interpreter'
import { ATTACHMENT_MAX_BYTES } from '@bwa/interpreter'
import { saveCapturedFile, type DownloadsSaverDeps, type SavedFile } from './downloadsSaver'
import { isBlobCapturedReport, type BlobCapturedReport, type DownloadCommand, type DownloadReply } from '../content/inpageCore'
import { loadDownloadMethods, recordDownloadMethod, clearDownloadMethod, recordStoredAttachment } from '../lib/stores'
import { isOffscreenToBackground } from '../lib/protocol'

/** Files land in this subfolder of the user's Downloads folder (task 7.5, documented constant). */
export const DOWNLOAD_SUBFOLDER = 'BrowserWorkflowAutomation'

/** What Chrome tells about a download that started (the fields used here). */
export interface CreatedDownload {
  id: number
  url?: string
  /** The address after redirects. */
  finalUrl?: string
  /** The page that started it; empty when that page hides it. */
  referrer?: string
  /** Set when an extension started it (this one's own saves included). */
  byExtensionId?: string
  filename?: string
  mime?: string
  totalBytes?: number
}

/** The `chrome.downloads` slice the hooks act through (injected for tests). */
export interface DownloadsApiSlice {
  download(options: { url: string; filename?: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt' }): Promise<number>
  search(query: { id?: number }): Promise<Array<{ id: number; url?: string; filename?: string; mime?: string; state?: string; totalBytes?: number; error?: string }>>
  cancel(query: { id?: number }): Promise<void>
  removeFile(downloadId: number): Promise<void>
  erase(query: { id?: number }): Promise<number>
  onChanged: {
    addListener(listener: (delta: { id: number; state?: { current?: string }; filename?: { current?: string } }) => void): void
    removeListener(listener: (delta: { id: number; state?: { current?: string }; filename?: { current?: string } }) => void): void
  }
  onCreated: {
    addListener(listener: (item: CreatedDownload) => void): void
    removeListener(listener: (item: CreatedDownload) => void): void
  }
  /** Fires once per download while its filename is being determined; Chrome accepts ONE listener. */
  onDeterminingFilename: {
    addListener(listener: (item: CreatedDownload, suggest: (suggestion: { filename: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt' }) => void) => void): void
    removeListener(listener: unknown): void
  }
}

/** The runtime.onMessage slice the blob-capture forward rides (injected for tests). */
export interface DownloadRuntimeSlice {
  onMessage: {
    addListener(listener: (message: unknown) => void): void
    removeListener?: (listener: (message: unknown) => void) => void
  }
}

export interface DownloadHooksDeps {
  downloads: DownloadsApiSlice
  permissions: DownloadsSaverDeps['permissions']
  ensureOffscreenDocument(): Promise<void>
  /** runtime.sendMessage to the offscreen document (the blob bridge). */
  sendMessage(message: unknown): Promise<unknown>
  /** Send one content command into the run's tab (the adapter fans out across its frames). */
  contentCommand(command: DownloadCommand): Promise<DownloadReply | undefined>
  /** Subscribe to spontaneous content messages (the blob captures). Returns the unsubscribe. */
  onContentMessage(listener: (message: unknown) => void): () => void
  now(): Date
  /** Budget for the saver's onChanged wait (default 60s, as the saver's). */
  saveTimeoutMs?: number
  /**
   * The ACTIVE run's client id (add-email-file-attachments task 3.1): the
   * missing half of the offscreen store's `${runId}:${stepId}` key — the
   * engine passes the step id via `DownloadArmOptions.attach`, and the run
   * id comes from the persisted active run (one run at a time owns the
   * download hooks). Absent/empty → no attachment is kept.
   */
  activeRunId?(): Promise<string | null>
}

/** A typed failure when a second arm tries to claim the single onDeterminingFilename handler. */
export class DownloadClaimError extends Error {
  readonly code = 'download-claim-conflict' as const
  constructor() {
    super('A download step is already armed: chrome.downloads.onDeterminingFilename accepts one handler, and the one-run queue means a second concurrent claim is a host bug.')
    this.name = 'DownloadClaimError'
  }
}

/* ------------------------------------------------------------------ */
/* Arm state                                                           */
/* ------------------------------------------------------------------ */

interface BlobCapture {
  bytesBase64: string
  mime: string
  byteLength: number
}

interface WatchedDownload {
  id: number
  mime?: string
  totalBytes?: number
  filename?: string
  /** Last observed download state (complete / interrupted / in progress). */
  state?: string
}

interface Arm {
  id: string
  methods: readonly DownloadMethod[]
  saveName?: string
  siteKey: string
  targetSignature: string
  /** Content-side target classification (arm time). */
  href?: string
  suggestedName?: string
  targetOrigin?: string
  /** The origin of the page (or frame) the target is in. */
  pageOrigin?: string
  isPlainLink: boolean
  /** Downloads seen by the watcher (id → item), for rename + cleanup. */
  watched: Map<number, WatchedDownload>
  /**
   * Race arbitration (set during awaitDownload): a method claims the race
   * when it FIRES; `settleWatch` delivers the claimed watch outcome.
   */
  claimWatch: (() => boolean) | null
  settleWatch: ((outcome: DownloadOutcome) => void) | null
  /** The race settled — later deltas must not re-settle it. */
  settled: boolean
  /** A blob capture that arrived before awaitDownload subscribed (race guard). */
  pendingCapture: BlobCapture | null
  /** The race's capture handler (null outside awaitDownload → capture buffers). */
  onCapture: ((capture: BlobCapture) => void) | null
  /** The arm-time blob subscription (removed at awaitDownload's end). */
  blobUnsubscribe: (() => void) | null
  /** An interrupted/cancelled verdict that arrived before the race claimed (race guard). */
  interruptedVerdict: DownloadOutcome | null
  /** In-flight partial-file cleanups the blob-catch winner waits for. */
  pendingCleanup: Array<Promise<void>>
  /** Set from `DownloadArmOptions.attach`: this step's bytes feed an email attachment (add-email-file-attachments). */
  attach?: { stepId: string }
  /** A repeated step keeps every file: a same-named one gets a number (`DownloadArmOptions.keepBoth`). */
  keepBoth?: true
  createdAt: number
}

/* ------------------------------------------------------------------ */
/* Name derivation (task 7.5)                                          */
/* ------------------------------------------------------------------ */

function sanitizeSegment(name: string): string {
  const cleaned = name
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/')
  return cleaned === '' ? '' : cleaned
}

function timestampedName(now: Date): string {
  return `file-${now.toISOString().replace(/[-:TZ.]/g, '')}.bin`
}

/**
 * The final save name WITHOUT the subfolder: the interpolated `saveAs` when
 * declared; otherwise derived from what the arm learned — the anchor's
 * suggested name, then the href basename, then a timestamped default.
 */
function deriveSaveName(arm: Arm): string {
  if (arm.saveName !== undefined && sanitizeSegment(arm.saveName) !== '') return sanitizeSegment(arm.saveName)
  const suggested = sanitizeSegment(arm.suggestedName ?? '')
  if (suggested !== '') return suggested
  if (arm.href !== undefined && arm.href !== '') {
    try {
      const basename = new URL(arm.href).pathname.split('/').pop() ?? ''
      const cleaned = sanitizeSegment(basename)
      if (cleaned !== '') return cleaned
    } catch {
      // Unparseable href: fall through to the timestamped default.
    }
  }
  return timestampedName(new Date(arm.createdAt))
}

/** Whether the workflow, or the link itself, says what the file is called. */
function hasKnownName(arm: Arm): boolean {
  return sanitizeSegment(arm.saveName ?? '') !== '' || sanitizeSegment(arm.suggestedName ?? '') !== ''
}

function fullName(arm: Arm, overrideName?: string): string {
  const name = overrideName !== undefined ? sanitizeSegment(overrideName) : deriveSaveName(arm)
  return `${DOWNLOAD_SUBFOLDER}/${name}`
}

function originOf(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* The hooks                                                           */
/* ------------------------------------------------------------------ */

export function createChromeDownloadHooks(deps: DownloadHooksDeps): DownloadHooks & {
  /** For tests/diagnostics: the arm currently holding the claim, if any. */
  holdsClaim(): boolean
} {
  /** The single onDeterminingFilename claim. One arm holds it at a time. */
  let claimedBy: Arm | null = null

  /** Arms awaiting their outcome, by token id. */
  const liveArms = new Map<string, Arm>()

  /** The determining-filename handler (installed with the claim). */
  const determiningListener = (item: CreatedDownload, suggest: (s: { filename: string; conflictAction?: 'overwrite' | 'uniquify' }) => void): void => {
    const arm = claimedBy
    if (arm === null) return
    if (!watchCandidate(arm, item)) return // anything else keeps Chrome's own name
    const watched: WatchedDownload = {
      id: item.id,
      ...(item.url !== undefined ? { filename: item.filename } : {}),
    }
    arm.watched.set(item.id, watched)
    // Nothing named this file: the site's own name beats a made-up one, and
    // must not replace an earlier file that happens to share it.
    const siteName = sanitizeSegment(item.filename ?? '')
    if (!hasKnownName(arm) && siteName !== '' && /^https?:/i.test(item.url ?? '')) {
      suggest({ filename: fullName(arm, siteName), conflictAction: 'uniquify' })
      return
    }
    suggest({ filename: fullName(arm), conflictAction: arm.keepBoth === true ? 'uniquify' : 'overwrite' })
  }
  const determiningInstalled = { value: false }

  function installDetermining(): void {
    if (determiningInstalled.value) return
    deps.downloads.onDeterminingFilename.addListener(determiningListener)
    determiningInstalled.value = true
  }

  function uninstallDeterminingIfIdle(): void {
    if (claimedBy !== null || !determiningInstalled.value) return
    deps.downloads.onDeterminingFilename.removeListener(determiningListener)
    determiningInstalled.value = false
  }

  /** The onCreated listener (installed while any arm wants the watch method). */
  const onCreatedListener = (item: CreatedDownload): void => {
    for (const arm of liveArms.values()) {
      if (!arm.methods.includes('watch')) continue
      if (!watchCandidate(arm, item)) continue
      // Merge into any entry the determining listener already registered
      // (Chrome can fire determining first, without the item's MIME/size).
      arm.watched.set(item.id, {
        id: item.id,
        ...(item.mime !== undefined ? { mime: item.mime } : (arm.watched.get(item.id)?.mime !== undefined ? { mime: arm.watched.get(item.id)?.mime } : {})),
        ...(item.totalBytes !== undefined ? { totalBytes: item.totalBytes } : (arm.watched.get(item.id)?.totalBytes !== undefined ? { totalBytes: arm.watched.get(item.id)?.totalBytes } : {})),
        ...(item.filename !== undefined && item.filename !== '' ? { filename: item.filename } : (arm.watched.get(item.id)?.filename !== undefined ? { filename: arm.watched.get(item.id)?.filename } : {})),
      })
      // Completion/interruption arrives through onChanged below; onCreated
      // only registers the item.
    }
  }
  const onCreatedInstalled = { value: false }

  function installOnCreated(): void {
    if (onCreatedInstalled.value) return
    deps.downloads.onCreated.addListener(onCreatedListener)
    onCreatedInstalled.value = true
  }

  function uninstallOnCreatedIfIdle(): void {
    if ([...liveArms.values()].some((arm) => arm.methods.includes('watch'))) return
    if (!onCreatedInstalled.value) return
    deps.downloads.onCreated.removeListener(onCreatedListener)
    onCreatedInstalled.value = false
  }

  /**
   * Does a download belong to THIS arm? Sites often serve files from another
   * address than the page, so the file's own origin is not enough to refuse:
   * - an extension's download never belongs (this one's own saves included);
   * - it belongs when it comes from the target's origin, or when Chrome says
   *   that the target's page started it;
   * - one started by a DIFFERENT page never belongs (the user browsing
   *   elsewhere): it keeps its own name and is never reported;
   * - a page may hide that it started a download. The first such one while
   *   the step waits for its file is taken to be that file (decision 032).
   */
  function watchCandidate(arm: Arm, item: CreatedDownload): boolean {
    if (arm.watched.has(item.id)) return true
    if ((item.byExtensionId ?? '') !== '' || /^(blob:)?chrome-extension:/i.test(item.url ?? '')) return false
    const own = [arm.targetOrigin, arm.pageOrigin].filter((origin) => origin !== undefined)
    if (own.length === 0) return true
    const isOwn = (url: string | undefined): boolean => {
      const origin = originOf(url)
      return origin !== undefined && own.includes(origin)
    }
    if (isOwn(item.url) || isOwn(item.finalUrl) || isOwn(item.referrer)) return true
    return (item.referrer ?? '') === '' && arm.watched.size === 0
  }

  /* ---------------- listeners (blob capture + onChanged) ---------------- */

  const blobListeners = new Map<string, (message: unknown) => void>()

  function subscribeBlob(armId: string, onCapture: (capture: BlobCapture) => void): () => void {
    const listener = (message: unknown): void => {
      if (!isBlobCapturedReport(message)) return
      const report: BlobCapturedReport = message
      if (report.armId !== armId) return
      onCapture({ bytesBase64: report.bytesBase64, mime: report.mime, byteLength: report.byteLength })
    }
    deps.onContentMessage(listener)
    blobListeners.set(armId, listener)
    return () => {
      blobListeners.delete(armId)
    }
  }

  /** The onChanged listener (one, shared; routes deltas to every watching arm). */
  const onChangedListener = (delta: { id: number; state?: { current?: string }; filename?: { current?: string } }): void => {
    for (const arm of liveArms.values()) {
      if (!arm.methods.includes('watch')) continue
      const watched = arm.watched.get(delta.id)
      if (watched === undefined) continue
      const renamed = delta.filename?.current
      if (renamed !== undefined && renamed !== '') watched.filename = renamed
      const state = delta.state?.current
      if (state !== undefined) watched.state = state
      if (state === 'complete') {
        // The race arbitrates: a claimed race (blob/fetch won) ignores the
        // watch completion; an unclaimed one settles with the metadata.
        if (arm.claimWatch?.() === true) {
          arm.settleWatch?.({
            ok: true,
            method: 'watch',
            metadata: {
              ...(watched.filename !== undefined ? { filename: watched.filename } : {}),
              ...(watched.mime !== undefined ? { mimeType: watched.mime } : {}),
              ...(watched.totalBytes !== undefined ? { bytes: watched.totalBytes } : {}),
            },
          })
        }
      } else if (state === 'interrupted') {
        void settleWatchInterrupted(arm, delta.id)
      }
    }
  }
  const onChangedInstalled = { value: false }

  function installOnChanged(): void {
    if (onChangedInstalled.value) return
    deps.downloads.onChanged.addListener(onChangedListener)
    onChangedInstalled.value = true
  }

  function uninstallOnChangedIfIdle(): void {
    if ([...liveArms.values()].some((arm) => arm.methods.includes('watch'))) return
    if (!onChangedInstalled.value) return
    deps.downloads.onChanged.removeListener(onChangedListener)
    onChangedInstalled.value = false
  }

  /** Classify an interrupted download: cancelled (user) or interrupted (failure). */
  async function settleWatchInterrupted(arm: Arm, id: number): Promise<void> {
    let error: string | undefined
    try {
      const [item] = await deps.downloads.search({ id })
      error = item?.error
    } catch {
      // Unknown error: interrupted is the honest default.
    }
    const cancelled = error !== undefined && error.toUpperCase().includes('CANCEL')
    const verdict: DownloadOutcome = {
      ok: false,
      reason: cancelled ? 'cancelled' : 'interrupted',
      ...(error !== undefined ? { message: error } : {}),
    }
    arm.interruptedVerdict = verdict
    if (arm.claimWatch?.() === true) arm.settleWatch?.(verdict)
    const cleanup = cleanupPartialDownload(id).finally(() => {
      arm.pendingCleanup = arm.pendingCleanup.filter((entry) => entry !== cleanup)
    })
    arm.pendingCleanup.push(cleanup)
  }

  /** Best-effort removal of a partial target file so no partial is reported (task 7.3/7.6). */
  async function cleanupPartialDownload(id: number): Promise<void> {
    try {
      await deps.downloads.removeFile(id)
    } catch {
      // Only valid for interrupted/complete downloads; a missing file is fine.
    }
    try {
      await deps.downloads.erase({ id })
    } catch {
      // History cleanup is cosmetic.
    }
  }

  /* ---------------- content-side helpers ---------------- */

  async function resolveTargetContentSide(arm: Arm, locators: readonly string[] | undefined): Promise<void> {
    if (locators === undefined || locators.length === 0) return
    let reply: DownloadReply | undefined
    try {
      reply = await deps.contentCommand({
        type: 'resolve-download-target',
        runId: '',
        stepId: '',
        locators,
      })
    } catch {
      reply = undefined
    }
    if (reply === undefined || reply.type !== 'download-target-result' || !reply.matched) return
    arm.pageOrigin = originOf(reply.frameUrl)
    // The page may only fetch from its own origin: a link to a file anywhere
    // else is clicked and watched, like a button.
    const linkOrigin = originOf(reply.href)
    const elsewhere = linkOrigin !== undefined && arm.pageOrigin !== undefined && linkOrigin !== arm.pageOrigin
    arm.isPlainLink = reply.isPlainLink && !elsewhere
    if (reply.href !== undefined) {
      arm.href = reply.href
      arm.targetOrigin = originOf(reply.href) ?? arm.targetOrigin
    }
    if (reply.suggestedName !== undefined) arm.suggestedName = reply.suggestedName
    // Without an href the page origin anchors the watch filter.
    if (arm.targetOrigin === undefined) arm.targetOrigin = originOf(reply.frameUrl)
  }

  /* ---------------- the port ---------------- */

  return {
    holdsClaim: () => claimedBy !== null,

    async armDownload(methods: readonly DownloadMethod[], opts?: DownloadArmOptions): Promise<ArmToken> {
      const arm: Arm = {
        id: `arm-${deps.now().getTime()}-${Math.floor(Math.random() * 1e6)}`,
        methods: [...methods],
        ...(opts?.saveName !== undefined ? { saveName: opts.saveName } : {}),
        ...(opts?.keepBoth === true ? { keepBoth: true as const } : {}),
        siteKey: opts?.siteKey ?? '',
        targetSignature: opts?.targetSignature ?? '',
        isPlainLink: false,
        watched: new Map(),
        claimWatch: null,
        settleWatch: null,
        settled: false,
        pendingCapture: null,
        onCapture: null,
        blobUnsubscribe: null,
        interruptedVerdict: null,
        pendingCleanup: [],
        ...(opts?.attach !== undefined ? { attach: opts.attach } : {}),
        createdAt: deps.now().getTime(),
      }

      // Content-side classification FIRST (task 7.4): plain link → fetch only.
      await resolveTargetContentSide(arm, opts?.targetLocators)
      let armed: DownloadMethod[]
      if (arm.isPlainLink) {
        armed = ['fetch']
      } else {
        armed = methods.filter((method) => method !== 'fetch')
      }

      // The per-site table read (task 7.4): a recorded method narrows to
      // itself, but ONLY inside the natural set for this target — the table
      // is an optimization hint, never a hard gate.
      if (arm.siteKey !== '' && arm.targetSignature !== '') {
        try {
          const table = await loadDownloadMethods()
          const recorded = table[`${arm.siteKey}|${arm.targetSignature}`]?.method
          if (recorded !== undefined && armed.includes(recorded)) armed = [recorded]
        } catch {
          // Storage hiccup: the full set is the safe answer.
        }
      }
      arm.methods = armed

      if (armed.includes('blob-catch')) {
        try {
          await deps.contentCommand({ type: 'arm-blob-catch', runId: '', stepId: '', armId: arm.id })
          // The subscription starts at ARM time: the click happens between
          // arm and await, and a capture can arrive before awaitDownload
          // installs the race handler (it buffers as pendingCapture).
          arm.blobUnsubscribe = subscribeBlob(arm.id, (capture) => {
            if (arm.onCapture !== null) arm.onCapture(capture)
            else arm.pendingCapture = capture
          })
        } catch {
          // No content script in this tab (closed frame?): blob-catch cannot
          // fire; the watcher stays the net.
          arm.methods = arm.methods.filter((method) => method !== 'blob-catch')
        }
      }

      if (armed.includes('watch')) {
        if (claimedBy !== null) throw new DownloadClaimError()
        claimedBy = arm
        installDetermining()
        installOnCreated()
        installOnChanged()
      }

      liveArms.set(arm.id, arm)
      return { id: arm.id, requiresClick: !arm.isPlainLink }
    },

    async awaitDownload(token: ArmToken, deadline: Date): Promise<DownloadOutcome> {
      const arm = liveArms.get(token.id)
      if (arm === undefined) {
        return { ok: false, reason: 'cancelled', message: 'the arm is gone (the run restarted or the step was re-entered)' }
      }

      const result = await raceAttempts(arm, deadline)

      // Then record the method that worked (task 7.4).
      await disarm(arm)

      if (result.ok) {
        if (arm.siteKey !== '' && arm.targetSignature !== '') {
          await recordDownloadMethod(arm.siteKey, arm.targetSignature, result.method).catch(() => {})
        }
      } else {
        // A failed narrowed attempt falls back to the full set next time
        // (the entry is cleared; the table never gates).
        if (arm.siteKey !== '' && arm.targetSignature !== '') {
          await clearDownloadMethod(arm.siteKey, arm.targetSignature).catch(() => {})
        }
      }
      return result
    },

    async cancelDownload(token: ArmToken): Promise<void> {
      const arm = liveArms.get(token.id)
      if (arm !== undefined) await disarm(arm)
    },
  }

  /** Settles the claim, removes the listeners and disarms the page-side forwarder. */
  async function disarm(arm: Arm): Promise<void> {
    liveArms.delete(arm.id)
    arm.settled = true
    arm.onCapture = null
    arm.blobUnsubscribe?.()
    arm.blobUnsubscribe = null
    if (claimedBy === arm) {
      claimedBy = null
      uninstallDeterminingIfIdle()
    }
    uninstallOnCreatedIfIdle()
    uninstallOnChangedIfIdle()
    try {
      await deps.contentCommand({ type: 'disarm-blob-catch', runId: '', stepId: '', armId: arm.id })
    } catch {
      // The tab may be gone; nothing to disarm there.
    }
  }

  /* ---------------- attempt racing ---------------- */

  /**
   * Whichever armed method FIRES first wins (design decision 11) — the claim
   * is taken at firing time, NOT at outcome-delivery time: the byte-capturing
   * methods still owe a save (the hook owns delivery to disk, decision 11)
   * that takes longer than Chrome's own completion of a small download, and
   * the watch completion arriving during that save must not overtake the
   * already-claimed capture. Losers are cleaned up:
   * - a blob-catch win CANCELS the Chrome-side download the page's click
   *   started (awaiting the interrupted-path cleanup) BEFORE the captured
   *   bytes are saved — both would land at the same renamed target, and the
   *   loser's partial must not overwrite the winner's file;
   * - a watch win is Chrome's own download completing at the renamed target;
   * - a fetch win has no Chrome-side download at all (no click).
   */
  async function raceAttempts(arm: Arm, deadline: Date): Promise<DownloadOutcome> {
    let claimed = false
    let timerHandle: ReturnType<typeof globalThis.setTimeout> | undefined

    const race = new Promise<DownloadOutcome>((resolveRace) => {
      const claim = (): boolean => {
        if (claimed || arm.settled) return false
        claimed = true
        return true
      }
      const settle = (outcome: DownloadOutcome): void => {
        arm.settled = true
        resolveRace(outcome)
      }

      // PRE-ARMED STATE: a capture, a completion or a failure can have
      // arrived while the executor was still inside its dispatch round-trip
      // (between arm and await). The first of them already fired — it owns
      // the race without competing.
      const bufferedCapture = arm.pendingCapture
      if (bufferedCapture !== null) {
        arm.pendingCapture = null
        void cancelWatchedDownloads(arm).then(() =>
          deliverBytes(arm, bufferedCapture.bytesBase64, bufferedCapture.mime, bufferedCapture.byteLength, 'blob-catch').then(settle),
        )
        return
      }
      for (const watched of arm.watched.values()) {
        if (watched.state === 'complete') {
          settle({
            ok: true,
            method: 'watch',
            metadata: {
              ...(watched.filename !== undefined ? { filename: watched.filename } : {}),
              ...(watched.mime !== undefined ? { mimeType: watched.mime } : {}),
              ...(watched.totalBytes !== undefined ? { bytes: watched.totalBytes } : {}),
            },
          })
          return
        }
      }
      if (arm.interruptedVerdict !== null) {
        settle(arm.interruptedVerdict)
        return
      }

      // Deadline (the step's time limit; the host's watchdog is the net).
      timerHandle = globalThis.setTimeout(() => {
        if (claim()) settle({ ok: false, reason: 'deadline' })
      }, Math.max(0, deadline.getTime() - deps.now().getTime()))

      // fetch: claims when the page's bytes ARRIVE; the save then decides
      // the outcome the engine sees.
      if (arm.methods.includes('fetch')) {
        void (async () => {
          const arrived = await fetchAttemptArrival(arm)
          if (!claim()) return
          settle(arrived.ok ? await deliverBytes(arm, arrived.bytesBase64, arrived.mime, arrived.byteLength, 'fetch') : arrived.failure)
        })()
      }

      // blob-catch: claims when the capture ARRIVES; then cancels the
      // loser's Chrome download and saves.
      arm.onCapture = (capture) => {
        if (!claim()) return
        void cancelWatchedDownloads(arm).then(() =>
          deliverBytes(arm, capture.bytesBase64, capture.mime, capture.byteLength, 'blob-catch').then(settle),
        )
      }

      // watch: completion/interruption deltas route through the arm's
      // settle hooks (onChanged fires outside this closure).
      arm.claimWatch = claim
      arm.settleWatch = settle
    })

    try {
      return await race
    } finally {
      if (timerHandle !== undefined) globalThis.clearTimeout(timerHandle)
      arm.claimWatch = null
      arm.settleWatch = null
    }
  }

  type FetchArrival =
    | { ok: true; bytesBase64: string; mime: string; byteLength: number }
    | { ok: false; failure: DownloadOutcome }

  /** The fetch method's page round-trip: bytes arrived, or a typed failure. */
  async function fetchAttemptArrival(arm: Arm): Promise<FetchArrival> {
    const url = arm.href
    if (url === undefined) {
      return { ok: false, failure: { ok: false, reason: 'interrupted', message: 'the plain link carried no usable href' } }
    }
    let reply: DownloadReply | undefined
    try {
      reply = await deps.contentCommand({ type: 'fetch-download-url', runId: '', stepId: '', url })
    } catch (error) {
      return { ok: false, failure: { ok: false, reason: 'interrupted', message: `the page fetch command failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
    if (reply === undefined || reply.type !== 'download-fetch-result') {
      return { ok: false, failure: { ok: false, reason: 'interrupted', message: 'no reply from the page fetch' } }
    }
    if (!reply.ok) {
      return { ok: false, failure: { ok: false, reason: 'interrupted', message: reply.error } }
    }
    return { ok: true, bytesBase64: reply.bytesBase64, mime: reply.mime, byteLength: reply.byteLength }
  }

  async function deliverBytes(arm: Arm, bytesBase64: string, mime: string, byteLength: number, method: 'fetch' | 'blob-catch'): Promise<DownloadOutcome> {
    // The hook owns delivery to disk (decision 11): bytes → offscreen blob
    // bridge → chrome.downloads, overwrite — BEFORE the outcome resolves.
    const bytes = base64ToBytes(bytesBase64)
    const saverDeps: DownloadsSaverDeps = {
      permissions: deps.permissions,
      downloads: deps.downloads as unknown as DownloadsSaverDeps['downloads'],
      ensureOffscreenDocument: deps.ensureOffscreenDocument,
      sendMessage: deps.sendMessage,
      now: deps.now,
      ...(deps.saveTimeoutMs !== undefined ? { timeoutMs: deps.saveTimeoutMs } : {}),
    }
    try {
      const saved: SavedFile = await saveCapturedFile(saverDeps, fullName(arm), bytes, mime, arm.keepBoth === true ? { conflictAction: 'uniquify' } : {})
      // add-email-file-attachments (task 3.1): an attach-source step captured
      // by a BYTE method keeps its bytes (≤10 MB — pre-capped; larger files
      // are never stored, the step log's note explains it) in the offscreen
      // store, then records the metadata ref the outcome reporter turns into
      // the `attachment-upload` outbox entry. AWAITED (keepAttachment swallows
      // its own errors) so a resolved outcome implies the bytes are durably
      // kept — the keep is a fast local write next to the seconds-long
      // download settle, and awaiting it makes the reporter's ref read
      // race-free. Any failure keeps the file in Downloads, unattached.
      if (arm.attach !== undefined && byteLength <= ATTACHMENT_MAX_BYTES) {
        await keepAttachment(arm, deriveSaveName(arm), bytesBase64, mime, byteLength)
      }
      return {
        ok: true,
        method,
        bytes,
        metadata: { filename: saved.filename, mimeType: mime, bytes: byteLength },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const interrupted = error instanceof Error && 'code' in error && (error as { code?: string }).code === 'download-interrupted'
      return {
        ok: false,
        reason: interrupted ? 'interrupted' : 'cancelled',
        message: `saving the captured bytes failed: ${message}`,
      }
    }
  }

  /**
   * Keeps one capture for the attachment upload (add-email-file-attachments
   * task 3.1): the metadata ref is recorded FIRST — the terminal record
   * consumes refs, so writing it before the offscreen round trip closes the
   * race where a run that fails fast right after the download records its
   * outcome before the keep lands (a ref whose bytes are missing is dropped
   * loudly at delivery — the safe direction; a missed ref would silently
   * never upload) — then the bytes go into the offscreen IndexedDB (keyed
   * `${runId}:${stepId}`). Best-effort: any failure here must not fail the
   * already-saved download.
   */
  async function keepAttachment(arm: Arm, filename: string, base64: string, mime: string, byteLength: number): Promise<void> {
    const attach = arm.attach
    if (attach === undefined) return
    try {
      const runId = (await deps.activeRunId?.()) ?? ''
      if (runId === '') return // no active run to key the store by: nothing to upload later
      await recordStoredAttachment({ runId, stepId: attach.stepId, filename, mime, sizeBytes: byteLength })
      const reply = await deps.sendMessage({ type: 'store-attachment', runId, stepId: attach.stepId, filename, mime, base64 })
      const stored =
        isOffscreenToBackground(reply) && reply.type === 'store-attachment-result' && reply.runId === runId && reply.stepId === attach.stepId && reply.ok === true
      if (!stored) {
        // The bytes are missing; the ref stays — the delivery loop's
        // get-attachment answers not-found and the byteless entry is
        // dropped loudly instead of retried forever.
        console.error('[bwa] the offscreen attachment store refused a capture; the file will not be attached')
      }
    } catch (error) {
      console.error('[bwa] keeping the attachment failed (the file stays in Downloads, unattached)', error)
    }
  }

  /** Cancels every in-flight download the watcher saw and awaits its cleanup. */
  async function cancelWatchedDownloads(arm: Arm): Promise<void> {
    for (const watched of arm.watched.values()) {
      try {
        await deps.downloads.cancel({ id: watched.id })
      } catch {
        // Already settled (complete/failed): the save below overwrites the
        // same renamed target, so no file collision remains either way.
      }
    }
    // The interrupted deltas route through the cleanup path; give it a beat
    // to remove the partial before the winner writes the same name.
    await Promise.all(arm.pendingCleanup)
  }
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}
