import { describe, expect, test } from 'vitest'
import { buildOutlineTurn, type DraftingTurn } from '@bwa/drafting'
import { SEND_MAX_BYTES, SEND_MAX_MESSAGES, turnsToSend } from './sendTurns'

const outline = (n: number, size = 10): string =>
  `--- OUTLINE DATA BEGIN ---\npage ${n} ${'x'.repeat(size)}\n--- OUTLINE DATA END ---`

/** A session of `asks` AI requests whose last message waits for an answer. */
function session(asks: number, size = 10): DraftingTurn[] {
  const turns: DraftingTurn[] = []
  for (let n = 1; n <= asks; n += 1) {
    turns.push({ role: 'user', content: `${n === 1 ? 'THE RULES\n' : ''}instruction ${n}\n${outline(n, size)}` })
    if (n < asks) turns.push({ role: 'assistant', content: `answer ${n}` })
  }
  return turns
}
const bytes = (turns: DraftingTurn[]): number => new TextEncoder().encode(JSON.stringify(turns)).length

describe('turnsToSend', () => {
  test('a short session goes out unchanged', () => {
    expect(turnsToSend(session(20))).toEqual(session(20))
  })

  test.each([31, 32, 33, 34, 45, 60])('a session of %i AI turns fits the relay and keeps its meaning', (asks) => {
    const sent = turnsToSend(session(asks))
    expect(sent.length).toBeLessThanOrEqual(SEND_MAX_MESSAGES)
    sent.forEach((turn, index) => expect(turn.role).toBe(index % 2 === 0 ? 'user' : 'assistant'))
    expect(sent[0]?.content).toContain('THE RULES')
    expect(sent.at(-1)).toEqual(session(asks).at(-1))
    const all = sent.map((turn) => turn.content).join('\n')
    for (let n = 1; n <= asks; n += 1) expect(all).toContain(`instruction ${n}\n`)
  })

  test('when shortened, only the newest outlines are left', () => {
    const all = turnsToSend(session(40)).map((turn) => turn.content).join('\n')
    expect(all).toContain('page 40 ')
    expect(all).toContain('page 39 ')
    expect(all).not.toContain('page 38 ')
    expect(all).not.toContain('page 1 ')
  })

  test('few but large messages stay below the size limit', () => {
    const sent = turnsToSend(session(28, 24_000))
    expect(bytes(sent)).toBeLessThanOrEqual(SEND_MAX_BYTES)
    expect(sent.at(-1)?.content).toContain('page 28 ')
  })

  test('the outline markers are the ones the drafting package writes', () => {
    const written = buildOutlineTurn({ entries: [] } as unknown as Parameters<typeof buildOutlineTurn>[0]).content
    expect(written).toMatch(/^--- OUTLINE DATA BEGIN ---$/m)
    expect(written).toMatch(/^--- OUTLINE DATA END ---$/m)
  })
})
