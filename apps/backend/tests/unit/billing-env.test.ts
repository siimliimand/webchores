import { describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/env.js'

/**
 * Billing env rules (add-billing task 2.1) — pure parsing tests, no DB.
 * BILLING_ENFORCED defaults OFF (every account keeps the full feature set
 * until the public launch), and flipping it on in production requires the
 * whole Paddle credential set: half-configured billing must fail at boot,
 * never at the first checkout or the first webhook.
 */

/** Minimal valid production source that passes the alert-honesty rules. */
const PROD = {
  DATABASE_URL: 'postgres://x/y',
  AUTH_SECRET: '0123456789abcdef0123456789abcdef',
  NODE_ENV: 'production',
  ALERTS_WEBHOOK_URL: 'https://hooks.example.invalid/bwa',
} as const

/** Minimal valid dev/test source: no NODE_ENV → defaults to development. */
const BASE = {
  DATABASE_URL: 'postgres://x/y',
  AUTH_SECRET: '0123456789abcdef0123456789abcdef',
} as const

/** The full Paddle credential set the enforced-on rule requires. */
const PADDLE = {
  PADDLE_API_KEY: 'pdl_live_key',
  PADDLE_WEBHOOK_SECRET: 'pdl_ntfset_example',
  PADDLE_PRICE_ID_SOLO: 'pri_solo',
  PADDLE_PRICE_ID_SOLO_PILOT: 'pri_solo_pilot',
} as const

/** Runs loadEnv and returns the thrown message (loadEnv must throw). */
function parseErrorMessage(source: NodeJS.ProcessEnv): string {
  try {
    loadEnv(source)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected loadEnv to throw')
}

describe('env: billing enforcement switch (add-billing)', () => {
  it('defaults to OFF — every account keeps the full set until launch', () => {
    const env = loadEnv({ ...BASE })
    expect(env.BILLING_ENFORCED).toBe(false)
  })

  it("parses BILLING_ENFORCED='true' / 'false' into booleans (JOBS_ENABLED pattern)", () => {
    expect(loadEnv({ ...BASE, BILLING_ENFORCED: 'true' }).BILLING_ENFORCED).toBe(true)
    expect(loadEnv({ ...BASE, BILLING_ENFORCED: 'false' }).BILLING_ENFORCED).toBe(false)
  })

  it('other values fail the enum (no truthy-string guessing)', () => {
    expect(() => loadEnv({ ...BASE, BILLING_ENFORCED: '1' })).toThrow()
  })

  it('reconciliation cron defaults to the daily 15 4 * * * slot', () => {
    expect(loadEnv({ ...BASE }).JOBS_BILLING_RECONCILE_CRON).toBe('15 4 * * *')
  })

  it('development with BILLING_ENFORCED=true needs no Paddle keys (rule is production-only)', () => {
    const env = loadEnv({ ...BASE, BILLING_ENFORCED: 'true' })
    expect(env.BILLING_ENFORCED).toBe(true)
    expect(env.PADDLE_API_KEY).toBeUndefined()
    expect(env.PADDLE_WEBHOOK_SECRET).toBeUndefined()
    expect(env.PADDLE_PRICE_ID_SOLO).toBeUndefined()
    expect(env.PADDLE_PRICE_ID_SOLO_PILOT).toBeUndefined()
  })
})

describe('env: enforced-on-requires-provider-keys (production)', () => {
  it('production + BILLING_ENFORCED=true with no Paddle keys throws naming PADDLE_API_KEY', () => {
    const message = parseErrorMessage({ ...PROD, BILLING_ENFORCED: 'true' })
    expect(message).toContain('PADDLE_API_KEY is required when NODE_ENV=production and BILLING_ENFORCED=true')
  })

  it('each missing credential is named by its own issue (partial config still fails)', () => {
    for (const key of Object.keys(PADDLE)) {
      const partial = { ...PADDLE } as Record<string, string>
      delete partial[key]
      const message = parseErrorMessage({ ...PROD, BILLING_ENFORCED: 'true', ...partial })
      expect(message).toContain(`${key} is required`)
    }
  })

  it('production + BILLING_ENFORCED=true with all four credentials parses', () => {
    const env = loadEnv({ ...PROD, BILLING_ENFORCED: 'true', ...PADDLE })
    expect(env.BILLING_ENFORCED).toBe(true)
    expect(env.PADDLE_API_KEY).toBe('pdl_live_key')
    expect(env.PADDLE_PRICE_ID_SOLO_PILOT).toBe('pri_solo_pilot')
  })

  it('production with credentials but enforcement OFF passes — the switch keeps today behaviour', () => {
    const env = loadEnv({ ...PROD, ...PADDLE })
    expect(env.BILLING_ENFORCED).toBe(false)
  })
})
