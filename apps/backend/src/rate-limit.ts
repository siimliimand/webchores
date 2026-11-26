/**
 * Minimal fixed-window failure rate limiter for the pairing endpoint
 * (429 after repeated bad codes, keyed by request IP).
 *
 * In-memory on purpose: one VM serves the API (decision 13), a brute-force
 * window that resets on reboot is an acceptable trade for zero infrastructure.
 * Counted are FAILURES only — successful pairs never consume budget.
 */

export interface RateLimitDecision {
  blocked: false
}

export interface RateLimitBlocked {
  blocked: true
  retryAfterSeconds: number
}

export interface FailureRateLimiter {
  check(key: string, now?: number): RateLimitDecision | RateLimitBlocked
  recordFailure(key: string, now?: number): void
  /** Test hook: forget every window. */
  reset(): void
}

export interface FailureRateLimiterOptions {
  maxFailures: number
  windowMs: number
}

interface Window {
  windowStart: number
  failures: number
}

export function createFailureRateLimiter(opts: FailureRateLimiterOptions): FailureRateLimiter {
  const windows = new Map<string, Window>()

  function windowFor(key: string, now: number): Window {
    const existing = windows.get(key)
    if (!existing || now - existing.windowStart >= opts.windowMs) {
      const fresh = { windowStart: now, failures: 0 }
      windows.set(key, fresh)
      return fresh
    }
    return existing
  }

  return {
    check(key, now = Date.now()) {
      const window = windowFor(key, now)
      if (window.failures >= opts.maxFailures) {
        return {
          blocked: true,
          retryAfterSeconds: Math.max(1, Math.ceil((opts.windowMs - (now - window.windowStart)) / 1000)),
        }
      }
      return { blocked: false }
    },
    recordFailure(key, now = Date.now()) {
      const window = windowFor(key, now)
      window.failures += 1
    },
    reset() {
      windows.clear()
    },
  }
}
