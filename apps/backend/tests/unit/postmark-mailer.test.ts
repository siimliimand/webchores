import { describe, expect, it } from 'vitest'
import { PostmarkDeliveryError, PostmarkMailer } from '../../src/auth/postmark-mailer.js'

/**
 * PostmarkMailer unit tests (task 9.8) — fake fetch, no network, no DB.
 * Success resolves; every API error maps to a typed PostmarkDeliveryError
 * carrying the provider code + message (the reason that lands in
 * email_log.failure_reason); transport failures are typed too.
 */

const EMAIL = {
  to: 'user@example.com',
  kind: 'run-notice',
  subject: 'Workflow "X" ran — succeeded',
  text: 'Your workflow ran.',
  html: '<p>Your workflow ran.</p>',
  accountId: 'acc-1',
} as const

function fakeFetch(handler: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
  return handler as typeof fetch
}

describe('PostmarkMailer', () => {
  it('sends via POST /email with token header, From, Tag=kind and resolves the MessageId', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const mailer = new PostmarkMailer({
      serverToken: 'secret-token',
      from: 'BWA <no-reply@example.com>',
      fetchImpl: fakeFetch(async (url, init) => {
        calls.push({ url, init })
        return new Response(JSON.stringify({ MessageId: 'pm-123-456', ErrorCode: 0 }), { status: 200 })
      }),
    })

    const result = await mailer.deliver(EMAIL)

    expect(result.messageId).toBe('pm-123-456')
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]!
    expect(url).toBe('https://api.postmarkapp.com/email')
    expect(init.method).toBe('POST')
    const headers = init.headers as Record<string, string>
    expect(headers['X-Postmark-Server-Token']).toBe('secret-token')
    expect(headers.Accept).toBe('application/json')
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    expect(body.From).toBe('BWA <no-reply@example.com>')
    expect(body.To).toBe('user@example.com')
    expect(body.Subject).toBe(EMAIL.subject)
    expect(body.TextBody).toBe(EMAIL.text)
    expect(body.HtmlBody).toBe(EMAIL.html)
    expect(body.Tag).toBe('run-notice')
    expect(body.MessageStream).toBe('outbound')
  })

  it('satisfies the pinned Mailer interface via send() (void result)', async () => {
    const mailer = new PostmarkMailer({
      serverToken: 'secret-token',
      from: 'BWA <no-reply@example.com>',
      fetchImpl: fakeFetch(async () => new Response(JSON.stringify({ MessageId: 'x', ErrorCode: 0 }), { status: 200 })),
    })
    await expect(mailer.send(EMAIL)).resolves.toBeUndefined()
  })

  it('maps a Postmark API error to a typed failure with code and message', async () => {
    const mailer = new PostmarkMailer({
      serverToken: 'wrong-token',
      from: 'BWA <no-reply@example.com>',
      fetchImpl: fakeFetch(async () =>
        new Response(JSON.stringify({ ErrorCode: 403, Message: 'Invalid API token' }), { status: 403 }),
      ),
    })

    const error = await mailer.deliver(EMAIL).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(PostmarkDeliveryError)
    const delivery = error as PostmarkDeliveryError
    expect(delivery.code).toBe(403)
    expect(delivery.providerMessage).toBe('Invalid API token')
    expect(delivery.message).toContain('403')
    expect(delivery.message).toContain('Invalid API token')
  })

  it('maps a non-JSON gateway error to a typed failure with the HTTP status', async () => {
    const mailer = new PostmarkMailer({
      serverToken: 't',
      from: 'BWA <no-reply@example.com>',
      fetchImpl: fakeFetch(async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })),
    })

    const error = (await mailer.deliver(EMAIL).catch((cause: unknown) => cause)) as PostmarkDeliveryError
    expect(error).toBeInstanceOf(PostmarkDeliveryError)
    expect(error.providerMessage).toContain('502')
  })

  it('wraps network failures into a typed failure so the reason is loggable', async () => {
    const mailer = new PostmarkMailer({
      serverToken: 't',
      from: 'BWA <no-reply@example.com>',
      fetchImpl: fakeFetch(async () => {
        throw new Error('getaddrinfo EAI_AGAIN api.postmarkapp.com')
      }),
    })

    const error = (await mailer.deliver(EMAIL).catch((cause: unknown) => cause)) as PostmarkDeliveryError
    expect(error).toBeInstanceOf(PostmarkDeliveryError)
    expect(error.code).toBe(-1)
    expect(error.providerMessage).toContain('EAI_AGAIN')
  })
})
