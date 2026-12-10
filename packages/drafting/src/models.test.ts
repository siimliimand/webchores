import { describe, expect, test } from 'vitest'
import { TESTED_ANTHROPIC_MODELS, TESTED_GOOGLE_MODELS, isTestedModel } from './models'

describe('TESTED_ANTHROPIC_MODELS', () => {
  test('is a non-empty list of at most six canonical API model ids', () => {
    expect(TESTED_ANTHROPIC_MODELS.length).toBeGreaterThan(0)
    expect(TESTED_ANTHROPIC_MODELS.length).toBeLessThanOrEqual(6)
    for (const model of TESTED_ANTHROPIC_MODELS) {
      expect(model).toMatch(/^claude-[a-z0-9-]+$/)
    }
  })

  test('has no duplicates', () => {
    expect(new Set(TESTED_ANTHROPIC_MODELS).size).toBe(TESTED_ANTHROPIC_MODELS.length)
  })
})

describe('TESTED_GOOGLE_MODELS (decision-log 013: browser calls permitted)', () => {
  test('is a non-empty list of at most four canonical Gemini API model ids', () => {
    expect(TESTED_GOOGLE_MODELS.length).toBeGreaterThan(0)
    expect(TESTED_GOOGLE_MODELS.length).toBeLessThanOrEqual(4)
    for (const model of TESTED_GOOGLE_MODELS) {
      expect(model).toMatch(/^gemini-[a-z0-9.-]+$/)
    }
  })

  test('has no duplicates and no dated -preview snapshots', () => {
    expect(new Set(TESTED_GOOGLE_MODELS).size).toBe(TESTED_GOOGLE_MODELS.length)
    for (const model of TESTED_GOOGLE_MODELS) {
      expect(model.includes('-preview')).toBe(false)
    }
  })

  test('exact match against the tested list; near-misses are not tested', () => {
    for (const model of TESTED_GOOGLE_MODELS) {
      expect(isTestedModel('google', model)).toBe(true)
    }
    expect(isTestedModel('google', 'gemini-3.5-flash-lite-preview')).toBe(false)
    expect(isTestedModel('google', 'gemini-3.5-pro')).toBe(false)
    expect(isTestedModel('google', 'Gemini-3.5-Flash')).toBe(false) // case-sensitive
    expect(isTestedModel('google', '')).toBe(false)
  })
})

describe('isTestedModel', () => {
  test('exact match against the tested list', () => {
    for (const model of TESTED_ANTHROPIC_MODELS) {
      expect(isTestedModel('anthropic', model)).toBe(true)
    }
  })

  test('near-misses and retired ids are not tested', () => {
    expect(isTestedModel('anthropic', 'claude-sonnet-4-5')).toBe(false) // retired 2026-11-30
    expect(isTestedModel('anthropic', 'claude-sonnet-5-6')).toBe(false)
    expect(isTestedModel('anthropic', 'Claude-Sonnet-5-5')).toBe(false) // case-sensitive
    expect(isTestedModel('anthropic', ' claude-sonnet-5-5')).toBe(false)
    expect(isTestedModel('anthropic', '')).toBe(false)
  })

  test('non-route-B providers are never claimed as tested', () => {
    // @ts-expect-error — only 'anthropic' and 'google' are route-B providers
    // (decision-log 013: OpenAI not added — its 401s are not CORS-readable)
    expect(isTestedModel('openai', 'gpt-5')).toBe(false)
  })
})
