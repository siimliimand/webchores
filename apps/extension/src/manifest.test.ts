/**
 * Manifest guard (task 4.1): pins the permission policy of the BUILT
 * manifest in `.output/chrome-mv3/manifest.json`.
 *
 * Runs AFTER `wxt build` via `pnpm --filter @bwa/extension test:manifest`
 * (CI runs it explicitly right after the build step). It FAILS if anyone
 * adds a forbidden permission (`tabs`, `debugger`, `background`, …) or drops
 * one of the required ones — the install-warning budget is a product
 * decision (Final Plan "Permissions" table, design.md decision 8), not a
 * bundler side effect.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

/** Exactly the required set from wxt.config.ts (no install warnings). */
const REQUIRED_PERMISSIONS = ['storage', 'alarms', 'sidePanel', 'scripting', 'power', 'offscreen']

/** Ship-without list: decision-log 001 (`background`, `debugger`) + Final Plan ("Avoided"). */
const FORBIDDEN_PERMISSIONS = ['debugger', 'notifications', 'tabs', 'tabGroups', 'webNavigation', 'background']

const DEV_ORIGINS = ['http://localhost:5173/*', 'http://127.0.0.1:5173/*']

/**
 * The production web origin (task 9.12). Mirrors src/lib/config.ts: the
 * default is the same placeholder origin as DEFAULT_BACKEND_URL (design 15:
 * one origin serves API + web); an override at BUILD time
 * (`PROD_WEB_ORIGIN=… pnpm --filter @bwa/extension build`) is honoured here
 * because the test reads the same process env the build used in CI pipelines
 * that set both. Nothing else may appear in externally_connectable.matches.
 */
const PROD_ORIGIN = (process.env.PROD_WEB_ORIGIN ?? 'https://backend.example.invalid').replace(/\/+$/, '')

/** Minimal typed shape of the manifest keys under test (no `any`). */
interface ManifestJson {
  readonly name?: unknown
  readonly permissions?: unknown
  readonly optional_permissions?: unknown
  readonly host_permissions?: unknown
  readonly optional_host_permissions?: unknown
  readonly externally_connectable?: { readonly matches?: unknown }
  readonly side_panel?: { readonly default_path?: unknown }
}

function readManifest(): ManifestJson {
  const path = new URL('../.output/chrome-mv3/manifest.json', import.meta.url)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new Error(
      'manifest.json not found — run `pnpm --filter @bwa/extension build` first (test:manifest runs after a build).',
    )
  }
  return JSON.parse(text) as ManifestJson
}

function permissionList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw new Error(`manifest.${label} is missing or not a string[]`)
  }
  return value as string[]
}

/** Tolerant variant for keys that may legitimately be absent (e.g. host_permissions). */
function optionalPermissionList(value: unknown): string[] {
  return Array.isArray(value) ? permissionList(value, '(array)') : []
}

describe('built chrome-mv3 manifest', () => {
  const manifest = readManifest()

  test('required permissions are EXACTLY the required set', () => {
    expect(permissionList(manifest.permissions, 'permissions').sort()).toEqual([...REQUIRED_PERMISSIONS].sort())
  })

  test('downloads is the only optional permission', () => {
    expect(permissionList(manifest.optional_permissions, 'optional_permissions')).toEqual(['downloads'])
  })

  test('no forbidden permission anywhere in the manifest', () => {
    const all = [
      ...permissionList(manifest.permissions, 'permissions'),
      ...permissionList(manifest.optional_permissions, 'optional_permissions'),
      ...optionalPermissionList(manifest.host_permissions),
      ...optionalPermissionList(manifest.optional_host_permissions),
    ]
    expect(all.filter((permission) => FORBIDDEN_PERMISSIONS.includes(permission))).toEqual([])
  })

  test('externally_connectable lists exactly the origins of this build variant', () => {
    const matches = permissionList(manifest.externally_connectable?.matches, 'externally_connectable.matches')
    // Dev origins (the vite dev server) are present on BOTH variants.
    for (const origin of DEV_ORIGINS) {
      expect(matches).toContain(origin)
    }
    // Variant marker: only the E2E_AUTO_GRANT build carries `downloads` as a
    // REQUIRED permission (see wxt.config.ts). It decides which
    // externally_connectable set this manifest must carry — the origin list
    // is a manifest key, not a permission; this test pins it too.
    const isE2EBuild = permissionList(manifest.permissions, 'permissions').includes('downloads')
    const expected = isE2EBuild
      ? [...DEV_ORIGINS]
      : [...DEV_ORIGINS, `${PROD_ORIGIN}/*`]
    expect([...matches].sort()).toEqual([...expected].sort())
  })

  test('side panel is registered', () => {
    expect(manifest.side_panel?.default_path).toBe('sidepanel.html')
  })

  test('name', () => {
    expect(manifest.name).toBe('Browser Workflow Automation')
  })
})
