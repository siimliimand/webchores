import { describe, expect, it } from 'vitest'
import { isGuidedHostedBuild, nextUtcMidnight, utcDayStart, utcMonthStart } from '../../src/ai/trial.js'
import { loadEnv } from '../../src/env.js'
import type { VersionProvenanceJson } from '../../src/db/schema.js'

/**
 * The hosted trial's PURE halves (add-guided-builder task 5.4): the UTC
 * window math the trial caps and the repair count key on, the defensive
 * guided+hosted version detection the approval hook uses (5.3), and the env
 * defaults of the decision-025 assumed cap values. No database — always
 * runs (like every tests/unit file).
 */

/** Minimal valid dev/test env source (the same shape tests/unit/env.test.ts uses). */
const BASE = {
  DATABASE_URL: 'postgres://x/y',
  AUTH_SECRET: '0123456789abcdef0123456789abcdef',
} as const

describe('trial UTC windows', () => {
  it('utcDayStart truncates to the UTC day (not the server timezone)', () => {
    expect(utcDayStart(new Date('2026-03-09T23:30:00.000Z'))).toEqual(new Date('2026-03-09T00:00:00.000Z'))
    expect(utcDayStart(new Date('2026-03-09T00:00:01.000Z'))).toEqual(new Date('2026-03-09T00:00:00.000Z'))
  })

  it('nextUtcMidnight is the next UTC midnight, across day, month and year ends', () => {
    expect(nextUtcMidnight(new Date('2026-03-09T10:00:00.000Z'))).toEqual(new Date('2026-03-10T00:00:00.000Z'))
    expect(nextUtcMidnight(new Date('2026-01-31T23:59:59.000Z'))).toEqual(new Date('2026-02-01T00:00:00.000Z'))
    expect(nextUtcMidnight(new Date('2026-12-31T12:00:00.000Z'))).toEqual(new Date('2027-01-01T00:00:00.000Z'))
  })

  it('utcMonthStart truncates to the first of the UTC month', () => {
    expect(utcMonthStart(new Date('2026-03-09T23:30:00.000Z'))).toEqual(new Date('2026-03-01T00:00:00.000Z'))
    expect(utcMonthStart(new Date('2026-12-31T00:00:00.000Z'))).toEqual(new Date('2026-12-01T00:00:00.000Z'))
  })
})

describe('isGuidedHostedBuild (the 5.3 approval detection)', () => {
  const guidedDoc = { id: 'wf-1', schema: '1.0', buildMode: 'guided', steps: [] }
  const hostedAi: VersionProvenanceJson = { source: 'ai', route: 'hosted' }

  it('accepts exactly buildMode guided + source ai + route hosted', () => {
    expect(isGuidedHostedBuild(guidedDoc, hostedAi)).toBe(true)
    expect(isGuidedHostedBuild(guidedDoc, { source: 'ai', route: 'hosted', autoApplied: true })).toBe(true)
  })

  it('refuses non-hosted routes — an own-key guided build never consumes the trial', () => {
    expect(isGuidedHostedBuild(guidedDoc, { source: 'ai', route: 'own-key' })).toBe(false)
    expect(isGuidedHostedBuild(guidedDoc, { source: 'ai' })).toBe(false)
  })

  it('refuses non-ai sources and null/malformed provenance', () => {
    expect(isGuidedHostedBuild(guidedDoc, { source: 'recording', route: 'hosted' })).toBe(false)
    expect(isGuidedHostedBuild(guidedDoc, { source: 'repair' })).toBe(false)
    expect(isGuidedHostedBuild(guidedDoc, null)).toBe(false)
  })

  it('refuses docs without buildMode guided (defensive: verbatim device JSON)', () => {
    expect(isGuidedHostedBuild({ id: 'wf-1' }, hostedAi)).toBe(false)
    expect(isGuidedHostedBuild({ buildMode: 'recorded' }, hostedAi)).toBe(false)
    expect(isGuidedHostedBuild({ buildMode: 'chat' }, hostedAi)).toBe(false)
    expect(isGuidedHostedBuild(null, hostedAi)).toBe(false)
    expect(isGuidedHostedBuild('guided', hostedAi)).toBe(false)
    expect(isGuidedHostedBuild([guidedDoc], hostedAi)).toBe(false)
  })
})

describe('env: trial cap defaults (decision-025 assumed values)', () => {
  it('defaults to 1.00 account cap / 25 global daily / 3 repairs per month', () => {
    const env = loadEnv({ ...BASE })
    expect(env.AI_TRIAL_CAP_USD).toBe(1)
    expect(env.AI_TRIAL_DAILY_GLOBAL_USD).toBe(25)
    expect(env.AI_TRIAL_REPAIRS_PER_MONTH).toBe(3)
  })

  it('accepts explicit overrides (the task 6.2 retune path)', () => {
    const env = loadEnv({ ...BASE, AI_TRIAL_CAP_USD: '2.5', AI_TRIAL_DAILY_GLOBAL_USD: '40', AI_TRIAL_REPAIRS_PER_MONTH: '5' })
    expect(env.AI_TRIAL_CAP_USD).toBe(2.5)
    expect(env.AI_TRIAL_DAILY_GLOBAL_USD).toBe(40)
    expect(env.AI_TRIAL_REPAIRS_PER_MONTH).toBe(5)
  })

  it('refuses non-positive caps', () => {
    expect(() => loadEnv({ ...BASE, AI_TRIAL_CAP_USD: '0' })).toThrow()
    expect(() => loadEnv({ ...BASE, AI_TRIAL_DAILY_GLOBAL_USD: '-1' })).toThrow()
    expect(() => loadEnv({ ...BASE, AI_TRIAL_REPAIRS_PER_MONTH: '0' })).toThrow()
  })
})
