import { getStorageDriver } from '../lib/storage'

/**
 * Connecting this installation to an account without a typed code
 * (add-ai-led-building task 2.2, design decision 8). The panel starts a request
 * and opens `/connect#ext=…&nonce=…` of our web app; the page signs the user in,
 * gets an ordinary pairing code and sends it back with the nonce through
 * `externally_connectable`. The nonce is in the fragment, so no server sees it.
 * The extension accepts the answer only when
 *  - it comes from `/connect` of the web origin the panel opened,
 *  - it carries the nonce of the request started in the panel,
 *  - that request is at most 10 minutes old and not used before, and
 *  - this installation is not connected already (a second account never replaces a first one).
 */

export const CONNECT_PATH = '/connect'
export const CONNECT_WINDOW_MS = 10 * 60 * 1000
const CONNECT_KEY = 'connectRequest'
const PAIRING_CODE = /^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/

export interface PendingConnect {
  nonce: string
  startedAt: number
  webOrigin: string
}

export type ConnectRefusal = 'wrong-page' | 'not-started' | 'too-old' | 'already-connected' | 'bad-code' | 'pair-failed'

export type ConnectResult = { ok: true } | { ok: false; reason: ConnectRefusal; message: string }

function newNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Starts a request (a newer one replaces an older one) and returns the page's address. */
export async function startConnect(input: { now: number; webOrigin: string; extensionId: string }): Promise<{ nonce: string; url: string }> {
  const nonce = newNonce()
  const pending: PendingConnect = { nonce, startedAt: input.now, webOrigin: new URL(input.webOrigin).origin }
  await getStorageDriver().set(CONNECT_KEY, pending)
  const url = new URL(CONNECT_PATH, pending.webOrigin)
  url.hash = new URLSearchParams({ ext: input.extensionId, nonce }).toString()
  return { nonce, url: url.toString() }
}

export interface AcceptConnectDeps {
  now: number
  isConnected: () => Promise<boolean>
  /** Exchanges the code for a device token (the same path as the typed code). */
  pair: (code: string) => Promise<{ ok: boolean; error?: string }>
}

const refuse = (reason: ConnectRefusal, message: string): ConnectResult => ({ ok: false, reason, message })
const START_AGAIN = 'Start again from the WebChores panel.'

// Answers are taken one at a time: two copies arriving together must not both find the request and both pair.
let queue: Promise<unknown> = Promise.resolve()

/** Takes the page's answer. A matching request is used up whatever happens next. */
export function acceptConnect(message: { nonce?: unknown; code?: unknown }, senderUrl: string | undefined, deps: AcceptConnectDeps): Promise<ConnectResult> {
  const next = queue.then(() => takeAnswer(message, senderUrl, deps))
  queue = next.catch(() => undefined)
  return next
}

async function takeAnswer(message: { nonce?: unknown; code?: unknown }, senderUrl: string | undefined, deps: AcceptConnectDeps): Promise<ConnectResult> {
  const driver = getStorageDriver()
  const pending = await driver.get<PendingConnect>(CONNECT_KEY)
  let sender: URL | null = null
  try {
    sender = senderUrl === undefined ? null : new URL(senderUrl)
  } catch {
    sender = null
  }
  if (pending === undefined) return refuse('not-started', `No connection was started in the panel. ${START_AGAIN}`)
  if (sender === null || sender.origin !== pending.webOrigin || sender.pathname !== CONNECT_PATH) {
    return refuse('wrong-page', 'The answer did not come from the connect page of WebChores.')
  }
  if (typeof message.nonce !== 'string' || message.nonce !== pending.nonce) {
    return refuse('not-started', `This page does not belong to the last request. ${START_AGAIN}`)
  }
  await driver.remove(CONNECT_KEY)
  if (deps.now - pending.startedAt > CONNECT_WINDOW_MS) return refuse('too-old', `That took more than 10 minutes. ${START_AGAIN}`)
  if (await deps.isConnected()) return refuse('already-connected', 'WebChores on this computer is already connected to an account.')
  if (typeof message.code !== 'string' || !PAIRING_CODE.test(message.code)) return refuse('bad-code', `The answer could not be read. ${START_AGAIN}`)
  const paired = await deps.pair(message.code)
  return paired.ok ? { ok: true } : refuse('pair-failed', paired.error ?? 'Connecting did not work. Try again from the panel.')
}
