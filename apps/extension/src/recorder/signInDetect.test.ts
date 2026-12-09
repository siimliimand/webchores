// @vitest-environment jsdom
/**
 * Sign-in page detection tests (task 2.10): the capture-side probe must
 * agree with the runner's signals. The positive fixtures copy the
 * representative markup of `fixtures/src/pages/signin.ts` (the fixture
 * portal's sign-in page); the negative ones copy
 * `fixtures/src/pages/statements.ts` (the signed-in portal). The markup is
 * COPIED, not imported: the fixtures package is not an extension
 * dependency, and these tests pin the exact shapes the detector sees.
 */

import { describe, expect, test } from 'vitest'
import { isSignInPage } from './signInDetect'

function docWith(html: string): Document {
  const doc = document.implementation.createHTMLDocument('test')
  doc.body.innerHTML = html
  return doc
}

/** The body of the fixture portal's sign-in page (fixtures/src/pages/signin.ts). */
const SIGNIN_BODY = `<h1>Sign in</h1>
<form id="signin-form" class="signin-form" method="POST" action="/signin">
  <div class="field">
    <label for="username">Username</label>
    <input id="username" name="username" type="text" autocomplete="username" required>
  </div>
  <div class="field">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
  </div>
  <button type="submit" form="signin-form">Sign in</button>
</form>`

/** The body of the fixture portal's statements page (fixtures/src/pages/statements.ts), signed in. */
const STATEMENTS_BODY = `<h1>Statements</h1>
<section class="account-summary" aria-label="Account summary">
  <dl><dt>Account holder</dt><dd>Demo User</dd></dl>
</section>
<div class="filters">
  <label for="month-filter">Month</label>
  <select id="month-filter" name="month"><option value="">All months</option></select>
  <button id="search-button" type="button" class="search-button">Search</button>
</div>
<table class="statements-table">
  <tbody>
    <tr data-month="2026-03"><td>March 2026</td><td><a href="/files/statement-2026-03.pdf">Download</a></td></tr>
  </tbody>
</table>`

describe('isSignInPage', () => {
  test('the fixture portal sign-in page is a sign-in page (password + autocomplete + form id)', () => {
    expect(isSignInPage(docWith(SIGNIN_BODY))).toBe(true)
  })

  test('the signed-in statements page is not', () => {
    expect(isSignInPage(docWith(STATEMENTS_BODY))).toBe(false)
  })

  test('a visible password field alone is enough', () => {
    expect(isSignInPage(docWith('<form><input type="password" name="pw"/></form>'))).toBe(true)
  })

  test('a hidden password field is NOT enough (only what renders counts — the runner probe\u2019s rule)', () => {
    // Visibility needs a view (the probe checks getComputedStyle through the
    // document's defaultView): attach to the live jsdom document, exactly
    // like content/inpageCore.test.ts does for the same probe.
    const host = document.createElement('div')
    host.innerHTML = '<input type="password" style="display:none"/>'
    document.body.appendChild(host)
    try {
      expect(isSignInPage(document)).toBe(false)
      host.innerHTML = '<input type="password"/>'
      expect(isSignInPage(document)).toBe(true)
    } finally {
      host.remove()
    }
  })

  test('a username autocomplete hint is enough even without a password field (username must not be recorded either)', () => {
    expect(isSignInPage(docWith('<form><input type="text" autocomplete="username"/></form>'))).toBe(true)
  })

  test('the sign-out form does not trip the detector (signout \u2284 signin markers)', () => {
    const doc = docWith('<form class="signout-form" method="POST" action="/signout"><button type="submit">Sign out</button></form>')
    expect(isSignInPage(doc)).toBe(false)
  })
})
