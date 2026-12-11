import { readFileSync } from 'node:fs'

/**
 * Reviewer test-account seed (add-store-thin-build task 1.6, design
 * decision 10): signs in to the reviewer's account, pairs a pseudo-device
 * through the REAL pairing API, and pushes a backup containing exactly ONE
 * workflow version — the bundled sample document, the same file the
 * walkthrough imports — so a reviewer's restore replays the same document.
 *
 * EVERYTHING runs through the pinned /api/v1 + Better Auth HTTP surface the
 * extension itself uses (sign-in → pairing-code → pair → POST backup → GET
 * backup). No database access, no imports from src/, no dependencies: plain
 * Node fetch, so the script can never do more than the API allows.
 *
 * SAFE BY DEFAULT:
 * - DRY RUN unless `--yes` is passed (the dry run prints the plan and makes
 *   NO network requests).
 * - `--base-url` is REQUIRED; there is no default. Point it at staging.
 * - The production hosts (`webchores.com`, plus the legacy
 *   `bwa.pagepocket.app` kept during the migration grace period —
 *   decision-log 020) are refused unless `--allow-prod` is ALSO passed.
 *
 * NOTE on scope: POST /api/v1/sync/backup is a FULL-STATE REPLACE of the
 * ACCOUNT's backup — workflows the payload does not mention are deleted
 * from the account backup. That is exactly what a restore-from-backup
 * device delivers, and it is what makes the seeded account deterministic,
 * but it means the script must only ever run against the dedicated
 * reviewer account, never a real one.
 *
 * Run (from the repo root):
 *   pnpm --filter @bwa/backend exec tsx scripts/seed-reviewer-account.ts --help
 */

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

/** The production API hosts — seeding them is refused without --allow-prod:
 *  the current origin (`webchores.com`) plus the legacy origin
 *  (`bwa.pagepocket.app`) kept during the migration grace (decision-log 020). */
const PROD_HOSTS = ['webchores.com', 'bwa.pagepocket.app']

/** The bundled sample the walkthrough imports; the seeded backup's document. */
const DEFAULT_WORKFLOW_FILE = new URL('../../extension/src/public/sample-workflow.json', import.meta.url)

interface Options {
  baseUrl: string
  email: string
  password: string
  deviceName: string
  workflowFile: URL
  yes: boolean
  allowProd: boolean
}

function usage(): string {
  return [
    'Seed the reviewer test account with the bundled sample workflow (task 1.6).',
    '',
    'Required:',
    '  --base-url <url>       Backend origin, e.g. https://bwa-staging.example.invalid (no default!).',
    '  --email <email>        The reviewer account\'s email (the account must ALREADY exist',
    '                         and be verified — create it once through the web app).',
    '  --password <password>  That account\'s password.',
    '',
    'Optional:',
    '  --device-name <name>   Name recorded for the pseudo-device (default "Reviewer seed (script)").',
    '  --workflow-file <path> Backup document (default: the bundled src/public/sample-workflow.json).',
    '  --yes                  Apply. Without it: dry run, no network requests.',
    '  --allow-prod           Permit the production hosts (webchores.com plus the',
    '                         legacy bwa.pagepocket.app during the migration grace)',
    '                         (still a bad idea).',
    '  --help                 This text.',
  ].join('\n')
}

function fail(message: string): never {
  console.error(`error: ${message}`)
  console.error(`\n${usage()}`)
  process.exit(1)
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    baseUrl: '',
    email: '',
    password: '',
    deviceName: 'Reviewer seed (script)',
    workflowFile: DEFAULT_WORKFLOW_FILE,
    yes: false,
    allowProd: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const value = (next: string): string => {
      i += 1
      if (i >= argv.length) fail(`${flag} needs a value`)
      return next
    }
    switch (flag) {
      case '--base-url': opts.baseUrl = value(argv[i + 1] ?? '').trim(); break
      case '--email': opts.email = value(argv[i + 1] ?? '').trim(); break
      case '--password': opts.password = value(argv[i + 1] ?? ''); break
      case '--device-name': opts.deviceName = value(argv[i + 1] ?? ''); break
      case '--workflow-file': opts.workflowFile = new URL(value(argv[i + 1] ?? ''), `file://${process.cwd()}/`); break
      case '--yes': opts.yes = true; break
      case '--allow-prod': opts.allowProd = true; break
      case '--help': console.log(usage()); process.exit(0); break
      default: fail(`unknown flag ${flag}`)
    }
  }
  if (opts.baseUrl === '') fail('--base-url is required (never seed by accident — name the target explicitly)')
  if (opts.email === '') fail('--email is required')
  if (opts.password === '') fail('--password is required')

  let parsed: URL
  try {
    parsed = new URL(opts.baseUrl)
  } catch {
    fail(`--base-url "${opts.baseUrl}" is not a URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    fail('--base-url must be https (localhost excepted)')
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    fail('--base-url must be the backend origin (no path) — Better Auth lives at /api/auth/*')
  }
  const hostname = parsed.hostname.toLowerCase()
  const isProd = PROD_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`))
  if (isProd && !opts.allowProd) {
    fail(`refusing to seed the PRODUCTION host ${hostname} — pass --allow-prod only if you truly mean it`)
  }
  return { ...opts, baseUrl: parsed.origin }
}

/* ------------------------------------------------------------------ */
/* The pinned wire shapes (mirrors src/sync/backup.ts + extension client) */
/* ------------------------------------------------------------------ */

interface WorkflowDocumentLike {
  id: unknown
  name: unknown
  version: unknown
  steps: unknown
}

/** One POST /api/v1/sync/backup array item (syncBackupBodySchema, strict). */
interface BackupWorkflowItem {
  clientId: string
  name: string
  versions: Record<string, unknown>
  activeVersion: number | null
  approvals: Record<string, { approvedAt: string }>
  testCases: unknown[]
}

function loadBackupItem(workflowFile: URL): { item: BackupWorkflowItem; stepCount: number } {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(workflowFile, 'utf8'))
  } catch (error) {
    fail(`cannot read the workflow document ${workflowFile.href}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const doc = raw as WorkflowDocumentLike
  if (typeof doc.id !== 'string' || typeof doc.name !== 'string' || typeof doc.version !== 'number' || !Array.isArray(doc.steps)) {
    fail(`${workflowFile.href} is not a workflow document (id/name/version/steps expected)`)
  }
  return {
    item: {
      // clientId = the document's id: the restoring device's workflow record
      // is keyed by it, so the restored workflow matches the imported sample.
      clientId: doc.id,
      name: doc.name,
      versions: { [String(doc.version)]: raw },
      activeVersion: doc.version,
      // The seeding device's approval METADATA: the backup GET aggregates it
      // back, and the restoring device must IGNORE it (approvals never cross
      // devices as grants). Seeding it makes the reviewer walkthrough show
      // exactly that: the payload says "approved", the device says "draft".
      approvals: { [String(doc.version)]: { approvedAt: new Date().toISOString() } },
      testCases: [],
    },
    stepCount: doc.steps.length,
  }
}

/* ------------------------------------------------------------------ */
/* Minimal HTTP client (plain fetch; cookies carried by hand)          */
/* ------------------------------------------------------------------ */

interface ApiReply {
  status: number
  body: unknown
  text: string
  setCookies: string[]
}

async function api(method: string, baseUrl: string, path: string, headers: Record<string, string> = {}, payload?: unknown): Promise<ApiReply> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      signal: controller.signal,
    })
    const text = await response.text()
    let body: unknown = null
    try {
      body = text === '' ? null : (JSON.parse(text) as unknown)
    } catch {
      body = null // non-JSON error pages stay readable via `text`
    }
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie') ?? ''].filter((cookie) => cookie !== '')
    return { status: response.status, body, text, setCookies }
  } catch (error) {
    fail(`${method} ${path} to ${baseUrl} failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

function expectStatus(step: string, reply: ApiReply, wanted: number[]): void {
  if (!wanted.includes(reply.status)) {
    fail(`${step} answered ${reply.status}${reply.text !== '' ? ` — ${reply.text.slice(0, 300)}` : ''}`)
  }
}

/** Better Auth replies JSON with a `message` on failure; surface it verbatim. */
function authMessage(reply: ApiReply): string {
  const message = (reply.body as { message?: unknown } | null)?.message
  return typeof message === 'string' ? message : reply.text.slice(0, 300)
}

function cookieHeader(setCookies: string[]): string {
  return setCookies.map((cookie) => cookie.split(';')[0] ?? '').join('; ')
}

/** Never prints a whole bearer token — enough to correlate logs, not enough to use. */
function redact(secret: string): string {
  return `${secret.slice(0, 6)}…(${secret.length} chars)`
}

/* ------------------------------------------------------------------ */
/* The five steps, in reviewer order                                   */
/* ------------------------------------------------------------------ */

/** 1. Sign in to the EXISTING, verified reviewer account → session cookie. */
async function signIn(opts: Options): Promise<string> {
  const reply = await api('POST', opts.baseUrl, '/api/auth/sign-in/email', {}, { email: opts.email, password: opts.password })
  if (reply.status === 401 || reply.status === 403) {
    fail(
      `sign-in refused (${reply.status}: ${authMessage(reply)}). The account must already exist and be verified — ` +
        'create it once through the web app (sign-up → click the verification email) and retry.',
    )
  }
  expectStatus('sign-in', reply, [200])
  const cookie = cookieHeader(reply.setCookies)
  if (cookie === '') fail('sign-in succeeded but set no session cookie')
  return cookie
}

/** 2. Issue a one-time pairing code (session auth, 10-minute expiry). */
async function issuePairingCode(opts: Options, cookie: string): Promise<string> {
  const reply = await api('POST', opts.baseUrl, '/api/v1/devices/pairing-code', { cookie })
  expectStatus('pairing-code', reply, [200, 401])
  if (reply.status === 401) fail(`pairing-code refused: the session was not accepted (${reply.text.slice(0, 200)})`)
  const code = (reply.body as { code?: unknown } | null)?.code
  if (typeof code !== 'string') fail('pairing-code reply did not carry a code')
  return code
}

/** 3. Pair the pseudo-device exactly like the extension does (NO auth). */
async function pairPseudoDevice(opts: Options, code: string): Promise<{ deviceToken: string; deviceId: string }> {
  const reply = await api('POST', opts.baseUrl, '/api/v1/devices/pair', {}, { code })
  expectStatus('pair', reply, [200, 401, 429])
  if (reply.status !== 200) fail(`pair refused (${reply.status}: ${reply.text.slice(0, 200)})`)
  const tokens = reply.body as { deviceToken?: unknown; deviceId?: unknown } | null
  if (typeof tokens?.deviceToken !== 'string' || typeof tokens?.deviceId !== 'string') {
    fail('pair reply did not carry deviceToken/deviceId')
  }
  return { deviceToken: tokens.deviceToken, deviceId: tokens.deviceId }
}

/** 4. Push the backup (FULL account-level replace — see the module header). */
async function pushBackup(opts: Options, deviceToken: string, item: BackupWorkflowItem): Promise<void> {
  const reply = await api('POST', opts.baseUrl, '/api/v1/sync/backup', { authorization: `Bearer ${deviceToken}` }, { workflows: [item] })
  expectStatus('backup POST', reply, [200, 400, 401])
  if (reply.status !== 200) fail(`backup POST refused (${reply.status}: ${reply.text.slice(0, 300)})`)
}

/** 5. Read back exactly what a restoring device will receive. */
async function readBackBackup(opts: Options, deviceToken: string): Promise<unknown> {
  const reply = await api('GET', opts.baseUrl, '/api/v1/sync/backup', { authorization: `Bearer ${deviceToken}` })
  expectStatus('backup GET', reply, [200])
  return reply.body
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  const { item, stepCount } = loadBackupItem(opts.workflowFile)

  console.log('reviewer-account seed — plan')
  console.log(`  base url     : ${opts.baseUrl}`)
  console.log(`  account      : ${opts.email}`)
  console.log(`  device name  : ${opts.deviceName}`)
  console.log(`  workflow file: ${opts.workflowFile.href}`)
  console.log(`  document     : id=${item.clientId} name=${JSON.stringify(item.name)} version=${item.activeVersion} steps=${stepCount}`)
  console.log(`  backup item  : ${JSON.stringify(item, null, 2).replace(/\n/g, '\n  ')}`)
  console.log('  steps        : sign-in → pairing-code → pair → POST /sync/backup (FULL REPLACE) → GET /sync/backup')
  console.log('  WARNING      : the backup POST REPLACES the account\'s whole backup; run it only against the')
  console.log('                 dedicated reviewer account. The pseudo-device token is shown once, redacted here.')
  if (!opts.yes) {
    console.log('\nDRY RUN — nothing was sent. Re-run with --yes to apply.')
    return
  }

  console.log('\n1/5 sign-in …')
  const cookie = await signIn(opts)
  console.log('  ok (session cookie captured)')

  console.log('2/5 pairing code …')
  const code = await issuePairingCode(opts, cookie)
  console.log(`  ok (one-time code ${code} — consumed by the next step)`)

  console.log('3/5 pairing the pseudo-device …')
  const { deviceToken, deviceId } = await pairPseudoDevice(opts, code)
  console.log(`  ok (deviceId ${deviceId}, deviceToken ${redact(deviceToken)})`)

  console.log('4/5 pushing the backup …')
  await pushBackup(opts, deviceToken, item)
  console.log(`  ok (1 workflow, version ${item.activeVersion})`)

  console.log('5/5 reading back what a restoring device will see …')
  const payload = await readBackBackup(opts, deviceToken)
  console.log(JSON.stringify(payload, null, 2))

  console.log('\nSeeded. The reviewer needs ONLY:')
  console.log(`  - the web app origin paired with this backend (to sign in and generate their OWN pairing code)`)
  console.log(`  - the account credentials: ${opts.email} / (the password you passed via --password)`)
  console.log(`  - the extension build, pointed at ${opts.baseUrl} (or built with BWA_DEFAULT_BACKEND_URL=${opts.baseUrl})`)
  console.log('The pseudo-device token stays with the operator (redacted above); re-run the script for a fresh one.')
}

await main()
