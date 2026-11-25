// @vitest-environment jsdom
/**
 * Locator resolution against the fixture portal's REAL page HTML (task 3.12),
 * complementing `locators.test.ts` (synthetic snippets) with realistic markup.
 *
 * The HTML comes straight from the fixture builders the express router calls
 * (`statementsPage` / `signinPage` in fixtures/src/pages/) and from the same
 * drift rewriter the `/drift` mount applies (`driftHtml` in fixtures/src/drift).
 * They are pure string functions, so no server is booted and no network is
 * touched; `new JSDOM(html)` parses the pages the way a browser would (the
 * inline filter script is present but inert).
 *
 * Baseline mapping (openspec/specs):
 * - workflow-interpreter "Requirement: Locators resolve in ranked order with
 *   warnings" — the DOM side of ranked resolution: on undrifted pages the
 *   PRIMARY (semantic) locator resolves; after the drift rewrite the primary
 *   no longer matches (drift is detectable, never silently tolerated) while a
 *   declared role+new-name or structural locator still does, i.e. the
 *   fallback list has somewhere to fall to.
 * - workflow-schema "Requirement: Locators are an ordered fallback list" —
 *   semantic locators (role=, label=) and the structural css= agree on ONE
 *   target on undrifted markup (the semantic primary suffices), and css=
 *   still finds the drifted table through the extra wrapper div (structural
 *   locators stay the safety net behind the semantic ones).
 * - Open shadow-root piercing (both specs' fallback behaviour, mirrored by
 *   the real adapter injecting into all frames): controls inside an open
 *   shadow root attached to a fixture element resolve for every locator
 *   class, while plain document queries cannot see them.
 *
 * Note on drift + `label=`: the drift rewrite changes the "Search" BUTTON's
 * text ("Search" → "Find"), i.e. its accessible name — not any `<label>`
 * element. `label=` resolves `<label>` elements only, so the renamed control
 * is detected via its role+name locator (`role=button[name=Search]` misses,
 * `role=button[name=Find]` hits); the actually-`<label>`-backed "Month",
 * "Username" and "Password" controls keep resolving through `label=` because
 * drift does not touch them.
 */
import { describe, expect, test } from 'vitest'
import { JSDOM } from 'jsdom'
import { driftHtml } from '../../../fixtures/src/drift'
import { signinPage } from '../../../fixtures/src/pages/signin'
import { statementsPage } from '../../../fixtures/src/pages/statements'
import { resolveLocator } from './locators'

/** Renders a portal page string without executing its inline scripts. */
function pageDocument(html: string): Document {
  return new JSDOM(html).window.document
}

/** Mirrors `GET /statements`: signed in, mounted at the root (`base: ''`). */
const undriftedStatements = (): Document =>
  pageDocument(statementsPage({ base: '', username: 'demo' }))

/** Mirrors `GET /drift/statements`: the router builds with its mount base, then driftHtml rewrites. */
const driftedStatements = (): Document =>
  pageDocument(driftHtml(statementsPage({ base: '/drift', username: 'demo' })))

const undriftedSignin = (): Document => pageDocument(signinPage({ base: '' }))
const driftedSignin = (): Document => pageDocument(driftHtml(signinPage({ base: '/drift' })))

/** The element a locator resolves to on a page document (null when nothing matches). */
function resolved(doc: Document, locator: string): Element | null {
  return resolveLocator(locator, doc)?.element ?? null
}

describe('undrifted fixture pages: the primary semantic locator resolves', () => {
  test('role=button[name=Search] finds the filter button, not the header buttons', () => {
    const doc = undriftedStatements()
    expect(doc.querySelector('.signout-form button')).not.toBeNull() // another button is on the page
    expect(resolved(doc, 'role=button[name=Search]')).toBe(doc.getElementById('search-button'))
  })

  test('month combobox: role+name and label= agree on the SAME select element', () => {
    const doc = undriftedStatements()
    const viaRole = resolved(doc, 'role=combobox[name=Month]')
    const viaLabel = resolved(doc, 'label=Month')
    expect(viaRole).toBe(doc.getElementById('month-filter'))
    expect(viaLabel).toBe(viaRole) // semantic locators converge on one target
  })

  test('the first download link resolves by role+name; role=table finds the table', () => {
    const doc = undriftedStatements()
    expect(resolved(doc, 'role=link[name=Download]')).toBe(doc.querySelector('table tbody a'))
    expect(resolved(doc, 'role=table')).toBe(doc.querySelector('table'))
  })

  test('text=Statements lands on the heading and css=table agrees with role=table', () => {
    const doc = undriftedStatements()
    expect(resolved(doc, 'text=Statements')?.tagName).toBe('H1')
    const viaCss = resolved(doc, 'css=table')
    expect(viaCss).toBe(doc.querySelector('table'))
    expect(viaCss).toBe(resolved(doc, 'role=table')) // structural net never needed, but agrees
  })

  test('sign-in page: Username/Password resolve via label= and role=textbox, submit via role+name', () => {
    const doc = undriftedSignin()
    expect(resolved(doc, 'label=Username')).toBe(doc.getElementById('username'))
    expect(resolved(doc, 'label=Password')).toBe(doc.getElementById('password'))
    expect(resolved(doc, 'role=textbox[name=Username]')).toBe(doc.getElementById('username'))
    expect(resolved(doc, 'role=textbox[name=Password]')).toBe(doc.getElementById('password'))
    expect(resolved(doc, 'role=button[name="Sign in"]')).toBe(
      doc.querySelector('form button[type="submit"]'),
    )
  })
})

describe('drifted fixture pages: primaries fail, declared fallbacks resolve', () => {
  test('renamed filter button: the Search locators miss, role+new-name hits the same element', () => {
    const undrifted = undriftedStatements()
    expect(resolved(undrifted, 'role=button[name=Search]')).toBe(
      undrifted.getElementById('search-button'),
    )

    const doc = driftedStatements()
    // The old name matches nothing anywhere — drift is DETECTABLE.
    expect(resolved(doc, 'role=button[name=Search]')).toBeNull()
    expect(resolved(doc, 'label=Search')).toBeNull()
    expect(resolved(doc, 'text=Search')).toBeNull()
    // The declared role+new-name fallback finds the same control, even though
    // drift moved it (first <main> button) to the end of the page.
    const driftedButton = doc.getElementById('search-button')
    expect(driftedButton?.closest('[data-drift="moved-controls"]')).not.toBeNull()
    expect(resolved(doc, 'role=button[name=Find]')).toBe(driftedButton)
    expect(resolved(doc, 'text=Find')).toBe(driftedButton)
    // Buttons drift did not touch keep resolving (the header form has no class
    // selector anymore — drift renames classes — so select it structurally).
    expect(resolved(doc, 'role=button[name="Sign out"]')).toBe(doc.querySelector('header form button'))
  })

  test('wrapped table: css= finds it through the extra wrapper; stable semantics survive', () => {
    const doc = driftedStatements()
    const wrapper = doc.querySelector('[data-drift="table-wrap"]')
    const table = doc.querySelector('table')
    expect(wrapper).not.toBeNull()
    expect(wrapper?.contains(table ?? null)).toBe(true)
    expect(resolved(doc, 'css=table')).toBe(table) // structural locator hops the wrapper
    expect(resolved(doc, 'role=table')).toBe(table) // implicit table role is wrapper-agnostic
    // Semantics drift leaves alone still resolve on the drifted page.
    expect(resolved(doc, 'role=combobox[name=Month]')).toBe(doc.getElementById('month-filter'))
    expect(resolved(doc, 'label=Month')).toBe(doc.getElementById('month-filter'))
    expect(resolved(doc, 'role=link[name=Download]')).toBe(doc.querySelector('table tbody a'))
    expect(resolved(doc, 'text=Statements')?.tagName).toBe('H1') // heading is stable on purpose
  })

  test('moved + renamed submit button: the Sign in locators miss, role+new-name finds it at the end', () => {
    const doc = driftedSignin()
    // "Sign in" → "Log in" (button AND heading): old locators match nothing.
    expect(resolved(doc, 'role=button[name="Sign in"]')).toBeNull()
    expect(resolved(doc, 'text=Sign in')).toBeNull()
    // The submit button now lives outside the form, at the end of the page —
    // locators are tree-position independent, so it still resolves.
    const moved = doc.querySelector('[data-drift="moved-controls"] button')
    expect(moved).not.toBeNull()
    expect(resolved(doc, 'role=button[name="Log in"]')).toBe(moved)
    expect(resolved(doc, 'text=Log in')).not.toBeNull()
    // Labels drift did not touch keep working on the drifted page.
    expect(resolved(doc, 'label=Username')).toBe(doc.getElementById('username'))
    expect(resolved(doc, 'label=Password')).toBe(doc.getElementById('password'))
  })
})

describe('open shadow roots attached to fixture elements are pierced', () => {
  test('role+name and css= pierce into an open shadow root; light-DOM resolution is unaffected', () => {
    const doc = undriftedStatements()
    const host = doc.querySelector('section[aria-label="Account summary"]')
    expect(host).not.toBeNull()
    const shadow = (host as HTMLElement).attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button class="shadow-filter">Shadow filter</button>'
    const shadowButton = shadow.querySelector('button')

    // Plain document queries cannot see shadow content; the deep query must.
    expect(doc.querySelector('button.shadow-filter')).toBeNull()
    expect(resolved(doc, 'role=button[name="Shadow filter"]')).toBe(shadowButton)
    expect(resolved(doc, 'css=button.shadow-filter')).toBe(shadowButton)
    // The extra shadow tree does not disturb resolution in the light DOM.
    expect(resolved(doc, 'role=button[name=Search]')).toBe(doc.getElementById('search-button'))
    expect(resolved(doc, 'label=Month')).toBe(doc.getElementById('month-filter'))
  })
})
