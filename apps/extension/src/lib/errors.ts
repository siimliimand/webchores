/**
 * Typed errors for the extension's lib/ layer. Errors here never carry page
 * content and are safe to serialise into operation replies.
 */

/** Thrown by stubs that later task groups implement (task groups 5–8). */
export class NotImplementedError extends Error {
  readonly code = 'not-implemented' as const

  constructor(what: string) {
    super(`NOT_IMPLEMENTED: ${what} (planned in a later task group)`)
    this.name = 'NotImplementedError'
  }
}

export type StoreErrorCode =
  | 'workflow-not-found'
  | 'version-not-found'
  | 'restore-without-approval'
  | 'outbox-entry-not-found'
  /** add-ratings-and-autonomy: the approval gate refuses while a saved test case is not cached 'pass'. */
  | 'version-gate-blocking'

/** Store invariant violations; `code` is the machine-readable reason. */
export class StoreError extends Error {
  readonly code: StoreErrorCode

  constructor(code: StoreErrorCode, message: string) {
    super(message)
    this.name = 'StoreError'
    this.code = code
  }
}
