import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fastifyStatic from '@fastify/static'
import type { FastifyInstance } from 'fastify'

/**
 * Static SPA serving (task 9.12, design 15: the API host serves the web app).
 *
 * TWO MODES exist — see deploy/README.md for the decision matrix:
 * - PRODUCTION DEFAULT: Caddy serves apps/web/dist directly and proxies
 *   /api/* to this backend (simpler, faster, zero Node file I/O). This module
 *   is NOT used there (WEB_DIST unset / dir absent → nothing registers).
 * - SINGLE-PROCESS FALLBACK (this module): WEB_DIST (or the repo-root
 *   default) points at the built web app; @fastify/static serves it and the
 *   not-found handler falls back to index.html for non-API GETs. Used for
 *   local preview and as the runbook's documented alternative.
 *
 * Registration is CONDITIONAL on the directory existing: a dev checkout
 * without a built web app must still boot (API-only mode). The SPA fallback
 * never intercepts /api/* or /auth* — the pinned API contract keeps its JSON
 * 404s everywhere.
 */

/**
 * Default dist location: `<repo root>/apps/web/dist`. There is no single
 * relative URL that resolves from every layout (the module lives at
 * `<pkg>/src/static-spa.ts` under tsx but `<pkg>/dist/src/static-spa.js`
 * after tsc — different depths), so the default walks a candidate list and
 * takes the first EXISTING directory:
 *
 * 1. `<cwd>/../web/dist`    — cwd is the backend package for every supported
 *                             start path (pnpm scripts, vitest, and the
 *                             systemd unit's WorkingDirectory);
 * 2. module-relative, src layout (three `..` → repo root);
 * 3. module-relative, dist/src layout (four `..` → repo root).
 *
 * When none exists the first candidate is returned so the "disabled"
 * log line names a sensible path. WEB_DIST overrides all of this.
 */
export function defaultWebDistPath(): string {
  const candidates = [
    path.resolve(process.cwd(), '..', 'web', 'dist'),
    fileURLToPath(new URL('../../../apps/web/dist', import.meta.url)),
    fileURLToPath(new URL('../../../../apps/web/dist', import.meta.url)),
  ]
  return candidates.find((candidate) => isDirectory(candidate)) ?? candidates[0]!
}

export interface StaticSpaOptions {
  /** WEB_DIST env value; omit to use the repo-root default. */
  webDist?: string
  /** Line receiver (app.log in the server; console in tests). */
  log?: (line: string) => void
}

export interface StaticSpaHandle {
  /** Whether @fastify/static registered (the dist dir existed). */
  registered: boolean
  /** The resolved dist directory (registered or not). */
  root: string
  /**
   * SPA fallback for the not-found handler: true only when static registered
   * AND the request is a GET outside the API surface. The caller then serves
   * dist/index.html instead of the JSON 404.
   */
  shouldFallback(request: { method: string; url: string }): boolean
}

/** True when the path exists AND is a directory (not a stale file symlink). */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function registerStaticSpa(app: FastifyInstance, options: StaticSpaOptions = {}): StaticSpaHandle {
  const log = options.log ?? ((line: string) => app.log.info(line))
  const root = options.webDist ?? defaultWebDistPath()
  const registered = isDirectory(root)

  if (registered) {
    // @fastify/static decorates reply.sendFile and serves GET/HEAD under the
    // root. Files it cannot match fall through to Fastify's not-found
    // handler — which is exactly where the SPA fallback lives (server.ts).
    app.register(fastifyStatic, { root })
    log(`static SPA serving enabled from ${root}`)
  } else {
    log(`static SPA serving disabled: ${root} does not exist (build apps/web first, or set WEB_DIST)`)
  }

  return {
    registered,
    root,
    shouldFallback(request) {
      if (!registered) return false
      if (request.method !== 'GET') return false
      // Better Auth mounts at /api/auth/* and the contract lives under
      // /api/v1/* — both keep JSON errors. "/auth" is excluded too per the
      // deploy contract (future-proofing an auth path outside /api).
      return !request.url.startsWith('/api') && !request.url.startsWith('/auth')
    },
  }
}
