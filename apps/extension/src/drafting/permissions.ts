/**
 * The provider-origin permission seam (task 2.3, design.md decision 5): the
 * provider's API origin is an OPTIONAL host permission — requested when the
 * key is added, released when the key is removed (one action). The patterns
 * live in keys.ts (`PROVIDER_ORIGINS`); `optional_host_permissions` already
 * declares both wildcard schemes in wxt.config.ts, so a grant is an add-time
 * request with no install-time warning change (design.md migration plan).
 *
 * Runtime access goes through the injected `PermissionsPort` seam — never
 * `chrome.*` directly — so unit tests run in plain Node with a hand-rolled
 * fake (the same convention as the StorageDriver seam in lib/storage.ts and
 * the recorder session's permissions dep). The chrome-backed port touches
 * `chrome` lazily inside its methods, so importing this module in Node is
 * safe.
 */

import { PROVIDER_ORIGINS, type DraftingProviderId } from './keys'

/** The narrow slice of chrome.permissions the drafting module uses. */
export interface PermissionsPort {
  /** Resolves true when the user granted every requested origin. */
  request(origins: string[]): Promise<boolean>
  /** Resolves true when the origins were granted and are now released. */
  remove(origins: string[]): Promise<boolean>
  /** Resolves true when the origins are ALREADY granted (no prompt). */
  contains(origins: string[]): Promise<boolean>
}

/** Narrow local shim of the chrome.permissions slice (typed locally — lib-free). */
interface BrowserPermissions {
  request(perms: { origins?: string[] }): Promise<boolean>
  remove(perms: { origins?: string[] }): Promise<boolean>
  contains(perms: { origins?: string[] }): Promise<boolean>
}

/**
 * Ambient `chrome` global, typed locally (lib/storage.ts convention): the
 * only escape hatch lives in the casts inside the port below.
 */
declare const chrome: { permissions: BrowserPermissions }

/** The chrome-backed port; constructed lazily so Node imports stay safe. */
export const chromePermissionsPort: PermissionsPort = {
  request: async (origins) => {
    const granted = await chrome.permissions.request({ origins })
    return granted === true
  },
  remove: async (origins) => {
    const removed = await chrome.permissions.remove({ origins })
    return removed === true
  },
  contains: async (origins) => {
    const granted = await chrome.permissions.contains({ origins })
    return granted === true
  },
}

/** Requests the provider's API origin. Resolves false when the user refused. */
export function requestProviderOrigin(provider: DraftingProviderId, port: PermissionsPort = chromePermissionsPort): Promise<boolean> {
  return port.request([PROVIDER_ORIGINS[provider]])
}

/** Releases the provider's API origin (the key removal's other half). */
export function releaseProviderOrigin(provider: DraftingProviderId, port: PermissionsPort = chromePermissionsPort): Promise<boolean> {
  return port.remove([PROVIDER_ORIGINS[provider]])
}

/**
 * Whether the provider's API origin is ALREADY granted (the background's
 * `drafting-configure-key` guard): the panel requests the origin in its own
 * click — the gesture lives there — so by the time the message arrives the
 * grant usually exists and this reads `true` without ever raising a prompt
 * from the service worker (which has no gesture to spend).
 */
export function containsProviderOrigin(provider: DraftingProviderId, port: PermissionsPort = chromePermissionsPort): Promise<boolean> {
  return port.contains([PROVIDER_ORIGINS[provider]])
}
