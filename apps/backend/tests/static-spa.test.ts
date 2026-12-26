import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi, afterEach } from 'vitest'
import { buildApp, type AppHandle } from '../src/server.js'
import { defaultWebDistPath } from '../src/static-spa.js'

/**
 * Static SPA serving (task 9.12, design 15): @fastify/static over apps/web/dist
 * (via WEB_DIST) + the not-found SPA fallback. No database is touched — the
 * pool in buildApp stays lazy — so this file runs even without Postgres.
 *
 * Production normally serves the dist straight from Caddy (deploy/README.md);
 * this Fastify mode is the tested single-process fallback/preview.
 */

function makeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: `postgres://bwa:bwa@localhost:54321/bwa_static_${randomUUID().slice(0, 8)}`,
    AUTH_SECRET: `static-test-secret-${randomUUID().replaceAll('-', 'x').repeat(2)}`,
    BASE_URL: 'http://localhost:3000',
    LOG_LEVEL: 'warn',
    ...overrides,
  }
}

describe('static SPA serving: the default dist path (task 9.12)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('resolves to apps/web/dist under the monorepo root (no WEB_DIST set)', () => {
    // Pure path resolution — works from src/ (tsx) and dist/ (build) alike.
    // From the backend package, as the server starts: a checkout with no built web app has no directory to find.
    vi.spyOn(process, 'cwd').mockReturnValue(fileURLToPath(new URL('..', import.meta.url)))
    expect(defaultWebDistPath()).toContain(`${join('apps', 'web', 'dist')}`)
  })
})

describe('static SPA serving (task 9.12)', () => {
  let dist: string
  let handle: AppHandle

  beforeAll(async () => {
    // A fake web dist: index.html + an asset — enough for root, fallback and
    // asset serving without depending on a real apps/web build.
    dist = mkdtempSync(join(tmpdir(), 'bwa-web-dist-'))
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>bwa spa</title>SPA-INDEX-MARKER')
    mkdirSync(join(dist, 'assets'))
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log("asset")')
    handle = await buildApp({ envSource: makeEnv({ WEB_DIST: dist }) })
  })

  afterAll(async () => {
    await handle.close()
    rmSync(dist, { recursive: true, force: true })
  })

  it('registers static serving and serves the index at /', async () => {
    expect(handle.staticSpa.registered).toBe(true)
    expect(handle.staticSpa.root).toBe(dist)
    const res = await handle.app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')
    expect(res.body).toContain('SPA-INDEX-MARKER')
  })

  it('serves a bundled asset file directly', async () => {
    const res = await handle.app.inject({ method: 'GET', url: '/assets/app.js' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('console.log')
  })

  it('falls back to the index for a real SPA route (no HTTP-layer 404)', async () => {
    for (const path of ['/workflows/wf-1/runs', '/devices', '/runs/abc', '/bring-forward']) {
      const res = await handle.app.inject({ method: 'GET', url: path })
      expect(res.statusCode, path).toBe(200)
      expect(res.headers['content-type'], path).toContain('text/html')
      expect(res.body, path).toContain('SPA-INDEX-MARKER')
    }
  })

  it('leaves the API surface untouched: JSON 200s and JSON 404s', async () => {
    const health = await handle.app.inject({ method: 'GET', url: '/api/v1/health' })
    expect(health.statusCode).toBe(200)
    expect(health.json()).toEqual({ ok: true })

    const unknownApi = await handle.app.inject({ method: 'GET', url: '/api/v1/nope' })
    expect(unknownApi.statusCode).toBe(404)
    expect(unknownApi.json()).toEqual({ error: 'not-found' })
    expect(unknownApi.headers['content-type']).toContain('application/json')

    const unknownAuth = await handle.app.inject({ method: 'GET', url: '/auth/nope' })
    expect(unknownAuth.statusCode).toBe(404)
    expect(unknownAuth.json()).toEqual({ error: 'not-found' })
  })

  it('never falls back for non-GET requests', async () => {
    const res = await handle.app.inject({ method: 'POST', url: '/definitely-not-a-route' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'not-found' })
  })
})

describe('static SPA serving: missing dist directory (dev API-only mode)', () => {
  let handle: AppHandle

  beforeAll(async () => {
    handle = await buildApp({
      envSource: makeEnv({ WEB_DIST: join(tmpdir(), `bwa-missing-dist-${randomUUID().slice(0, 8)}`) }),
    })
  })

  afterAll(async () => {
    await handle.close()
  })

  it('boots without static serving and keeps JSON 404s everywhere', async () => {
    expect(handle.staticSpa.registered).toBe(false)
    const root = await handle.app.inject({ method: 'GET', url: '/' })
    expect(root.statusCode).toBe(404)
    expect(root.json()).toEqual({ error: 'not-found' })
    const health = await handle.app.inject({ method: 'GET', url: '/api/v1/health' })
    expect(health.statusCode).toBe(200)
  })
})
