import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { builderDriver } from '../support/builder.js'
import { createE2eDatabase, isDatabaseReachable, spawnBackend, type E2eDatabase } from '../support/backend.js'
import { E2E_DOMAIN, openSidePanel, pollFor, readStorage, writeStorage } from '../support/runner.js'

/**
 * Connecting an account from the panel, full stack (add-ai-led-building 2.4):
 * the real extension, the real backend with a scripted AI and the built web app.
 * A session that stops for want of an account keeps what the user wrote, the
 * `/connect` page signs up, waits for the verified email and connects with one
 * button, and the session then goes on by itself.
 *
 * Needs the web build (`pnpm --filter @bwa/web build`) and the dev Postgres.
 */

test.describe('connecting an account from the panel', () => {
  test.setTimeout(240_000)

  let db: E2eDatabase | null = null

  test.beforeAll(async () => {
    if (!(await isDatabaseReachable())) {
      test.skip(true, 'Postgres unreachable — start it with: docker compose -f apps/backend/docker-compose.dev.yml up -d postgres')
      return
    }
    db = await createE2eDatabase()
  })

  test.afterAll(async () => {
    await db?.drop()
  })

  test('a new user signs up on /connect and the waiting session goes on', async ({ runnerExtension }) => {
    const answer = '```json\n' + JSON.stringify({ say: 'One question', questions: ['Which link do you mean?'] }) + '\n```'
    const server = await spawnBackend({
      databaseUrl: db!.url,
      publicHost: 'localhost',
      extraEnv: {
        AI_VENDOR: 'scripted',
        AI_API_KEY: JSON.stringify([answer]),
        AI_MODEL: 'scripted-model',
        AI_INPUT_USD_PER_MTOK: '0.5',
        AI_OUTPUT_USD_PER_MTOK: '3',
        AI_MONTHLY_CAP_USD: '5',
        AI_WORKFLOW_DAILY_ATTEMPTS: '10',
      },
    })
    const site = createServer((_request, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end('<!doctype html><title>Site</title><main><a href="/reports">Monthly reports</a></main>')
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    try {
      const { context, background, extensionId } = runnerExtension
      await seedOnboardingSeen(runnerExtension)
      const panel = await openSidePanel(context, extensionId)
      const webOrigin = `http://localhost:${server.port}`
      await writeStorage(panel, 'settings', { backendUrl: webOrigin })
      await panel.reload()

      const page = await context.newPage()
      await page.goto(`http://${E2E_DOMAIN}:${(site.address() as AddressInfo).port}/`)
      await page.bringToFront()
      const { state } = builderDriver(panel, background)

      // Specs run without an account; this one needs the real gate.
      await background.evaluate(() => {
        ;(globalThis as { __bwa_test_requireAccount?: boolean }).__bwa_test_requireAccount = true
      })
      await panel.getByRole('button', { name: 'New workflow' }).click()
      await panel.getByLabel('What do you want done?').fill('Open my reports')
      await panel.getByRole('button', { name: 'Start', exact: true }).click()

      await expect(panel.getByText('needs a free account')).toBeVisible()
      await expect(panel.getByText(/Solo plan/)).toHaveCount(0)

      const opened = context.waitForEvent('page')
      await panel.getByRole('button', { name: 'Create a free account' }).click()
      const web = await opened
      const email = `connect-e2e-${randomUUID().slice(0, 8)}@example.com`
      await web.getByLabel('Name').fill('Connect E2E')
      await web.getByLabel('Email').fill(email)
      await web.getByLabel('Password').fill('correct-horse-battery')
      await web.getByRole('button', { name: 'Create account' }).click()
      await expect(web.getByText('Check your email')).toBeVisible()

      const token = await pollFor<string | null>(
        'the verification token in the console mailer log',
        async () => server.output().match(/Token: ([A-Za-z0-9_.-]+)/)?.[1] ?? null,
        (value) => value !== null,
        10_000,
      )
      await fetch(`${server.baseUrl}/api/auth/verify-email?token=${encodeURIComponent(token!)}`, { redirect: 'manual' })
      await web.getByRole('button', { name: 'I opened the link' }).click()
      await expect(web.getByText(email)).toBeVisible()
      await web.getByRole('button', { name: 'Connect this Chrome' }).click()
      await expect(web.getByText('This Chrome is connected')).toBeVisible()

      const stored = await readStorage<{ deviceToken?: string }>(panel, 'settings')
      expect(stored?.deviceToken).toBeTruthy()
      // Nothing else was pressed in the panel: the start went through by itself, on the page it was asked on.
      await expect.poll(async () => (await state())?.status, { timeout: 30_000 }).toBe('pick')
      expect((await state()) as unknown).toMatchObject({ name: 'Open my reports', provider: 'hosted', startUrl: page.url() })
    } finally {
      site.close()
      await server.stop()
    }
  })
})
