import type { GoogleAuth } from './client'

/** The `chrome.identity` slice used (injected for tests). */
export interface IdentityDep {
  getAuthToken(details: { interactive: boolean; scopes?: string[] }): Promise<{ token?: string } | string | undefined>
  removeCachedAuthToken(details: { token: string }): Promise<void>
}

/** The one scope: only files the app created or the user picked for it. */
export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

/**
 * Chrome keeps and renews the access (design decision 10); there is no client
 * secret and no token of ours to store. Runs call it with `interactive: false`,
 * which fails without a prompt; only a click in the panel uses `true`.
 */
export function chromeGoogleAuth(identity: IdentityDep, interactive = false): GoogleAuth {
  return {
    async token() {
      const answer = await identity.getAuthToken({ interactive, scopes: [GOOGLE_SCOPE] })
      const token = typeof answer === 'string' ? answer : answer?.token
      if (token === undefined || token === '') throw new Error('Google access is not connected.')
      return token
    },
    async drop(token) {
      await identity.removeCachedAuthToken({ token })
    },
  }
}
