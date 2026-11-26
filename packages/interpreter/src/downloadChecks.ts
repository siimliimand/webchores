/**
 * The download step's MIME/size assertions (task 7.6).
 *
 * Pure helpers over a `DownloadOutcome` — no adapter, no chrome. The
 * executor (machine.ts) runs them through the SAME expected-check failure
 * path as the page checks: each check is recorded via `logger.check` and the
 * first failure names itself (`mime`, `minBytes`, `maxBytes`) in the
 * EXPECT_MISMATCH message.
 *
 * MIME semantics:
 * - metadata-only outcomes (the watch method) are checked against the
 *   reported MIME string — header truth, which may lie (design risk: "the
 *   watch method gives metadata only").
 * - byte-captured outcomes (fetch / blob-catch) are ALSO checked against the
 *   bytes when a signature is known for the declared type: an error page
 *   served with `Content-Type: application/pdf` must fail the mime check
 *   (the fixture portal's /files/broken.pdf scenario, baseline "Files are
 *   checked before the run reports success"). Only signatures the format
 *   itself guarantees are used — no generic sniffing, everything else passes
 *   on the reported header.
 */

/** Lowers and strips parameters: `Text/CSV; charset=utf-8` → `text/csv`. */
export function normalizeMime(mime: string): string {
  return mime.split(';')[0]?.trim().toLowerCase() ?? ''
}

/** True when the reported MIME matches the declared one (parameters ignored). */
export function mimeMatchesDeclared(reported: string | undefined, declared: string): boolean {
  if (reported === undefined) return false
  return normalizeMime(reported) === normalizeMime(declared)
}

/** Leading bytes that identify a declared MIME type exactly (no guessing). */
const MIME_SIGNATURES: ReadonlyArray<{ mime: string; prefix: string }> = [
  // The fixture portal's broken.pdf scenario: an HTML body behind a PDF header.
  { mime: 'application/pdf', prefix: '%PDF-' },
]

/**
 * Content-level MIME verification for CAPTURED bytes (fetch / blob-catch).
 * True when no signature is known for the declared type (the header check
 * stands alone); false only on a definite mismatch — a declared PDF that
 * does not start with `%PDF-`.
 */
export function bytesMatchMime(bytes: Uint8Array, declared: string): boolean {
  const wanted = normalizeMime(declared)
  const signature = MIME_SIGNATURES.find((entry) => entry.mime === wanted)
  if (signature === undefined) return true
  const prefix = signature.prefix
  if (bytes.length < prefix.length) return false
  for (let index = 0; index < prefix.length; index++) {
    if (bytes[index] !== prefix.charCodeAt(index)) return false
  }
  return true
}

/** One download assertion's shape: which declared check, and what it needs. */
export interface DownloadAssertionCheck {
  check: 'mime' | 'minBytes' | 'maxBytes'
  passed: boolean
  expected: string
}
