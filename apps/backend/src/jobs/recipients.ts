import { eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { user } from '../db/schema.js'

/**
 * Resolves the notification recipient: the account's user email from the
 * Better Auth `user` table. A direct read (not auth.api.*) because Better
 * Auth exposes no server-side "email by id" API usable from a worker; the
 * auth-flow rules (sign-up, sessions, verification) still go through
 * auth.api.* exclusively.
 */
export async function recipientForAccount(db: Db, accountId: string): Promise<string> {
  const [row] = await db.select({ email: user.email }).from(user).where(eq(user.id, accountId)).limit(1)
  if (!row) {
    throw new Error(`no user row for account ${accountId} — cannot resolve notification recipient`)
  }
  return row.email
}
