/**
 * The Better Auth client instance — the ONLY auth integration seam. Same
 * origin by design: no `baseURL` is passed, so the client posts to
 * `/api/auth/*` on this origin with `credentials: 'include'`. In dev the
 * vite proxy forwards `/api` to the backend on :3000; at deploy the API
 * host serves both the static dist and `/api` (see README). The
 * `twoFactorClient` plugin matches the server's `twoFactor()` plugin and is
 * what makes `signIn.email` surface the `{twoFactorRedirect: true}`
 * challenge to the sign-in page.
 */

import { createAuthClient } from 'better-auth/client'
import { twoFactorClient } from 'better-auth/client/plugins'

export const authClient = createAuthClient({
  plugins: [twoFactorClient()],
})
