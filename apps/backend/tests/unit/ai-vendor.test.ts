import { describe, expect, it } from 'vitest'
import { computeCostMicroUsd, estimateWorstCaseMicroUsd, nextMonthStart, priceMicroUsdPerMtok } from '../../src/ai/pricing.js'
import { AiVendorError } from '../../src/ai/errors.js'
import { ScriptedAiVendor, createGoogleAiVendor, createOpenRouterAiVendor, type AiVendorFetch } from '../../src/ai/vendor.js'
import { buildAiRouteConfig } from '../../src/ai/config.js'
import { loadEnv } from '../../src/env.js'
import type { Env } from '../../src/env.js'

/**
 * The hosted-AI vendor seam (add-hosted-ai-drafting task 2.2), unit-pinned
 * with an injected fetch — no DB, no network:
 * - pricing math: cost from usage + prices, the worst-case estimate, the
 *   month reset instant;
 * - the Google implementation: reply + usage extraction, ONE retry on 5xx
 *   only, error mapping (auth/quota/provider/network), missing usage → null;
 * - the scripted fake: sequence, fabricated usage, loud dry run;
 * - config: AI_VENDOR unset → route off; the scripted env contract; env
 *   validation failures (incomplete config, scripted in production).
 */

const PRICES = { inputUsdPerMtok: 0.5, outputUsdPerMtok: 3 }

function okFetch(body: unknown, calls?: string[]): AiVendorFetch {
  return async (input, init) => {
    calls?.push(`${init?.method ?? 'GET'} ${input} ${String(init?.body)}`)
    return new Response(JSON.stringify(body), { status: 200 })
  }
}

const GEMINI_OK = {
  candidates: [{ content: { parts: [{ text: '```json\n{"version":1}\n```' }] } }],
  usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 340 },
}

/** The OpenAI-compatible reply shape OpenRouter returns. */
const OPENROUTER_OK = {
  choices: [{ message: { content: '```json\n{"version":1}\n```' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 120, completion_tokens: 340, total_tokens: 460 },
}

function envFor(vendor: string | undefined, extra: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://bwa:bwa@localhost:54321/bwa_dev',
    AUTH_SECRET: 'test-secret-0123456789abcdef0123456789abcdef',
    ...(vendor !== undefined ? { AI_VENDOR: vendor } : {}),
    ...extra,
  })
}

const FULL_AI_ENV = {
  AI_API_KEY: 'vendor-key',
  AI_MODEL: 'gemini-3.5-flash',
  AI_INPUT_USD_PER_MTOK: '0.5',
  AI_OUTPUT_USD_PER_MTOK: '3',
  AI_MONTHLY_CAP_USD: '5',
  AI_WORKFLOW_DAILY_ATTEMPTS: '10',
}

describe('ai pricing', () => {
  it('computes cost from usage and prices (1 $/MTok = 1 µ$/token)', () => {
    expect(priceMicroUsdPerMtok(0.5)).toBe(500_000)
    expect(priceMicroUsdPerMtok(3)).toBe(3_000_000)
    // 120 in × 0.5 µ$ + 340 out × 3 µ$ = 60 + 1020 = 1080 µ$
    expect(computeCostMicroUsd(120, 340, PRICES)).toBe(1080)
    // Rounding stays honest at fractional micro amounts.
    expect(computeCostMicroUsd(1, 1, { inputUsdPerMtok: 0.5, outputUsdPerMtok: 0.5 })).toBe(1)
  })

  it('estimates the worst case HIGH: 3 chars/token input + the full output budget', () => {
    const worst = estimateWorstCaseMicroUsd(300, PRICES)
    expect(worst).toBe(computeCostMicroUsd(100, 8192, PRICES))
  })

  it('names the first instant of the next month as the monthly reset (UTC)', () => {
    expect(nextMonthStart(new Date('2026-12-10T15:30:00Z'))).toEqual(new Date('2027-01-01T00:00:00Z'))
    expect(nextMonthStart(new Date('2026-01-31T23:59:59Z'))).toEqual(new Date('2026-02-01T00:00:00Z'))
  })
})

describe('ai vendor (google implementation)', () => {
  it('sends the pinned request shape and extracts reply + usage', async () => {
    const calls: string[] = []
    const vendor = createGoogleAiVendor({ apiKey: 'vendor-key', model: 'gemini-3.5-flash', fetch: okFetch(GEMINI_OK, calls) })
    expect(vendor.id).toBe('google')
    expect(vendor.model).toBe('gemini-3.5-flash')
    const completion = await vendor.complete([
      { role: 'user', content: 'draft me' },
      { role: 'assistant', content: 'earlier answer' },
    ])
    expect(completion.text).toContain('{"version":1}')
    expect(completion.usage).toEqual({ inputTokens: 120, outputTokens: 340 })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent')
    expect(calls[0]).toContain('"role":"model"') // assistant → model
    expect(calls[0]).toContain('"maxOutputTokens":8192')
    // The key travels in the init object; it must never ride the URL.
    expect(calls[0]).not.toContain('vendor-key')
  })

  it('retries a 5xx exactly once, then succeeds', async () => {
    let calls = 0
    const flaky: AiVendorFetch = async () => {
      calls += 1
      if (calls === 1) return new Response('boom', { status: 503 })
      return new Response(JSON.stringify(GEMINI_OK), { status: 200 })
    }
    const vendor = createGoogleAiVendor({ apiKey: 'k', model: 'm', fetch: flaky })
    const completion = await vendor.complete([{ role: 'user', content: 'x' }])
    expect(completion.text).toContain('version')
    expect(calls).toBe(2)
  })

  it('fails after the single 5xx retry and maps the kind to provider', async () => {
    let calls = 0
    const always503: AiVendorFetch = async () => {
      calls += 1
      return new Response('still down', { status: 503 })
    }
    const vendor = createGoogleAiVendor({ apiKey: 'k', model: 'm', fetch: always503 })
    await expect(vendor.complete([{ role: 'user', content: 'x' }])).rejects.toMatchObject({ kind: 'provider' })
    expect(calls).toBe(2) // the one retry, no more
  })

  it('never retries quota (429) or auth (400), mapping their kinds', async () => {
    let calls429 = 0
    let calls400 = 0
    const quota: AiVendorFetch = async () => {
      calls429 += 1
      return new Response(JSON.stringify({ error: { message: 'resource exhausted' } }), { status: 429 })
    }
    const auth: AiVendorFetch = async () => {
      calls400 += 1
      return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 400 })
    }
    await expect(
      createGoogleAiVendor({ apiKey: 'k', model: 'm', fetch: quota }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'quota' })
    await expect(
      createGoogleAiVendor({ apiKey: 'k', model: 'm', fetch: auth }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'auth' })
    expect(calls429).toBe(1)
    expect(calls400).toBe(1)
  })

  it('maps a thrown fetch failure to network', async () => {
    const offline: AiVendorFetch = async () => {
      throw new TypeError('fetch failed')
    }
    await expect(
      createGoogleAiVendor({ apiKey: 'k', model: 'm', fetch: offline }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'network' })
  })

  it('reports usage null when the response carries no usageMetadata (the alert path)', async () => {
    const noUsage = { candidates: [{ content: { parts: [{ text: 'answer' }] } }] }
    const vendor = createGoogleAiVendor({ apiKey: 'k', model: 'm', fetch: okFetch(noUsage) })
    const completion = await vendor.complete([{ role: 'user', content: 'x' }])
    expect(completion.text).toBe('answer')
    expect(completion.usage).toBeNull()
  })
})

describe('ai vendor (openrouter — decision-log 017, the chosen vendor)', () => {
  it('sends the pinned request shape: EU endpoint, bearer header, ZDR + no-collection pinning, roles mapped', async () => {
    const calls: string[] = []
    const vendor = createOpenRouterAiVendor({
      apiKey: 'or-key',
      model: 'google/gemini-3.5-flash',
      fetch: okFetch(OPENROUTER_OK, calls),
    })
    expect(vendor.id).toBe('openrouter')
    expect(vendor.model).toBe('google/gemini-3.5-flash')
    const completion = await vendor.complete([
      { role: 'user', content: 'draft me' },
      { role: 'assistant', content: 'earlier answer' },
    ])
    expect(completion.text).toContain('{"version":1}')
    expect(completion.usage).toEqual({ inputTokens: 120, outputTokens: 340 })
    expect(calls).toHaveLength(1)
    // EU in-region routing: the payload never touches the global endpoint.
    expect(calls[0]).toContain('https://eu.openrouter.ai/api/v1/chat/completions')
    // The privacy pinning rides EVERY request (decision-log 017).
    expect(calls[0]).toContain('"provider":{"zdr":true,"data_collection":"deny"}')
    expect(calls[0]).toContain('"model":"google/gemini-3.5-flash"')
    expect(calls[0]).toContain('"role":"assistant"')
    expect(calls[0]).toContain('"max_tokens":8192')
    // The key never rides the URL.
    expect(calls[0]).not.toContain('or-key')
  })

  it('retries a 5xx exactly once, then succeeds', async () => {
    let calls = 0
    const flaky: AiVendorFetch = async () => {
      calls += 1
      if (calls === 1) return new Response('bad gateway', { status: 502 })
      return new Response(JSON.stringify(OPENROUTER_OK), { status: 200 })
    }
    const vendor = createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: flaky })
    const completion = await vendor.complete([{ role: 'user', content: 'x' }])
    expect(completion.text).toContain('version')
    expect(calls).toBe(2)
  })

  it('fails after the single 5xx retry and maps the kind to provider', async () => {
    let calls = 0
    const always500: AiVendorFetch = async () => {
      calls += 1
      return new Response('still down', { status: 500 })
    }
    const vendor = createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: always500 })
    await expect(vendor.complete([{ role: 'user', content: 'x' }])).rejects.toMatchObject({ kind: 'provider' })
    expect(calls).toBe(2)
  })

  it('never retries quota (429), dry credits (402) or auth (400), mapping their kinds', async () => {
    let calls429 = 0
    let calls402 = 0
    let calls400 = 0
    const quota: AiVendorFetch = async () => {
      calls429 += 1
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
    }
    const dry: AiVendorFetch = async () => {
      calls402 += 1
      return new Response(JSON.stringify({ error: { message: 'Insufficient credits' } }), { status: 402 })
    }
    const auth: AiVendorFetch = async () => {
      calls400 += 1
      return new Response(JSON.stringify({ error: { message: 'No auth credentials found' } }), { status: 401 })
    }
    await expect(
      createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: quota }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'quota' })
    await expect(
      createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: dry }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'quota' })
    await expect(
      createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: auth }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'auth' })
    expect(calls429).toBe(1)
    expect(calls402).toBe(1)
    expect(calls400).toBe(1)
  })

  it('maps a thrown fetch failure to network', async () => {
    const offline: AiVendorFetch = async () => {
      throw new TypeError('fetch failed')
    }
    await expect(
      createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: offline }).complete([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'network' })
  })

  it('reports usage null when the response carries no usage (the alert path)', async () => {
    const noUsage = { choices: [{ message: { content: 'answer' } }] }
    const vendor = createOpenRouterAiVendor({ apiKey: 'k', model: 'm', fetch: okFetch(noUsage) })
    const completion = await vendor.complete([{ role: 'user', content: 'x' }])
    expect(completion.text).toBe('answer')
    expect(completion.usage).toBeNull()
  })
})

describe('ai vendor (scripted fake)', () => {
  it('answers in sequence with fabricated usage and records the turns', async () => {
    const vendor = new ScriptedAiVendor({ script: ['first', 'second'] })
    const first = await vendor.complete([{ role: 'user', content: '12345678' }])
    expect(first).toEqual({ text: 'first', usage: { inputTokens: 2, outputTokens: 2 } })
    const second = await vendor.complete([
      { role: 'user', content: '12345678' },
      { role: 'assistant', content: 'first' },
      { role: 'user', content: 'fix it' },
    ])
    expect(second.text).toBe('second')
    expect(second.usage?.outputTokens).toBe(Math.ceil('second'.length / 4))
    expect(vendor.calls).toBe(2)
    expect(vendor.sentTurns).toHaveLength(2)
  })

  it('fails LOUDLY (AiVendorError) when the script runs dry', async () => {
    const vendor = new ScriptedAiVendor({ script: ['only'] })
    await vendor.complete([{ role: 'user', content: 'x' }])
    await expect(vendor.complete([{ role: 'user', content: 'x' }])).rejects.toBeInstanceOf(AiVendorError)
  })
})

describe('ai route config (env → route on/off)', () => {
  it('AI_VENDOR unset → route OFF (null)', () => {
    expect(buildAiRouteConfig(envFor(undefined))).toBeNull()
  })

  it('AI_VENDOR=openrouter builds the OpenRouter vendor with the env prices and caps', () => {
    const config = buildAiRouteConfig(envFor('openrouter', { ...FULL_AI_ENV, AI_MODEL: 'google/gemini-3.5-flash' }))
    expect(config).not.toBeNull()
    expect(config!.vendor.id).toBe('openrouter')
    expect(config!.vendor.model).toBe('google/gemini-3.5-flash')
    expect(config!.monthlyCapMicroUsd).toBe(5_000_000)
    expect(config!.workflowDailyAttempts).toBe(10)
    expect(config!.prices).toEqual(PRICES)
  })

  it('AI_VENDOR=google still builds the fallback vendor', () => {
    const config = buildAiRouteConfig(envFor('google', FULL_AI_ENV))
    expect(config!.vendor.id).toBe('google')
  })

  it('AI_VENDOR=scripted reads the answer sequence from the AI_API_KEY slot (JSON array)', () => {
    const config = buildAiRouteConfig(envFor('scripted', { ...FULL_AI_ENV, AI_API_KEY: '["one","two"]' }))
    expect(config!.vendor.id).toBe('scripted')
  })

  it('AI_VENDOR=scripted with a plain string is a one-answer script', () => {
    const config = buildAiRouteConfig(envFor('scripted', { ...FULL_AI_ENV, AI_API_KEY: 'single answer' }))
    expect(config!.vendor.id).toBe('scripted')
  })

  it('AI_BUILD_STRONG_MODEL adds a third vendor with its own prices, and needs both prices', () => {
    const strong = { AI_BUILD_STRONG_MODEL: 'x/strong', AI_BUILD_STRONG_INPUT_USD_PER_MTOK: '1', AI_BUILD_STRONG_OUTPUT_USD_PER_MTOK: '5' }
    expect(buildAiRouteConfig(envFor('openrouter', FULL_AI_ENV))?.buildStrong).toBeUndefined()
    const config = buildAiRouteConfig(envFor('openrouter', { ...FULL_AI_ENV, ...strong }))
    expect(config?.buildStrong?.prices).toEqual({ inputUsdPerMtok: 1, outputUsdPerMtok: 5 })
    expect(() => envFor('openrouter', { ...FULL_AI_ENV, AI_BUILD_STRONG_MODEL: 'x' })).toThrow(/AI_BUILD_STRONG_INPUT_USD_PER_MTOK is required/)
  })

  it('AI_BUILD_MODEL adds a second vendor with its own prices, and needs both prices', () => {
    expect(buildAiRouteConfig(envFor('openrouter', FULL_AI_ENV))!.build).toBeUndefined()
    const config = buildAiRouteConfig(
      envFor('openrouter', { ...FULL_AI_ENV, AI_BUILD_MODEL: 'anthropic/claude-haiku-5.5', AI_BUILD_INPUT_USD_PER_MTOK: '0.11', AI_BUILD_OUTPUT_USD_PER_MTOK: '0.55' }),
    )
    expect(config!.build!.vendor.model).toBe('anthropic/claude-haiku-5.5')
    expect(config!.build!.prices).toEqual({ inputUsdPerMtok: 0.11, outputUsdPerMtok: 0.55 })
    expect(() => envFor('openrouter', { ...FULL_AI_ENV, AI_BUILD_MODEL: 'x' })).toThrow(/AI_BUILD_INPUT_USD_PER_MTOK is required/)
  })

  it('a half-configured AI_* env fails at boot (never at the first turn)', () => {
    const { AI_API_KEY, ...withoutKey } = FULL_AI_ENV
    void AI_API_KEY
    expect(() => envFor('google', withoutKey as Record<string, string>)).toThrow(/AI_API_KEY is required when AI_VENDOR is set/)
  })

  it('the scripted fake is refused in production', () => {
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://bwa:bwa@localhost:54321/bwa_dev',
        AUTH_SECRET: 'test-secret-0123456789abcdef0123456789abcdef',
        ALERTS_EMAIL: 'ops@example.com',
        MAILER: 'postmark',
        POSTMARK_TOKEN: 'token',
        POSTMARK_FROM: 'no-reply@example.com',
        AI_VENDOR: 'scripted',
        ...FULL_AI_ENV,
      }),
    ).toThrow(/AI_VENDOR=scripted is the test fake/)
  })
})
