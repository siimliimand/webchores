/**
 * Script entry of the offscreen page (`offscreen.html`, task 4.10). Hands
 * the runtime slice to `offscreenMain`, which starts the blob saver and —
 * under the OFFSCREEN_HOST build flag — the bridged runner host.
 */
import { browser } from '#imports'
import { runOffscreenMain } from '../../offscreen/offscreenMain'

runOffscreenMain(browser.runtime)
