import { expect, test } from '../support/fixtures.js'

/**
 * Proves the harness itself can load a real MV3 extension in headless
 * Chromium: service worker starts, install-time storage ran, popup page and
 * worker messaging both work. Pinned to the MINI extension explicitly: the
 * runner specs load the real build (via E2E_EXTENSION_PATH), and these
 * harness assertions must keep testing the mini extension in both setups.
 */
test.describe('mini extension harness', () => {
  test('starts the extension service worker', async ({ miniExtension: extension }) => {
    const { background } = extension
    // `context.serviceWorkers()` only ever contains service workers; the URL
    // filter pinned it to our extension's worker.
    const runtimeId = await background.evaluate(() => chrome.runtime.id)
    expect(runtimeId).toBe(extension.extensionId)
  })

  test('set the install-time storage key', async ({ miniExtension: extension }) => {
    // onInstalled is async; poll until the marker has definitely landed.
    await expect
      .poll(() =>
        extension.background.evaluate(() =>
          chrome.storage.local.get(['installedMarker']),
        ),
      )
      .toEqual({ installedMarker: 'mini-extension-installed' })
  })

  test('opens the popup page and round-trips a message to the worker', async ({
    miniExtension: extension,
  }) => {
    const page = await extension.context.newPage()
    await page.goto(`chrome-extension://${extension.extensionId}/popup.html`)

    // The popup renders what it read from chrome.storage, proving the
    // install-time key from the page side as well. (`role="status"` takes its
    // accessible name from aria-label, not content, so match on text.)
    await expect(page.getByRole('heading', { name: 'BWA mini extension' })).toBeVisible()
    await expect(page.getByRole('status')).toHaveText('install marker present')

    const reply = await page.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'ping' }),
    )
    expect(reply).toEqual({ pong: true })
  })
})
