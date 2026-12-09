import { argv, env, exit } from 'node:process'
import { PostmarkMailer } from '../src/auth/postmark-mailer.js'

/**
 * Postmark deliverability smoke (add-store-thin-build task 1.7): sends ONE
 * plainly-labelled test email through the SAME PostmarkMailer class
 * production uses (src/auth/postmark-mailer.ts), so the token, the From
 * address, DNS (DKIM + custom Return-Path) and the transport are all
 * verified together BEFORE the three natural live-check emails
 * (sign-up verification, run notice, missed-run) are exercised — see
 * deploy/postmark-live-check.md for that full procedure.
 *
 * Unlike the natural emails, this script bypasses the database and the
 * email worker on purpose: it answers "can this server token send a mail
 * that lands in a real inbox", nothing more. Nothing is written to
 * email_log (the worker owns that table — one writer by design).
 *
 * SAFE BY DEFAULT:
 * - DRY RUN unless `--yes` is passed (prints the exact request it WOULD
 *   send; makes NO network requests).
 * - `--to` is REQUIRED — always point it at an inbox someone can open.
 * - Token comes from `--token` or POSTMARK_TOKEN (e.g. sourced from
 *   /etc/bwa/bwa.env on the server); it is only ever printed REDACTED.
 *
 * Run (from the repo root, on the server or anywhere with the token):
 *   pnpm --filter @bwa/backend exec tsx scripts/postmark-smoke.ts --help
 *   pnpm --filter @bwa/backend exec tsx scripts/postmark-smoke.ts \
 *     --to ops@example.com --yes
 */

interface Options {
  to: string
  token: string
  from: string
  yes: boolean
}

function usage(): string {
  return [
    'Send one Postmark smoke email through the production mailer class (task 1.7).',
    '',
    'Required:',
    '  --to <email>      Where the smoke mail lands (a real inbox someone can open).',
    '',
    'The Postmark server token and From address come from --token/--from or the',
    'POSTMARK_TOKEN / POSTMARK_FROM environment variables (on the server these',
    'live in /etc/bwa/bwa.env). MAILER is irrelevant here: the script drives the',
    'PostmarkMailer class directly.',
    '',
    'Optional:',
    '  --token <token>   Postmark SERVER token (else $POSTMARK_TOKEN).',
    '  --from <addr>     Full From header, e.g. "Browser Workflow Automation',
    '                    <no-reply@bwa.pagepocket.app>" (else $POSTMARK_FROM).',
    '  --yes             Actually send. Without it: dry run, no network requests.',
    '  --help            This text.',
  ].join('\n')
}

function parseOptions(): Options | undefined {
  const args = argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) return undefined
  const read = (flag: string): string | undefined => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const to = read('--to')
  const token = read('--token') ?? env.POSTMARK_TOKEN
  const from = read('--from') ?? env.POSTMARK_FROM
  if (!to || !token || !from) {
    console.error(
      [
        'postmark-smoke: missing required configuration:',
        to ? undefined : '  --to <email>',
        token ? undefined : '  --token <token> (or $POSTMARK_TOKEN)',
        from ? undefined : '  --from <addr>   (or $POSTMARK_FROM)',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    return undefined
  }
  return { to, token, from, yes: args.includes('--yes') }
}

const args = argv.slice(2)
const isHelp = args.includes('--help') || args.includes('-h')
const options = isHelp ? undefined : parseOptions()
if (!options) {
  console.log(usage())
  exit(isHelp ? 0 : 1)
}

const redacted = `${options.token.slice(0, 4)}…${options.token.slice(-4)}`
console.log('postmark-smoke: configuration')
console.log(`  to:    ${options.to}`)
console.log(`  from:  ${options.from}`)
console.log(`  token: ${redacted}`)

if (!options.yes) {
  console.log('\npostmark-smoke: DRY RUN — nothing sent. Re-run with --yes to send the smoke email.')
  exit(0)
}

// The production mailer class, unmodified: same endpoint, same headers, same
// error mapping the email worker logs into email_log.failure_reason.
const mailer = new PostmarkMailer({ serverToken: options.token, from: options.from })
try {
  const result = await mailer.deliver({
    to: options.to,
    // kind tags the message in Postmark's dashboard; 'run-notice' is the
    // closest existing stream tag — this mail is a transport probe, not a
    // product notice, and it deliberately touches no email_log row.
    kind: 'run-notice',
    subject: 'BWA email smoke test — safe to ignore',
    text:
      'This is a deliverability smoke test from the Browser Workflow Automation backend ' +
      '(task 1.7, deploy/postmark-live-check.md). If you can read this in your inbox, ' +
      'the Postmark token, From address and domain DNS (DKIM + Return-Path) all work. ' +
      'No action needed — just note whether it landed in the inbox or in spam.',
  })
  console.log(`\npostmark-smoke: ACCEPTED by Postmark (MessageId ${result.messageId}).`)
  console.log('Check the inbox (and the spam folder) NOW — acceptance is not delivery.')
  console.log('Postmark dashboard → Streams → Activity should show the send as Delivered.')
} catch (cause) {
  console.error('\npostmark-smoke: SEND FAILED')
  console.error(cause instanceof Error ? cause.message : cause)
  console.error('Fix the token/From/DNS before running the live-check emails (deploy/postmark-live-check.md).')
  exit(1)
}
