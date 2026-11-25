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

  test('externally_connectable lists the web-app dev origins', () => {
    const matches = manifest.externally_connectable?.matches
    expect(matches).toBeDefined()
    for (const origin of DEV_ORIGINS) {
      expect(permissionList(matches, 'externally_connectable.matches')).toContain(origin)
    }
  })

  test('side panel is registered', () => {
    expect(manifest.side_panel?.default_path).toBe('sidepanel.html')
  })

  test('name', () => {
    expect(manifest.name).toBe('Browser Workflow Automation')
  })
})
