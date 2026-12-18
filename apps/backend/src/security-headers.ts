import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'

/**
 * The app's own security headers (change harden-for-public-launch, tasks
 * 3.1 + 3.2): EVERY response — SPA and API alike — carries a content
 * security policy that forbids inline and third-party script (except the
 * payment provider's script origin on the Billing page), denies framing,
 * sends no referrer, forbids content sniffing and requires HTTPS. Set in
 * Fastify (an `onSend` hook), not nginx — production security must not
 * depend on proxy config we might forget (design decision 4).
 *
 * Policy shape:
 * - `script-src 'self'` — no inline, no third-party script. Vite currently
 *   emits external module scripts only; WHEN a future build injects an
 *   inline script, its sha256 is computed from the dist's index.html at
 *   registration and allow-listed as a hash — never a blanket
 *   `unsafe-inline`. Unknown inline scripts are exactly what the CSP then
 *   blocks (and the bundle-check/back-stop tests fail on).
 * - The Billing page gets the payment provider's script origin through a
 *   ROUTE-SPECIFIC header — no other page can load third-party script.
 *   (Paddle is the payment provider; `PAYMENT_SCRIPT_ORIGIN` overrides for
 *   a different merchant of record.)
 * - `style-src 'self' 'unsafe-inline'` — style attributes (React inline
 *   styles) are not an execution vector the way script is; the app keeps
 *   working without per-page hashes.
 * - `connect-src 'self'` — the SPA talks only to its own origin's API.
 * - Report-only mode (task 3.2 rollout): `CSP_REPORT_ONLY=true` sends the
 *   policy under `Content-Security-Policy-Report-Only`, which browsers
 *   EVALUATE without enforcing; violations POST to /api/v1/csp-report and
 *   land in the production logs for the one-deploy review before the
 *   switch to enforced.
 */

/** The payment provider's script origin (Paddle's CDN). */
export const DEFAULT_PAYMENT_SCRIPT_ORIGIN = 'https://cdn.paddle.com'

export interface SecurityHeadersOptions {
  /** CSP_REPORT_ONLY: evaluate, log violations, do not enforce (task 3.2). */
  reportOnly?: boolean
  /** The built web app's dist root — read for inline-script hashes. */
  webDist?: string
  /** The payment provider's script origin; only the Billing page gets it. */
  paymentScriptOrigin?: string
  /** Line receiver (app.log in the server; console in tests). */
  log?: (line: string) => void
}

/** HSTS: one year, subdomains included. Production is HTTPS-only behind the proxy. */
const HSTS = 'max-age=31536000; includeSubDomains'

/**
 * The sha256 hashes ('sha256-…', CSP format) of every INLINE script in the
 * given index.html — the allow-list that keeps script-src strict even if a
 * build starts inlining. Script tags with a `src` are external files (the
 * self origin covers them); empty inline tags are skipped.
 */
export function inlineScriptHashes(indexHtml: string): string[] {
  const hashes: string[] = []
  const pattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi
  for (const match of indexHtml.matchAll(pattern)) {
    const content = match[1] ?? ''
    if (content.trim() === '') continue
    hashes.push(`'sha256-${createHash('sha256').update(content).digest('base64')}'`)
  }
  return hashes
}

/** The base policy: every page except the Billing page. */
export function baseCsp(scriptHashes: readonly string[]): string {
  return [
    "default-src 'self'",
    ["script-src 'self'", ...scriptHashes].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}

/** The Billing page's policy: the base plus the payment provider's script origin. */
export function billingCsp(scriptHashes: readonly string[], paymentScriptOrigin: string): string {
  const base = baseCsp(scriptHashes)
  return base.replace("script-src 'self'", `script-src 'self' ${paymentScriptOrigin}`)
}

/**
 * The file page's policy (task 6.2 of add-condition-paths-tabs-and-google-files, design decision 11): the base
 * plus Google's picker and sign-in scripts, frames and API origins, and nothing else. Only `/google-file` gets it.
 * Scripts: Google's loader and sign-in client. Frames: the picker and Google's sign-in. Connections: Google's own
 * APIs, which the page calls with a token that stays in the page. `connect-src 'self'` stays: the page makes no call
 * to our server, but the app shell may.
 */
export const GOOGLE_FILE_PATH = '/google-file'
export function googleFileCsp(scriptHashes: readonly string[]): string {
  return baseCsp(scriptHashes)
    .replace("script-src 'self'", "script-src 'self' https://apis.google.com/js/api.js https://apis.google.com/_/scs/ https://www.gstatic.com/_/mss/ https://accounts.google.com/gsi/client")
    .replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style")
    .replace("img-src 'self' data:", "img-src 'self' data: https://*.gstatic.com https://*.googleusercontent.com")
    .replace("connect-src 'self'", "connect-src 'self' https://apis.google.com https://accounts.google.com/gsi/ https://*.googleapis.com")
    .replace("object-src 'none'", "frame-src https://docs.google.com https://accounts.google.com/gsi/ https://content.googleapis.com; object-src 'none'")
}

/**
 * Registers the headers: an onSend hook (so errors, SPA fallbacks and
 * @fastify/static responses all pass through it) plus the violation-report
 * sink the report-only rollout reads from the logs.
 */
export function registerSecurityHeaders(app: FastifyInstance, options: SecurityHeadersOptions = {}): void {
  const reportOnly = options.reportOnly === true
  const paymentScriptOrigin = options.paymentScriptOrigin ?? DEFAULT_PAYMENT_SCRIPT_ORIGIN
  const log = options.log ?? ((line: string) => app.log.info(line))

  // Inline-script hashes from the dist's index.html (once, at registration;
  // a missing dist means no hashes — the strict self-only policy).
  let scriptHashes: string[] = []
  if (options.webDist !== undefined) {
    try {
      scriptHashes = inlineScriptHashes(readFileSync(`${options.webDist}/index.html`, 'utf8'))
    } catch {
      scriptHashes = []
    }
  }
  log(
    `security headers: CSP ${reportOnly ? 'REPORT-ONLY' : 'enforced'}${
      scriptHashes.length > 0 ? ` with ${scriptHashes.length} inline-script hash(es)` : ''
    }`,
  )

  const base = baseCsp(scriptHashes)
  const billing = billingCsp(scriptHashes, paymentScriptOrigin)
  const googleFile = googleFileCsp(scriptHashes)
  const headerName = reportOnly ? 'content-security-policy-report-only' : 'content-security-policy'

  // The violation sink for the report-only rollout (task 3.2): browsers
  // POST JSON (application/csp-report) or the newer reports+json shape.
  // Both parse as raw text and are LOGGED, nothing more — violations go to
  // the production logs, no storage, no PII beyond what the browser sends.
  for (const type of ['application/csp-report', 'application/reports+json']) {
    app.addContentTypeParser(type, { parseAs: 'string' }, (_request, body, done) => done(null, body as string))
  }
  app.post('/api/v1/csp-report', { bodyLimit: 8 * 1024 }, async (request, reply) => {
    // `csp-report` (legacy) or `body`/`reports` (Reporting API) — log
    // verbatim; the rollout reads blocked URIs + directives from here.
    app.log.warn({ cspViolation: request.body }, 'CSP violation report')
    return reply.code(204).send()
  })

  app.addHook('onSend', async (request, reply, payload) => {
    // Query strings never change the page: /billing?checkout=returned IS
    // the billing page.
    const path = request.url.split('?')[0] ?? request.url
    reply.header(headerName, path === '/billing' ? billing : path === GOOGLE_FILE_PATH ? googleFile : base)
    reply.header('x-content-type-options', 'nosniff')
    // Google checks the picker's API key against the page's site, so the file page must name it: the origin only,
    // never the path or the query, which holds the one-time code.
    reply.header('referrer-policy', path === GOOGLE_FILE_PATH ? 'strict-origin' : 'no-referrer')
    reply.header('strict-transport-security', HSTS)
    // The legacy complement of frame-ancestors 'none' — old browsers only.
    reply.header('x-frame-options', 'DENY')
    return payload
  })
}
