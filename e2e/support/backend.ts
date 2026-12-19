import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Pool } from 'pg'

/**
 * The REAL backend for the full-stack attachment spec
 * (add-email-file-attachments task 3.5): a throwaway Postgres database plus
 * the real server process (`tsx src/main.ts`) with the console mailer and
 * the job workers ON, stdout/stderr captured for the mailer's attachment
 * line. Everything here is process plumbing only — the feature is asserted
 * through the spec; nothing in apps/ is touched.
 *
 * The database mechanism mirrors apps/backend/tests/helpers/test-db.ts (a
 * fresh `bwa_e2e_<random>` database per run, migrations applied, dropped on
 * teardown), but from OUTSIDE the backend workspace: the migrator runs
 * through `pnpm --filter @bwa/backend exec tsx src/db/migrate.ts` (it reads
 * DATABASE_URL from the env), and SQL assertions go through a plain `pg`
 * pool this workspace owns.
 */

const e2eDir = path.dirname(fileURLToPath(import.meta.url)) // e2e/support
const e2eRoot = path.dirname(e2eDir) // e2e
const repoRoot = path.dirname(e2eRoot)

/**
 * The dev Postgres server (docker-compose, the same one the backend
 * integration tests use — see apps/backend/tests/helpers/test-db.ts).
 * `E2E_DATABASE_URL` overrides the ADMIN connection string for exotic setups.
 */
export const DEV_DATABASE_ADMIN_URL =
  process.env.E2E_DATABASE_URL ?? 'postgres://bwa:bwa@localhost:54321/postgres'

const CONNECT_TIMEOUT_MS = 3_000

/** Cheap reachability probe for the DB gate: true when Postgres answers. */
export async function isDatabaseReachable(): Promise<boolean> {
  const pool = new Pool({
    connectionString: DEV_DATABASE_ADMIN_URL,
    max: 1,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  })
  try {
    await pool.query('SELECT 1')
    return true
  } catch {
    return false
  } finally {
    await pool.end()
  }
}

export interface E2eDatabase {
  /** Connection string for the throwaway database (DATABASE_URL for the backend). */
  url: string
  name: string
  /** Pool for the spec's SQL assertions (the run/email/attachment rows). */
  pool: Pool
  /** Drops the database again (best-effort — afterAll). */
  drop(): Promise<void>
}

/**
 * Creates `bwa_e2e_<random>` on the dev server and applies the backend's
 * committed migrations to it. Same drop-first discipline as test-db.ts, so
 * a leaked database from a crashed run cannot block the create.
 */
export async function createE2eDatabase(): Promise<E2eDatabase> {
  const name = `bwa_e2e_${randomUUID().slice(0, 8)}`
  const databaseUrl = withPath(DEV_DATABASE_ADMIN_URL, name)

  const admin = new Pool({ connectionString: DEV_DATABASE_ADMIN_URL, max: 1 })
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.query(`CREATE DATABASE "${name}"`)
  } finally {
    await admin.end()
  }

  await applyMigrations(databaseUrl)

  const pool = new Pool({ connectionString: databaseUrl, max: 5 })
  return {
    name,
    url: databaseUrl,
    pool,
    async drop() {
      await pool.end()
      const cleanup = new Pool({ connectionString: DEV_DATABASE_ADMIN_URL, max: 1 })
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      } finally {
        await cleanup.end()
      }
    },
  }
}

function withPath(base: string, databaseName: string): string {
  const url = new URL(base)
  url.pathname = `/${databaseName}`
  return url.toString()
}

/** Runs the backend workspace's migrator (`db:migrate`) against DATABASE_URL. */
async function applyMigrations(databaseUrl: string): Promise<void> {
  await runPnpm(['--filter', '@bwa/backend', 'exec', 'tsx', 'src/db/migrate.ts'], databaseUrl)
}

function runPnpm(args: string[], databaseUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', args, {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`pnpm ${args.join(' ')} exited with ${code}\n${output.slice(-4000)}`))
    })
  })
}

/* ------------------------------------------------------------------ */
/* The backend process                                                 */
/* ------------------------------------------------------------------ */

export interface BackendProcess {
  port: number
  /** http://127.0.0.1:<port> — what Node-side fetch and SQL assertions use. */
  baseUrl: string
  /** Everything the process wrote (stdout + stderr interleaved, in order). */
  output(): string
  /** SIGTERMs the whole process group (pnpm does not forward signals). */
  stop(): Promise<void>
}

export interface SpawnBackendOptions {
  databaseUrl: string
  /**
   * Extra process env for the backend (add-hosted-ai-drafting's e2e passes
   * the AI_* block: AI_VENDOR=scripted, the scripted answers, prices and
   * caps). Merged OVER the defaults below.
   */
  extraEnv?: Record<string, string>
  /** Serve under this hostname (BASE_URL and WEB_ORIGIN), for specs whose browser opens the web app. */
  publicHost?: string
}

/**
 * Boots the REAL entry point (`src/main.ts`) with the console mailer and
 * jobs enabled, and resolves once `GET /api/v1/health` answers. LOG_LEVEL=info
 * so the mailer lines (including the attachment line) hit stdout.
 */
export async function spawnBackend(options: SpawnBackendOptions): Promise<BackendProcess> {
  const port = await reservePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: options.databaseUrl,
    AUTH_SECRET: randomBytes(32).toString('hex'),
    BASE_URL: options.publicHost === undefined ? baseUrl : `http://${options.publicHost}:${port}`,
    ...(options.publicHost === undefined ? {} : { WEB_ORIGIN: `http://${options.publicHost}:${port}` }),
    PORT: String(port),
    MAILER: 'console',
    JOBS_ENABLED: 'true',
    LOG_LEVEL: 'info',
    ...options.extraEnv,
  }

  const lines: string[] = []
  // detached: pnpm does not forward signals to the spawned tsx/node chain, so
  // stop() kills the whole PROCESS GROUP instead (the backend would otherwise
  // outlive the test run holding the port and the database).
  const child = spawn('pnpm', ['--filter', '@bwa/backend', 'exec', 'tsx', 'src/main.ts'], {
    cwd: repoRoot,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk: Buffer) => {
    lines.push(chunk.toString())
  })
  child.stderr.on('data', (chunk: Buffer) => {
    lines.push(chunk.toString())
  })

  const exitPromise = once(child, 'exit').then(([code]) => code)

  try {
    await waitForHealth(child, exitPromise, baseUrl, lines)
  } catch (error) {
    await killProcessGroup(child)
    throw error
  }

  let stopped = false
  return {
    port,
    baseUrl,
    output: () => lines.join(''),
    async stop() {
      if (stopped) return
      stopped = true
      await killProcessGroup(child)
    },
  }
}

/** One ephemeral free TCP port (the backend binds it moments later). */
async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Polls the health endpoint; a process that exits early fails loudly with its output. */
async function waitForHealth(
  child: ChildProcess,
  exitPromise: Promise<unknown>,
  baseUrl: string,
  lines: string[],
): Promise<void> {
  const deadline = Date.now() + 60_000
  let lastError: unknown = null
  while (Date.now() < deadline) {
    const exited = await Promise.race([exitPromise.then(() => true), sleep(250).then(() => false)])
    if (exited) {
      throw new Error(`the backend exited before its health endpoint answered\n${lines.join('').slice(-4000)}`)
    }
    try {
      const response = await fetch(`${baseUrl}/api/v1/health`)
      if (response.ok) return
      lastError = new Error(`health answered ${response.status}`)
    } catch (cause) {
      lastError = cause
    }
    await sleep(250)
  }
  throw new Error(
    `the backend did not become healthy within 60s (last error: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    })\n${lines.join('').slice(-4000)}`,
  )
}

/** SIGTERM → the process GROUP (pnpm → tsx → node); SIGKILL as the fallback. */
async function killProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid
  const signal = (signalName: NodeJS.Signals): void => {
    if (pid === undefined) return
    try {
      process.kill(-pid, signalName) // negative pid = the group (child is detached)
    } catch {
      try {
        child.kill(signalName)
      } catch {
        // already gone
      }
    }
  }
  signal('SIGTERM')
  const exited = await Promise.race([
    once(child, 'exit').then(() => true),
    sleep(5_000).then(() => false),
  ])
  if (!exited) {
    signal('SIGKILL')
    await once(child, 'exit').catch(() => [])
  }
}
