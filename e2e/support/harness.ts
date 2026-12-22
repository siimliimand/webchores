import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium, type BrowserContext, type Worker } from 'playwright'

import { createApp } from 'fixtures'

const e2eDir = path.dirname(fileURLToPath(import.meta.url)) // e2e/support
const e2eRoot = path.dirname(e2eDir) // e2e

/** The throwaway MV3 extension that proves the harness works (task 1.5). */
export const MINI_EXTENSION_PATH = path.join(e2eRoot, 'support', 'mini-extension')

/** Repo root (the e2e workspace sits directly inside it). */
const repoRoot = path.dirname(e2eRoot)

/**
 * The E2E_AUTO_GRANT build of the REAL extension (apps/extension) — the
 * `.output/chrome-mv3-e2e` variant directory, separate from the production
 * build's `.output/chrome-mv3` so an e2e build never replaces it. The
 * runner specs load it; `E2E_EXTENSION_PATH` overrides the directory.
 */
export const DEFAULT_RUNNER_EXTENSION_PATH = path.join(
  repoRoot,
  'apps',
  'extension',
  '.output',
  'chrome-mv3-e2e',
)

/**
 * Which unpacked extension to load. Task group 4 points this at the real
 * apps/extension build output via `E2E_EXTENSION_PATH=<dir>` (absolute, or
 * relative to the REPO ROOT).
 */
export function resolveExtensionPath(): string {
  const fromEnv = process.env.E2E_EXTENSION_PATH
  return fromEnv === undefined ? MINI_EXTENSION_PATH : path.resolve(repoRoot, fromEnv)
}

/**
 * The extension the runner specs test: the real build by default, the same
 * `E2E_EXTENSION_PATH` override as `resolveExtensionPath`.
 */
export function resolveRunnerExtensionPath(): string {
  const fromEnv = process.env.E2E_EXTENSION_PATH
  return fromEnv === undefined ? DEFAULT_RUNNER_EXTENSION_PATH : path.resolve(repoRoot, fromEnv)
}

/**
 * Hostname the workflow documents declare (passes the schema's hostname
 * rule, unlike `127.0.0.1`, which zod rejects) and the run tabs navigate
 * to. The harness maps it to 127.0.0.1 inside the test browser only
 * (`--host-resolver-rules`), so the ephemeral portal stays on 127.0.0.1 and
 * no /etc/hosts entry or network is needed — ports do not affect Chrome
 * match patterns, so `*://*.portal.e2e.test/*` covers every ephemeral port.
 */
export const E2E_PORTAL_HOSTNAME = 'portal.e2e.test'

/** A second site on the same server the extension has NO access to (new-tab specs). */
export const E2E_OTHER_SITE_HOSTNAME = 'invoice.pay-e2e.test'

/** The fixture portal's routes under the mapped hostname (same port). */
export function portalUrl(portal: { baseUrl: string }): string {
  return portal.baseUrl.replace('127.0.0.1', E2E_PORTAL_HOSTNAME)
}

export interface ExtensionSession {
  context: BrowserContext
  /** The extension's MV3 background service worker. */
  background: Worker
  /** Extension id, discovered from the service worker URL. */
  extensionId: string
}

export interface LaunchOptions {
  /**
   * Persistent profile directory. Default `''` = a throwaway temp profile.
 * Pass a fixed path to launch the SAME profile twice (restart specs): the
 * extension's chrome.storage state survives across the two launches.
   */
  userDataDir?: string
  /** Further Chrome arguments. */
  args?: string[]
  /** Keep Chrome's popup blocker ON (Playwright turns it off by default). */
  popupBlocker?: boolean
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
  options: LaunchOptions = {},
): Promise<ExtensionSession> {
  const context = await chromium.launchPersistentContext(options.userDataDir ?? '', {
    channel: 'chromium',
    headless: true,
    ...(options.popupBlocker === true ? { ignoreDefaultArgs: ['--disable-popup-blocking'] } : {}),
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      `--host-resolver-rules=MAP ${E2E_PORTAL_HOSTNAME} 127.0.0.1,MAP ${E2E_OTHER_SITE_HOSTNAME} 127.0.0.1`,
      ...(options.args ?? []),
    ],
  })
  // E2E_SW_LOGS=1: forward the extension background service worker's console
  // output to the test process's stdout — the only window into extension-side
  // failures in a headless run. The MV3 worker can be discarded and restarted
  // mid-test, so the hook attaches to EVERY serviceworker event, not just the
  // one getBackground() returns.
  if (process.env.E2E_SW_LOGS === '1') {
    const attach = (worker: Worker): void => {
      if (!worker.url().startsWith('chrome-extension://')) return
      worker.on('console', (msg) => process.stdout.write(`[sw] ${msg.type()}: ${msg.text()}\n`))
    }
    context.serviceWorkers().forEach(attach)
    context.on('serviceworker', attach)
  }
  try {
    // Download behaviour: Playwright's own (GUID-named artifacts) applies by
    // default; download specs that need Chrome's REAL naming call
    // `restoreRealDownloadBehavior` — see its doc for the empirically-pinned
    // headless limitation behind the split.
    const background = await getBackground(context)
    const extensionId = new URL(background.url()).host
    return { context, background, extensionId }
  } catch (error) {
    await context.close()
    throw error
  }
}

/**
 * RESTORE REAL DOWNLOAD BEHAVIOUR for one context (task 7.8): Playwright
 * hijacks every download (Browser.setDownloadBehavior → GUID-named files in
 * its artifacts dir), which overrides BOTH the extension's
 * downloads.download filenames AND the watch method's onDeterminingFilename
 * rename — the exact surfaces the download specs assert on. 'default'
 * restores Chrome's own download flow… with ONE empirically-pinned
 * limitation of this headless build (probed, see e2e/README.md): a
 * NAVIGATION-initiated NETWORK download (the form post) never completes
 * under it — blob: downloads (a.click on an object URL) and API-initiated
 * downloads (downloads.download) complete normally. The watch spec
 * therefore stays on Playwright's behaviour (its download completes there;
 * the final NAME is masked to a GUID) while every other download spec calls
 * this helper and asserts real names.
 */
export async function restoreRealDownloadBehavior(context: BrowserContext): Promise<void> {
  const browser = context.browser()
  if (browser === null) return
  const cdp = await browser.newBrowserCDPSession()
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' })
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
