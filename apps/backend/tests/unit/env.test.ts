import { describe, expect, it } from 'vitest'
import { loadEnv } from '../../src/env.js'

/**
 * envSchema rules from close-pilot-hosting-gaps — pure parsing tests, no DB.
 * The production honesty rules (alerts must reach a person, an ops mailbox
 * needs a mailer that can actually deliver) and the TRUST_PROXY list parsing
 * that decides what request.ip — and therefore the pairing limiter key — is.
 */

/** Minimal valid production source: NODE_ENV=production arms the rules. */
const PROD = {
  DATABASE_URL: 'postgres://x/y',
  AUTH_SECRET: '0123456789abcdef0123456789abcdef',
  NODE_ENV: 'production',
} as const

/** Minimal valid dev/test source: no NODE_ENV → defaults to development. */
const BASE = {
  DATABASE_URL: 'postgres://x/y',
  AUTH_SECRET: '0123456789abcdef0123456789abcdef',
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

describe('env: production alert honesty (close-pilot-hosting-gaps)', () => {
  it('production with no alert channel throws — the message names both channels', () => {
    const message = parseErrorMessage({ ...PROD })
    expect(message).toContain('ALERTS_WEBHOOK_URL')
    expect(message).toContain('ALERTS_EMAIL')
  })

  it('production passes with ALERTS_WEBHOOK_URL set (only)', () => {
    const env = loadEnv({ ...PROD, ALERTS_WEBHOOK_URL: 'https://hooks.example.invalid/bwa' })
    expect(env.ALERTS_WEBHOOK_URL).toBe('https://hooks.example.invalid/bwa')
    expect(env.ALERTS_EMAIL).toBeUndefined()
  })

  it('production passes with ALERTS_EMAIL + MAILER=postmark + token + from', () => {
    const env = loadEnv({
      ...PROD,
      ALERTS_EMAIL: 'ops@example.com',
      MAILER: 'postmark',
      POSTMARK_TOKEN: 'postmark-token',
      POSTMARK_FROM: 'BWA <no-reply@example.com>',
    })
    expect(env.ALERTS_EMAIL).toBe('ops@example.com')
    expect(env.MAILER).toBe('postmark')
  })

  it('production with ALERTS_EMAIL but MAILER=console throws with the named message', () => {
    const message = parseErrorMessage({ ...PROD, ALERTS_EMAIL: 'ops@example.com', MAILER: 'console' })
    expect(message).toContain('ALERTS_EMAIL requires MAILER=postmark when NODE_ENV=production')
  })

  it('development (the default, no NODE_ENV) needs no alert channel', () => {
    const env = loadEnv({ ...BASE })
    expect(env.NODE_ENV).toBe('development')
    expect(env.ALERTS_WEBHOOK_URL).toBeUndefined()
    expect(env.ALERTS_EMAIL).toBeUndefined()
  })
})

describe('env: TRUST_PROXY list parsing', () => {
  it('unset → undefined (request.ip stays the direct peer address)', () => {
    expect(loadEnv({ ...BASE }).TRUST_PROXY).toBeUndefined()
  })

  it('a single address parses to a one-element list', () => {
    expect(loadEnv({ ...BASE, TRUST_PROXY: '127.0.0.1' }).TRUST_PROXY).toEqual(['127.0.0.1'])
  })

  it('a comma list is split and whitespace-trimmed', () => {
    expect(loadEnv({ ...BASE, TRUST_PROXY: ' 10.0.0.0/8 , 127.0.0.1 ' }).TRUST_PROXY).toEqual([
      '10.0.0.0/8',
      '127.0.0.1',
    ])
  })

  it('a comma list that parses to no addresses throws (superRefine)', () => {
    expect(() => loadEnv({ ...BASE, TRUST_PROXY: ',' })).toThrow(
      /TRUST_PROXY is set but parses to no addresses/,
    )
  })

  it('blank input fails the min(1) check before the list parsing', () => {
    expect(() => loadEnv({ ...BASE, TRUST_PROXY: ' ' })).toThrow()
  })
})
