import { describe, expect, test } from 'vitest'
import { resolveAiChoice } from './aiChoice'

const entry = { apiKey: 'k', model: 'm', addedAt: '2026-01-01T00:00:00.000Z' }

describe('resolveAiChoice', () => {
  test('a new user gets ours', () => {
    expect(resolveAiChoice({}, {})).toBe('hosted')
  })
  test('someone who already had a key keeps it as the choice', () => {
    expect(resolveAiChoice({}, { google: entry })).toBe('google')
    expect(resolveAiChoice({}, { anthropic: entry, google: entry })).toBe('anthropic')
  })
  test('a choice stands, also ours when a key is stored', () => {
    expect(resolveAiChoice({ aiChoice: 'hosted' }, { anthropic: entry })).toBe('hosted')
    expect(resolveAiChoice({ aiChoice: 'google' }, { anthropic: entry, google: entry })).toBe('google')
  })
  test('a chosen key that is gone falls back to ours', () => {
    expect(resolveAiChoice({ aiChoice: 'google' }, { anthropic: entry })).toBe('hosted')
  })
})
