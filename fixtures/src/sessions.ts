import { randomUUID } from 'node:crypto'

export interface Session {
  readonly id: string
  readonly username: string
  readonly expiresAt: number
}

export interface SessionStore {
  readonly ttlMinutes: number
  readonly size: number
  create(username: string): Session
  get(id: string): Session | undefined
  destroy(id: string): void
  /** Drop every expired session; returns how many were dropped. */
  sweep(): number
  /** Stop the periodic sweep. Only needed for tests. */
  stop(): void
}

export interface CreateSessionStoreOptions {
  /** Session lifetime in minutes. Defaults to 30. */
  ttlMinutes?: number
  /** Injectable clock so tests can travel past the TTL. */
  now?: () => number
  /** Sweep interval in milliseconds. Defaults to 30 000. */
  sweepIntervalMs?: number
}

export function createSessionStore(
  options: CreateSessionStoreOptions = {},
): SessionStore {
  const ttlMinutes = options.ttlMinutes ?? 30
  const now = options.now ?? Date.now
  const ttlMs = ttlMinutes * 60 * 1000
  const sessions = new Map<string, Session>()

  const timer = setInterval(() => {
    sweep()
  }, options.sweepIntervalMs ?? 30_000)
  // Never keep the process alive just for the sweep.
  timer.unref()

  function sweep(): number {
    const current = now()
    let removed = 0
    for (const [id, session] of sessions) {
      if (session.expiresAt <= current) {
        sessions.delete(id)
        removed += 1
      }
    }
    return removed
  }

  return {
    ttlMinutes,
    get size() {
      return sessions.size
    },
    create(username) {
      const session: Session = {
        id: randomUUID(),
        username,
        expiresAt: now() + ttlMs,
      }
      sessions.set(session.id, session)
      return session
    },
    get(id) {
      const session = sessions.get(id)
      if (session === undefined) return undefined
      if (session.expiresAt <= now()) {
        sessions.delete(id)
        return undefined
      }
      return session
    },
    destroy(id) {
      sessions.delete(id)
    },
    sweep,
    stop() {
      clearInterval(timer)
    },
  }
}
