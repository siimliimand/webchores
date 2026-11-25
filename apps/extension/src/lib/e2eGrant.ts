/**
 * The E2E auto-grant seam (build flag `E2E_AUTO_GRANT`, see e2e/README.md).
 *
 * Headless Chromium cannot render extension permission prompts: the side
 * panel's `browser.permissions.request` inside the approve click cannot be
 * answered, and the real `permissions.contains` reports nothing granted —
 * approved workflows could never run in the e2e browser. The e2e build
 * (`E2E_AUTO_GRANT=1 pnpm --filter @bwa/extension build`) compiles this
 * module's `E2E_AUTO_GRANT` constant to `true`, which changes exactly two
 * seams:
 *
 * 1. The approve click's permission request resolves `true` immediately.
 *    The rest of the flow is the REAL path: the approval is recorded
 *    (including the requested origins), the version is activated, the
 *    in-page script registration happens.
 * 2. The runner host's `permissions.contains` dep consults the union of the
 *    RECORDED approval records (what the user approved) before falling back
 *    to the real API — so approved workflows pass the pre-run gate without
 *    real grants, and a workflow nobody approved still fails the gate.
 *
 * This file is the ONLY place the `E2E_AUTO_GRANT` define is referenced.
 * The default build compiles the constant to `false` and the bundler
 * dead-code-eliminates the guarded branches (grep the built JS for the
 * `[bwa/e2e]` marker: 0 hits in production, present in the e2e build).
 * When the flag is off the wrappers call the injected function
 * synchronously — no await in front of the real permission request, so the
 * approve click's user gesture (design.md decision 8) is preserved.
 */

import { loadWorkflows } from './stores'

declare const E2E_AUTO_GRANT: boolean

/** The request the approve click would make (`planPermissionRequest`). */
export interface PermissionRequest {
  origins: string[]
  permissions: string[]
}

/**
 * Wraps the side panel's `browser.permissions.request` call (the approve
 * click, ApprovalScreen.tsx). Under the flag the request resolves `true`
 * immediately; otherwise `requestFn` runs as-is. The constant check is
 * INLINE on purpose: the bundler folds it only at the use site, which is
 * what dead-code-eliminates the whole branch from production builds.
 */
export function autoGrantOrRequest(
  request: PermissionRequest,
  requestFn: (request: PermissionRequest) => Promise<boolean>,
): Promise<boolean> {
  if (typeof E2E_AUTO_GRANT !== 'undefined' && E2E_AUTO_GRANT) {
    // Marker string doubles as the build-variant grep proof (see above).
    console.info(
      `[bwa/e2e] auto-grant: resolving permission request (${request.origins.length} origin(s), ${request.permissions.length} permission(s))`,
    )
    return Promise.resolve(true)
  }
  return requestFn(request)
}

/**
 * Wraps the host's `permissions.contains` dep (background.ts). Under the
 * flag the union of recorded approval records answers first; anything not
 * covered by a recorded approval falls through to the real API.
 */
export async function containsWithRecordedApprovals(
  request: { origins?: string[]; permissions?: string[] },
  realContains: (request: { origins?: string[]; permissions?: string[] }) => Promise<boolean>,
): Promise<boolean> {
  if (!(typeof E2E_AUTO_GRANT !== 'undefined' && E2E_AUTO_GRANT)) return realContains(request)
  const wantedOrigins = request.origins ?? []
  const wantedPermissions = request.permissions ?? []
  if (wantedOrigins.length === 0 && wantedPermissions.length === 0) return realContains(request)

  const grantedOrigins = new Set<string>()
  const grantedPermissions = new Set<string>()
  for (const record of Object.values(await loadWorkflows())) {
    for (const approval of Object.values(record.approvals)) {
      for (const origin of approval.requestedOrigins) grantedOrigins.add(origin)
      for (const name of approval.requestedOptionalPermissions) grantedPermissions.add(name)
    }
  }
  const missingOrigin = wantedOrigins.find((origin) => !grantedOrigins.has(origin))
  const missingPermission = wantedPermissions.find((name) => !grantedPermissions.has(name))
  if (missingOrigin !== undefined || missingPermission !== undefined) return realContains(request)
  console.info('[bwa/e2e] auto-grant: contains answered from recorded approvals')
  return true
}
