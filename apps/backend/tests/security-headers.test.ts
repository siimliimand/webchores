import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp, type AppHandle } from '../src/server.js'
import { baseCsp, billingCsp, googleFileCsp, inlineScriptHashes } from '../src/security-headers.js'

/**
 * The app's own security headers (harden-for-public-launch task 3.1): every
 * response — SPA pages, SPA fallbacks and API JSON — carries the CSP,
 * frame-ancestors 'none', no-referrer, nosniff and HSTS; the Billing page
 * alone carries the payment provider's script origin; report-only mode
 * ships the policy under the Report-Only header instead.
 *
 * No database is touched — the pool in buildApp stays lazy — so this file
 * runs even without Postgres (like static-spa.test.ts, whose fake-dist
 * fixtures this reuses in spirit with a dedicated copy here).
 */

function makeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: `postgres://bwa:bwa@localhost:54321/bwa_hdr_${randomUUID().slice(0, 8)}`,
    AUTH_SECRET: `hdr-test-secret-${randomUUID().replaceAll('-', 'x').repeat(2)}`,
    BASE_URL: 'http://localhost:3000',
    LOG_LEVEL: 'warn',
    ...overrides,
  }
}

/** A fake web dist; `inlineScript` adds an inline <script> when asked. */
function makeDist(inlineScript = false): string {
  const dist = mkdtempSync(join(tmpdir(), 'bwa-hdr-dist-'))
  mkdirSync(join(dist, 'assets'))
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log("asset")')
  const inline = inlineScript ? '<script>window.__inline=1</script>' : ''
  writeFileSync(join(dist, 'index.html'), `<!doctype html><html><head>${inline}</head><body>SPA-INDEX-MARKER</body></html>`)
  return dist
}

describe('pure CSP builders', () => {
  it('base policy: self only, no third-party origin, execution blocked', () => {
    const csp = baseCsp([])
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).not.toContain('unsafe-inline\' in script-src') // styles only, see below
    const scriptDirective = csp.split(';').find((directive) => directive.includes('script-src'))!
    expect(scriptDirective).not.toContain('unsafe-inline')
    expect(scriptDirective).not.toContain('https://')
  })

  it('the billing policy adds exactly the payment origin to script-src', () => {
    const csp = billingCsp([], 'https://cdn.paddle.example')
    const expected = baseCsp([]).replace("script-src 'self'", "script-src 'self' https://cdn.paddle.example")
    expect(csp).toBe(expected)
    // Sanity: the origin appears ONLY in the script directive.
    expect(csp.split(';').filter((directive) => directive.includes('https://cdn.paddle.example'))).toHaveLength(1)
  })

  it('inline script hashes are computed over the EXACT content', () => {
    const content = 'window.__inline=1'
    const expected = `'sha256-${createHash('sha256').update(content).digest('base64')}'`
    expect(inlineScriptHashes(`<html><body><script>${content}</script></body></html>`)).toEqual([expected])
    // External script tags and empty inline tags contribute nothing.
    expect(inlineScriptHashes('<script src="/assets/app.js"></script><script> </script>')).toEqual([])
    // Two inline scripts → two hashes.
    expect(inlineScriptHashes('<script>a</script><script>b</script>')).toHaveLength(2)
  })
})

describe('security headers on the served SPA and the API (task 3.1)', () => {
  let dist: string
  let handle: AppHandle

  beforeAll(async () => {
    dist = makeDist()
    handle = await buildApp({ envSource: makeEnv({ WEB_DIST: dist }) })
  })

  afterAll(async () => {
    await handle.close()
    rmSync(dist, { recursive: true, force: true })
  })

  it('the SPA index and fallback routes carry the strict policy without any third-party origin', async () => {
    for (const path of ['/', '/workflows/wf-1/runs', '/devices']) {
      const res = await handle.app.inject({ method: 'GET', url: path })
      expect(res.statusCode, path).toBe(200)
      const csp = res.headers['content-security-policy']
      expect(csp, path).toBeTruthy()
      const scriptDirective = (csp as string).split(';').find((directive) => directive.includes('script-src'))!.trim()
      expect(scriptDirective, path).toBe("script-src 'self'")
      // And the companions, on every page.
      expect(res.headers['x-content-type-options'], path).toBe('nosniff')
      expect(res.headers['referrer-policy'], path).toBe('no-referrer')
      expect(res.headers['strict-transport-security'], path).toContain('max-age=31536000')
      expect(res.headers['x-frame-options'], path).toBe('DENY')
    }
  })

  it('ONLY the billing page carries the payment provider script origin', async () => {
    const billing = await handle.app.inject({ method: 'GET', url: '/billing' })
    expect(billing.statusCode).toBe(200)
    expect(billing.headers['content-security-policy']).toContain('https://cdn.paddle.com')

    // The checkout-return variant is the same page.
    const returned = await handle.app.inject({ method: 'GET', url: '/billing?checkout=returned' })
    expect(returned.headers['content-security-policy']).toContain('https://cdn.paddle.com')

    // The dashboard does not — no other page can load third-party script.
    const dashboard = await handle.app.inject({ method: 'GET', url: '/' })
    expect(dashboard.headers['content-security-policy']).not.toContain('https://cdn.paddle.com')
  })

  it('ONLY the file page carries Google origins, and it keeps no inline script or eval (task 6.2)', async () => {
    const page = await handle.app.inject({ method: 'GET', url: '/google-file?ext=abc&nonce=n&kind=sheet' })
    expect(page.statusCode).toBe(200)
    const csp = page.headers['content-security-policy'] as string
    expect(csp).toContain('https://apis.google.com')
    expect(csp).toContain('https://accounts.google.com/gsi/client')
    expect(csp).toContain('frame-src https://docs.google.com')
    const script = csp.split(';').find((directive) => directive.includes('script-src'))!
    expect(script).not.toContain('unsafe-inline')
    expect(script).not.toContain('unsafe-eval')
    expect(csp).toContain("frame-ancestors 'none'")
    // Google's website-restricted key needs the page's origin; nothing more than the origin is named.
    expect(page.headers['referrer-policy']).toBe('strict-origin')
    expect((await handle.app.inject({ method: 'GET', url: '/google-file-other' })).headers['referrer-policy']).toBe('no-referrer')
    // Every other page keeps the strict policy: no Google origin anywhere.
    for (const path of ['/', '/billing', '/devices', '/google-file-other', '/legal/privacy', '/api/v1/health', '/bring-forward']) {
      const other = (await handle.app.inject({ method: 'GET', url: path })).headers['content-security-policy'] as string
      expect(other, path).not.toMatch(/google|gstatic/)
    }
    expect(baseCsp([])).not.toMatch(/google|gstatic/)
    // The file page's policy is the base with Google's origins added: every directive of the base is still there.
    for (const directive of baseCsp([]).split('; ').filter((entry) => !/^(script|style|img|connect|object)-src/.test(entry))) expect(googleFileCsp([])).toContain(directive)
  })

  it('API responses carry the headers too (spec: every web app and API response)', async () => {
    const health = await handle.app.inject({ method: 'GET', url: '/api/v1/health' })
    expect(health.statusCode).toBe(200)
    expect(health.headers['content-security-policy']).toContain("script-src 'self'")
    expect(health.headers['x-content-type-options']).toBe('nosniff')
    expect(health.headers['referrer-policy']).toBe('no-referrer')
    expect(health.headers['strict-transport-security']).toBeTruthy()

    // JSON errors and auth endpoints are responses as well.
    const notFound = await handle.app.inject({ method: 'GET', url: '/api/v1/nope' })
    expect(notFound.statusCode).toBe(404)
    expect(notFound.headers['content-security-policy']).toBeTruthy()
    expect(notFound.headers['referrer-policy']).toBe('no-referrer')
  })

  it('an inline script in a future build is allow-listed as a hash, not by loosening script-src', async () => {
    const hashedDist = makeDist(true)
    const hashed = await buildApp({ envSource: makeEnv({ WEB_DIST: hashedDist }) })
    try {
      const res = await hashed.app.inject({ method: 'GET', url: '/' })
      const csp = res.headers['content-security-policy'] as string
      const expected = `'sha256-${createHash('sha256').update('window.__inline=1').digest('base64')}'`
      expect(csp).toContain(expected)
      // Still no blanket unsafe-inline.
      const scriptDirective = csp.split(';').find((directive) => directive.includes('script-src'))!
      expect(scriptDirective).not.toContain('unsafe-inline')
    } finally {
      await hashed.close()
      rmSync(hashedDist, { recursive: true, force: true })
    }
  })
})

describe('CSP report-only rollout (task 3.2)', () => {
  let dist: string
  let handle: AppHandle

  beforeAll(async () => {
    dist = makeDist()
    handle = await buildApp({ envSource: makeEnv({ WEB_DIST: dist, CSP_REPORT_ONLY: 'true' }) })
  })

  afterAll(async () => {
    await handle.close()
    rmSync(dist, { recursive: true, force: true })
  })

  it('the policy ships under Content-Security-Policy-Report-Only, and the enforced header is absent', async () => {
    const res = await handle.app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-security-policy-report-only']).toContain("script-src 'self'")
    expect(res.headers['content-security-policy']).toBeUndefined()
  })

  it('the violation sink accepts a browser report and answers 204', async () => {
    const report = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/csp-report',
      headers: { 'content-type': 'application/csp-report' },
      payload: JSON.stringify({
        'csp-report': { 'document-uri': 'https://x/', 'violated-directive': 'script-src', 'blocked-uri': 'https://evil.example/x.js' },
      }),
    })
    expect(report.statusCode).toBe(204)
  })
})

describe('the report sink keeps the enforced build bootable without a dist', () => {
  let handle: AppHandle
  beforeAll(async () => {
    handle = await buildApp({ envSource: makeEnv({ WEB_DIST: join(tmpdir(), `bwa-hdr-missing-${randomUUID().slice(0, 8)}`) }) })
  })
  afterAll(async () => {
    await handle.close()
  })

  it('boots API-only with the strict policy and no hashes', async () => {
    const health = await handle.app.inject({ method: 'GET', url: '/api/v1/health' })
    expect(health.statusCode).toBe(200)
    expect(health.headers['content-security-policy']).toContain("script-src 'self'")
  })
})
