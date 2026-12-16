import { expect, test } from '../support/fixtures.js'

/**
 * A left click on the toolbar icon opens the side panel (decision 039).
 * Playwright cannot click Chrome's own toolbar, so this checks the setting
 * the click depends on, in the real build.
 */
test('the toolbar icon is set to open the side panel', async ({ runnerExtension: extension }) => {
  await expect
    .poll(() => extension.background.evaluate(async () => (await chrome.sidePanel.getPanelBehavior()).openPanelOnActionClick))
    .toBe(true)
})
