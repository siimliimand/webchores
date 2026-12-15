/**
 * The first-site helpers' tests (task 2.1 of add-onboarding): the hostname
 * rule and error voice mirror recorder/review.ts's validateRecordForm tests
 * (the deliberate duplicate, see firstSite.ts's header), and the origin
 * pair pins the per-scheme convention — never the `*://` scheme
 * (docs/soak-findings.md finding 1).
 */

import { describe, expect, test } from 'vitest'
import { normalizeOnboardingHost, onboardingSiteError, onboardingSitePair } from './firstSite'

describe('onboardingSiteError', () => {
  test('a bare hostname validates (null)', () => {
    expect(onboardingSiteError('portal.supplier.example')).toBeNull()
  })

  test('an empty or whitespace-only input refuses with the example hint (the recorder form\'s voice)', () => {
    expect(onboardingSiteError('')).toBe('Enter the site to allow, e.g. portal.supplier.example.')
    expect(onboardingSiteError('   ')).toBe('Enter the site to allow, e.g. portal.supplier.example.')
  })

  test('a port, underscore or bare localhost refuses in the same voice', () => {
    expect(onboardingSiteError('portal.supplier.example:8080')).toBe(
      '"portal.supplier.example:8080" is not a bare hostname (lowercase, no port, no path) — e.g. portal.supplier.example.',
    )
    expect(onboardingSiteError('under_score.example')).toContain('is not a bare hostname')
    expect(onboardingSiteError('localhost')).toContain('is not a bare hostname')
  })

  test('a pasted URL validates via its normalized hostname', () => {
    expect(onboardingSiteError('https://portal.supplier.example/home')).toBeNull()
  })
})

describe('normalizeOnboardingHost', () => {
  test('trims, lowercases and strips a pasted scheme + path + trailing dots', () => {
    expect(normalizeOnboardingHost('  HTTPS://Portal.Supplier.Example/list?x=1 ')).toBe('portal.supplier.example')
    expect(normalizeOnboardingHost('portal.supplier.example.')).toBe('portal.supplier.example')
  })
})

describe('onboardingSitePair', () => {
  test('the per-scheme pair a granted site needs (lib/approval.ts convention)', () => {
    expect(onboardingSitePair('portal.supplier.example')).toEqual([
      'http://*.portal.supplier.example/*',
      'https://*.portal.supplier.example/*',
    ])
  })

  test('NEVER the star scheme (docs/soak-findings.md finding 1), and pasted URLs normalize first', () => {
    const pair = onboardingSitePair('https://Portal.Supplier.Example/home')
    expect(pair).toEqual(onboardingSitePair('portal.supplier.example'))
    for (const pattern of pair) {
      expect(pattern.startsWith('*://')).toBe(false)
      expect(pattern.startsWith('http://') || pattern.startsWith('https://')).toBe(true)
    }
  })
})
