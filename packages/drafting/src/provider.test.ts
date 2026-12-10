import { describe, expect, test } from 'vitest'
import { ScriptedDraftingProvider, type DraftingProvider } from './provider'
import type { DraftingTurn } from './turn'

const firstTurn: DraftingTurn = { role: 'user', content: 'first request' }

describe('ScriptedDraftingProvider', () => {
  test('returns pre-scripted answers in sequence', async () => {
    const provider = new ScriptedDraftingProvider(['answer one', 'answer two'])
    await expect(provider.send([firstTurn])).resolves.toBe('answer one')
    await expect(provider.send([firstTurn, { role: 'assistant', content: 'answer one' }])).resolves.toBe('answer two')
    expect(provider.calls).toBe(2)
  })

  test('satisfies the DraftingProvider interface', () => {
    const provider: DraftingProvider = new ScriptedDraftingProvider(['x'])
    expect(typeof provider.send).toBe('function')
  })

  test('function entries receive the previous answer', async () => {
    const provider = new ScriptedDraftingProvider(['v1', (previous) => `${previous} + revision`])
    await provider.send([firstTurn])
    await expect(provider.send([firstTurn])).resolves.toBe('v1 + revision')
  })

  test('the first call passes an empty previous answer', async () => {
    const provider = new ScriptedDraftingProvider([(previous) => `prev was "${previous}"`])
    await expect(provider.send([firstTurn])).resolves.toBe('prev was ""')
  })

  test('throws a clear error when the script runs dry', async () => {
    const provider = new ScriptedDraftingProvider(['only one'])
    await provider.send([firstTurn])
    await expect(provider.send([firstTurn])).rejects.toThrow('script ran dry after 1 answer(s)')
  })

  test('records every turn list it was asked to send', async () => {
    const provider = new ScriptedDraftingProvider(['a'])
    const turns: DraftingTurn[] = [firstTurn, { role: 'assistant', content: 'earlier reply' }]
    await provider.send(turns)
    expect(provider.sentTurns).toEqual([turns])
  })
})
