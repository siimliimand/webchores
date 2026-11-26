import { getEnv } from './env.js'
import { buildApp } from './server.js'

/**
 * Entry point: `pnpm dev` (tsx watch) or `node dist/main.js` after build.
 * Migrations are applied separately (`pnpm db:migrate`) — never at boot.
 */
const env = getEnv()
const handle = await buildApp()

try {
  await handle.app.listen({ port: env.PORT, host: '0.0.0.0' })
  console.log(`backend listening on ${env.BASE_URL} (port ${env.PORT}), mailer=${env.MAILER}, jobs=${handle.jobs ? 'on' : 'off'}`)
} catch (err) {
  console.error('failed to start backend', err)
  await handle.close()
  process.exit(1)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void handle.close().then(() => process.exit(0))
  })
}
