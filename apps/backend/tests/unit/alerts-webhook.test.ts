import { describe, expect, it } from 'vitest'
import { WebhookAlerts } from '../../src/jobs/alerts-webhook.js'

/**
 * The webhook Alerts channel (task 9.12): POSTs job alerts as JSON, times
 * out, and NEVER throws — a broken webhook must not break a worker. Fake
 * fetch only; no network in the suite.
 */

interface RecordedCall {
  url: string
  init: RequestInit
}

function okResponse(): Response {
  return new Response('ok', { status: 200 })
}

describe('WebhookAlerts (task 9.12)', () => {
  it('POSTs the alert as JSON to the configured URL', async () => {
    const calls: RecordedCall[] = []
    const alerts = new WebhookAlerts({
      url: 'https://hooks.example.invalid/bwa',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} })
        return okResponse()
      },
    })

    await alerts.alert({
      kind: 'detector-gap',
      message: 'expected run 42 never resolved',
      details: { expectedRunId: '42', workflowName: 'Monthly statements' },
    })

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.url).toBe('https://hooks.example.invalid/bwa')
    expect(call.init.method).toBe('POST')
    expect((call.init.headers as Record<string, string>)['content-type']).toBe('application/json')
    const body = JSON.parse(String(call.init.body)) as { kind: string; message: string; details: Record<string, string>; at: string }
    expect(body.kind).toBe('detector-gap')
    expect(body.message).toBe('expected run 42 never resolved')
    expect(body.details).toEqual({ expectedRunId: '42', workflowName: 'Monthly statements' })
    expect(Number.isNaN(Date.parse(body.at))).toBe(false)
  })

  it('omits details when absent and relays every JobAlert kind', async () => {
    const bodies: unknown[] = []
    const alerts = new WebhookAlerts({
      url: 'https://hooks.example.invalid/bwa',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return okResponse()
      },
    })

    for (const kind of ['detector-gap', 'stuck-expected-run', 'notice-undelivered', 'self-check-failed'] as const) {
      await alerts.alert({ kind, message: `${kind} happened` })
    }
    expect(bodies).toHaveLength(4)
    expect(bodies.map((body) => (body as { kind: string }).kind)).toEqual([
      'detector-gap',
      'stuck-expected-run',
      'notice-undelivered',
      'self-check-failed',
    ])
    expect(bodies.every((body) => !('details' in (body as object)))).toBe(true)
  })

  it('a failing fetch never rejects: the error lands on onError, alert() resolves', async () => {
    const errors: unknown[] = []
    const alerts = new WebhookAlerts({
      url: 'https://hooks.example.invalid/bwa',
      fetch: async () => {
        throw new Error('ECONNREFUSED')
      },
      onError: (error) => errors.push(error),
    })

    await expect(alerts.alert({ kind: 'self-check-failed', message: 'check failed' })).resolves.toBeUndefined()
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('ECONNREFUSED')
  })

  it('a non-ok webhook response is reported, never thrown', async () => {
    const errors: unknown[] = []
    const alerts = new WebhookAlerts({
      url: 'https://hooks.example.invalid/bwa',
      fetch: async () => new Response('nope', { status: 500 }),
      onError: (error) => errors.push(error),
    })

    await expect(alerts.alert({ kind: 'notice-undelivered', message: 'notice lost' })).resolves.toBeUndefined()
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toContain('500')
  })

  it('times out a hanging webhook (never hangs the worker)', async () => {
    const errors: unknown[] = []
    const alerts = new WebhookAlerts({
      url: 'https://hooks.example.invalid/bwa',
      timeoutMs: 20,
      fetch: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')))
        }),
      onError: (error) => errors.push(error),
    })

    await expect(alerts.alert({ kind: 'detector-gap', message: 'slow webhook' })).resolves.toBeUndefined()
    expect(errors).toHaveLength(1)
  })

  it('a Telegram sendMessage URL gets the Bot API shape: chat_id from the query, kind+message as text', async () => {
    const calls: RecordedCall[] = []
    const alerts = new WebhookAlerts({
      url: 'https://api.telegram.org/bot123456:ABC-secret/sendMessage?chat_id=-1009988776655',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} })
        return okResponse()
      },
    })

    await alerts.alert({
      kind: 'self-check-failed',
      message: 'Missed-run detector self-check FAILED',
      details: { expectedRunId: '42' },
    })

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    // The full URL — token in the path, chat_id in the query — is the fetch target.
    expect(call.url).toBe('https://api.telegram.org/bot123456:ABC-secret/sendMessage?chat_id=-1009988776655')
    const body = JSON.parse(String(call.init.body)) as { chat_id: string; text: string; disable_web_page_preview: boolean }
    expect(body.chat_id).toBe('-1009988776655')
    expect(body.text).toBe('[bwa] self-check-failed\nMissed-run detector self-check FAILED\n{"expectedRunId":"42"}')
    expect(body.disable_web_page_preview).toBe(true)
    // Bot API shape, not the plain payload shape.
    expect('kind' in (JSON.parse(String(call.init.body)) as object)).toBe(false)
  })

  it('a Telegram sendMessage URL without chat_id is a config error: reported, dropped, never thrown', async () => {
    const errors: unknown[] = []
    const calls: RecordedCall[] = []
    const alerts = new WebhookAlerts({
      url: 'https://api.telegram.org/bot123456:ABC-secret/sendMessage',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} })
        return okResponse()
      },
      onError: (error) => errors.push(error),
    })

    await expect(alerts.alert({ kind: 'self-check-failed', message: 'drill' })).resolves.toBeUndefined()
    expect(calls).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toContain('chat_id')
  })
})
