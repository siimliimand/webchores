# Fixture portal

A small Express server that emulates the five target-site categories of the
product (bank, telecom/utility billing, invoicing SaaS, government filing,
shipping portal) so the extension's Playwright end-to-end tests have a
realistic, controllable target. Everything is in-memory; nothing is persisted.

All pages are plain semantic HTML — roles, labels and aria-names only, **no
test-id attributes** — because the locator engine under test works on
accessibility semantics.

## Run

```sh
pnpm --filter fixtures dev      # tsx watch, http://localhost:8765
pnpm --filter fixtures start    # without watch
```

Environment:

| Variable              | Default | Meaning                          |
| --------------------- | ------- | -------------------------------- |
| `PORT`                | `8765`  | Listen port                      |
| `SESSION_TTL_MINUTES` | `30`    | In-memory session lifetime       |
| `NODE_ENV=test`       | —       | Suppresses the `listen` (tests boot their own server via `createApp()`) |

Credentials: username **`demo`**, password **`hunter2`** (`DEMO_USERNAME` /
`DEMO_PASSWORD` in `src/server.ts`).

## Route map

Every portal route exists twice: normal at the root and **drifted** under
`/drift` (see below). Paths below show the normal mount.

| Path | Purpose | Interpreter rule it exercises |
| --- | --- | --- |
| `GET /signin` | Username + password form | Sign-in detection (password field is a sign-in signal) |
| `POST /signin` | Sets in-memory session cookie; wrong credentials render an error | Sign-in handling; expected-check "text visible" on the error paragraph |
| `POST /signout` | Destroys the session, back to `/signin` | Sign-out detection |
| `GET /` | Redirects to `/statements` or `/signin` | Entry-point navigation |
| `GET /statements` | Statement table ("Month", "Download"), month `<select>` filter + "Search" button that filters client-side; footer "Integrity check files" links to `/files/broken.pdf` and `/files/interrupted.bin` so download-validation targets are reachable as step targets. `?drift=…` serves targeted changed copies for the repair flow — see below | Expected checks "text visible" / "field equals"; locator ranking (label, role, table semantics); repair-flow variants (add-repair-flow task 4.1) |
| `GET /files/statement-<month>.pdf` | **Plain link** download; `Content-Type: application/pdf`, `Content-Disposition: attachment` | Download method 1 (fetch); MIME/size assertions |
| `GET /download/blob` | Page "Export" with button "Export CSV"; builds a `Blob` and triggers `a.download` via an object URL (no server round-trip) | Download method 2 (blob catcher + `chrome.downloads`) |
| `POST /download/form` | **Form post**; the POST response is the PDF as an attachment | Download method 3 (form submit, response capture) |
| `GET /files/broken.pdf` | `Content-Type: application/pdf` but the body is an HTML error page | Download validation failure path (MIME mismatch / unexpected size) |
| `GET /files/interrupted.bin` | Streams 64 KiB of a promised 1 MiB, then destroys the socket 100 ms in | Interrupted download: the step fails, no partial file is reported (task 7.8) |
| `GET /trusted` | Button "Trusted only" reacts only to `isTrusted === true` clicks; synthetic clicks produce the red span "Ignored untrusted event" | "Plain page events only" failure path |
| `GET /captcha` | Fake captcha: `role="checkbox"` aria-label "I am not a robot" + image placeholder; never auto-passes, marks checked 1 s after a click | Failure path when automation is blocked |
| `GET /notices` | Notice table ("Notice", "Summary"), stable item text `Notice #N`; grows on demand — see below | Watch workflows: compare/baseline, `allowEmpty` empty list, container-missing broken page (add-watch-workflows task 5.1) |

`SESSION_TTL_MINUTES` expiry: sessions live in `src/sessions.ts`; a lazy check
plus a periodic sweep drop expired ids, so a signed-in flow starts redirecting
to `/signin` once the TTL passes.

## Statement months

The portal serves the fixed year `2026` (`STATEMENT_MONTHS` in
`src/pages/statements.ts`), months `2026-01` … `2026-12`, displayed as
"January 2026" etc. Each PDF embeds the month label in its title, so file sizes
differ slightly per month.

## Notices page (Watch fixture)

`/notices` (and `/drift/notices`) renders a real `<table>` (caption "Notices",
columns "Notice" and "Summary") whose rows are a Watch workflow's comparable
items. Item text is deterministic: row #N always reads `Notice #N` with the
same fixed summary, never a timestamp, so compare keys are stable across runs
and growing the list only appends higher-numbered rows.

The list is backed by a per-app board (`createNoticesBoard()` in
`src/pages/notices.ts`); every e2e test boots its own portal via
`createApp()`, so boards start fresh at 3 items. Growth mechanism (documented
in the page module's header comment):

| Navigation | Effect |
| --- | --- |
| `GET /notices` | Renders the board's current list (default 3). |
| `GET /notices?items=N` | Renders exactly N items **and remembers N** — one navigation (or `page.request.get`) grows the list for every later plain `/notices` render, including the fixed URL a workflow's navigate step visits. Valid: `0`…`50`; anything else is a `400`. |
| `GET /notices?items=0` | The empty list: container present, zero rows — the `allowEmpty` scenario. |
| `GET /notices?broken=1` | The page without the table container at all — the container-missing broken-page scenario; the board is untouched. |

Driving it from a Watch workflow: navigate to `/notices`, then extract
`css=tbody tr` within `{ "role": "table", "containsText": "Notices" }` (the
caption gives the table its accessible name), then compare. It is a table
source, so a compare step may use `key: ["Notice"]`.

## Repair-flow variants (statements)

`GET /statements?drift=…` (add-repair-flow task 4.1) renders the statements
page with **one targeted mutation per repair path**, built from the same page
source — a workflow recorded on plain `/statements` can be re-pointed at a
changed copy where exactly one thing moved. The variants work under both
mounts (`/statements?drift=…` and `/drift/statements?drift=…`, where the
generic drift rewrite stacks on top). The parameter is a comma-separated list,
so the mutations compose (`?drift=class,button,rows` applies all three); list
order does not matter. Anything unparseable is a `400` ("Invalid drift
parameter"), so a typo fails loudly instead of silently serving the unmutated
page — the notices `?items=` precedent.

| Navigation | Mutation | Repair path it serves |
| --- | --- | --- |
| `?drift=class` | The search button's `class` is renamed `search-button` → `btn-accent`; id, text, type, role and accessible name are untouched, so `role=button[name="Search"]` still resolves — only class-based locators miss. | Safe locator drift the repair can **self-apply**. |
| `?drift=button` | The button's text / accessible name becomes "Find" (the same rename `/drift` applies) and its id `search-button` → `find-button`; the inline filter script is rewired to the new id, so the page still works. `role=button[name="Search"]` misses while `role=button[name="Find"]` exists. | Renamed-control drift → repair becomes a **draft** (or hand-over). |
| `?drift=rows` | Each data row's cells are reordered (Download first, Month second) and each cell's content is wrapped in an extra `<div class="statement-cell">`. Table, caption, header row and `data-month` attributes stay — the table is still found and the filter still works — but row reads pair cells with column headers positionally, so `fields` come back swapped and a compare keyed on "Month" reads the download link instead. | Row-layout drift → **draft** path. |

## Drifted variants

`src/server.ts` mounts the **same router twice**: undrifted at `/`, drifted at
`/drift`. The drift transform (`src/drift.ts`) rewrites the generated HTML just
before it is sent:

- renames **all** `class` attributes (and the matching `<style>` selectors, so
  styling survives);
- changes some visible label text: "Search" → "Find", "Sign in" → "Log in";
- changes some aria-labels: "I am not a robot" → "Confirm human verification",
  "Captcha challenge" → "Verification image";
- moves the first `<main>` button to the end of the page (submit buttons carry
  a `form` attribute, so they still submit);
- wraps the statements table in an extra `<div>`.

Stable on purpose: the "Statements" heading (the sign-in heading is NOT
stable — drift renames it to "Log in"), the "Username" and "Password" labels,
the "Month" filter label and the "Download" links — drifted pages keep valid
flows and exercise the locator fallback paths instead.

## Tests

`src/server.test.ts` (vitest) boots the app on an ephemeral port and exercises:
sign-in/expiry/redirect flows, the three download endpoints' headers and
bodies, `broken.pdf`, the trusted/captcha controls, the drift differences, and
the statements repair-flow variants (each `?drift=` mutation asserted
byte-for-byte against the transformed base page, plus the `?drift=` grammar).
