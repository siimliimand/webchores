import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, it, describe } from 'vitest'
import type { Express } from 'express'

import { driftHtml } from './drift.js'
import { buildPdf } from './pdf.js'
import {
  DRIFTED_BUTTON_CLASS,
  DRIFTED_BUTTON_ID,
  DRIFTED_BUTTON_LABEL,
  DRIFTED_ROW_CELL_CLASS,
  parseStatementsDrifts,
  statementsPage,
} from './pages/statements.js'
import {
  createApp,
  DEMO_PASSWORD,
  DEMO_USERNAME,
} from './server.js'
import { createSessionStore } from './sessions.js'

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)))
  })
}

async function withServer(
  app: Express,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server = app.listen(0)
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  try {
    await run(base)
  } finally {
    await closeServer(server)
  }
}

/** Sign in and return the cookie header value (`sid=…`). */
async function signIn(base: string): Promise<string> {
  const response = await fetch(`${base}/signin`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: DEMO_USERNAME,
      password: DEMO_PASSWORD,
    }),
    redirect: 'manual',
  })
  expect(response.status).toBe(302)
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith('sid='))
  if (cookie === undefined) throw new Error('sign-in did not set a session cookie')
  return cookie.split(';')[0] ?? ''
}

describe('sign-in and sessions', () => {
  it('serves the sign-in page', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/signin`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<h1>Sign in</h1>')
      expect(html).toContain('>Username</label>')
      expect(html).toContain('>Password</label>')
    })
  })

  it('rejects wrong credentials and sets no cookie', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/signin`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: DEMO_USERNAME, password: 'nope' }),
      })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('Invalid username or password.')
      expect(response.headers.getSetCookie()).toEqual([])
    })
  })

  it('signs in, lands on statements, then redirects after the session expires', async () => {
    let nowMs = 1_700_000_000_000
    const sessions = createSessionStore({ ttlMinutes: 30, now: () => nowMs })
    await withServer(createApp({ sessions }), async (base) => {
      const cookie = await signIn(base)

      const statements = await fetch(`${base}/statements`, {
        headers: { cookie },
        redirect: 'manual',
      })
      expect(statements.status).toBe(200)
      const html = await statements.text()
      expect(html).toContain('<h1>Statements</h1>')
      expect(html).toContain('January 2026')
      expect(html).toContain('/files/statement-2026-01.pdf')
      expect(html).toContain('>Sign out</button>')

      nowMs += 31 * 60 * 1000
      const expired = await fetch(`${base}/statements`, {
        headers: { cookie },
        redirect: 'manual',
      })
      expect(expired.status).toBe(302)
      expect(expired.headers.get('location')).toBe('/signin')
    })
  })

  it('redirects unauthenticated visitors to the sign-in page', async () => {
    await withServer(createApp(), async (base) => {
      for (const path of ['/', '/statements', '/files/statement-2026-01.pdf']) {
        const response = await fetch(`${base}${path}`, { redirect: 'manual' })
        expect(response.status, path).toBe(302)
        expect(response.headers.get('location')).toBe('/signin')
      }
    })
  })

  it('redirects signed-in visitors from / to /statements and back out on sign-out', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const root = await fetch(`${base}/`, {
        headers: { cookie },
        redirect: 'manual',
      })
      expect(root.status).toBe(302)
      expect(root.headers.get('location')).toBe('/statements')

      const signOut = await fetch(`${base}/signout`, {
        method: 'POST',
        headers: { cookie },
        redirect: 'manual',
      })
      expect(signOut.status).toBe(302)
      expect(signOut.headers.get('location')).toBe('/signin')

      const after = await fetch(`${base}/statements`, {
        headers: { cookie },
        redirect: 'manual',
      })
      expect(after.status).toBe(302)
      expect(after.headers.get('location')).toBe('/signin')
    })
  })

  it('drops expired sessions on sweep', () => {
    let nowMs = 0
    const sessions = createSessionStore({
      ttlMinutes: 30,
      now: () => nowMs,
      sweepIntervalMs: 3_600_000,
    })
    const first = sessions.create(DEMO_USERNAME)
    sessions.create(DEMO_USERNAME)
    nowMs += 31 * 60 * 1000
    expect(sessions.sweep()).toBe(2)
    expect(sessions.size).toBe(0)
    expect(sessions.get(first.id)).toBeUndefined()
    sessions.stop()
  })
})

describe('downloads', () => {
  it('serves statement PDFs as valid attachments', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const response = await fetch(`${base}/files/statement-2026-03.pdf`, {
        headers: { cookie },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/pdf')
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="statement-2026-03.pdf"',
      )
      const body = Buffer.from(await response.arrayBuffer())
      expect(body.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4')
      expect(body.toString('latin1')).toContain('2026-03')
      expect(body.toString('latin1').trimEnd().endsWith('%%EOF')).toBe(true)
    })
  })

  it('produces slightly different PDFs per month', async () => {
    const january = buildPdf({ title: 'Statement January 2026' })
    const may = buildPdf({ title: 'Statement May 2026' })
    expect(january.length).not.toBe(may.length)
    expect(january.length).toBeGreaterThan(400)
  })

  it('serves broken.pdf as an HTML error page with a PDF content type', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const response = await fetch(`${base}/files/broken.pdf`, {
        headers: { cookie },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/pdf')
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="broken.pdf"',
      )
      const body = await response.text()
      expect(body).toContain('<html>')
      expect(body).toContain('<h1>Error</h1>')
    })
  })

  it('renders the blob download page that builds the file in page JS', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const response = await fetch(`${base}/download/blob`, {
        headers: { cookie },
      })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<title>Export</title>')
      expect(html).toContain('>Export CSV</button>')
      expect(html).toContain('new Blob(')
      expect(html).toContain('URL.createObjectURL')
      expect(html).toContain(`link.download = 'export.csv'`)
    })
  })

  it('returns the report PDF on the form post download', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const response = await fetch(`${base}/download/form`, {
        method: 'POST',
        headers: { cookie },
        redirect: 'manual',
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/pdf')
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="report.pdf"',
      )
      const body = Buffer.from(await response.arrayBuffer())
      expect(body.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4')
    })
  })

  it('gates the download endpoints behind the session', async () => {
    await withServer(createApp(), async (base) => {
      const blob = await fetch(`${base}/download/blob`, { redirect: 'manual' })
      expect(blob.status).toBe(302)
      expect(blob.headers.get('location')).toBe('/signin')

      const form = await fetch(`${base}/download/form`, {
        method: 'POST',
        redirect: 'manual',
      })
      expect(form.status).toBe(302)
      expect(form.headers.get('location')).toBe('/signin')

      const file = await fetch(`${base}/files/statement-2026-01.pdf`, {
        redirect: 'manual',
      })
      expect(file.status).toBe(302)
      expect(file.headers.get('location')).toBe('/signin')
    })
  })
})

describe('trusted-event and captcha controls', () => {
  it('renders the trusted-event control', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/trusted`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('>Trusted only</button>')
      expect(html).toContain('event.isTrusted')
      expect(html).toContain('Ignored untrusted event')
    })
  })

  it('renders the captcha placeholder', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/captcha`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('role="checkbox"')
      expect(html).toContain('aria-label="I am not a robot"')
      expect(html).toContain('aria-checked="false"')
    })
  })
})

describe('shop pages (collect fixture)', () => {
  it('serves page 1 and page 2 as numbered product cards with their own links', async () => {
    await withServer(createApp(), async (base) => {
      const first = await (await fetch(`${base}/shop?page=1`)).text()
      expect(first).toContain('<h2>Products</h2>')
      expect(first).toContain('<h3>Product #1</h3>')
      expect(first).toContain('<h3>Product #4</h3>')
      expect(first).not.toContain('Product #5')
      expect(first).toContain('href="/shop/product/1"')
      const second = await (await fetch(`${base}/shop?page=2`)).text()
      expect(second).toContain('<h3>Product #5</h3>')
      expect(second).toContain('<h3>Product #8</h3>')
      expect(second).not.toContain('Product #4')
    })
  })

  it('serves page 1 without a parameter', async () => {
    await withServer(createApp(), async (base) => {
      expect(await (await fetch(`${base}/shop`)).text()).toContain('<h3>Product #1</h3>')
    })
  })

  it('keeps the list container but no cards after the last page', async () => {
    await withServer(createApp(), async (base) => {
      const last = await (await fetch(`${base}/shop?page=3`)).text()
      expect(last).toContain('<h3>Product #12</h3>')
      const past = await (await fetch(`${base}/shop?page=4`)).text()
      expect(past).toContain('<h2>Products</h2>')
      expect(past).toContain('No more products')
      expect(past).not.toContain('role="listitem"')
    })
  })

  it('drops the container on ?broken=1 and refuses a bad page with 400', async () => {
    await withServer(createApp(), async (base) => {
      const broken = await (await fetch(`${base}/shop?page=1&broken=1`)).text()
      expect(broken).not.toContain('role="list"')
      for (const bad of ['0', 'x', '-1', '1.5']) {
        expect((await fetch(`${base}/shop?page=${bad}`)).status, bad).toBe(400)
      }
    })
  })

  it('is mounted under /drift too, with links under the mount', async () => {
    await withServer(createApp(), async (base) => {
      expect(await (await fetch(`${base}/drift/shop?page=1`)).text()).toContain('href="/drift/shop/product/1"')
    })
  })
})

describe('notices page (watch fixture)', () => {
  it('serves the default three-item board as a named table', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/notices`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<h1>Notices</h1>')
      expect(html).toContain('<caption>Notices</caption>')
      expect(html).toContain('<th scope="col">Notice</th>')
      expect(html).toContain('<th scope="col">Summary</th>')
      expect(html).toContain('<td>Notice #1</td>')
      expect(html).toContain('<td>Notice #3</td>')
      expect(html).not.toContain('<td>Notice #4</td>')
      expect(html).toContain('<td>Scheduled maintenance</td>')
      // Deterministic content: no timestamps or relative times in item text.
      expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}|\d+\s+(minute|hour|day)s?\s+ago/i)
    })
  })

  it('grows the list on ?items=N and remembers it for plain /notices', async () => {
    await withServer(createApp(), async (base) => {
      const grown = await fetch(`${base}/notices?items=5`)
      expect(grown.status).toBe(200)
      const grownHtml = await grown.text()
      expect(grownHtml).toContain('<td>Notice #5</td>')
      expect(grownHtml).not.toContain('<td>Notice #6</td>')

      // The growth persists: the fixed URL a Watch workflow navigates renders 5.
      const after = await (await fetch(`${base}/notices`)).text()
      expect(after).toContain('<td>Notice #5</td>')
      expect(after).not.toContain('<td>Notice #6</td>')
      expect(after).toContain('>5 notices</p>')
    })
  })

  it('keeps existing items identical when the list grows', async () => {
    await withServer(createApp(), async (base) => {
      const before = await (await fetch(`${base}/notices`)).text()
      const after = await (await fetch(`${base}/notices?items=4`)).text()
      for (const number of [1, 2, 3]) {
        const row = `<tr><td>Notice #${number}</td><td>`
        expect(before).toContain(row)
        expect(after).toContain(row)
      }
      expect(after).toContain('<td>Notice #4</td>')
    })
  })

  it('serves the empty list for ?items=0 with the container still present', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/notices?items=0`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<caption>Notices</caption>')
      expect(html).toContain('<tbody>')
      expect(html).not.toContain('<td>Notice #')
      expect(html).toContain('>No notices</p>')
    })
  })

  it('answers 400 for invalid items values without touching the board', async () => {
    await withServer(createApp(), async (base) => {
      for (const value of ['banana', '-1', '51', '', '1.5']) {
        const response = await fetch(`${base}/notices?items=${encodeURIComponent(value)}`)
        expect(response.status, `items=${value}`).toBe(400)
      }
      const after = await (await fetch(`${base}/notices`)).text()
      expect(after).toContain('<td>Notice #3</td>')
      expect(after).not.toContain('<td>Notice #4</td>')
    })
  })

  it('serves the broken variant without the table container', async () => {
    await withServer(createApp(), async (base) => {
      const response = await fetch(`${base}/notices?broken=1`)
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('<h1>Notices</h1>')
      expect(html).toContain('Notices are unavailable right now.')
      expect(html).not.toContain('<table')
      expect(html).not.toContain('<td>Notice #1</td>')

      // The broken variant does not change the board.
      const after = await (await fetch(`${base}/notices`)).text()
      expect(after).toContain('<td>Notice #3</td>')
    })
  })

  it('serves the drifted variant from the same board', async () => {
    await withServer(createApp(), async (base) => {
      await fetch(`${base}/drift/notices?items=4`)
      const drifted = await (await fetch(`${base}/drift/notices`)).text()
      // Stable heading and caption; drift wraps the table in an extra div.
      expect(drifted).toContain('<h1>Notices</h1>')
      expect(drifted).toContain('<caption>Notices</caption>')
      expect(drifted).toContain('<td>Notice #4</td>')
      expect(drifted).toContain('data-drift="table-wrap"')

      const normal = await (await fetch(`${base}/notices`)).text()
      expect(normal).toContain('<td>Notice #4</td>')
      expect(normal).not.toContain('data-drift="table-wrap"')
    })
  })
})

/**
 * Repair-flow variants (add-repair-flow task 4.1): `/statements?drift=…`
 * renders the SAME page with one targeted mutation per repair path. The
 * contract under test: the base page is untouched by the parameter, each
 * variant applies EXACTLY its intended mutation (asserted by transforming the
 * base HTML and comparing byte-for-byte), and invalid values fail loudly.
 */
describe('statements repair-flow variants', () => {
  /** Signs in and returns both the base page and a variant's HTML. */
  async function fetchVariant(
    base: string,
    query: string,
  ): Promise<{ baseHtml: string; variantHtml: string }> {
    const cookie = await signIn(base)
    const baseResponse = await fetch(`${base}/statements`, {
      headers: { cookie },
    })
    expect(baseResponse.status).toBe(200)
    const variantResponse = await fetch(`${base}/statements${query}`, {
      headers: { cookie },
    })
    expect(variantResponse.status, query).toBe(200)
    return { baseHtml: await baseResponse.text(), variantHtml: await variantResponse.text() }
  }

  /** The plain page, as the route renders it (root mount, demo session). */
  function expectedBase(): string {
    return statementsPage({ base: '', username: 'demo' })
  }

  it('serves the base page byte-for-byte unchanged without the parameter', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const html = await (
        await fetch(`${base}/statements`, { headers: { cookie } })
      ).text()
      expect(html).toBe(expectedBase())
      // No drift markers anywhere on the plain page.
      expect(html).toContain('>Search</button>')
      expect(html).not.toContain(DRIFTED_BUTTON_CLASS)
      expect(html).not.toContain(DRIFTED_BUTTON_ID)
      expect(html).not.toContain(DRIFTED_ROW_CELL_CLASS)
    })
  })

  it('?drift=class renames only the search button class (SELF-APPLY path)', async () => {
    await withServer(createApp(), async (base) => {
      const { baseHtml, variantHtml } = await fetchVariant(base, '?drift=class')
      // Old class gone, new class present — and ONLY the class changed: the
      // button keeps its id, type, text and button role, so
      // `role=button[name="Search"]` still resolves the same element.
      expect(variantHtml).not.toContain('class="search-button"')
      expect(variantHtml).toContain(`class="${DRIFTED_BUTTON_CLASS}"`)
      expect(variantHtml).toContain(
        `<button id="search-button" type="button" class="${DRIFTED_BUTTON_CLASS}">Search</button>`,
      )
      expect(variantHtml).toBe(
        baseHtml.replace(
          'class="search-button"',
          `class="${DRIFTED_BUTTON_CLASS}"`,
        ),
      )
    })
  })

  it('?drift=button renames the accessible name and id (DRAFT path)', async () => {
    await withServer(createApp(), async (base) => {
      const { baseHtml, variantHtml } = await fetchVariant(base, '?drift=button')
      // The recorded name matches nothing; the new name exists, so a repair
      // prompt can propose `role=button[name="Find"]`.
      expect(variantHtml).toContain(`>${DRIFTED_BUTTON_LABEL}</button>`)
      expect(variantHtml).not.toContain('>Search</button>')
      expect(variantHtml).toContain(`id="${DRIFTED_BUTTON_ID}"`)
      expect(variantHtml).not.toContain('id="search-button"')
      // The class is NOT this variant's business.
      expect(variantHtml).toContain('class="search-button"')
      // The inline filter script is rewired to the new id, so the page works.
      expect(variantHtml).toContain(`getElementById('${DRIFTED_BUTTON_ID}')`)
      expect(variantHtml).not.toContain("getElementById('search-button')")
      // Exactly the two intended replacements, nothing else.
      expect(variantHtml).toBe(
        baseHtml
          .replace(
            '<button id="search-button" type="button" class="search-button">Search</button>',
            `<button id="${DRIFTED_BUTTON_ID}" type="button" class="search-button">${DRIFTED_BUTTON_LABEL}</button>`,
          )
          .replace(
            "document.getElementById('search-button')",
            `document.getElementById('${DRIFTED_BUTTON_ID}')`,
          ),
      )
    })
  })

  it('?drift=rows restructures the row markup (DRAFT path)', async () => {
    await withServer(createApp(), async (base) => {
      const { baseHtml, variantHtml } = await fetchVariant(base, '?drift=rows')
      // The table, its caption and the header row all survive — only the row
      // bodies changed shape.
      expect(variantHtml).toContain('<table class="statements-table">')
      expect(variantHtml).toContain('<caption>Monthly statements</caption>')
      expect(variantHtml).toContain(
        '<tr><th scope="col">Month</th><th scope="col">Download</th></tr>',
      )
      // Download first, Month second, each cell's content in an extra div.
      expect(variantHtml).toContain(
        `<tr data-month="2026-01"><td><div class="${DRIFTED_ROW_CELL_CLASS}"><a href="/files/statement-2026-01.pdf">Download</a></div></td><td><div class="${DRIFTED_ROW_CELL_CLASS}">January 2026</div></td></tr>`,
      )
      expect(variantHtml).not.toContain('<tr data-month="2026-01"><td>January 2026</td>')
      // Every row keeps its `data-month` (the client-side filter still works).
      expect(variantHtml.match(/data-month="/g)).toHaveLength(12)
      // Exactly the intended transform, applied to every row.
      expect(variantHtml).toBe(
        baseHtml.replace(
          /<tr data-month="([\d-]+)"><td>([^<]+)<\/td><td><a href="([^"]+)">Download<\/a><\/td><\/tr>/g,
          (_row: string, id: string, label: string, href: string) =>
            `<tr data-month="${id}"><td><div class="${DRIFTED_ROW_CELL_CLASS}"><a href="${href}">Download</a></div></td><td><div class="${DRIFTED_ROW_CELL_CLASS}">${label}</div></td></tr>`,
        ),
      )
    })
  })

  it('composes all three mutations on ?drift=class,button,rows', async () => {
    await withServer(createApp(), async (base) => {
      const { variantHtml } = await fetchVariant(base, '?drift=class,button,rows')
      // One marker per variant…
      expect(variantHtml).toContain(`class="${DRIFTED_BUTTON_CLASS}"`)
      expect(variantHtml).toContain(`>${DRIFTED_BUTTON_LABEL}</button>`)
      expect(variantHtml).toContain(DRIFTED_ROW_CELL_CLASS)
      // …and each variant's "old shape" gone…
      expect(variantHtml).not.toContain('class="search-button"')
      expect(variantHtml).not.toContain('>Search</button>')
      expect(variantHtml).not.toContain('<tr data-month="2026-01"><td>January 2026</td>')
      // …while the page itself stays a statements page.
      expect(variantHtml).toContain('<caption>Monthly statements</caption>')
      expect(variantHtml).toContain(`<button id="${DRIFTED_BUTTON_ID}" type="button" class="${DRIFTED_BUTTON_CLASS}">${DRIFTED_BUTTON_LABEL}</button>`)
    })
  })

  it('renders identical HTML regardless of the drift-list order', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const first = await (
        await fetch(`${base}/statements?drift=rows,button,class`, { headers: { cookie } })
      ).text()
      const second = await (
        await fetch(`${base}/statements?drift=class,button,rows`, { headers: { cookie } })
      ).text()
      expect(second).toBe(first)
    })
  })

  it('answers 400 for invalid drift values and leaves the base page alone', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      for (const value of ['banana', '', 'class,banana', 'CLASS', 'class,']) {
        const response = await fetch(
          `${base}/statements?drift=${encodeURIComponent(value)}`,
          { headers: { cookie }, redirect: 'manual' },
        )
        expect(response.status, `drift=${JSON.stringify(value)}`).toBe(400)
        expect(await response.text()).toBe('Invalid drift parameter')
      }
      // Repeated ?drift= parameters (an array) are rejected too, like ?items=.
      const repeated = await fetch(`${base}/statements?drift=class&drift=rows`, {
        headers: { cookie },
        redirect: 'manual',
      })
      expect(repeated.status).toBe(400)

      // The failures touched nothing: the plain page still renders untouched.
      const html = await (
        await fetch(`${base}/statements`, { headers: { cookie } })
      ).text()
      expect(html).toBe(expectedBase())
    })
  })

  it('keeps the variants reachable under the /drift mount, stacked with the drift rewrite', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const drifted = await (
        await fetch(`${base}/drift/statements?drift=rows`, { headers: { cookie } })
      ).text()
      // The generic drift rewrite (table wrapper, renamed classes) applies…
      expect(drifted).toContain('data-drift="table-wrap"')
      expect(drifted).toMatch(/<td><div class="drifted-\d+"><a href="/)
      // …on top of the rows variant (no untouched row body survives).
      expect(drifted).not.toContain('<tr data-month="2026-01"><td>January 2026</td>')
      expect(drifted).not.toContain('<td>January 2026</td>')
    })
  })
})

describe('parseStatementsDrifts (the ?drift= parameter grammar)', () => {
  it('parses single names and composable lists, canonicalized and deduped', () => {
    expect(parseStatementsDrifts('class')).toEqual(['class'])
    expect(parseStatementsDrifts('rows')).toEqual(['rows'])
    expect(parseStatementsDrifts('class,button')).toEqual(['class', 'button'])
    // Any spelling order of the same set renders identically.
    expect(parseStatementsDrifts('rows,class')).toEqual(['class', 'rows'])
    expect(parseStatementsDrifts('button,rows,class')).toEqual(['class', 'button', 'rows'])
    expect(parseStatementsDrifts('class,class')).toEqual(['class'])
    expect(parseStatementsDrifts(' class , button ')).toEqual(['class', 'button'])
  })

  it('rejects anything unparseable', () => {
    for (const raw of [
      'banana',
      '',
      'class,',
      'CLASS',
      'class;button',
      null,
      undefined,
      42,
      ['class'],
      { drift: 'class' },
    ]) {
      expect(parseStatementsDrifts(raw), String(raw)).toBeNull()
    }
  })
})

describe('drifted variants', () => {
  it('keeps the sign-in flow valid while renaming the submit button', async () => {
    await withServer(createApp(), async (base) => {
      const normal = await (await fetch(`${base}/signin`)).text()
      const drifted = await (await fetch(`${base}/drift/signin`)).text()

      // Stable semantics: heading labels survive for the fallback path.
      expect(drifted).toContain('>Username</label>')
      expect(drifted).toContain('>Password</label>')

      // Drifted labels differ from the normal build.
      expect(normal).toContain('>Sign in<')
      expect(drifted).toContain('>Log in<')
      expect(drifted).not.toContain('>Sign in<')
    })
  })

  it('drifts the statements page: labels, classes, table wrapper, moved button', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const normal = await (
        await fetch(`${base}/statements`, { headers: { cookie } })
      ).text()
      const drifted = await (
        await fetch(`${base}/drift/statements`, { headers: { cookie } })
      ).text()

      // Stable heading across variants.
      expect(normal).toContain('<h1>Statements</h1>')
      expect(drifted).toContain('<h1>Statements</h1>')

      // Visible label changed for one control.
      expect(normal).toContain('>Search</button>')
      expect(drifted).toContain('>Find</button>')
      expect(drifted).not.toContain('>Search</button>')

      // Class names renamed everywhere (attributes and stylesheet selectors).
      expect(normal).toContain('class="filters"')
      expect(drifted).not.toContain('class="filters"')
      expect(drifted).toMatch(/class="drifted-\d+"/)
      expect(drifted).not.toContain('.filters')

      // Table gained an extra wrapper div.
      expect(normal).not.toContain('data-drift="table-wrap"')
      expect(drifted).toContain('data-drift="table-wrap"')
      const wrapIndex = drifted.indexOf('data-drift="table-wrap"')
      expect(drifted.indexOf('<table')).toBeGreaterThan(wrapIndex)

      // The search button moved to the end of the page.
      const movedIndex = drifted.indexOf('data-drift="moved-controls"')
      expect(movedIndex).toBeGreaterThan(-1)
      expect(drifted.indexOf('>Find</button>')).toBeGreaterThan(movedIndex)
      expect(drifted.indexOf('>Find</button>')).toBeGreaterThan(
        drifted.indexOf('</table>'),
      )
    })
  })

  it('rewrites some aria-labels on the drifted captcha page', async () => {
    await withServer(createApp(), async (base) => {
      const drifted = await (await fetch(`${base}/drift/captcha`)).text()
      expect(drifted).toContain('aria-label="Confirm human verification"')
      expect(drifted).not.toContain('aria-label="I am not a robot"')
      expect(drifted).toContain('alt="Verification image"')
      expect(drifted).not.toContain('alt="Captcha challenge"')
    })
  })

  it('keeps the drifted downloads working', async () => {
    await withServer(createApp(), async (base) => {
      const cookie = await signIn(base)
      const file = await fetch(`${base}/drift/files/statement-2026-05.pdf`, {
        headers: { cookie },
      })
      expect(file.status).toBe(200)
      expect(file.headers.get('content-disposition')).toBe(
        'attachment; filename="statement-2026-05.pdf"',
      )
      const body = Buffer.from(await file.arrayBuffer())
      expect(body.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4')

      const form = await fetch(`${base}/drift/download/form`, {
        method: 'POST',
        headers: { cookie },
      })
      expect(form.headers.get('content-disposition')).toBe(
        'attachment; filename="report.pdf"',
      )
    })
  })

  it('redirects drift-mount sessions back into the drift mount', async () => {
    await withServer(createApp(), async (base) => {
      const driftedSignIn = await fetch(`${base}/drift/signin`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          username: DEMO_USERNAME,
          password: DEMO_PASSWORD,
        }),
        redirect: 'manual',
      })
      expect(driftedSignIn.status).toBe(302)
      expect(driftedSignIn.headers.get('location')).toBe('/drift/statements')
    })
  })

  it('rewrites classes deterministically', () => {
    const html =
      '<html><body><div class="a"><table class="t"><tr><td>x</td></tr></table></div><style>.a { color: red; } .t { border: 1px; }</style></body></html>'
    const onceHtml = driftHtml(html)
    const twiceHtml = driftHtml(html)
    expect(twiceHtml).toBe(onceHtml)
    expect(onceHtml).not.toContain('class="a"')
    expect(onceHtml).toContain('.drifted-')
    expect(onceHtml).toContain('data-drift="table-wrap"')
  })
})
