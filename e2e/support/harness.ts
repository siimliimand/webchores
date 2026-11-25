import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium, type BrowserContext, type Worker } from 'playwright'

import { createApp } from 'fixtures'

const e2eDir = path.dirname(fileURLToPath(import.meta.url)) // e2e/support
const e2eRoot = path.dirname(e2eDir) // e2e

/** The throwaway MV3 extension that proves the harness works (task 1.5). */
export const MINI_EXTENSION_PATH = path.join(e2eRoot, 'support', 'mini-extension')

/**
 * Which unpacked extension to load. Task group 4 points this at the real
 * apps/extension build output via `E2E_EXTENSION_PATH=<dir>`.
 */
export function resolveExtensionPath(): string {
  const fromEnv = process.env.E2E_EXTENSION_PATH
  return fromEnv === undefined ? MINI_EXTENSION_PATH : path.resolve(e2eRoot, fromEnv)
}

export interface ExtensionSession {
  context: BrowserContext
  /** The extension's MV3 background service worker. */
  background: Worker
  /** Extension id, discovered from the service worker URL. */
  extensionId: string
}

/**
 * Launch Chromium with an unpacked extension loaded into a persistent context.
 *
 * Headless verdict (see e2e/README.md): the new headless mode of the full
 * `chromium` channel build loads MV3 extensions and starts their service
 * workers, so no X server or xvfb is needed. The default Playwright headless
 * shell binary does NOT support extensions — `channel: 'chromium'` is required.
 */
export async function launchWithExtension(
  extensionPath: string,
): Promise<ExtensionSession> {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  })
  try {
    const background = await getBackground(context)
    const extensionId = new URL(background.url()).host
    return { context, background, extensionId }
  } catch (error) {
    await context.close()
    throw error
  }
}

/**
 * Return the extension's background service worker, waiting for it if the
 * worker has not started (or was discarded) yet.
 */
export async function getBackground(context: BrowserContext): Promise<Worker> {
  const isExtensionWorker = (worker: Worker): boolean =>
    worker.url().startsWith('chrome-extension://')

  const existing = context.serviceWorkers().find(isExtensionWorker)
  if (existing !== undefined) return existing

  return context.waitForEvent('serviceworker', {
    predicate: isExtensionWorker,
    timeout: 15_000,
  })
}

export interface Portal {
  baseUrl: string
  close(): Promise<void>
}

/** Boot the fixture portal from `fixtures` on an ephemeral local port. */
export async function startPortal(): Promise<Portal> {
  const server = createServer(createApp())
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    await closeServer(server)
    throw new Error('Fixture portal did not report a TCP port')
  }

  const baseUrl = `http://127.0.0.1:${address.port}`
  return { baseUrl, close: () => closeServer(server) }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    // Chromium keeps keep-alive sockets open; drop them so close() resolves.
    server.close((error) => (error === undefined ? resolve() : reject(error)))
    server.closeAllConnections()
  })
}
