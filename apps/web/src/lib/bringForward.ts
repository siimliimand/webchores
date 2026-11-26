/**
 * The bring-forward landing page's decision logic (task 6.3, design.md
 * decision 10). The sign-in email links to `/bring-forward` with the
 * extension id and the site; the page asks Chrome to bring the automation
 * window forward through `externally_connectable` — but ONLY when it runs
 * in the same Chrome with the extension installed and this origin allowed.
 * An email cannot focus a window by itself, and neither can any other
 * browser: every such case degrades to one honest sentence instead of a
 * fake success.
 *
 * Pure module: no react, no direct `chrome.*` access (the runtime arrives
 * as a parameter, detection goes through `globalThis`), import-safe in
 * plain Node so vitest can pin every branch.
 */

/* ------------------------------------------------------------------ */
/* Wire shapes (mirror apps/extension protocol.ts — the apps do not    */
/* import each other's sources, so the contract is restated here)      */
/* ------------------------------------------------------------------ */

/** The message the page sends (`ExternalToBackground` in protocol.ts). */
export interface BringForwardMessage {
  type: 'bring-window-forward'
  site: string
}

/** The reply (`BringWindowForwardReply` in protocol.ts). */
export interface BringForwardReply {
  type: 'bring-window-forward-result'
  ok: boolean
  error?: string
}

/** Minimal shape of the `chrome` global an externally_connectable page sees. */
export interface ExternalChromeRuntime {
  /** Set while a sendMessage callback is pending and the call failed. */
  readonly lastError?: { readonly message?: string }
  sendMessage(extensionId: string, message: BringForwardMessage, callback: (reply: unknown) => void): void
}

declare global {
  var chrome: { runtime?: ExternalChromeRuntime } | undefined
}

/* ------------------------------------------------------------------ */
/* Query parsing                                                       */
/* ------------------------------------------------------------------ */

/** The link contract: `/bring-forward?ext=<extensionId>&site=<site>`. */
export interface BringForwardParams {
  /** The extension's `chrome.runtime.id`; null when the link lacks it. */
  ext: string | null
  /** The site key (registrable domain) needing sign-in; null when absent. */
  site: string | null
}

/** Parses `location.search` (a leading '?' is fine); blanks count as absent. */
export function parseSearchParams(search: string): BringForwardParams {
  const params = new URLSearchParams(search)
  const read = (name: string): string | null => {
    const value = params.get(name)?.trim() ?? ''
    return value === '' ? null : value
  }
  return { ext: read('ext'), site: read('site') }
}

/* ------------------------------------------------------------------ */
/* The action plan                                                     */
/* ------------------------------------------------------------------ */

export type BringForwardFallbackReason =
  /** The link carried no `ext` — there is nobody to message. */
  | 'missing-extension-id'
  /** Not Chrome, or the extension/origin pairing is missing. */
  | 'outside-chrome'
  /** Chrome + extension reachable, but the link carried no `site`. */
  | 'missing-site'

export type BringForwardPlan =
  | { kind: 'send'; extId: string; message: BringForwardMessage }
  | { kind: 'fallback'; reason: BringForwardFallbackReason }

/** design.md decision 10: an email cannot focus a window by itself. */
export const FALLBACK_TEXT =
  'Open Chrome on your computer and sign in — the automation window can be brought forward from the side panel.'

/**
 * The one decision the page makes: message the extension (only when the
 * link named it AND this browser can actually send) or fall back to the
 * honest guidance. Checks run cheapest-first; any failure degrades the
 * same way — no partial attempts.
 */
export function planBringForward(input: { params: BringForwardParams; hasSendMessage: boolean }): BringForwardPlan {
  if (input.params.ext === null) return { kind: 'fallback', reason: 'missing-extension-id' }
  if (!input.hasSendMessage) return { kind: 'fallback', reason: 'outside-chrome' }
  if (input.params.site === null) return { kind: 'fallback', reason: 'missing-site' }
  return {
    kind: 'send',
    extId: input.params.ext,
    message: { type: 'bring-window-forward', site: input.params.site },
  }
}

/** True only in a Chrome that exposes the external messaging API here. */
export function detectSendMessage(): boolean {
  return typeof globalThis.chrome?.runtime?.sendMessage === 'function'
}

/* ------------------------------------------------------------------ */
/* The send                                                            */
/* ------------------------------------------------------------------ */

export type SendOutcome =
  | { ok: true; reply: BringForwardReply }
  /** `error` carries the browser's message when there was one. */
  | { ok: false; error: string | null }

function asReply(value: unknown): BringForwardReply | null {
  if (typeof value !== 'object' || value === null) return null
  const reply = value as { type?: unknown; ok?: unknown; error?: unknown }
  if (reply.type !== 'bring-window-forward-result' || typeof reply.ok !== 'boolean') return null
  return {
    type: 'bring-window-forward-result',
    ok: reply.ok,
    ...(typeof reply.error === 'string' ? { error: reply.error } : {}),
  }
}

/**
 * One `chrome.runtime.sendMessage(extId, message)` through the callback
 * API, wrapped so nothing ever throws out of here. `runtime` arrives
 * injected (default: the page's `chrome.runtime`) so Node tests can drive
 * every path. Returns `{ ok: false }` for a missing runtime, a rejected
 * call (`chrome.runtime.lastError`) or an unrecognisable reply.
 */
export async function sendMessageToExtension(
  extId: string,
  message: BringForwardMessage,
  runtime: ExternalChromeRuntime | undefined = globalThis.chrome?.runtime,
): Promise<SendOutcome> {
  if (runtime?.sendMessage === undefined) return { ok: false, error: null }
  return await new Promise<SendOutcome>((resolve) => {
    try {
      runtime.sendMessage(extId, message, (reply: unknown) => {
        const lastError = runtime.lastError?.message
        if (lastError !== undefined) {
          resolve({ ok: false, error: lastError })
          return
        }
        const parsed = asReply(reply)
        resolve(parsed === null ? { ok: false, error: null } : { ok: true, reply: parsed })
      })
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : null })
    }
  })
}

/* ------------------------------------------------------------------ */
/* Outcome → view model                                                */
/* ------------------------------------------------------------------ */

export type BringForwardStatus = 'working' | 'ok' | 'error' | 'fallback'

export interface BringForwardOutcomeView {
  status: BringForwardStatus
  /** The one sentence the page shows. Always honest — never a fake success. */
  text: string
}

export const OK_TEXT = 'The automation window was brought forward.'

export type BringForwardOutcome =
  | { state: 'working' }
  | { state: 'ok' }
  /** `detail` is the browser's / background's own explanation, when any. */
  | { state: 'error'; detail?: string }
  | { state: 'fallback' }

/** Maps a send outcome (or the fallback plan) to the sentence to render. */
export function outcomeView(outcome: BringForwardOutcome): BringForwardOutcomeView {
  switch (outcome.state) {
    case 'working':
      return { status: 'working', text: 'Bringing the automation window forward…' }
    case 'ok':
      return { status: 'ok', text: OK_TEXT }
    case 'error':
      return {
        status: 'error',
        text:
          outcome.detail !== undefined && outcome.detail !== ''
            ? `The window was not brought forward — Chrome said: ${outcome.detail}`
            : 'The window was not brought forward. Open Chrome on your computer and bring it forward from the side panel.',
      }
    case 'fallback':
      return { status: 'fallback', text: FALLBACK_TEXT }
  }
}
