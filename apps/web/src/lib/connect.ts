/**
 * The connect page's logic (add-ai-led-building task 2.3). The extension's panel
 * opens `/connect#ext=<id>&nonce=<code>`; the page signs the user in or up, then
 * asks our server for an ordinary pairing code and hands it to the extension with
 * the nonce through `externally_connectable`. The values are in the fragment, so
 * they reach no server log.
 *
 * Pure module: no react, no direct `chrome.*` access; the runtime arrives as a parameter.
 */

export interface ConnectParams {
  ext: string
  nonce: string
}

export function parseConnectHash(hash: string): ConnectParams | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const ext = params.get('ext')?.trim() ?? ''
  const nonce = params.get('nonce')?.trim() ?? ''
  return ext !== '' && nonce !== '' ? { ext, nonce } : null
}

export type ConnectPlan = { kind: 'ready'; params: ConnectParams } | { kind: 'unavailable'; reason: ConnectUnavailable }

export type ConnectUnavailable = 'not-started' | 'outside-chrome' | 'unknown-extension'

/** The ids of our own extension, from the build setting `VITE_EXTENSION_IDS` (comma separated). */
export function readExtensionIds(env: Record<string, unknown>): string[] {
  const raw = typeof env.VITE_EXTENSION_IDS === 'string' ? env.VITE_EXTENSION_IDS : ''
  return raw.split(',').map((id) => id.trim()).filter((id) => id !== '')
}

/**
 * The fragment names the extension that gets the pairing code, and anyone can
 * write a link. So the code only ever goes to OUR extension. A page served from
 * this computer (development and tests) has no fixed id to check against.
 */
export function isAllowedExtension(ext: string, allowed: readonly string[], hostname: string): boolean {
  return allowed.includes(ext) || hostname === 'localhost' || hostname === '127.0.0.1'
}

export function planConnect(input: { params: ConnectParams | null; hasSendMessage: boolean; allowedIds: readonly string[]; hostname: string }): ConnectPlan {
  if (input.params === null) return { kind: 'unavailable', reason: 'not-started' }
  if (!isAllowedExtension(input.params.ext, input.allowedIds, input.hostname)) return { kind: 'unavailable', reason: 'unknown-extension' }
  if (!input.hasSendMessage) return { kind: 'unavailable', reason: 'outside-chrome' }
  return { kind: 'ready', params: input.params }
}

export const CONNECT_UNAVAILABLE_TEXT: Record<ConnectUnavailable, string> = {
  'unknown-extension': 'This link does not belong to WebChores, so nothing was connected. Start again from the WebChores panel.',
  'not-started': 'Start in the extension: open WebChores in Chrome and choose “Create a free account”.',
  'outside-chrome': 'Open this page in the Chrome where WebChores is installed, starting from the WebChores panel.',
}

/** Sign-in refused only because the address is not verified yet. */
export function isUnverifiedRefusal(error: { status?: number; code?: string; message?: string }): boolean {
  return error.code === 'EMAIL_NOT_VERIFIED' || (error.status === 403 && /verif/i.test(error.message ?? ''))
}

export interface ConnectMessage {
  type: 'connect-device'
  nonce: string
  code: string
}

export interface ConnectRuntime {
  readonly lastError?: { readonly message?: string }
  sendMessage(extensionId: string, message: ConnectMessage, callback: (reply: unknown) => void): void
}

export type ConnectOutcome = { ok: true } | { ok: false; error: string }

const UNREACHABLE = 'WebChores is not reachable from this page.'

function send(extId: string, message: ConnectMessage, runtime: ConnectRuntime): Promise<ConnectOutcome> {
  return new Promise((resolve) => {
    try {
      runtime.sendMessage(extId, message, (reply) => {
        if (runtime.lastError !== undefined) {
          resolve({ ok: false, error: UNREACHABLE })
          return
        }
        const answer = reply as { type?: unknown; ok?: unknown; error?: unknown } | null
        if (answer === null || typeof answer !== 'object' || answer.type !== 'connect-device-result' || typeof answer.ok !== 'boolean') {
          resolve({ ok: false, error: 'WebChores gave no answer.' })
          return
        }
        resolve(answer.ok ? { ok: true } : { ok: false, error: typeof answer.error === 'string' ? answer.error : 'WebChores did not connect.' })
      })
    } catch {
      resolve({ ok: false, error: UNREACHABLE })
    }
  })
}

export const ACCOUNT_CHANGED = 'You are signed in to another account than the one shown. Check the account below and press the button again.'

/**
 * Asks for a pairing code and hands it to the extension. Never throws. The code
 * belongs to whoever is signed in NOW, so that is checked against the account
 * the button named (another tab may have signed in as someone else).
 */
export async function connectDevice(input: {
  params: ConnectParams
  shownUserId: string
  currentUserId: () => Promise<string | null>
  issueCode: () => Promise<{ code: string }>
  runtime: ConnectRuntime | undefined
}): Promise<ConnectOutcome> {
  if (input.runtime === undefined) return { ok: false, error: UNREACHABLE }
  if ((await input.currentUserId().catch(() => null)) !== input.shownUserId) return { ok: false, error: ACCOUNT_CHANGED }
  let code: string
  try {
    code = (await input.issueCode()).code
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : 'The connection could not be started.' }
  }
  return send(input.params.ext, { type: 'connect-device', nonce: input.params.nonce, code }, input.runtime)
}
