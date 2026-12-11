/**
 * The one-line result (add-guided-builder task 3.3, design decision 3):
 * after the automatic checks, the panel shows ONE line describing what the
 * step did — "Now on 'Monthly reports'. Next time I'll check that this
 * heading appears". PURE formatter over plain data (the action, the page
 * URL it ran on, the expect declaration, the check results) — never page
 * content: the page's words may only appear when the ACTION ITSELF carried
 * them (the expect's own `textVisible`), the same rule the run log applies
 * (log-safe expected values only).
 */

/** The action an executed step ran, as plain data (masked values only). */
export interface ResultLineAction {
  kind: string
  /** The target's outline entry name, or null when unknown. */
  targetName: string | null
  /** A type/select/check's (masked) value, or undefined. */
  value?: string
  expect?: { text?: string; textVisible?: string; urlIncludes?: string }
}

/** What the run observed, as plain data. */
export interface ResultLineFacts {
  /** The page URL after the action. */
  url?: string
  /** True when the action extracted a value (never the value itself). */
  extractedCount?: number
}

/** Shortens a string for the line and quotes it. */
function quoted(text: string, max = 40): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  const short = trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
  return `“${short}”`
}

/** The host+path of a URL, or null when it does not parse (never query/content). */
function placeOf(url: string | undefined): string | null {
  if (url === undefined) return null
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
  } catch {
    return null
  }
}

/**
 * Builds the one-line result: what happened (in action words), then — when
 * the step declared a structured expectation — the promise the draft now
 * carries ("Next time I'll check that …").
 */
export function formatResultLine(action: ResultLineAction, facts: ResultLineFacts): string {
  const target = action.targetName !== null && action.targetName !== '' ? ` ${quoted(action.targetName)}` : ''
  const parts: string[] = []
  switch (action.kind) {
    case 'navigate': {
      const place = placeOf(facts.url)
      parts.push(place === null ? 'Opened the page' : `Now on ${place}`)
      break
    }
    case 'click':
      parts.push(`Clicked${target}`)
      break
    case 'type':
      parts.push(`Typed${target}`)
      break
    case 'select':
      parts.push(`Selected${target}`)
      break
    case 'check':
      parts.push(`Ticked${target}`)
      break
    case 'extract':
      parts.push(facts.extractedCount !== undefined && facts.extractedCount > 0 ? `Read ${facts.extractedCount} value${facts.extractedCount === 1 ? '' : 's'}` : `Read${target}`)
      break
    case 'wait_for':
      parts.push('Waited for the expected result')
      break
    case 'download':
      parts.push(`Started the download${target}`)
      break
    case 'save_page':
      parts.push('Saved a copy of the page')
      break
    default:
      parts.push(`Ran ${action.kind}${target}`)
  }

  const promises: string[] = []
  const expect = action.expect
  if (expect?.textVisible !== undefined && expect.textVisible !== '') {
    promises.push(`I'll check that ${quoted(expect.textVisible)} appears`)
  }
  if (expect?.urlIncludes !== undefined && expect.urlIncludes !== '') {
    promises.push(`I'll check the address contains ${quoted(expect.urlIncludes)}`)
  }
  if (expect?.text !== undefined && expect.text !== '' && promises.length === 0) {
    promises.push(`the check is: ${expect.text}`)
  }
  if (promises.length > 0) parts.push(`Next time — ${promises.join(', and ')}.`)
  return parts.join('. ').replace(/\.\.+/g, '.')
}
