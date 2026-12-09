/**
 * Pure data-rights logic tests (add-account-data-rights task 2.2): the typed
 * delete-confirmation phrase, the TOTP-required rule, content-disposition
 * filename parsing and the injectable download trigger. Plain Node — the DOM
 * trigger itself is never invoked here.
 */

import { describe, expect, test } from 'vitest'
import {
  DELETE_CONFIRMATION_PHRASE,
  exportFallbackFilename,
  isDeletePhraseConfirmed,
  parseAttachmentFilename,
  totpRequired,
  triggerDownload,
} from './dataRights'

describe('isDeletePhraseConfirmed', () => {
  test('the exact phrase confirms', () => {
    expect(isDeletePhraseConfirmed(DELETE_CONFIRMATION_PHRASE)).toBe(true)
    expect(isDeletePhraseConfirmed('delete my account')).toBe(true)
  })

  test('surrounding whitespace is trimmed away', () => {
    expect(isDeletePhraseConfirmed('  delete my account ')).toBe(true)
    expect(isDeletePhraseConfirmed('\tdelete my account\n')).toBe(true)
  })

  test('near-misses are rejected, never accepted leniently', () => {
    expect(isDeletePhraseConfirmed('Delete my account')).toBe(false) // capital
    expect(isDeletePhraseConfirmed('delete my  account')).toBe(false) // doubled space
    expect(isDeletePhraseConfirmed('delete my account!')).toBe(false)
    expect(isDeletePhraseConfirmed('delete my accounts')).toBe(false)
    expect(isDeletePhraseConfirmed('delete account')).toBe(false)
    expect(isDeletePhraseConfirmed('')).toBe(false)
    expect(isDeletePhraseConfirmed('   ')).toBe(false)
  })
})

describe('totpRequired', () => {
  test('a code is asked for exactly when 2FA is enrolled (unknown → no field)', () => {
    expect(totpRequired(true)).toBe(true)
    expect(totpRequired(false)).toBe(false)
    expect(totpRequired(null)).toBe(false)
  })
})

describe('parseAttachmentFilename', () => {
  test('the pinned attachment header parses', () => {
    expect(parseAttachmentFilename('attachment; filename="bwa-export-2026-12-09.json"')).toBe(
      'bwa-export-2026-12-09.json',
    )
  })

  test('bare filenames and headers with other parameters parse too', () => {
    expect(parseAttachmentFilename('attachment; filename=bwa-export-2026-12-09.json')).toBe(
      'bwa-export-2026-12-09.json',
    )
    expect(parseAttachmentFilename('attachment; creation-date="Wed, 09 Dec 2026"; filename="x.json"')).toBe(
      'x.json',
    )
  })

  test('no usable filename is null — the caller falls back, never guesses', () => {
    expect(parseAttachmentFilename(null)).toBeNull()
    expect(parseAttachmentFilename(undefined)).toBeNull()
    expect(parseAttachmentFilename('attachment')).toBeNull()
    expect(parseAttachmentFilename('attachment; filename=""')).toBeNull()
    expect(parseAttachmentFilename('attachment; filename="')).toBeNull()
  })
})

describe('exportFallbackFilename', () => {
  test('bwa-export-<UTC YYYY-MM-DD>.json', () => {
    expect(exportFallbackFilename(new Date('2026-12-09T23:30:00Z'))).toBe('bwa-export-2026-12-09.json')
    expect(exportFallbackFilename(new Date('2026-01-05T00:15:00Z'))).toBe('bwa-export-2026-01-05.json')
  })
})

describe('triggerDownload', () => {
  test('hands the blob and filename to the injected trigger — no real DOM', () => {
    const blob = new Blob(['{"about":{}}'], { type: 'application/json' })
    const saved: Array<{ blob: Blob; filename: string }> = []
    triggerDownload(blob, 'bwa-export-2026-12-09.json', (receivedBlob, filename) => {
      saved.push({ blob: receivedBlob, filename })
    })
    expect(saved).toEqual([{ blob, filename: 'bwa-export-2026-12-09.json' }])
  })

  test('the very blob instance given is the one handed over', () => {
    const blob = new Blob(['data'])
    let seen: Blob | null = null
    triggerDownload(blob, 'x.json', (received) => {
      seen = received
    })
    expect(seen).toBe(blob)
  })
})
