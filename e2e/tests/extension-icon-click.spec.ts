import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { launchWithExtension, resolveRunnerExtensionPath } from '../support/harness.js'

/**
 * The toolbar icon (decision 058): a click opens the side panel and gives access to the page in front, a second
 * one closes it. Playwright cannot click Chrome's own toolbar, so the click is sent through DevTools.
 */
test('a click on the icon opens the panel and shows it the page; a second click closes it', async ({ portal }) => {
  const extension = await launchWithExtension(resolveRunnerExtensionPath(), { args: ['--enable-unsafe-extension-debugging'] })
  try {
    await seedOnboardingSeen(extension)
    const { context, background, extensionId } = extension
    const front = () => background.evaluate(async () => (await chrome.tabs.query({ active: true }))[0]?.url ?? null)
    const panels = () => background.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length)
    const click = async (url: string): Promise<void> => {
      const cdp = await context.browser()!.newBrowserCDPSession()
      const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] })
      const targetId = targetInfos.find((target) => target.url === url)?.targetId
      await cdp.send('Extensions.triggerAction' as never, { id: extensionId, targetId } as never)
    }

    // 127.0.0.1 is a site the extension has no access to.
    const firstPage = context.pages()[0]!
    await firstPage.goto(portal.baseUrl)
    const first = firstPage.url()
    expect(await front()).toBeNull()
    await click(first)
    await expect.poll(panels).toBe(1)
    expect(await front()).toBe(first)
    await new Promise((resolve) => setTimeout(resolve, 1_000)) // the panel learns the page it opened on

    const secondPage = await context.newPage()
    await secondPage.goto(`${first}?second`)
    const second = secondPage.url()
    expect(await front()).toBeNull()
    await click(second)
    await expect.poll(front).toBe(second)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(await panels(), 'the click that gives access keeps the panel open').toBe(1)

    await click(second)
    await expect.poll(panels).toBe(0)
  } finally {
    await extension.context.close()
  }
})
