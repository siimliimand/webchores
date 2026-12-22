/**
 * The Google client id a build uses (read by `wxt.config.ts` and by the
 * manifest guard, so both agree).
 *
 * Order: the `BWA_GOOGLE_CLIENT_ID` environment variable, then the same key in
 * the repo-root `.env`. A dev or release build without one fails: a build
 * that silently had no Google saved rows to CSV while the user asked for a
 * Google Sheet (2026-12-22). Builds that must have no Google say so:
 * the store-thin build (`STORE_THIN=1`), and `BWA_NO_GOOGLE=1` (CI's
 * default build). The e2e build passes its own fake id.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** The repo root: the nearest folder up from `start` that holds pnpm-workspace.yaml. */
function repoRoot(start: string): string | null {
  let dir = start
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

/** One key of a dotenv file, without printing or keeping the rest. */
export function dotenvValue(text: string, key: string): string {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match === null || match[1] !== key) continue
    return (match[2] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim()
  }
  return ''
}

export interface GoogleClientIdInput {
  env: Record<string, string | undefined>
  cwd: string
  /** Reads a file; defaults to the disk. */
  read?: (path: string) => string | null
}

/** '' when the build has no Google on purpose; throws when a Google build has no client id. */
export function googleClientId({ env, cwd, read }: GoogleClientIdInput): string {
  if (env.STORE_THIN === '1' || env.BWA_NO_GOOGLE === '1') return ''
  const fromEnv = (env.BWA_GOOGLE_CLIENT_ID ?? '').trim()
  if (fromEnv !== '') return fromEnv
  const root = repoRoot(cwd)
  const readFile = read ?? ((path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null))
  const text = root === null ? null : readFile(join(root, '.env'))
  const fromFile = text === null ? '' : dotenvValue(text, 'BWA_GOOGLE_CLIENT_ID')
  if (fromFile !== '') return fromFile
  if (env.E2E_AUTO_GRANT === '1') return ''
  throw new Error(
    'BWA_GOOGLE_CLIENT_ID is not set (neither in the environment nor in the repo-root .env). ' +
      'Without it the extension cannot save to Google files. Set it, or build with BWA_NO_GOOGLE=1 for a build without Google.',
  )
}
