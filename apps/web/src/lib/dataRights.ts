/**
 * Pure logic for the Settings "Your data" actions (add-account-data-rights):
 * the typed delete-confirmation phrase, whether a TOTP code is required given
 * the account's two-factor state, content-disposition filename parsing for
 * the export, and the injectable download trigger. Import-safe in plain Node
 * — the DOM trigger only touches `document`/object URLs when actually invoked
 * in the browser, so vitest drives everything with injected fakes.
 */

/** The exact phrase the delete-account form asks the user to type (the backend checks it too). */
export const DELETE_CONFIRMATION_PHRASE = 'delete my account'

/**
 * True when the typed confirmation matches the phrase exactly after trimming
 * the surrounding whitespace — a case change, a doubled space or any other
 * near-miss is rejected, mirroring the server's exact-match rule.
 */
export function isDeletePhraseConfirmed(input: string): boolean {
  return input.trim() === DELETE_CONFIRMATION_PHRASE
}

/** The export / delete forms ask for a TOTP code exactly when 2FA is enrolled. */
export function totpRequired(twoFactorEnabled: boolean | null): boolean {
  return twoFactorEnabled === true
}

/**
 * Reads the download name out of a `content-disposition` header
 * (`attachment; filename="bwa-export-2026-12-09.json"`). Quoted and bare
 * values both parse; null when there is no usable filename — the caller falls
 * back to `exportFallbackFilename` then.
 */
export function parseAttachmentFilename(header: string | null | undefined): string | null {
  if (header === null || header === undefined) return null
  const filename = /filename=("?)([^";]+)\1/.exec(header)?.[2]?.trim()
  return filename !== undefined && filename !== '' ? filename : null
}

/** `bwa-export-<YYYY-MM-DD>.json` — the fallback name (UTC day of `now`). */
export function exportFallbackFilename(now: Date = new Date()): string {
  return `bwa-export-${now.toISOString().slice(0, 10)}.json`
}

/** Drops a blob into the browser's downloads under `filename`. */
export type DownloadTrigger = (blob: Blob, filename: string) => void

/** The browser implementation: object URL → temporary anchor click → revoke. */
export function domDownloadTrigger(): DownloadTrigger {
  return (blob, filename) => {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }
}

/**
 * Saves through the given trigger (tests inject a recording fake; the pages
 * omit it and get the DOM implementation).
 */
export function triggerDownload(
  blob: Blob,
  filename: string,
  trigger: DownloadTrigger = domDownloadTrigger(),
): void {
  trigger(blob, filename)
}
