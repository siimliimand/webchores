/**
 * Sign-in page detection for capture suspension (task 2.10, design decision 10).
 *
 * Signing in during a recording is NOT recorded — not the password, not the
 * username, nothing from those pages. This module answers "is the current
 * page a sign-in page?" with the SAME signals the runner uses, so capture
 * suspension and the runner's sign-in handling cannot drift apart: it calls
 * the runner's own page-side probe (`content/inpageCore.ts`
 * `hasSignInSignalInDocument`, task 6.1) DIRECTLY instead of re-implementing
 * it.
 *
 * The signals (all DOM-side, from `hasSignInSignalInDocument`):
 * - a visible `input[type=password]`,
 * - a visible field with a sign-in `autocomplete` hint
 *   (`current-password`, `username`, `email`),
 * - a form whose action/id/name suggests sign-in
 *   (`/login|signin|sign-in|log-in|logon|auth/i`).
 *
 * Design decision 10's third signal ("a sign-in provider outside the
 * workflow's sites") needs the workflow's granted-domains list and the page
 * URL — that is host-side and belongs to the recording session, not to this
 * frame-local probe. The bias matches the runner's probe: towards matching.
 * For capture the direction is safe by construction — a false "sign-in"
 * suspends recording needlessly for a moment; a missed one would record
 * credentials, which must never happen.
 */

import { hasSignInSignalInDocument } from '../content/inpageCore'

/** True when the page looks like a sign-in page under the runner's signals. */
export function isSignInPage(doc: Document): boolean {
  return hasSignInSignalInDocument(doc).present
}
