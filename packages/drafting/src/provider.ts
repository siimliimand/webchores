import type { DraftingTurn } from './turn'

/**
 * The provider interface (design.md decision 1): a provider only moves text —
 * it sends the whole turn list and returns the model's raw reply. Route D
 * (the user is the transport) and route B (Anthropic over fetch) implement
 * this; routes A and C become provider swaps later.
 */
export interface DraftingProvider {
  send(turns: readonly DraftingTurn[]): Promise<string>
}

/** A scripted answer: a fixed string, or a function of the provider's previous reply. */
export type ScriptedAnswer = string | ((previousAnswer: string) => string)

/**
 * The fake provider (no network): returns pre-scripted answers in sequence.
 * Used by unit tests and later by the e2e fixture run (task 5.3).
 */
export class ScriptedDraftingProvider implements DraftingProvider {
  readonly #script: readonly ScriptedAnswer[]
  readonly #sent: DraftingTurn[][] = []
  #nextIndex = 0
  #lastAnswer = ''

  constructor(script: readonly ScriptedAnswer[]) {
    this.#script = [...script]
  }

  /** How many scripted answers were consumed so far. */
  get calls(): number {
    return this.#nextIndex
  }

  /** Every turn list the provider was asked to send, in order. */
  get sentTurns(): readonly (readonly DraftingTurn[])[] {
    return this.#sent
  }

  async send(turns: readonly DraftingTurn[]): Promise<string> {
    this.#sent.push([...turns])
    const entry = this.#script[this.#nextIndex]
    if (entry === undefined) {
      throw new Error(
        `ScriptedDraftingProvider: script ran dry after ${this.#nextIndex} answer(s); add another scripted answer`,
      )
    }
    this.#nextIndex += 1
    this.#lastAnswer = typeof entry === 'function' ? entry(this.#lastAnswer) : entry
    return this.#lastAnswer
  }
}
