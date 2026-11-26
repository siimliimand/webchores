/**
 * Chrome-runtime accessors that are safe outside the extension runtime:
 * unit tests and the host's pure seams run without `chrome`, and every
 * caller treats `undefined` as "omit the field" (the sign-in-email extId,
 * for one). Keep this module chrome-only facts; behavior lives in deps.
 */

/** This installation's extension id, when running inside Chrome. */
export function runtimeId(): string | undefined {
  const g = globalThis as { chrome?: { runtime?: { id?: string } } }
  return g.chrome?.runtime?.id
}
