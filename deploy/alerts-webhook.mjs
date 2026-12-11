#!/usr/bin/env node
// Standalone webhook relay for BWA job alerts (deploy/, task 9.12).
//
// PRODUCTION PATH: the backend selects the in-process implementation
// (apps/backend/src/jobs/alerts-webhook.ts, class WebhookAlerts) automatically
// when ALERTS_WEBHOOK_URL is set — workers POST alerts directly; nothing
// extra to run. THIS FILE is the ops mirror: a tiny zero-dependency script to
// (a) smoke-test a webhook sink, (b) relay one alert by hand from a shell,
// cron, or a systemd OnFailure unit.
//
// Usage:
//   echo '{"kind":"detector-gap","message":"smoke test"}' \
//     | ALERTS_WEBHOOK_URL=https://hooks.example/… node alerts-webhook.mjs
//   ALERTS_WEBHOOK_URL=… node alerts-webhook.mjs --kind self-check-failed --message "manual drill"
//
// Input: JSON on stdin (preferred) or --kind/--message/--details args.
// Behaviour mirrors the in-process class: 5 s timeout, delivery failures are
// reported on stderr and NEVER crash the script (exit 1 on failed delivery,
// 0 on success, 2 on invalid input — clean for automation).

const url = process.env.ALERTS_WEBHOOK_URL
if (!url) {
  console.error('ALERTS_WEBHOOK_URL is not set')
  process.exit(2)
}

const args = process.argv.slice(2)
function argOf(name) {
  const i = args.indexOf(name)
  return i !== -1 ? args[i + 1] : undefined
}

const KINDS = [
  'detector-gap',
  'stuck-expected-run',
  'notice-undelivered',
  'missing-schedule-alarm',
  'unexpected-schedule',
  'self-check-failed',
  'billing-reconcile-failed',
  'ai-usage-missing',
]

// Body: plain receivers get `{ kind, message, details?, at }`; a Telegram
// sendMessage URL (https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=…)
// gets the Bot API shape `{ chat_id, text, disable_web_page_preview }` instead
// — mirroring the in-process class (apps/backend/src/jobs/alerts-webhook.ts).
function bodyFor(alert) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return JSON.stringify({
      kind: alert.kind,
      message: alert.message,
      ...(alert.details !== undefined ? { details: alert.details } : {}),
      at: new Date().toISOString(),
    })
  }
  if (parsed.hostname === 'api.telegram.org' && parsed.pathname.endsWith('/sendMessage')) {
    const chatId = parsed.searchParams.get('chat_id')
    if (!chatId) throw new Error('telegram sendMessage URL is missing the chat_id query parameter')
    const detailLines = alert.details !== undefined ? `\n${JSON.stringify(alert.details)}` : ''
    return JSON.stringify({
      chat_id: chatId,
      text: `[bwa] ${alert.kind}\n${alert.message}${detailLines}`,
      disable_web_page_preview: true,
    })
  }
  return JSON.stringify({
    kind: alert.kind,
    message: alert.message,
    ...(alert.details !== undefined ? { details: alert.details } : {}),
    at: new Date().toISOString(),
  })
}

async function readInput() {
  const kindArg = argOf('--kind')
  if (kindArg !== undefined || argOf('--message') !== undefined) {
    return {
      kind: kindArg,
      message: argOf('--message'),
      details: argOf('--details') ? JSON.parse(argOf('--details')) : undefined,
    }
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return null
  return JSON.parse(raw) // throws on invalid JSON → caught below
}

let alert
try {
  alert = await readInput()
} catch (error) {
  console.error(`invalid input: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

if (alert === null || typeof alert !== 'object' || alert.kind === undefined || alert.message === undefined) {
  console.error('input must be JSON with at least { kind, message }')
  process.exit(2)
}
if (!KINDS.includes(alert.kind)) {
  console.error(`unknown kind "${alert.kind}" — expected one of: ${KINDS.join(', ')}`)
  process.exit(2)
}

let body
try {
  body = bodyFor(alert)
} catch (error) {
  // Configuration error (e.g. a Telegram sendMessage URL without chat_id):
  // same exit contract as a failed delivery — report and exit 1.
  console.error(`delivery failed (${error instanceof Error ? error.message : String(error)}) — alert: ${alert.kind}`)
  process.exit(1)
}

try {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    console.error(`webhook responded ${response.status} — alert NOT delivered: ${body}`)
    process.exit(1)
  }
  console.log(`delivered: ${body}`)
  process.exit(0)
} catch (error) {
  console.error(`delivery failed (${error instanceof Error ? error.message : String(error)}) — alert: ${body}`)
  process.exit(1)
}
