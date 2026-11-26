import { describe, expect, it } from 'vitest'
import {
  generateDeviceToken,
  generatePairingCode,
  hashDeviceToken,
  hashPairingCode,
  isPlausibleDeviceToken,
  normalizePairingCode,
} from '../../src/pairing.js'
import { createFailureRateLimiter } from '../../src/rate-limit.js'

// Pure unit tests — no database, always run (also in CI without Postgres).

describe('pairing codes', () => {
  it('has the XXXX-XXXX shape and avoids ambiguous characters', () => {
    for (let i = 0; i < 200; i++) {
      const code = generatePairingCode()
      expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/)
      expect(code).not.toMatch(/[0O1IL]/)
    }
  })

  it('normalizes case, whitespace and a missing dash before hashing', () => {
    expect(normalizePairingCode(' abcd-2345 ')).toBe('ABCD2345')
    const secret = 's'
    expect(hashPairingCode('ABCD-2345', secret)).toBe(hashPairingCode('abcd2345', secret))
  })

  it('hashes with the secret, not bare', () => {
    expect(hashPairingCode('ABCD-2345', 'secret-a')).not.toBe(hashPairingCode('ABCD-2345', 'secret-b'))
    expect(hashPairingCode('ABCD-2345', 'secret-a')).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('device tokens', () => {
  it('is 43-char base64url from 32 random bytes; hash is sha256 hex', () => {
    const token = generateDeviceToken()
    expect(token).toHaveLength(43)
    expect(isPlausibleDeviceToken(token)).toBe(true)
    expect(hashDeviceToken(token)).toMatch(/^[0-9a-f]{64}$/)
    expect(hashDeviceToken(token)).toBe(hashDeviceToken(token))
    expect(isPlausibleDeviceToken('short')).toBe(false)
    expect(isPlausibleDeviceToken(generateDeviceToken())).not.toBe(generateDeviceToken())
  })
})

describe('failure rate limiter', () => {
  it('blocks after maxFailures inside the window and reports retry-after', () => {
    const limiter = createFailureRateLimiter({ maxFailures: 3, windowMs: 10_000 })
    const now = 1_000_000
    expect(limiter.check('ip', now)).toEqual({ blocked: false })
    limiter.recordFailure('ip', now)
    limiter.recordFailure('ip', now)
    expect(limiter.check('ip', now)).toEqual({ blocked: false })
    limiter.recordFailure('ip', now)
    const blocked = limiter.check('ip', now + 1_000)
    expect(blocked).toEqual({ blocked: true, retryAfterSeconds: 9 })
  })

  it('opens a fresh window after windowMs', () => {
    const limiter = createFailureRateLimiter({ maxFailures: 2, windowMs: 5_000 })
    const now = 0
    limiter.recordFailure('ip', now)
    limiter.recordFailure('ip', now)
    expect(limiter.check('ip', now + 1_000).blocked).toBe(true)
    expect(limiter.check('ip', now + 5_000)).toEqual({ blocked: false })
  })

  it('keys are independent and reset() clears everything', () => {
    const limiter = createFailureRateLimiter({ maxFailures: 1, windowMs: 60_000 })
    limiter.recordFailure('a', 0)
    expect(limiter.check('a', 1).blocked).toBe(true)
    expect(limiter.check('b', 1).blocked).toBe(false)
    limiter.reset()
    expect(limiter.check('a', 2).blocked).toBe(false)
  })
})
