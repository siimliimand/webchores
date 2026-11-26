/**
 * QR wrapper tests: the SVG is self-contained, deterministic, and degrades
 * honestly. Pure Node — uqr runs there too (that is why it was chosen).
 */

import { describe, expect, test } from 'vitest'
import { totpUriSvg } from './qr'

const URI = 'otpauth://totp/BWA:ada@x.com?secret=SECRET123&issuer=BWA'

describe('totpUriSvg', () => {
  test('a self-contained SVG with a white background (scannable in dark mode)', () => {
    const svg = totpUriSvg(URI)
    expect(svg).not.toBeNull()
    expect(svg!).toContain('<svg')
    expect(svg!).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(svg!).toContain('fill="white"')
    expect(svg!).toContain('fill="black"')
  })

  test('deterministic — same URI, same image', () => {
    expect(totpUriSvg(URI)).toBe(totpUriSvg(URI))
  })

  test('empty input is null, not an empty image', () => {
    expect(totpUriSvg('')).toBeNull()
  })
})
