import { createHmac } from 'node:crypto'

/**
 * Minimal RFC 6238 TOTP (SHA-1, 30s step, 6 digits) for tests — the "user's
 * authenticator app". No dependency: better-auth verifies with the same
 * algorithm against the secret it embeds in the otpauth:// URI.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, '').toUpperCase().replace(/\s/g, '')
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char)
    if (idx === -1) throw new Error(`invalid base32 character: ${char}`)
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

export function totpCode(secretBase32: string, at: number = Date.now(), stepSeconds = 30): string {
  const counter = Math.floor(at / 1000 / stepSeconds)
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0)
  buf.writeUInt32BE(counter % 2 ** 32, 4)
  const hmac = createHmac('sha1', base32Decode(secretBase32)).update(buf).digest()
  const offset = hmac[hmac.length - 1]! & 0x0f
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** 6
  return code.toString().padStart(6, '0')
}

/** Extracts the base32 secret from an otpauth://totp/... URI. */
export function secretFromTotpUri(uri: string): string {
  const secret = new URL(uri).searchParams.get('secret')
  if (!secret) throw new Error(`no secret in TOTP URI: ${uri}`)
  return secret
}
