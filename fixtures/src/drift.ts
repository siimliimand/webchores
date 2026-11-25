/**
 * Rewrite the portal's own generated HTML into a "drifted" variant: same pages,
 * same behaviour, but the CSS class names, some visible labels, some aria-labels
 * and the element layout no longer match the normal build. This exercises the
 * locator engine's fallback paths instead of its happy path.
 */

const TEXT_REWRITES: ReadonlyArray<readonly [from: string, to: string]> = [
  ['>Search<', '>Find<'],
  ['>Sign in<', '>Log in<'],
]

const ATTRIBUTE_REWRITES: ReadonlyArray<readonly [from: string, to: string]> = [
  ['aria-label="I am not a robot"', 'aria-label="Confirm human verification"'],
  ['alt="Captcha challenge"', 'alt="Verification image"'],
]

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function driftHtml(html: string): string {
  let out = html

  // Give the first table an extra wrapper level so structural locators gain one hop.
  out = out.replace(
    /<table[\s\S]*?<\/table>/,
    (table) => `<div class="table-wrap" data-drift="table-wrap">${table}</div>`,
  )

  // Relocate the first button inside <main> to the end of the page.
  const mainStart = out.indexOf('<main>')
  const mainEnd = out.indexOf('</main>')
  if (mainStart !== -1 && mainEnd !== -1) {
    const main = out.slice(mainStart, mainEnd)
    const button = /<button[^>]*>[^<]*<\/button>/.exec(main)
    if (button !== null) {
      const mainWithoutButton = main.replace(button[0], '')
      out = out.slice(0, mainStart) + mainWithoutButton + out.slice(mainEnd)
      out = out.replace(
        '</body>',
        `<div class="moved-controls" data-drift="moved-controls">${button[0]}</div>\n</body>`,
      )
    }
  }

  for (const [from, to] of TEXT_REWRITES) out = out.split(from).join(to)
  for (const [from, to] of ATTRIBUTE_REWRITES) out = out.split(from).join(to)

  // Rename every class in the attributes, then the matching selectors in <style>
  // so drifted pages keep their styling even though no class name survives.
  const classes = new Set<string>()
  for (const match of out.matchAll(/class="([^"]*)"/g)) {
    const value = match[1]
    if (value === undefined) continue
    for (const name of value.split(/\s+/)) {
      if (name !== '') classes.add(name)
    }
  }
  const mapping = new Map<string, string>()
  let index = 0
  for (const name of classes) {
    index += 1
    mapping.set(name, `drifted-${index}`)
  }

  out = out.replace(/class="([^"]*)"/g, (_all, value: string) => {
    const renamed = value
      .split(/\s+/)
      .map((name) => mapping.get(name) ?? name)
      .join(' ')
    return `class="${renamed}"`
  })

  out = out.replace(/<style>([\s\S]*?)<\/style>/, (_all, css: string) => {
    let rewritten = css
    const names = [...mapping.keys()].sort((a, b) => b.length - a.length)
    for (const name of names) {
      const renamed = mapping.get(name)
      if (renamed === undefined) continue
      rewritten = rewritten.replace(
        new RegExp(`\\.${escapeRegExp(name)}(?![\\w-])`, 'g'),
        `.${renamed}`,
      )
    }
    return `<style>${rewritten}</style>`
  })

  return out
}
