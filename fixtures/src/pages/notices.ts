import { layout } from './layout.js'

/**
 * The "notices" page (add-watch-workflows task 5.1): a portal page whose list
 * grows on demand, so Watch end-to-end tests can drive a baseline check, a
 * "one new item" check and an empty-list check against the same fixed URL.
 *
 * Route (both mounts: `/notices` and `/drift/notices`):
 * - `GET /notices` — renders the board's current list (default 3 items).
 * - `GET /notices?items=N` — renders exactly N items AND remembers N on the
 *   per-app board, so later plain `/notices` navigations (the ones a Watch
 *   workflow's fixed navigate step makes) show N too. This is the growth
 *   mechanism: a test grows the list with one navigation or `page.request.get`
 *   to `/notices?items=4`, then triggers the workflow run. Invalid values
 *   (non-numeric, negative, above MAX_NOTICES_COUNT, repeated) are a 400, so a
 *   typo fails loudly instead of silently shrinking the list.
 * - `GET /notices?broken=1` — renders the page WITHOUT the table container at
 *   all (the container-missing broken-page branch); the board is untouched.
 *   `?items=0` is the other branch: the container is present but the list is
 *   empty (an empty inbox that only `allowEmpty: true` accepts).
 *
 * Driving it from a Watch workflow (what the e2e specs should use):
 *     navigate to `/notices`
 *     extract `css=tbody tr` within `{ "role": "table", "containsText": "Notices" }`
 *     compare the extracted rows
 * The table is a real `<table>` (implicit `table` role) named by its caption
 * "Notices" — a table source, so a compare step may use `key: ["Notice"]`.
 *
 * Determinism: item #N always reads `Notice #N` with the same fixed summary
 * (`NOTICE_LABELS` cycle) — never a timestamp or relative time — so the keys a
 * compare step computes are identical across runs, and growing the list only
 * ever APPENDS higher-numbered items without touching the existing ones.
 */

/** The list size a fresh board serves (a `/notices` with no `items` param). */
export const DEFAULT_NOTICES_COUNT = 3

/** Upper bound the `items` parameter accepts; above it the route answers 400. */
export const MAX_NOTICES_COUNT = 50

/** Fixed summaries, cycled by item number — stable text, never a timestamp. */
const NOTICE_LABELS = [
  'Scheduled maintenance',
  'Statement ready',
  'Service update',
  'Security advisory',
  'Product news',
]

/** The fixed summary text of item #N (cycled past the end of `NOTICE_LABELS`). */
export function noticeSummary(number: number): string {
  return NOTICE_LABELS[(number - 1) % NOTICE_LABELS.length] ?? NOTICE_LABELS[0] ?? ''
}

/** Parses the `items` query parameter: 0…MAX_NOTICES_COUNT, or null when invalid. */
export function parseNoticesCount(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  if (value > MAX_NOTICES_COUNT) return null
  return value
}

/**
 * The served list size, per portal instance (each e2e test boots its own
 * `createApp()`, so boards never leak between tests). `?items=N` grows it;
 * `?broken=1` ignores it.
 */
export interface NoticesBoard {
  /** The number of items the page currently renders. */
  readonly count: number
  set(count: number): void
}

export function createNoticesBoard(): NoticesBoard {
  let count = DEFAULT_NOTICES_COUNT
  return {
    get count(): number {
      return count
    },
    set(next: number): void {
      count = next
    },
  }
}

export interface NoticesPageOptions {
  base: string
  /** How many notice items to render; `0` renders the empty list. */
  count: number
  /** When true the table container is missing entirely (broken-page branch). */
  broken?: boolean
}

export function noticesPage(options: NoticesPageOptions): string {
  const hint =
    options.broken === true
      ? '  <p class="hint">Notices are unavailable right now.</p>'
      : options.count === 0
        ? '  <p id="notices-count" class="hint">No notices</p>'
        : `  <p id="notices-count" class="hint">${options.count} notices</p>`

  const rows = Array.from({ length: options.count }, (_item, index) => {
    const number = index + 1
    return `    <tr><td>Notice #${number}</td><td>${noticeSummary(number)}</td></tr>`
  }).join('\n')

  const body = `  <h1>Notices</h1>
${hint}
${
  options.broken === true
    ? ''
    : `  <table class="notices-table">
    <caption>Notices</caption>
    <thead>
      <tr><th scope="col">Notice</th><th scope="col">Summary</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>`
}`

  return layout({ title: 'Notices', base: options.base, body })
}
