import type { FastifyRequest } from 'fastify'

/**
 * Request-log redaction (add-hosted-ai-drafting task 2.4, design decision
 * 5 — "no content at rest"): the drafting relay's request and response
 * bodies must never reach the logs, and one serializer for EVERY route is
 * the honest way to guarantee that — bodies are not filtered, they are
 * simply never serialized. The allowlist is exactly the fields Fastify's
 * own default `req` serializer carries (method, url, version, host,
 * remoteAddress, requestId, the log level marker) minus everything else:
 * headers (Authorization, cookies), query strings' payloads and any body
 * the caller (or a future plugin) attached are dropped on the floor.
 *
 * The URL is kept (route-level metrics, the pairing limiter's log lines);
 * the drafting contract carries NO content in the URL — the turns travel
 * in the POST body — so a URL can never carry drafting content.
 *
 * The marker-string test (tests/drafting-redaction.test.ts) posts a unique
 * marker inside a `/api/v1/drafting/turn` body through a captured log
 * stream and asserts the marker appears in no log line and no table row.
 */
export interface RedactedRequestLog {
  [key: string]: unknown
  method: string
  url: string
  version: string
  host?: string
  remoteAddress?: string
  remotePort?: number
  requestId?: string
}

/** The `req` serializer Fastify is configured with (buildApp in server.ts). */
export function redactedRequestSerializer(req: FastifyRequest): RedactedRequestLog {
  const log: RedactedRequestLog = {
    method: req.method,
    url: req.url,
    version: req.raw?.httpVersion ?? '',
  }
  if (req.headers?.host !== undefined) log.host = req.headers.host
  if (req.ip !== undefined) log.remoteAddress = req.ip
  if (req.socket?.remotePort !== undefined) log.remotePort = req.socket.remotePort
  if (req.id !== undefined) log.requestId = String(req.id)
  return log
}
