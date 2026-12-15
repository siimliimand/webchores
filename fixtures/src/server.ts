import express from 'express'
import type {
  Express,
  NextFunction,
  Request,
  RequestHandler,
  Response,
  Router,
} from 'express'

import { driftHtml } from './drift.js'
import { buildPdf } from './pdf.js'
import {
  captchaPage,
  createNoticesBoard,
  downloadBlobPage,
  downloadFormPage,
  noticesPage,
  parseNoticesCount,
  parseStatementsDrifts,
  saveTextFramePage,
  parseShopPage,
  saveTextPage,
  shopPage,
  signinPage,
  statementFileName,
  statementPdfTitle,
  statementsPage,
  trustedPage,
  type StatementsDrift,
} from './pages/index.js'
import { createSessionStore, type SessionStore } from './sessions.js'

export const DEMO_USERNAME = 'demo'
export const DEMO_PASSWORD = 'hunter2'
export const SESSION_COOKIE = 'sid'

/**
 * The interrupted download route's timing (task 7.8): announce 1 MiB, send
 * 64 KiB, destroy the socket 100 ms later — Chrome reports the download
 * interrupted with a partial file, and the transfer is slow enough to lose
 * deterministically against the destroy.
 */
const INTERRUPTED_TOTAL_BYTES = 1024 * 1024
const INTERRUPTED_PARTIAL_BYTES = 64 * 1024
const INTERRUPTED_DESTROY_AFTER_MS = 100

export interface CreateAppOptions {
  /** Replace the session store; tests inject one with a controllable clock. */
  sessions?: SessionStore
  /** Session lifetime in minutes. Defaults to `SESSION_TTL_MINUTES` env or 30. */
  sessionTtlMinutes?: number
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return undefined
}

function formField(body: unknown, key: string): string {
  if (typeof body !== 'object' || body === null) return ''
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function signedInUsername(req: Request, sessions: SessionStore): string | undefined {
  const sid = readCookie(req, SESSION_COOKIE)
  return sid === undefined ? undefined : sessions.get(sid)?.username
}

/**
 * Build the fixture portal. The same router is mounted twice: undrifted at `/`
 * and passed through the drift HTML rewriter at `/drift`.
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const ttlMinutes =
    options.sessionTtlMinutes ??
    Number(process.env.SESSION_TTL_MINUTES ?? 30)
  const sessions =
    options.sessions ??
    createSessionStore({ ttlMinutes: Number.isFinite(ttlMinutes) ? ttlMinutes : 30 })

  const app = express()
  app.disable('x-powered-by')
  app.use(express.urlencoded({ extended: false }))
  app.set('sessions', sessions)
  // The notices board (add-watch-workflows task 5.1): one per portal, shared by
  // both mounts, so `/notices?items=N` grows what every later `/notices` and
  // `/drift/notices` render. Each e2e test boots its own app, so boards never
  // leak between tests.
  const noticesBoard = createNoticesBoard()

  function buildRouter(drifted: boolean): Router {
    const router = express.Router()

    function sendPage(res: Response, html: string): void {
      res.type('html').send(drifted ? driftHtml(html) : html)
    }

    const requireSession: RequestHandler = (
      req,
      res,
      next: NextFunction,
    ): void => {
      const username = signedInUsername(req, sessions)
      if (username === undefined) {
        res.redirect(`${req.baseUrl}/signin`)
        return
      }
      res.locals.username = username
      next()
    }

    router.get('/', (req, res) => {
      const username = signedInUsername(req, sessions)
      res.redirect(
        `${req.baseUrl}${username === undefined ? '/signin' : '/statements'}`,
      )
    })

    router.get('/signin', (req, res) => {
      if (signedInUsername(req, sessions) !== undefined) {
        res.redirect(`${req.baseUrl}/statements`)
        return
      }
      sendPage(res, signinPage({ base: req.baseUrl }))
    })

    router.post('/signin', (req, res) => {
      const username = formField(req.body, 'username')
      const password = formField(req.body, 'password')
      if (username !== DEMO_USERNAME || password !== DEMO_PASSWORD) {
        sendPage(
          res,
          signinPage({
            base: req.baseUrl,
            error: 'Invalid username or password.',
          }),
        )
        return
      }
      const session = sessions.create(username)
      res.cookie(SESSION_COOKIE, session.id, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: sessions.ttlMinutes * 60 * 1000,
      })
      res.redirect(`${req.baseUrl}/statements`)
    })

    router.post('/signout', (req, res) => {
      const sid = readCookie(req, SESSION_COOKIE)
      if (sid !== undefined) sessions.destroy(sid)
      res.clearCookie(SESSION_COOKIE, { path: '/' })
      res.redirect(`${req.baseUrl}/signin`)
    })

    /**
     * The statements page, plus the repair-flow variants (add-repair-flow
     * task 4.1): `?drift=` takes a comma-separated list of targeted mutations
     * (`class`, `button`, `rows` — one per repair path) applied to an
     * otherwise untouched page, so an e2e test records a workflow on plain
     * `/statements` and re-points it at the changed copy with only the
     * intended mutation. The list is composable (`?drift=class,button,rows`);
     * anything unparseable is a 400 so a typo fails loudly instead of serving
     * the unmutated page. See src/pages/statements.ts for the per-variant
     * contract. The variants work under both mounts (under `/drift` the
     * generic drift rewrite stacks on top).
     */
    router.get('/statements', requireSession, (req, res) => {
      const rawDrift = req.query.drift
      const drifts: StatementsDrift[] | null =
        rawDrift === undefined ? [] : parseStatementsDrifts(rawDrift)
      if (drifts === null) {
        res.status(400).send('Invalid drift parameter')
        return
      }
      sendPage(
        res,
        statementsPage({
          base: req.baseUrl,
          username: String(res.locals.username ?? ''),
          drift: drifts,
        }),
      )
    })

    router.get('/download/blob', requireSession, (req, res) => {
      sendPage(
        res,
        downloadBlobPage({ username: String(res.locals.username ?? '') }),
      )
    })

    router.get('/download/form', requireSession, (req, res) => {
      sendPage(
        res,
        downloadFormPage({
          base: req.baseUrl,
          username: String(res.locals.username ?? ''),
        }),
      )
    })

    router.post('/download/form', requireSession, (req, res) => {
      res.type('application/pdf')
      res.setHeader('Content-Disposition', 'attachment; filename="report.pdf"')
      res.send(
        buildPdf({
          title: 'Monthly report',
          body: 'Generated by the fixture portal form post.',
        }),
      )
    })

    router.get('/files/:name', requireSession, (req, res) => {
      const param = req.params.name
      const name = typeof param === 'string' ? param : ''
      const statement = /^statement-(\d{4}-\d{2})\.pdf$/.exec(name)
      const monthId = statement?.[1]
      if (monthId !== undefined) {
        res.type('application/pdf')
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${statementFileName(monthId)}"`,
        )
        res.send(
          buildPdf({
            title: statementPdfTitle(monthId),
            body: `Statement download fixture for ${monthId}.`,
          }),
        )
        return
      }
      if (name === 'broken.pdf') {
        // Content type promises a PDF, the body is an HTML error page.
        // Sent as bytes so express does not append a text charset.
        res.type('application/pdf')
        res.setHeader('Content-Disposition', 'attachment; filename="broken.pdf"')
        res.send(Buffer.from('<html><body><h1>Error</h1></body></html>', 'utf8'))
        return
      }
      if (name === 'interrupted.bin') {
        // Task 7.8: a download that starts, streams some bytes, and then has
        // the connection destroyed mid-transfer — Chrome reports the
        // download interrupted (partial file). Announce the full length so
        // Chrome knows it never got everything.
        res.type('application/octet-stream')
        res.setHeader('Content-Disposition', 'attachment; filename="interrupted.bin"')
        res.setHeader('Content-Length', String(INTERRUPTED_TOTAL_BYTES))
        res.flushHeaders()
        res.write(Buffer.alloc(INTERRUPTED_PARTIAL_BYTES))
        const socket = req.socket
        setTimeout(() => {
          socket.destroy()
        }, INTERRUPTED_DESTROY_AFTER_MS)
        return
      }
      res.status(404).send('Not found')
    })

    router.get('/trusted', (req, res) => {
      sendPage(res, trustedPage())
    })

    /**
     * The notices page (task 5.1). Growth mechanism: `?items=N` renders N items
     * AND remembers N on the board (see src/pages/notices.ts for the full
     * contract); `?broken=1` drops the table container for the broken-page
     * branch. No session requirement — the Watch specs exercise compare,
     * baseline and broken-page paths, not sign-in.
     */
    router.get('/notices', (req, res) => {
      const rawItems = req.query.items
      if (rawItems !== undefined) {
        const parsed = parseNoticesCount(rawItems)
        if (parsed === null) {
          res.status(400).send('Invalid items parameter')
          return
        }
        noticesBoard.set(parsed)
      }
      sendPage(
        res,
        noticesPage({
          base: req.baseUrl,
          count: noticesBoard.count,
          broken: req.query.broken === '1',
        }),
      )
    })

    /**
     * The shop (add-workflow-memory task 7.1): numbered product pages and an
     * empty page after the last (see src/pages/shop.ts). No session needed.
     */
    router.get('/shop', (req, res) => {
      const page = parseShopPage(req.query.page)
      if (page === null) {
        res.status(400).send('Invalid page parameter')
        return
      }
      sendPage(res, shopPage({ base: req.baseUrl, page, broken: req.query.broken === '1' }))
    })

    router.get('/captcha', (req, res) => {
      sendPage(res, captchaPage())
    })

    /**
     * The save_page visible-text fixture (fix-save-page-visible-text task
     * 1.1). No session requirement — the text-capture paths exercise the
     * page's structure, not sign-in (same reasoning as /trusted and
     * /captcha). /save/frame is the page's same-origin iframe document; the
     * cross-origin iframe points outside the portal and is never served.
     */
    router.get('/save', (req, res) => {
      sendPage(res, saveTextPage())
    })

    router.get('/save/frame', (req, res) => {
      sendPage(res, saveTextFramePage())
    })

    return router
  }

  app.use('/', buildRouter(false))
  app.use('/drift', buildRouter(true))

  return app
}

const port = Number(process.env.PORT ?? 8765)

if (process.env.NODE_ENV !== 'test') {
  createApp().listen(port, () => {
    console.log(`[fixtures] fixture portal listening on http://localhost:${port}`)
  })
}
