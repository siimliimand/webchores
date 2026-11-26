/**
 * The uninstall deregistration URL (task 9.12). When the user removes the
 * extension, Chrome opens `chrome.runtime.setUninstallURL` in a new tab —
 * the ONE remaining chance to tell the backend the device is gone, because
 * at that moment the service worker (and every bearer-token path) is already
 * destroyed. The backend's capability route
 * `GET /api/v1/devices/uninstall?token=<deviceToken>` accepts the device
 * token itself as the credential (routes/devices.ts) and deregisters.
 *
 * Chrome's constraints (documented for this module's callers):
 * - the URL must be `https` (plain http only for localhost dev);
 * - the URL must be ≤255 characters — the token is exactly 43 base64url
 *   chars, so a normal origin fits with room to spare.
 *
 * Pure module: no storage, no `chrome.*` — the background owns the
 * `browser.runtime.setUninstallURL` call (`refreshUninstallUrl`) and tests
 * pin the decision logic here in plain Node.
 */

import { DEFAULT_BACKEND_URL } from './config'
import type { DeviceSettings } from './stores'

/** The backend's capability route (routes/devices.ts). */
export const UNINSTALL_PATH = '/api/v1/devices/uninstall'

/** Chrome refuses uninstall URLs longer than this. */
export const MAX_UNINSTALL_URL_LENGTH = 255

/** Plain http is only tolerated for local development origins. */
function isLocalHttpOrigin(backendUrl: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(backendUrl)
}

/**
 * Builds the uninstall URL for a paired device, or null when no VALID URL
 * exists for these inputs (unpaired token, non-https production origin,
 * overlong URL). The result is handed to `browser.runtime.setUninstallURL`
 * verbatim — the backend answers with its plain-text confirmation page.
 */
export function buildUninstallUrl(backendUrl: string, deviceToken: string): string | null {
  if (typeof deviceToken !== 'string' || deviceToken === '') return null
  if (!backendUrl.startsWith('https://') && !isLocalHttpOrigin(backendUrl)) return null
  const base = backendUrl.replace(/\/+$/, '')
  const url = `${base}${UNINSTALL_PATH}?token=${encodeURIComponent(deviceToken)}`
  if (url.length > MAX_UNINSTALL_URL_LENGTH) return null
  return url
}

/**
 * The wiring seam (pure): what `setUninstallURL` should be called with for
 * the given settings.
 *
 * - paired (non-empty token) + a valid backend origin → the URL string;
 * - unpaired / token cleared → `''` (Chrome clears the URL);
 * - paired but NO valid URL constructible → null (leave the current value
 *   alone — clearing a working URL because a setting is malformed would
 *   silently drop the deregistration capability).
 *
 * Callers: `refreshUninstallUrl` in background.ts, on every worker start and
 * wherever the pairing state changes (pair success, 401 revocation).
 */
export function computeUninstallUrl(settings: Pick<DeviceSettings, 'backendUrl' | 'deviceToken'>): string | null {
  const token = settings.deviceToken
  if (typeof token !== 'string' || token === '') return '' // unpaired: clear
  return buildUninstallUrl(settings.backendUrl ?? DEFAULT_BACKEND_URL, token)
}
