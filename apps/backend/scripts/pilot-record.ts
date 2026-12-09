import { eq } from 'drizzle-orm'
import {
  fail,
  formatDateUtc,
  formatMoney,
  formatSignedAmount,
  forEachFlag,
  isUuid,
  openDb,
  parseDateInput,
  parseInteger,
  requirePilotRecord,
  resolveUserByEmail,
  tolerateBrokenPipe,
  todayUtc,
  type OperatorAccount,
} from './pilot-cli-shared.js'
import type { Db } from '../src/db/client.js'
import { pilotAccounts, pilotPayments, supportLog, user, workflows, type PriceGroup } from '../src/db/schema.js'

/**
 * Pilot operator CLI (add-pilot-instrumentation task 1.2): records the
 * commercial facts of a pilot — the pilot record itself, manual payments,
 * payment corrections and the pilot end — and lists them.
 *
 * WHY: billing is manual in phase 2 and every gate number reads these rows;
 * the operator needs one command per fact, each printing exactly what it
 * wrote (the payment id matters later: corrections name it).
 *
 * SAFETY — append-only by construction: payments and support entries are
 * NEVER updated; a mistake is retracted by a NEW row (`add-correction`), so
 * the history of every number stays visible. The one exception is the `end`
 * subcommand, which sets `pilot_accounts.ended_at` — pilot end is
 * lifecycle, not a correction, and it is set once. `create` also fails when
 * a pilot record already exists: no overwrite; this row is created once.
 * Every write is a single INSERT (plus that one UPDATE).
 *
 * Emails are matched EXACTLY (case-sensitive) against the auth `user`
 * table. The account must already exist (created through the web app); a
 * pilot-record write fails when the account has no pilot record yet
 * (except `create`).
 *
 * Dates accept `YYYY-MM-DD` (UTC midnight) or a full ISO instant; output
 * dates are `YYYY-MM-DD` (UTC). Run with the production env over SSH
 * (DATABASE_URL in /etc/bwa/bwa.env) — no HTTP route, no auth surface.
 *
 * Run (from the repo root or apps/backend):
 *   pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts <subcommand> [flags]
 */

const USAGE = `Record pilot commercial facts (add-pilot-instrumentation task 1.2).

Usage:
  pilot-record.ts <subcommand> [flags]

Subcommands:
  create          --email <email> --price-seen <15|39> [--converted <usd>] [--deposit <usd>]
                  [--deposit-paid <date>] [--start <date>] [--note <text>]
                  --start is REQUIRED. --converted defaults to --price-seen; --deposit
                  defaults 20; --deposit-paid is required when --deposit > 0. Fails when
                  the account already has a pilot record (append-only: no overwrite; this
                  row is created once) or when no user row exists.
  add-payment     --email <email> --amount <±usd> [--paid <date>=today UTC] [--note <text>]
                  [--corrects <payment-uuid>]
                  Amount must be a nonzero integer; a negative amount is a correction
                  entry and REQUIRES --note (or use add-correction to retract an existing
                  payment). --corrects must name an existing payment of the SAME account.
  add-correction  --email <email> --payment <payment-uuid> --reason <text>
                  Retracts the named payment with a new negative entry (append-only; the
                  correction's paid_at is now). The named payment must belong to the
                  account and must not itself be a correction. Prints a reminder to
                  re-enter the corrected payment when the original was wrong in substance.
  end             --email <email> --ended <date>
                  Sets pilot_accounts.ended_at — the ONE UPDATE in this CLI (pilot end is
                  lifecycle, not a correction). Fails when there is no pilot record or the
                  pilot already ended.
  list            [--email <email>]
                  Without --email: one line per pilot. With --email: the full record with
                  every payment, support totals and the workflow count.

Dates accept YYYY-MM-DD (UTC midnight) or a full ISO instant; output dates are
YYYY-MM-DD (UTC). Emails match exactly (case-sensitive). Every write prints the
row it wrote — keep payment ids for later corrections.

Run:
  pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts <subcommand> [flags]
DATABASE_URL comes from the environment (production: /etc/bwa/bwa.env). --help
touches neither the environment nor the database.`

/** The default deposit (USD) when --deposit is not given. */
const DEFAULT_DEPOSIT = 20

/** Open the database just for one command; the pool always closes. */
async function withDb(run: (db: Db) => Promise<void>): Promise<void> {
  const { db, pool } = openDb()
  try {
    await run(db)
  } finally {
    await pool.end()
  }
}

async function main(): Promise<void> {
  tolerateBrokenPipe()
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    process.exit(0)
  }
  const subcommand = argv[0] ?? ''
  const rest = argv.slice(1)
  // Flags parse BEFORE the database opens: a typo must not even connect.
  switch (subcommand) {
    case 'create': return await withDb((db) => runCreate(db, parseCreateFlags(rest)))
    case 'add-payment': return await withDb((db) => runAddPayment(db, parsePaymentFlags(rest)))
    case 'add-correction': return await withDb((db) => runAddCorrection(db, parseCorrectionFlags(rest)))
    case 'end': return await withDb((db) => runEnd(db, parseEndFlags(rest)))
    case 'list': return await withDb((db) => runList(db, parseListFlags(rest)))
    default:
      fail(`unknown subcommand "${subcommand}" (create, add-payment, add-correction, end, list)`, USAGE)
  }
}

/* ------------------------------------------------------------------ */
/* Flag parsing per subcommand                                         */
/* ------------------------------------------------------------------ */

interface CreateFlags {
  email: string
  priceSeenRaw: string
  convertedRaw: string
  depositRaw: string
  depositPaidRaw: string
  startRaw: string
  note: string
}

function parseCreateFlags(argv: string[]): CreateFlags {
  const flags: CreateFlags = { email: '', priceSeenRaw: '', convertedRaw: '', depositRaw: '', depositPaidRaw: '', startRaw: '', note: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      case '--price-seen': flags.priceSeenRaw = value.trim(); break
      case '--converted': flags.convertedRaw = value.trim(); break
      case '--deposit': flags.depositRaw = value.trim(); break
      case '--deposit-paid': flags.depositPaidRaw = value.trim(); break
      case '--start': flags.startRaw = value.trim(); break
      case '--note': flags.note = value; break
      default: fail(`unknown flag ${flag} for create`, USAGE)
    }
  })
  if (flags.email === '') fail('create needs --email <email>', USAGE)
  if (flags.priceSeenRaw === '') fail('create needs --price-seen <15|39>', USAGE)
  if (flags.startRaw === '') fail('create needs --start <date> — the pilot start is recorded once and has no default', USAGE)
  return flags
}

interface PaymentFlags {
  email: string
  amountRaw: string
  paidRaw: string
  note: string
  correctsRaw: string
}

function parsePaymentFlags(argv: string[]): PaymentFlags {
  const flags: PaymentFlags = { email: '', amountRaw: '', paidRaw: '', note: '', correctsRaw: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      case '--amount': flags.amountRaw = value.trim(); break
      case '--paid': flags.paidRaw = value.trim(); break
      case '--note': flags.note = value; break
      case '--corrects': flags.correctsRaw = value.trim(); break
      default: fail(`unknown flag ${flag} for add-payment`, USAGE)
    }
  })
  if (flags.email === '') fail('add-payment needs --email <email>', USAGE)
  if (flags.amountRaw === '') fail('add-payment needs --amount <±usd>', USAGE)
  return flags
}

interface CorrectionFlags {
  email: string
  paymentRaw: string
  reason: string
}

function parseCorrectionFlags(argv: string[]): CorrectionFlags {
  const flags: CorrectionFlags = { email: '', paymentRaw: '', reason: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      case '--payment': flags.paymentRaw = value.trim(); break
      case '--reason': flags.reason = value; break
      default: fail(`unknown flag ${flag} for add-correction`, USAGE)
    }
  })
  if (flags.email === '') fail('add-correction needs --email <email>', USAGE)
  if (flags.paymentRaw === '') fail('add-correction needs --payment <payment-uuid>', USAGE)
  if (!isUuid(flags.paymentRaw)) fail(`--payment must be a payment uuid (the id add-payment printed), got "${flags.paymentRaw}"`, USAGE)
  if (flags.reason.trim() === '') fail('add-correction needs --reason <text> — a correction without a reason is a number nobody can audit', USAGE)
  return flags
}

interface EndFlags {
  email: string
  endedRaw: string
}

function parseEndFlags(argv: string[]): EndFlags {
  const flags: EndFlags = { email: '', endedRaw: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      case '--ended': flags.endedRaw = value.trim(); break
      default: fail(`unknown flag ${flag} for end`, USAGE)
    }
  })
  if (flags.email === '') fail('end needs --email <email>', USAGE)
  if (flags.endedRaw === '') fail('end needs --ended <date> — the day the pilot actually ended', USAGE)
  return flags
}

/* ------------------------------------------------------------------ */
/* Value parsing                                                       */
/* ------------------------------------------------------------------ */

/** The demand-test price groups; anything else is a typo, not a third group. */
function parsePriceGroup(label: string, raw: string): PriceGroup {
  const value = parseInteger(label, raw)
  if (value !== 15 && value !== 39) fail(`${label} must be 15 or 39, got "${raw}"`)
  return value
}

function parsePositiveDollars(label: string, raw: string): number {
  const value = parseInteger(label, raw)
  if (value <= 0) fail(`${label} must be a positive whole-dollar amount, got "${raw}"`)
  return value
}

function parseNonNegativeDollars(label: string, raw: string): number {
  const value = parseInteger(label, raw)
  if (value < 0) fail(`${label} must be 0 or a positive whole-dollar amount, got "${raw}"`)
  return value
}

/* ------------------------------------------------------------------ */
/* Subcommands                                                         */
/* ------------------------------------------------------------------ */

async function runCreate(db: Db, flags: CreateFlags): Promise<void> {
  const priceGroupSeen = parsePriceGroup('--price-seen', flags.priceSeenRaw)
  const priceConverted = flags.convertedRaw === '' ? priceGroupSeen : parsePositiveDollars('--converted', flags.convertedRaw)
  const depositDollars = flags.depositRaw === '' ? DEFAULT_DEPOSIT : parseNonNegativeDollars('--deposit', flags.depositRaw)

  let depositPaidAt: Date | null = null
  if (depositDollars > 0) {
    if (flags.depositPaidRaw === '') {
      fail('create needs --deposit-paid <date> when --deposit > 0 (the default deposit is $20)', USAGE)
    }
    depositPaidAt = parseDateInput('--deposit-paid', flags.depositPaidRaw)
  } else if (flags.depositPaidRaw !== '') {
    fail('--deposit-paid was given but --deposit is 0 — a pilot without a deposit keeps deposit_paid_at null', USAGE)
  }

  const pilotStartAt = parseDateInput('--start', flags.startRaw)
  const account = await resolveUserByEmail(db, flags.email)

  const existing = await db.select().from(pilotAccounts).where(eq(pilotAccounts.accountId, account.id)).limit(1)
  const prior = existing[0]
  if (prior) {
    fail(
      `${account.email} already has a pilot record (created ${formatDateUtc(prior.createdAt)}) — append-only: no overwrite; this row is created once`,
    )
  }

  const inserted = await db
    .insert(pilotAccounts)
    .values({
      accountId: account.id,
      priceGroupSeen,
      priceConverted,
      depositDollars,
      depositPaidAt,
      pilotStartAt,
      note: flags.note === '' ? null : flags.note,
    })
    .returning()
  const row = inserted[0]
  if (!row) fail('insert returned no row (unexpected — please investigate)')

  console.log('created pilot record:')
  console.log(`  account : ${account.email} (${account.id})`)
  console.log(`  price   : seen $${row.priceGroupSeen} → pays $${row.priceConverted}/month`)
  console.log(
    row.depositPaidAt
      ? `  deposit : $${row.depositDollars} paid ${formatDateUtc(row.depositPaidAt)}`
      : `  deposit : none (deposit_paid_at stays null)`,
  )
  console.log(`  start   : ${formatDateUtc(row.pilotStartAt)}`)
  console.log('  status  : active (ended_at null)')
  console.log(`  note    : ${row.note ?? '—'}`)
}

async function runAddPayment(db: Db, flags: PaymentFlags): Promise<void> {
  const amountDollars = parseInteger('--amount', flags.amountRaw)
  if (amountDollars === 0) fail('--amount must be nonzero — a $0 entry records nothing', USAGE)
  if (amountDollars < 0 && flags.note === '') {
    fail('a negative amount is a correction entry and needs --note saying why (or retract properly with add-correction)', USAGE)
  }

  const account = await resolveUserByEmail(db, flags.email)
  await requirePilotRecord(db, account)

  let correctsPaymentId: string | null = null
  if (flags.correctsRaw !== '') {
    if (!isUuid(flags.correctsRaw)) fail(`--corrects must be a payment uuid, got "${flags.correctsRaw}"`, USAGE)
    correctsPaymentId = await correctablePaymentOfAccount(db, account, flags.correctsRaw, '--corrects')
  }

  const paidAt = flags.paidRaw === '' ? todayUtc() : parseDateInput('--paid', flags.paidRaw)
  const inserted = await db
    .insert(pilotPayments)
    .values({
      accountId: account.id,
      amountDollars,
      paidAt,
      correctsPaymentId,
      note: flags.note === '' ? null : flags.note,
    })
    .returning()
  const row = inserted[0]
  if (!row) fail('insert returned no row (unexpected — please investigate)')

  printPaymentRow(row.id, account, row.amountDollars, row.paidAt, row.correctsPaymentId, row.note)
}

async function runAddCorrection(db: Db, flags: CorrectionFlags): Promise<void> {
  const account = await resolveUserByEmail(db, flags.email)
  await requirePilotRecord(db, account)

  const original = await paymentOfAccount(db, account, flags.paymentRaw)
  if (original.correctsPaymentId !== null) {
    fail(
      `payment ${original.id} is itself a correction (it corrects ${original.correctsPaymentId}) — corrections cannot be corrected; correct the original payment`,
    )
  }

  const inserted = await db
    .insert(pilotPayments)
    .values({
      accountId: account.id,
      // The retraction: exactly the original amount, negated.
      amountDollars: -original.amountDollars,
      // The correction happens now, not on the original's (wrong) date.
      paidAt: new Date(),
      note: `correction of ${original.id}: ${flags.reason.trim()}`,
      correctsPaymentId: original.id,
    })
    .returning()
  const row = inserted[0]
  if (!row) fail('insert returned no row (unexpected — please investigate)')

  printPaymentRow(row.id, account, row.amountDollars, row.paidAt, row.correctsPaymentId, row.note)
  console.log('')
  console.log('next: if the original carried a wrong date/amount, re-enter the corrected payment with add-payment.')
}

async function runEnd(db: Db, flags: EndFlags): Promise<void> {
  const endedAt = parseDateInput('--ended', flags.endedRaw)
  const account = await resolveUserByEmail(db, flags.email)
  const record = await requirePilotRecord(db, account)
  if (record.endedAt) {
    fail(`${account.email}'s pilot already ended on ${formatDateUtc(record.endedAt)} — ended_at is set once`)
  }

  // The one UPDATE in this CLI: pilot end is lifecycle, not a correction
  // (payments and support entries stay append-only).
  await db.update(pilotAccounts).set({ endedAt }).where(eq(pilotAccounts.accountId, account.id))
  console.log(`ended pilot ${account.email}: pilot_accounts.ended_at set to ${formatDateUtc(endedAt)}`)
  console.log('(the one UPDATE in this CLI — pilot end is lifecycle, not a correction; everything else stays append-only)')
}

interface ListFlags {
  email: string
}

function parseListFlags(argv: string[]): ListFlags {
  const flags: ListFlags = { email: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      default: fail(`unknown flag ${flag} for list`, USAGE)
    }
  })
  return flags
}

async function runList(db: Db, flags: ListFlags): Promise<void> {
  if (flags.email !== '') {
    await printFullRecord(db, flags.email)
    return
  }

  const pilots = await db
    .select({ record: pilotAccounts, email: user.email })
    .from(pilotAccounts)
    .leftJoin(user, eq(pilotAccounts.accountId, user.id))
    .orderBy(pilotAccounts.createdAt)
  if (pilots.length === 0) {
    console.log('pilot records: none')
    return
  }

  // Pilot scale is a handful of accounts — aggregate in JS instead of SQL group-bys.
  const netByAccount = new Map<string, number>()
  for (const row of await db.select({ accountId: pilotPayments.accountId, amountDollars: pilotPayments.amountDollars }).from(pilotPayments)) {
    netByAccount.set(row.accountId, (netByAccount.get(row.accountId) ?? 0) + row.amountDollars)
  }
  const lastSupportByAccount = new Map<string, Date>()
  for (const row of await db.select({ accountId: supportLog.accountId, happenedAt: supportLog.happenedAt }).from(supportLog)) {
    const latest = lastSupportByAccount.get(row.accountId)
    if (!latest || row.happenedAt.getTime() > latest.getTime()) lastSupportByAccount.set(row.accountId, row.happenedAt)
  }

  const emailWidth = Math.max(...pilots.map((row) => (row.email ?? '(unknown account)').length))
  console.log(`pilot records (${pilots.length}):`)
  for (const { record, email } of pilots) {
    const shownEmail = (email ?? '(unknown account)').padEnd(emailWidth)
    const status = record.endedAt ? `ended ${formatDateUtc(record.endedAt)}` : 'active'
    const net = netByAccount.get(record.accountId) ?? 0
    const lastSupport = lastSupportByAccount.get(record.accountId)
    console.log(
      `  ${shownEmail}  seen $${record.priceGroupSeen} → pays $${record.priceConverted}  ` +
        `start ${formatDateUtc(record.pilotStartAt)}  ${status.padEnd('ended 2026-03-05'.length)}  ` +
        `net ${formatMoney(net).padEnd(4)}  last support ${lastSupport ? formatDateUtc(lastSupport) : '—'}`,
    )
  }
}

/** The full record: pilot row, every payment, support totals, workflow count. */
async function printFullRecord(db: Db, email: string): Promise<void> {
  const account = await resolveUserByEmail(db, email)
  const record = await requirePilotRecord(db, account)

  console.log(`pilot record: ${account.email} (${account.id})`)
  console.log(`  price       : seen $${record.priceGroupSeen} → pays $${record.priceConverted}/month`)
  console.log(
    record.depositPaidAt
      ? `  deposit     : $${record.depositDollars} paid ${formatDateUtc(record.depositPaidAt)}`
      : `  deposit     : none`,
  )
  console.log(`  start       : ${formatDateUtc(record.pilotStartAt)}`)
  console.log(record.endedAt ? `  status      : ended ${formatDateUtc(record.endedAt)}` : '  status      : active')
  console.log(`  note        : ${record.note ?? '—'}`)
  console.log(`  created     : ${formatDateUtc(record.createdAt)}`)

  const payments = await db
    .select()
    .from(pilotPayments)
    .where(eq(pilotPayments.accountId, account.id))
    .orderBy(pilotPayments.paidAt, pilotPayments.recordedAt)
  const net = payments.reduce((sum, payment) => sum + payment.amountDollars, 0)
  console.log(`payments (${payments.length}) — net ${formatMoney(net)}:`)
  for (const payment of payments) {
    console.log(
      `  ${payment.id}  ${formatSignedAmount(payment.amountDollars).padStart(3)}  ` +
        `paid ${formatDateUtc(payment.paidAt)}  corrects ${payment.correctsPaymentId ?? '—'}  note ${payment.note ?? '—'}`,
    )
  }

  const entries = await db
    .select({ bucket: supportLog.bucket, blocks: supportLog.blocks, happenedAt: supportLog.happenedAt })
    .from(supportLog)
    .where(eq(supportLog.accountId, account.id))
  let setupMinutes = 0
  let ongoingMinutes = 0
  let lastEntry: Date | null = null
  for (const entry of entries) {
    const minutes = entry.blocks * 30
    if (entry.bucket === 'setup') setupMinutes += minutes
    else ongoingMinutes += minutes
    if (!lastEntry || entry.happenedAt.getTime() > lastEntry.getTime()) lastEntry = entry.happenedAt
  }
  console.log(
    `  support     : setup ${setupMinutes} min · ongoing ${ongoingMinutes} min · last entry ${lastEntry ? formatDateUtc(lastEntry) : '—'}`,
  )

  const accountWorkflows = await db.select().from(workflows).where(eq(workflows.accountId, account.id))
  console.log(`  workflows   : ${accountWorkflows.length}`)
}

/* ------------------------------------------------------------------ */
/* Payment lookups shared by the correction paths                      */
/* ------------------------------------------------------------------ */

async function paymentOfAccount(db: Db, account: OperatorAccount, paymentId: string) {
  const rows = await db.select().from(pilotPayments).where(eq(pilotPayments.id, paymentId)).limit(1)
  const payment = rows[0]
  if (!payment) fail(`payment ${paymentId} does not exist`)
  if (payment.accountId !== account.id) {
    fail(`payment ${paymentId} belongs to a different account than ${account.email} — a correction can only name a payment of the same account`)
  }
  return payment
}

async function correctablePaymentOfAccount(db: Db, account: OperatorAccount, paymentId: string, label: string): Promise<string> {
  const payment = await paymentOfAccount(db, account, paymentId)
  if (payment.correctsPaymentId !== null) {
    fail(`${label} ${paymentId} is itself a correction (it corrects ${payment.correctsPaymentId}) — correct the original payment instead`)
  }
  return payment.id
}

function printPaymentRow(
  id: string,
  account: OperatorAccount,
  amountDollars: number,
  paidAt: Date,
  correctsPaymentId: string | null,
  note: string | null,
): void {
  console.log('recorded payment:')
  console.log(`  id      : ${id}`)
  console.log(`  account : ${account.email} (${account.id})`)
  console.log(`  amount  : ${formatSignedAmount(amountDollars)} USD, paid ${formatDateUtc(paidAt)}`)
  console.log(`  corrects: ${correctsPaymentId ?? '—'}`)
  console.log(`  note    : ${note ?? '—'}`)
}

// Expected failures exit through fail() above; anything unexpected (a
// database error, a bug) still surfaces as one readable line, not a trace.
await main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
