import { createServer, type Server } from 'node:http'
import { createServer as createHttpsServer, type IncomingMessage, type ServerResponse } from 'node:https'

import { chromium, type Worker } from 'playwright'

import { E2E_PORTAL_HOSTNAME, getBackground, type ExtensionSession } from './harness.js'

/**
 * The scripted FAKE ANTHROPIC provider for the route-B drafting e2e
 * (add-own-ai-drafting task 5.3): a local HTTPS server that the REAL
 * `drafting/anthropic.ts` provider talks to, answering the conversation from
 * a per-test SCRIPT instead of a model.
 *
 * HOW THE REAL PROVIDER IS REACHED WITHOUT THE REAL NETWORK:
 *
 * 1. `launchWithFakeAnthropic` (below) launches the extension's browser with
 *    `--host-resolver-rules=MAP api.anthropic.com 127.0.0.1:<port>` — the
 *    same inside-this-browser-only mapping the harness uses for
 *    `portal.e2e.test`, plus the port (the provider's URL is the hardcoded
 *    `https://api.anthropic.com/v1/messages`, so the mapping must carry the
 *    ephemeral port too — Chromium's MAP replacement supports host:port).
 * 2. The provider URL is HTTPS, so this server speaks TLS with a committed
 *    throwaway self-signed certificate for `api.anthropic.com` (bottom of
 *    this file) and the launch adds `--ignore-certificate-errors` — the test
 *    browser only; the fixture portal itself stays plain HTTP.
 * 3. The e2e extension build grants `https://api.anthropic.com/*` at install
 *    time (wxt.config.ts's E2E_AUTO_GRANT manifest block, the same seam as
 *    the `downloads` grant): headless cannot answer the key form's
 *    `permissions.request` prompt, and the grant is what makes the whole
 *    real key flow (the panel's request → the background's contains check →
 *    the provider fetch itself, CORS-exempt like every host-permitted
 *    extension fetch) take its granted path in the test browser.
 *
 * The script is set per test (`setScript`) with the SAME text a model would
 * reply — fenced-JSON drafting answers — and every request is captured so the
 * spec can assert the provider conversation on the wire: the exact request
 * shape (headers, model), the self-test feedback turn naming the failing step
 * and check, and the masked-recording guarantee (placeholders travel, raw
 * recorded values never do).
 */

/** The API key the test configures in the panel; the fake server enforces it. */
export const FAKE_API_KEY = 'e2e-key'

/** A model id from `TESTED_ANTHROPIC_MODELS` (packages/drafting) — the key notice then shows "tested", not the untested warning. */
export const FAKE_TESTED_MODEL = 'claude-sonnet-5-5'

/** One captured provider request (headers + body). */
export interface FakeAnthropicRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  /** The raw request body as UTF-8 text. */
  body: string
  /** The parsed JSON body, when it parses. */
  json: { model?: string; messages?: Array<{ role?: string; content?: string }> } | undefined
}

export interface FakeAnthropic {
  /** The ephemeral port the launch wrapper maps api.anthropic.com to. */
  port: number
  /** Sets the reply sequence: request N is answered with answer N. Exhausting it 500s — a loud test failure. */
  setScript(answers: string[]): void
  /** Every request so far, in arrival order (the spec's wire assertions read this). */
  requests: FakeAnthropicRequest[]
  close(): Promise<void>
}

/** Listens on 127.0.0.1, ephemeral port. */
function listenOn(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
}

/** Mirrors the harness's portal teardown (drop Chromium's keep-alive sockets). */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)))
    server.closeAllConnections()
  })
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
    request.on('end', () => resolve(body))
    request.on('error', reject)
  })
}

function respond(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

/**
 * Boots the fake provider. Every POST /v1/messages is answered with the next
 * scripted completion (`content[0].text` — exactly the shape `replyText` in
 * drafting/anthropic.ts reads). OPTIONS is answered with permissive CORS
 * headers (defensive only — the granted host permission means the extension
 * never preflights). Requests that violate the provider contract (wrong key,
 * missing version / direct-browser-access opt-in) are answered the way
 * Anthropic would AND still captured, so a broken request shape surfaces as
 * an honest provider_error in the panel instead of a silent pass.
 */
export function startFakeAnthropic(options: { apiKey?: string } = {}): FakeAnthropic {
  const apiKey = options.apiKey ?? FAKE_API_KEY
  const requests: FakeAnthropicRequest[] = []
  let script: string[] = []

  const server = createHttpsServer({ key: FAKE_TLS_KEY, cert: FAKE_TLS_CERT }, (request, response) => {
    // CORS defensively (the e2e build grants the origin, so this never fires).
    response.setHeader('access-control-allow-origin', '*')
    response.setHeader('access-control-allow-methods', 'POST, OPTIONS')
    response.setHeader(
      'access-control-allow-headers',
      (request.headers['access-control-request-headers'] as string | undefined) ?? '*',
    )
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }

    void (async () => {
      const body = await readBody(request)
      let json: FakeAnthropicRequest['json']
      try {
        json = JSON.parse(body) as FakeAnthropicRequest['json']
      } catch {
        json = undefined
      }
      requests.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, body, json })

      if (request.url !== '/v1/messages') {
        respond(response, 404, { error: { type: 'not_found_error', message: `unknown path ${request.url}` } })
        return
      }
      if (request.headers['x-api-key'] !== apiKey) {
        respond(response, 401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } })
        return
      }
      if (request.headers['anthropic-version'] !== '2023-06-01') {
        respond(response, 400, { error: { type: 'invalid_request_error', message: 'missing anthropic-version' } })
        return
      }
      if (request.headers['anthropic-dangerous-direct-browser-access'] !== 'true') {
        respond(response, 400, {
          error: { type: 'invalid_request_error', message: 'missing anthropic-dangerous-direct-browser-access' },
        })
        return
      }
      const answer = script.shift()
      if (answer === undefined) {
        respond(response, 500, { error: { type: 'api_error', message: 'the fake provider script is exhausted' } })
        return
      }
      respond(response, 200, {
        id: `msg_e2e_${requests.length}`,
        type: 'message',
        role: 'assistant',
        model: json?.model ?? 'unknown',
        content: [{ type: 'text', text: answer }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      })
    })().catch((error: unknown) => {
      respond(response, 500, { error: { type: 'api_error', message: String(error) } })
    })
  })

  const listening = listenOn(server)
  const port = (): number => {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('the fake Anthropic server is not listening')
    return address.port
  }

  return {
    get port(): number {
      return port()
    },
    setScript(answers: string[]): void {
      script = [...answers]
    },
    requests,
    close: async () => {
      await listening
      await closeServer(server)
    },
  }
}

/**
 * Launch the REAL e2e extension build with the fake provider reachable at its
 * real origin: the harness's portal mapping PLUS `api.anthropic.com →
 * 127.0.0.1:<fake port>`, and `--ignore-certificate-errors` for the fake's
 * throwaway certificate. Mirrors `launchWithExtension` (persistent context,
 * chromium channel, headless — see e2e/README.md's headless verdict) with
 * exactly two extra flags; the harness file itself stays untouched (the
 * readiness work owns it right now).
 */
export async function launchWithFakeAnthropic(
  extensionPath: string,
  fakeAnthropicPort: number,
): Promise<ExtensionSession> {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      `--host-resolver-rules=MAP ${E2E_PORTAL_HOSTNAME} 127.0.0.1,MAP api.anthropic.com 127.0.0.1:${fakeAnthropicPort}`,
      '--ignore-certificate-errors',
    ],
  })
  // E2E_SW_LOGS=1: the harness's extension-console forwarding, copied — the
  // drafting loop lives in the service worker, and headless has no devtools.
  if (process.env.E2E_SW_LOGS === '1') {
    const attach = (worker: Worker): void => {
      if (!worker.url().startsWith('chrome-extension://')) return
      worker.on('console', (msg) => process.stdout.write(`[sw] ${msg.type()}: ${msg.text()}\n`))
    }
    context.serviceWorkers().forEach(attach)
    context.on('serviceworker', attach)
  }
  try {
    const background = await getBackground(context)
    const extensionId = new URL(background.url()).host
    return { context, background, extensionId }
  } catch (error) {
    await context.close()
    throw error
  }
}

/* ------------------------------------------------------------------ */
/* The throwaway self-signed certificate for api.anthropic.com.         */
/* Generated once with:                                                 */
/*   openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \             */
/*     -subj "/CN=api.anthropic.com" \                                  */
/*     -addext "subjectAltName=DNS:api.anthropic.com"                   */
/* Chromium accepts it only under --ignore-certificate-errors; this is  */
/* committed test material, not a secret.                               */
/* ------------------------------------------------------------------ */

const FAKE_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCzKttKq5C+8mCL
Pr2IELnvQeePEHANZL/UJJR96r0UErgPidUsijB7xUigJiALAw/nrf9KRDl3Kg4A
pOZduDR/bjsji1+ZhygBT6mHAiCcN5WqAyBDojCryKvloTObyea2vL/L1Qp8ajnl
GjHo9+oeyW5iHA2eIJPIYtigQvoM2uGq3CbpYGnC7wcXyF2blB9S3Fj0sVBOH80J
6lp0pWq1Qzks4HIjnfGLq8OM3DgMLe6ZHSX4Jym+Swn0uM2AbESGAp9DtzP84k8T
r5xMminBm+YEx7EqLfy9kNaW+QQcEmD3/akNc0inQsn/Gz3ZoRHzeRTGGit4yqUX
ULg+/Z3jAgMBAAECggEADKQpdMtGGzLevPRgSwljFQ6BWAbA4TEKl9083OWDEbeA
ZRhEgi/9272/sgz+lchRhvcv2/2UUGQXONRprJMioRsV8RwUUrDGkdEdFPmBc4Q4
exZdYGhBJt2xwzHsgkFsldgbcDZH1x9nllKS0u0rB6EOuL1h+JYz1x+iSSxwmBd7
N/sr3rZ7k8br8+2vu9rL4A/Xw2knD16+0ZG889gEoy2MvXW7l48KCsRRgNlDlHcm
OTU8NvHR8175unonQD2ZO7/AR6JgEh/SQ6H7P0tsehLywd3o+2DZpVZZBHpFvQ2T
LNDYWIyr2KWzRdt6P4RZf2R9NQJjc2YejG8S5TPUAQKBgQDdGUgi2xj0YNjTNN+f
6GORhTLyaf4SANlGJOehHpQ3Xq/G4lCWxRlrvgnhRLP+86YATrSa4UTEc8wlPs3k
KMnikqh3RNAUkEzKnhNnXvEJIzBJfFoc1uMbTZmLGxpvIYpnjTwUPc7KDk9GSssL
l4UGSri4+ysS4806NgACD7rSoQKBgQDPcxtVANyXXKItFcCtOiLWuYZrrTI4g9/f
dV4LaGTiG/2/oh7bhOelJk3wKzcJYzsovAs7k+SPhcs74f5Nv+RLSaoZafBwq3uV
/ATLcinN7w+pjbS6yXJ2zBdGdJnPCWgSh8Pz9XRq0Kv9ToORUT76nx5xaYRUfzNY
Iv9BBUFmAwKBgQCpuLKLLyzky0MmPjw7gCSOnHUTaRHDuCsRkVrNb6/PITxFq4y5
b+unrWXgKuERIO+Y5NH24l3rgAiBvshGEJmI95OimowwfOS11MqIW3Uj0oNKpc52
vO3xE4x+H/wWuuSHwP8RerC2om1wRBHBgDp5LfrG5OeXxI7R1IoFCxYagQKBgQC0
3ET7AgpQCFn39pwKKsJO9GamH9TGAus+lcPNLFGv8/lxhnViq2eNy2xttC+ChroA
FJmycoj1PA9pAOnGfUMbBHlBOOSARnEz3QmNGdYqjX7ZMwtbQeAChILSUTv7jdbn
OOh1HA1IRu97o2T/X5cJx4oyFG1jgZaRA8oItP1EYwKBgD25zhsT2DIzS/5nGllj
0Xh8/SPPSKPjosyHsyZtvkXrPT1bmY/k/h1mlhZd+Z+vVFpzVrwfD/hXgEcegrD7
aLxq2bChS/OVVGSJz9a9YofeHUYcq4DI28lAOkC+rNaML3OrgZBpJJ0JIQGSqo9F
mD0f2GSq6kUP6iowTwF+OBiJ
-----END PRIVATE KEY-----`

const FAKE_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDNzCCAh+gAwIBAgIUFtZngQzQmYL5Mx4ZyTJfjh7wIr8wDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRYXBpLmFudGhyb3BpYy5jb20wHhcNMjYxMjEwMTEzMDMz
WhcNMzYxMjA3MTEzMDMzWjAcMRowGAYDVQQDDBFhcGkuYW50aHJvcGljLmNvbTCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALMq20qrkL7yYIs+vYgQue9B
548QcA1kv9QklH3qvRQSuA+J1SyKMHvFSKAmIAsDD+et/0pEOXcqDgCk5l24NH9u
OyOLX5mHKAFPqYcCIJw3laoDIEOiMKvIq+WhM5vJ5ra8v8vVCnxqOeUaMej36h7J
bmIcDZ4gk8hi2KBC+gza4arcJulgacLvBxfIXZuUH1LcWPSxUE4fzQnqWnSlarVD
OSzgciOd8Yurw4zcOAwt7pkdJfgnKb5LCfS4zYBsRIYCn0O3M/ziTxOvnEyaKcGb
5gTHsSot/L2Q1pb5BBwSYPf9qQ1zSKdCyf8bPdmhEfN5FMYaK3jKpRdQuD79neMC
AwEAAaNxMG8wHQYDVR0OBBYEFEjSXPFJM4H8PwkRztz3jZ+7hhvoMB8GA1UdIwQY
MBaAFEjSXPFJM4H8PwkRztz3jZ+7hhvoMA8GA1UdEwEB/wQFMAMBAf8wHAYDVR0R
BBUwE4IRYXBpLmFudGhyb3BpYy5jb20wDQYJKoZIhvcNAQELBQADggEBAGbjaI6T
SlBmniH6ROZR2NasV+zhjsbVQbvmEBHuB76Xix6+mYVNxAbKvKvBRif1iIMmdY7l
YjeernQ+DbeE7t4Tedslkqh8RRrzMRtgCu8Ixu/nIyOr5bFpXLKhOlLmkTP8QFXU
cwrxy2ySaEA+wcOdtEIH9xGk6KfnIpqIYMISTqbyQg8ziM9gVHDoARfE+UC7e2PO
CXmDoUdFZDRL3YtVZQLxuGINDM2lcmoZK3jlkA8UnRqmWTbtBIVGDLhUGeLnOuxm
Bs+5ySMLMp8Y+dxhvvtVcrsd8di6w5eJHP2kdxjxzgf3WWeSR1iDD9dwzr1jsTq5
7sSJUIxlUneJuak=
-----END CERTIFICATE-----`
