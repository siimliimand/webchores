/**
 * QR rendering for TOTP enrolment: the otpauth URI → a self-contained SVG
 * string (white background baked in, so it stays scannable in dark mode).
 * The encoder is `uqr` — a zero-dependency, browser-and-Node-safe QR
 * generator; this module is the single seam, returns null on any failure
 * instead of half a QR.
 */

import { renderSVG } from 'uqr'

/** The QR image for an otpauth URI; null when the URI is empty or undecodable. */
export function totpUriSvg(uri: string): string | null {
  if (uri === '') return null
  try {
    const svg = renderSVG(uri)
    return svg.includes('<svg') ? svg : null
  } catch {
    return null
  }
}
