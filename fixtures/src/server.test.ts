import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, it, describe } from 'vitest'
import type { Express } from 'express'

import { driftHtml } from './drift.js'
import { buildPdf } from './pdf.js'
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
