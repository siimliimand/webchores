import { layout } from './layout.js'

/**
 * The statements page: the portal's main table page — a month `<select>`
 * filter with a "Search" button that hides non-matching rows client-side, and
 * a 12-month statement table (caption "Monthly statements", columns "Month"
 * and "Download") linking the fixed `/files/statement-<month>.pdf` PDFs.
 *
 * Repair-flow variants (add-repair-flow task 4.1). `GET /statements?drift=`
 * renders THIS page with one or more targeted single-fix mutations applied,
 * so an e2e test can record a workflow on plain `/statements` and re-point it
 * at a changed copy where exactly one thing moved — one variant per repair
 * path (both mounts: `/statements?drift=…` and `/drift/statements?drift=…`,
 * where the generic `/drift` rewrite stacks on top):
 *
 * | Navigation | Mutation | Repair path it serves |
 * | --- | --- | --- |
 * | `?drift=class` | The search button's `class` is renamed (`search-button` → `btn-accent`). Id, text, type, role and accessible name are untouched, so `role=button[name="Search"]` still resolves the same element — only class-based locators miss. | Safe locator drift the repair can SELF-APPLY. |
 * | `?drift=button` | The button's visible text / accessible name becomes "Find" (the same rename the `/drift` mount applies) and its id `search-button` → `find-button`. So `role=button[name="Search"]` misses while `role=button[name="Find"]` exists — something a repair prompt can propose. The inline filter script is rewired to the new id, so the page still works. | Renamed-control drift → repair becomes a DRAFT (or hand-over). |
 * | `?drift=rows` | Each data row's cells are reordered (Download first, Month second) and each cell's content is wrapped in an extra `<div class="statement-cell">`. Table, caption, header row and `data-month` attributes stay, so the table is still found and the filter still works — but cell/header pairing breaks: row reads pair cells with column headers positionally, so `fields` come back swapped and a compare keyed on "Month" reads the download link instead. | Row-layout drift → DRAFT path. |
 *
 * The parameter is a comma-separated list, composable:
 * `?drift=class,button,rows` applies all three at once. It is parsed by
 * `parseStatementsDrifts`, which canonicalizes the order and rejects anything
 * it does not recognize with a 400 — a typo must fail loudly rather than
 * silently serve the unmutated page (the notices `?items=` precedent).
 * Without the parameter the page renders byte-for-byte as it always has.
 *
 * Determinism: every drifted name, label and month is a fixed constant below —
 * no randomness, no timestamps.
 */

/** The targeted mutations `?drift=` accepts, in canonical order. */
export const STATEMENTS_DRIFTS = ['class', 'button', 'rows'] as const

/** One targeted statements-page mutation (add-repair-flow task 4.1). */
export type StatementsDrift = (typeof STATEMENTS_DRIFTS)[number]

/** The search button's renamed class (`?drift=class`). */
export const DRIFTED_BUTTON_CLASS = 'btn-accent'

/** The search button's renamed id (`?drift=button`; the script is rewired too). */
export const DRIFTED_BUTTON_ID = 'find-button'

/** The search button's renamed accessible name (`?drift=button`). */
export const DRIFTED_BUTTON_LABEL = 'Find'

/** The extra per-cell wrapper div's class (`?drift=rows`). */
export const DRIFTED_ROW_CELL_CLASS = 'statement-cell'

/**
 * Parses the `?drift=` query parameter: a comma-separated list of
 * `STATEMENTS_DRIFTS` names, returned in canonical order (so any spelling
 * order of the same set renders identically), duplicates collapsed, or `null`
 * for anything else — a non-string (repeated `?drift=` params yield an array,
 * as with `?items=`), an empty token, or an unknown name.
 */
export function parseStatementsDrifts(raw: unknown): StatementsDrift[] | null {
  if (typeof raw !== 'string') return null
  const tokens = raw.split(',').map((token) => token.trim())
  if (
    tokens.some(
      (token) => !STATEMENTS_DRIFTS.includes(token as StatementsDrift),
    )
  ) {
    return null
  }
  return STATEMENTS_DRIFTS.filter((drift) => tokens.includes(drift))
}

export interface StatementMonth {
  /** Identifier used in URLs and filter values, e.g. `2026-01`. */
  id: string
  /** Human label shown in the table and the filter, e.g. `January 2026`. */
  label: string
}

export const STATEMENT_YEAR = 2026

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

export const STATEMENT_MONTHS: StatementMonth[] = MONTH_NAMES.map(
  (name, index) => ({
    id: `${STATEMENT_YEAR}-${String(index + 1).padStart(2, '0')}`,
    label: `${name} ${STATEMENT_YEAR}`,
  }),
)

export function statementFileName(monthId: string): string {
  return `statement-${monthId}.pdf`
}

export function statementPdfTitle(monthId: string): string {
  const month = STATEMENT_MONTHS.find((candidate) => candidate.id === monthId)
  const label = month?.label ?? monthId
  return `Statement ${label}`
}

export interface StatementsPageOptions {
  base: string
  username: string
  /**
   * Repair-flow variants to apply (add-repair-flow task 4.1); omitted or an
   * empty list renders the page exactly as it always has.
   */
  drift?: readonly StatementsDrift[]
}

export function statementsPage(options: StatementsPageOptions): string {
  const drifts = new Set(options.drift ?? [])
  const classDrift = drifts.has('class')
  const buttonDrift = drifts.has('button')
  const rowsDrift = drifts.has('rows')

  const monthOptions = STATEMENT_MONTHS.map(
    (month) =>
      `      <option value="${month.id}">${month.label}</option>`,
  ).join('\n')

  const rows = STATEMENT_MONTHS.map((month) => {
    const href = `${options.base}/files/${statementFileName(month.id)}`
    if (rowsDrift) {
      // add-repair-flow task 4.1 (rows → DRAFT path): the download cell moves
      // first and each cell's content gains an extra wrapper div, while the
      // header row and `data-month` stay put — the table and the client-side
      // filter keep working, but header/cell pairing (what row reads build
      // their `fields` on) is broken.
      return `    <tr data-month="${month.id}"><td><div class="${DRIFTED_ROW_CELL_CLASS}"><a href="${href}">Download</a></div></td><td><div class="${DRIFTED_ROW_CELL_CLASS}">${month.label}</div></td></tr>`
    }
    return `    <tr data-month="${month.id}"><td>${month.label}</td><td><a href="${href}">Download</a></td></tr>`
  }).join('\n')

  // add-repair-flow task 4.1 (class → SELF-APPLY, button → DRAFT): the two
  // targeted button mutations. `class` renames only the class attribute —
  // id, text and button role stay; `button` renames the accessible name and
  // id — type and role stay, so the element is still a button named "Find".
  const searchButtonId = buttonDrift ? DRIFTED_BUTTON_ID : 'search-button'
  const searchButtonText = buttonDrift ? DRIFTED_BUTTON_LABEL : 'Search'
  const searchButtonClass = classDrift ? DRIFTED_BUTTON_CLASS : 'search-button'

  const body = `  <h1>Statements</h1>
  <section class="account-summary" aria-label="Account summary">
    <dl>
      <dt>Account holder</dt>
      <dd>Demo User</dd>
      <dt>Account number</dt>
      <dd>1234567890</dd>
    </dl>
  </section>
  <div class="filters">
    <label for="month-filter">Month</label>
    <select id="month-filter" name="month">
      <option value="">All months</option>
${monthOptions}
    </select>
    <button id="${searchButtonId}" type="button" class="${searchButtonClass}">${searchButtonText}</button>
  </div>
  <table class="statements-table">
    <caption>Monthly statements</caption>
    <thead>
      <tr><th scope="col">Month</th><th scope="col">Download</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
  <section class="file-checks" aria-label="Integrity check files">
    <h2>Integrity check files</h2>
    <p>Two deliberately broken files for download-validation tests: one whose
    bytes are not what the content type promises, one whose transfer dies
    mid-stream.</p>
    <ul>
      <li><a href="${options.base}/files/broken.pdf" download="broken.pdf">Broken file</a></li>
      <li><a href="${options.base}/files/interrupted.bin" download="interrupted.bin">Interrupted file</a></li>
    </ul>
  </section>
  <section class="security-settings" aria-label="Security settings">
    <h2>Security</h2>
    <p class="hint">Set the verification PIN you are asked for on support calls.</p>
    <div class="field">
      <label for="card-pin">Verification PIN</label>
      <input id="card-pin" name="card-pin" type="text" autocomplete="new-password" inputmode="numeric" maxlength="8">
    </div>
  </section>
  <script>
    (function () {
      var button = document.getElementById('${searchButtonId}')
      var select = document.getElementById('month-filter')
      if (button === null || select === null) return
      var rows = Array.prototype.slice.call(document.querySelectorAll('table tbody tr'))
      button.addEventListener('click', function () {
        var value = select.value
        rows.forEach(function (row) {
          var month = row.getAttribute('data-month')
          row.hidden = value !== '' && month !== value
        })
      })
    })()
  </script>`

  return layout({
    title: 'Statements',
    base: options.base,
    username: options.username,
    body,
  })
}
