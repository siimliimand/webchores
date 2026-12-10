import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  loadRestrictedSites,
  parseRestrictedSites,
  registrableDomain,
  restrictedSiteFor,
  restrictedSitesUrl,
  type RestrictedSitesList,
} from './restrictedSites'

/**
 * The bundled restricted-site list (harden-for-public-launch tasks 2.1):
 * registrable-domain matching, defensive parsing and the fail-open loader —
 * pinned in plain Node.
 */

const list: RestrictedSitesList = {
  updatedAt: '2026-12-10',
  sites: [
    { domain: 'linkedin.com', source: 'https://www.linkedin.com/legal/user-agreement', addedAt: '2026-12-10' },
    { domain: 'company.co.uk', source: 'https://example.com/terms', addedAt: '2026-12-10' },
  ],
}

describe('registrableDomain', () => {
  it('reduces hosts to their registrable domain', () => {
    expect(registrableDomain('www.linkedin.com')).toBe('linkedin.com')
    expect(registrableDomain('portal.LinkedIn.COM.')).toBe('linkedin.com')
    expect(registrableDomain('deep.sub.linkedin.com')).toBe('linkedin.com')
    expect(registrableDomain('example.com')).toBe('example.com')
  })

  it('keeps three labels for known multipart suffixes', () => {
    expect(registrableDomain('www.company.co.uk')).toBe('company.co.uk')
    expect(registrableDomain('shop.example.com.au')).toBe('example.com.au')
    // A single-label .uk-style host that is NOT a known suffix stays 2-label.
    expect(registrableDomain('notreal.co.uk')).toBe('notreal.co.uk')
  })

  it('answers null for hosts that cannot match a domain entry', () => {
    expect(registrableDomain('')).toBeNull()
    expect(registrableDomain('localhost')).toBeNull()
    expect(registrableDomain('192.168.0.1')).toBeNull()
    expect(registrableDomain('https://linkedin.com/feed')).toBeNull()
    expect(registrableDomain('portal:8080')).toBeNull()
  })
})

describe('parseRestrictedSites', () => {
  it('parses the bundled file shape and drops junk entries', () => {
    const parsed = parseRestrictedSites({
      updatedAt: '2026-12-10',
      sites: [
        { domain: 'linkedin.com', source: 'https://x', addedAt: '2026-12-10', note: 'bots prohibited' },
        { domain: '', source: 'https://x', addedAt: '2026-12-10' }, // no domain
        { domain: 'x.com', addedAt: '2026-12-10' }, // no source
        { domain: 'y.com', source: 'https://y' }, // no addedAt
        'junk',
        null,
      ],
    })
    expect(parsed.updatedAt).toBe('2026-12-10')
    expect(parsed.sites).toEqual([
      { domain: 'linkedin.com', source: 'https://x', addedAt: '2026-12-10', note: 'bots prohibited' },
    ])
  })

  it('never guesses on non-object input', () => {
    expect(parseRestrictedSites(null)).toEqual({ updatedAt: null, sites: [] })
    expect(parseRestrictedSites('junk')).toEqual({ updatedAt: null, sites: [] })
    expect(parseRestrictedSites({ sites: 'nope' })).toEqual({ updatedAt: null, sites: [] })
  })
})

describe('restrictedSiteFor', () => {
  it('matches subdomains of an entry via the registrable domain', () => {
    expect(restrictedSiteFor('www.linkedin.com', list)?.domain).toBe('linkedin.com')
    expect(restrictedSiteFor('linkedin.com', list)?.source).toBe('https://www.linkedin.com/legal/user-agreement')
    expect(restrictedSiteFor('portal.company.co.uk', list)?.domain).toBe('company.co.uk')
  })

  it('does not match look-alikes or unlisted sites', () => {
    expect(restrictedSiteFor('notlinkedin.com', list)).toBeNull()
    expect(restrictedSiteFor('example.org', list)).toBeNull()
    // A DIFFERENT site under a multipart suffix is not the entry.
    expect(restrictedSiteFor('other.co.uk', list)).toBeNull()
  })
})

describe('the bundled restricted-sites.json', () => {
  // The shipped file itself (src/public is copied verbatim to the package
  // root — same mechanism the sample workflow pins). The list rule: only
  // sites whose public terms explicitly prohibit automated access, each
  // with its source URL (design decision 3).
  const shipped = parseRestrictedSites(
    JSON.parse(readFileSync(new URL('../public/restricted-sites.json', import.meta.url), 'utf8')) as unknown,
  )

  it('parses and carries updatedAt + well-formed entries only', () => {
    expect(shipped.updatedAt).toBeTruthy()
    expect(shipped.sites.length).toBeGreaterThan(0)
    for (const site of shipped.sites) {
      expect(site.domain).toMatch(/^[\w.-]+$/)
      expect(site.source.startsWith('https://')).toBe(true)
      expect(site.addedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it('entries are registrable-shaped (they must match what registrableDomain computes)', () => {
    for (const site of shipped.sites) {
      // An entry that is NOT registrable-shaped could never match; the
      // plain two-label reduction of a subdomain must land on the entry.
      expect(registrableDomain(`www.${site.domain}`)).toBe(site.domain)
    }
  })

  it('entries are unique by domain', () => {
    const domains = shipped.sites.map((site) => site.domain)
    expect(new Set(domains).size).toBe(domains.length)
  })
})

describe('loadRestrictedSites', () => {
  it('fetches, parses and returns the list', async () => {
    const loaded = await loadRestrictedSites(async () => JSON.stringify(list), 'chrome-extension://x/restricted-sites.json')
    expect(loaded.sites).toHaveLength(2)
  })

  it('fails OPEN with the empty list — the warning is advisory and never blocks', async () => {
    expect(await loadRestrictedSites(async () => { throw new Error('gone') }, 'x')).toEqual({ updatedAt: null, sites: [] })
    expect(await loadRestrictedSites(async () => 'not json', 'x')).toEqual({ updatedAt: null, sites: [] })
  })

  it('builds the package-root URL through the injected getURL seam', () => {
    expect(restrictedSitesUrl((path) => `chrome-extension://id/${path}`)).toBe('chrome-extension://id/restricted-sites.json')
  })
})
