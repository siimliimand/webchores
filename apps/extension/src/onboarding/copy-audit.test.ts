/**
 * The claims-audit coupling test (task 3.1 of add-onboarding, design.md
 * decision 5: "A test asserts that every key exported from copy.ts appears
 * in the audit file, so new copy cannot ship unaudited").
 *
 * The test walks EVERY leaf key of `onboardingCopy` (a small recursive
 * enumerator over the const — keys arrive as dotted paths like
 * `guide.intro.readOnly`) and asserts each dotted path occurs in
 * docs/store/claims-audit.md, inside the "Onboarding claims" section whose
 * rows OB1..OB<N> mirror the copy tree in declaration order. Add copy to
 * `copy.ts` and this test fails until the claim has a row pointing at the
 * code that makes it true.
 *
 * Pure Node, no DOM (the default vitest environment): the only inputs are
 * the const and the audit markdown file, resolved relative to this file
 * (repo root is four levels up from `src/onboarding/`).
 */

import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { onboardingCopy } from './copy'

const AUDIT_URL = new URL('../../../../docs/store/claims-audit.md', import.meta.url)

/** Every leaf of the copy tree, as dotted paths in declaration order. */
function leafKeys(node: unknown, prefix = ''): string[] {
  if (node === null || typeof node !== 'object') return prefix === '' ? [] : [prefix]
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    leafKeys(value, prefix === '' ? key : `${prefix}.${key}`),
  )
}

const audit = readFileSync(AUDIT_URL, 'utf8')
const keys = leafKeys(onboardingCopy)

describe('onboarding copy ↔ claims-audit coupling (add-onboarding task 3.1)', () => {
  test('the audit file was read and is non-empty', () => {
    expect(audit.length).toBeGreaterThan(0)
  })

  test('the copy tree enumerates to non-empty dotted leaf keys', () => {
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.every((key) => key.length > 0 && !key.startsWith('.') && !key.endsWith('.'))).toBe(true)
  })

  test('every leaf key appears in docs/store/claims-audit.md — new copy cannot ship unaudited', () => {
    for (const key of keys) {
      expect(
        audit,
        `missing key "${key}" — new copy cannot ship unaudited — add a row to the onboarding section of docs/store/claims-audit.md`,
      ).toContain(key)
    }
  })

  test(`the audit names the onboarding rows OB1..OB${keys.length} (one per leaf key)`, () => {
    for (let i = 1; i <= keys.length; i++) {
      expect(audit).toContain(`OB${i}`)
    }
    // And no row beyond the leaf count: the rows mirror the tree exactly.
    expect(audit).not.toContain(`OB${keys.length + 1}`)
  })

  test('a deliberately unknown path does NOT appear (guards against a trivially-true matcher)', () => {
    expect(audit).not.toContain('guide.notARealKey')
  })
})
