import { describe, expect, test } from 'vitest'
import { ledDoneOf } from './ledCard'
import type { BuilderPendingProposal, BuilderRanStep } from './store'

const condition = (role: string, name: string, join: 'all' | 'any'): BuilderPendingProposal =>
  ({
    step: 4,
    action: { kind: 'extract', target: 'e1', value: 'cond_1' },
    entry: { id: 'e1', role, name },
    condition: { join, otherwise: 'skip', comparisons: ['TypeScript', 'React'].map((value) => ({ read: 's4', is: 'contains', value })) },
  }) as unknown as BuilderPendingProposal

const met = { conditionMatched: true, extracted: [] } as unknown as BuilderRanStep

describe('the line for a condition', () => {
  test('says "or" when any comparison is enough, and calls the field by its caption', () => {
    expect(ledDoneOf(condition('caption', 'Skills', 'any'), met, {})).toBe('Only items go on where the Skills contains “TypeScript” or the Skills contains “React”. Here it does.')
  })

  test('says "and" when every comparison is needed, and never the extension’s own name for the value', () => {
    expect(ledDoneOf(condition('heading', 'Senior Developer', 'all'), met, {})).toBe('Only items go on where the value contains “TypeScript” and the value contains “React”. Here it does.')
  })
})
