import { layout } from './layout.js'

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
}

export function statementsPage(options: StatementsPageOptions): string {
  const monthOptions = STATEMENT_MONTHS.map(
    (month) =>
      `      <option value="${month.id}">${month.label}</option>`,
  ).join('\n')

  const rows = STATEMENT_MONTHS.map(
    (month) =>
      `    <tr data-month="${month.id}"><td>${month.label}</td><td><a href="${options.base}/files/${statementFileName(month.id)}">Download</a></td></tr>`,
  ).join('\n')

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
    <button id="search-button" type="button" class="search-button">Search</button>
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
      var button = document.getElementById('search-button')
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
