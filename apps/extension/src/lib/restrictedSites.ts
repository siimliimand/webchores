/**
 * The bundled restricted-site list (change harden-for-public-launch, tasks
 * 2.1 + 2.2): `restricted-sites.json` ships with the extension
 * (src/public is copied verbatim to the package root, same as
 * sample-workflow.json) and is NEVER fetched — updating the list means
 * releasing the extension (design decision 3). Each entry carries its
 * source: the list is curated by hand, and only sites whose public terms
 * explicitly prohibit automated access belong on it.
 *
 * The warning is ADVISORY by design (privacy-compliance spec "Sites known to
 * restrict automation are warned about"): the user MAY proceed — the terms
 * of service make the customer responsible for complying with each site's
 * rules. Matching runs on the REGISTRABLE DOMAIN, so
 * `portal.linkedin.example`-style subdomains and multi-label public
 * suffixes (`www.company.co.uk`) match their base entry without shipping a
 * full Public Suffix List.
 *
 * Everything the panels show or refuse is decided in this module's PURE
 * functions so vitest can pin it in plain Node (the review.ts convention);
 * the one impure piece is the package-file fetch, injected in tests.
 */

/** One entry of the bundled list, as the JSON carries it. */
export interface RestrictedSite {
  domain: string
  source: string
  addedAt: string
  /** Optional human summary of the terms clause; informational only. */
  note?: string
}

/** The parsed file: `{ updatedAt, sites }` — tolerant of a missing date. */
export interface RestrictedSitesList {
  updatedAt: string | null
  sites: RestrictedSite[]
}

/**
 * Public-suffix-style labels that take one extra label under them: a host
 * ending in one of these keeps three labels as its registrable domain
 * (`www.company.co.uk` → `company.co.uk`). A pragmatic subset — the list is
 * matched against it BEFORE the plain two-label rule.
 */
const MULTIPART_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'net.nz',
  'org.nz',
  'com.br',
  'com.mx',
  'co.in',
  'co.za',
  'com.sg',
  'com.hk',
  'com.tr',
  'com.ar',
  'co.il',
])

/**
 * The registrable domain of a hostname: lowercased, trailing dots stripped,
 * leading `www.` ignored, then reduced to the entry-shaped base domain —
 * the last two labels, or the last three when the last two form a known
 * multipart public suffix (`www.company.co.uk` → `company.co.uk`). Ports,
 * paths and schemes never reach this function (callers pass bare
 * hostnames); an IP literal or a shapeless host returns null — it cannot
 * match a domain entry, and honesty beats a guess.
 */
export function registrableDomain(host: string): string | null {
  const value = host.trim().toLowerCase().replace(/\.+$/, '')
  // A pasted URL's scheme/path must never leak in — a bare hostname only.
  if (value === '' || value.includes('/') || value.includes(':') || value.includes('@')) return null
  const labels = value.split('.').filter((label) => label !== '')
  if (labels.length < 2) return null
  // Bare IPv4 (four numeric labels) cannot be a domain.
  if (labels.every((label) => /^\d+$/.test(label))) return null
  if (labels[0] === 'www') labels.shift()
  if (labels.length < 2) return null
  const lastTwo = labels.slice(-2).join('.')
  if (MULTIPART_SUFFIXES.has(lastTwo) && labels.length >= 3) return labels.slice(-3).join('.')
  return lastTwo
}

/** Parses the JSON file defensively: junk entries are dropped, never guessed. */
export function parseRestrictedSites(json: unknown): RestrictedSitesList {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return { updatedAt: null, sites: [] }
  const record = json as { updatedAt?: unknown; sites?: unknown }
  const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : null
  if (!Array.isArray(record.sites)) return { updatedAt, sites: [] }
  const sites: RestrictedSite[] = []
  for (const entry of record.sites) {
    if (typeof entry !== 'object' || entry === null) continue
    const candidate = entry as { domain?: unknown; source?: unknown; addedAt?: unknown; note?: unknown }
    if (typeof candidate.domain !== 'string' || candidate.domain === '') continue
    if (typeof candidate.source !== 'string' || candidate.source === '') continue
    if (typeof candidate.addedAt !== 'string' || candidate.addedAt === '') continue
    sites.push({
      domain: candidate.domain.toLowerCase(),
      source: candidate.source,
      addedAt: candidate.addedAt,
      ...(typeof candidate.note === 'string' && candidate.note !== '' ? { note: candidate.note } : {}),
    })
  }
  return { updatedAt, sites }
}

/**
 * The restricted entry for a site hostname, or null when the site is not on
 * the list: the host's registrable domain is matched EXACTLY against each
 * entry's domain (entries are stored registrable-shaped). The warning fires
 * before any permission request and never blocks (spec: the user MAY
 * proceed).
 */
export function restrictedSiteFor(host: string, list: RestrictedSitesList): RestrictedSite | null {
  const base = registrableDomain(host)
  if (base === null) return null
  return list.sites.find((site) => site.domain === base) ?? null
}

/** The package-root file's runtime URL (api.ts sampleWorkflowUrl convention). */
export function restrictedSitesUrl(getURL: (path: string) => string): string {
  return getURL('restricted-sites.json')
}

/**
 * Fetches and parses the bundled list. The panel caches the result at mount
 * (warnings must not cost an await inside a click — the record/approve
 * clicks are user gestures); a failed read returns the EMPTY list —
 * fail-open, because the warning is advisory and a broken read must never
 * block a recording. Tests inject a fetch seam.
 */
export async function loadRestrictedSites(fetchText: (url: string) => Promise<string>, url: string): Promise<RestrictedSitesList> {
  try {
    return parseRestrictedSites(JSON.parse(await fetchText(url)))
  } catch {
    return { updatedAt: null, sites: [] }
  }
}
