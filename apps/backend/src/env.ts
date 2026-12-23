import { z } from 'zod'
import { parseConnectorVendors } from './connector/redirect-allowlist.js'

/**
 * Backend environment. Parsed with zod once at startup (or per buildApp call in
 * tests) so a misconfigured deployment fails fast with a readable message.
 *
 * The infrastructure values are not vendor-specific: DATABASE_URL is a plain
 * Postgres connection string (Ubicloud on Hetzner in production,
 * docker-compose in development). The one vendor LIST here,
 * `CONNECTOR_VENDORS`, names the chat vendors whose callbacks may authorize
 * and is validated against the allowlist module's known ids at boot.
 */

export const envSchema = z.object({
  /**
   * Arms the production-only rules below (see superRefine: alerts must reach
   * a person, a console mailer never counts). The systemd unit
   * (deploy/bwa-api.service) sets it in production; another unit handles that
   * file.
   */
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Standard Postgres connection string. The only DB configuration there is. */
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  /** Better Auth secret (>= 32 chars). Generate with `openssl rand -base64 32`. */
  AUTH_SECRET: z.string().min(32, 'AUTH_SECRET must be at least 32 characters'),
  /** Public base URL of this API; Better Auth builds email links from it. */
  BASE_URL: z.string().url().default('http://localhost:3000'),
  /** Listen port. */
  PORT: z.coerce.number().int().positive().default(3000),
  /** Mailer implementation. 'console' logs emails (dev/test); 'postmark' sends via the Postmark REST API (task 9.8). */
  MAILER: z.enum(['console', 'postmark']).default('console'),
  /** Postmark server token. Required when MAILER=postmark. */
  POSTMARK_TOKEN: z.string().min(1).optional(),
  /**
   * From address for Postmark sends, e.g. 'WebChores
   * <no-reply@example.com>'. Must be a verified sender on the Postmark side
   * (SPF/DKIM on the product domain — deploy configures that, task 9.12).
   * Required when MAILER=postmark.
   */
  POSTMARK_FROM: z.string().min(3).optional(),
  /** Origin of the web app (same VM in production); added to Better Auth trusted origins and used in notification-email links. */
  WEB_ORIGIN: z.string().url().optional(),
  /** Start pg-boss and create the job queues (dev/test bootstrap; deploy wave 9.12 owns production). */
  JOBS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * Missed-run grace in minutes: a run whose late window ended less than this
   * long ago is not yet reported missed — offline devices catch up late
   * (device-sync spec: a server outage never stops runs).
   */
  JOBS_MISSED_RUN_GRACE_MINUTES: z.coerce.number().int().nonnegative().default(15),
  /** Cron (pg-boss): missed-run detection sweeps. */
  JOBS_MISSED_RUN_CRON: z.string().default('*/10 * * * *'),
  /** Cron (pg-boss): reconciliation sweep (also extends the expected-run horizon hourly). */
  JOBS_RECONCILIATION_CRON: z.string().default('5 * * * *'),
  /** Cron (pg-boss): run-log retention deletion. */
  JOBS_RETENTION_CRON: z.string().default('30 3 * * *'),
  /** Cron (pg-boss): detector self-check (9.11) — the monitor monitoring itself. */
  JOBS_SELF_CHECK_CRON: z.string().default('45 3 * * *'),
  /** Cron (pg-boss): offline-period alert sweep (daily; design decision 4 of add-offline-aware-scheduling). */
  JOBS_OFFLINE_ALERT_CRON: z.string().default('0 4 * * *'),
  /** Cron (pg-boss): expired run-attachment cleanup sweep (hourly; add-email-file-attachments). */
  JOBS_ATTACHMENT_CLEANUP_CRON: z.string().default('20 * * * *'),
  /** Cron (pg-boss): expired Watch change-lines cleanup sweep (hourly; add-watch-workflows). */
  JOBS_CHANGE_LINES_CLEANUP_CRON: z.string().default('35 * * * *'),
  /**
   * Cron (pg-boss): connector retention sweep (hourly; add-chat-connector
   * task 2.5). HOURLY, not daily: the ack+1h grace promises the recording is
   * deleted within one hour of the first acknowledged draft (privacy spec),
   * which a daily sweep would miss by up to ~24 h.
   */
  JOBS_CONNECTOR_RETENTION_CRON: z.string().default('50 * * * *'),
  /** Run logs older than this many days are deleted; run rows stay as the history skeleton (privacy spec: 30). */
  JOBS_RETENTION_LOG_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * How long a revoked device-token hash keeps answering 410
   * account-deleted after its account was deleted (add-account-data-rights).
   * After the window the row is purged by retention and the token degrades to
   * a plain 401.
   */
  REVOKED_DEVICE_TOKEN_DAYS: z.coerce.number().int().positive().default(90),
  /**
   * Directory of the built web app (apps/web/dist) to serve statically as the
   * SPA fallback (task 9.12, design 15: one origin serves API + web). When
   * unset, a default relative to the repo root is used; when the directory
   * does not exist, NO static serving registers (dev without a built web app
   * still boots — API-only mode). Production usually serves the dist straight
   * from Caddy instead (see deploy/README.md); this Fastify path is the
   * single-process fallback/preview mode.
   */
  WEB_DIST: z.string().min(1).optional(),
  /**
   * When set, job alerts (see jobs/alerts.ts for the kind list) POST as JSON
   * to this webhook URL instead of only logging to stderr (task 9.12).
   * Plain receivers get `{kind, message, details?, at}`; a Telegram Bot API
   * sendMessage URL (`https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<id>`)
   * is detected and gets Telegram's `{chat_id, text}` shape — the chat_id
   * rides in the query string so this URL stays the only config.
   * Delivery never throws — a webhook failure is logged and dropped, it must
   * never break a worker.
   */
  ALERTS_WEBHOOK_URL: z.string().url().optional(),
  /**
   * Ops mailbox that receives job alerts through the Mailer — rate-limited to
   * one email per alert kind per 15 minutes (see jobs/alerts-email.ts). The
   * fallback channel when no ALERTS_WEBHOOK_URL is configured; production
   * requires at least one of the two (superRefine below), so alerts can never
   * silently fall back to stderr.
   */
  ALERTS_EMAIL: z.string().email().optional(),
  /** Fastify/pino log level. */
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * Comma-separated list of trusted proxy addresses/CIDRs (e.g. `127.0.0.1`).
   * When set, Fastify derives `request.ip` as the right-most untrusted
   * X-Forwarded-For entry — the real client address behind nginx/Cloudflare.
   * Deliberately NEVER `true`: an explicit list only, so a client-supplied
   * forwarded header can never spoof the address the pairing limiter keys on
   * when the port is exposed directly. Unset (the default — dev, tests)
   * keeps today's behaviour: `request.ip` is the direct peer address.
   */
  TRUST_PROXY: z
    .string()
    .trim()
    .min(1)
    .optional()
    .transform((v) =>
      v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter((s) => s.length > 0),
    ),
  /** Pairing rate limit: consecutive bad codes allowed per IP within the window. */
  PAIRING_MAX_FAILURES: z.coerce.number().int().positive().default(5),
  /** Pairing rate limit window in milliseconds. */
  PAIRING_FAILURE_WINDOW_MS: z.coerce.number().int().positive().default(600_000),

  // --- Billing (change add-billing) ---------------------------------------

  /**
   * Arms plan enforcement (design decision 2). Off — the default until the
   * public launch — every account keeps the full feature set and the plan
   * is only REPORTED (heartbeat reply, Billing page). On, entitlements gate
   * the server-side features (email notices, backup and restore,
   * attachments, Watch emails) with 402 plan-required; ingest and heartbeats
   * stay open regardless. Flipping this on in production requires the Paddle
   * credentials below (superRefine) — half-configured billing must fail at
   * boot, never at the first checkout.
   */
  BILLING_ENFORCED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Paddle Billing API key — Bearer token for api.paddle.com (sandbox deploys use a sandbox key + sandbox base URL). */
  PADDLE_API_KEY: z.string().min(1).optional(),
  /**
   * Paddle webhook destination secret (`pdl_ntfset_…`) — verifies the
   * Paddle-Signature header on the webhook route. Events whose signature
   * does not verify are rejected without touching subscription state.
   */
  PADDLE_WEBHOOK_SECRET: z.string().min(1).optional(),
  /** Paddle price id for the 'solo' price group — the public-listing Solo price. */
  PADDLE_PRICE_ID_SOLO: z.string().min(1).optional(),
  /**
   * Paddle price id for the 'solo-pilot' price group — the pilot-deposit
   * price: a pilot's checkout bills this price with their demand-test
   * deposit (`pilot_accounts.deposit_dollars`) credited once against the
   * first invoice, at the price group they saw (`price_group_seen`, the
   * $15 / $39 groups).
   */
  PADDLE_PRICE_ID_SOLO_PILOT: z.string().min(1).optional(),
  /**
   * Paddle discount id (a fixed-amount discount object created at the
   * provider, matching the standard deposit amount) applied to a pilot's
   * FIRST checkout invoice — the deposit credit (add-billing design
   * decision 6). Its one-time use is recorded as a billing_events row
   * (`deposit-credit:<account id>`), so a later checkout is minted WITHOUT
   * the discount. Unset, pilots' checkouts bill full price (the route logs
   * a warning).
   */
  PADDLE_DEPOSIT_DISCOUNT_ID: z.string().min(1).optional(),
  /** Cron (pg-boss): billing reconciliation sweep (daily; pulls provider state for accounts whose last event is older than 24 hours). */
  JOBS_BILLING_RECONCILE_CRON: z.string().default('15 4 * * *'),
  /** Cron (pg-boss): lapsed-backup sweep (daily; add-billing design decision 7 — stamps lapsed plans, emails at lapse and 7 days before deletion, deletes backups after 90 days). */
  JOBS_BACKUP_LAPSE_CRON: z.string().default('25 4 * * *'),

  // --- Hosted AI, route A (change add-hosted-ai-drafting) ------------------

  /**
   * Arms the hosted drafting relay (`/api/v1/drafting/turn`). UNSET — the
   * default until the vendor contract is signed (decision-log 017) — the
   * route is OFF: the relay answers `503 hosted-ai-off` and the heartbeat
   * reports `hostedAiAvailable: false`, which hides the picker entry for
   * everyone. 'openrouter' is THE vendor (decision-log 017 — EU in-region
   * routing + ZDR pinned in the adapter); 'google' is the tested fallback;
   * 'scripted' is the test fake (ScriptedAiVendor) and is refused in
   * production below.
   */
  AI_VENDOR: z.enum(['openrouter', 'google', 'scripted']).optional(),
  /** The vendor's server-side API key. Required (any environment) when AI_VENDOR is set. */
  AI_API_KEY: z.string().min(1).optional(),
  /** The model id (decision-log 016 pins gemini-3.5-flash). Required when AI_VENDOR is set. */
  AI_MODEL: z.string().min(1).optional(),
  /** Input price in USD per million tokens — the ledger's per-row price version. Required when AI_VENDOR is set. */
  AI_INPUT_USD_PER_MTOK: z.coerce.number().positive().optional(),
  /** Output price in USD per million tokens. Required when AI_VENDOR is set. */
  AI_OUTPUT_USD_PER_MTOK: z.coerce.number().positive().optional(),
  /**
   * A second model for building (purposes build-step and edit), with its own
   * price version (decision-log 056). UNSET: AI_MODEL builds too. The three
   * go together. Vendor and key are the same as for AI_MODEL.
   */
  AI_BUILD_MODEL: z.string().min(1).optional(),
  AI_BUILD_INPUT_USD_PER_MTOK: z.coerce.number().positive().optional(),
  AI_BUILD_OUTPUT_USD_PER_MTOK: z.coerce.number().positive().optional(),
  /**
   * A stronger model for the build turn after something failed (decision-log
   * 064). UNSET: the build model answers it too. The three go together.
   */
  AI_BUILD_STRONG_MODEL: z.string().min(1).optional(),
  AI_BUILD_STRONG_INPUT_USD_PER_MTOK: z.coerce.number().positive().optional(),
  AI_BUILD_STRONG_OUTPUT_USD_PER_MTOK: z.coerce.number().positive().optional(),
  /** Monthly hosted-AI cost cap per account, USD (decision-log 016: 5). Required when AI_VENDOR is set. */
  AI_MONTHLY_CAP_USD: z.coerce.number().positive().optional(),
  /** Hosted attempts per workflow per rolling day (decision-log 016: 10, the device's own day limit). Required when AI_VENDOR is set. */
  AI_WORKFLOW_DAILY_ATTEMPTS: z.coerce.number().int().positive().optional(),
  /**
   * Hosted TRIAL caps (add-guided-builder tasks 5.1/5.2 — decision-log 025's
   * ASSUMED values; task 6.2's token tests retune them via env, no release).
   * OPTIONAL with defaults so existing deployments and tests never set them.
   * The trial spend cap bounds one account's free first workflow; the global
   * daily cap bounds ALL trial accounts together per UTC day; the repair
   * count bounds hosted repairs of the trial workflow per UTC month.
   */
  /** Trial spend cap per account, USD (decision-025 assumed: 1.0). */
  AI_TRIAL_CAP_USD: z.coerce.number().positive().default(1),
  /** Global trial spend per UTC day across ALL accounts, USD (decision-025 assumed: 25). */
  AI_TRIAL_DAILY_GLOBAL_USD: z.coerce.number().positive().default(25),
  /** Hosted repairs of the trial workflow per UTC month (decision-025 assumed: 3). */
  AI_TRIAL_REPAIRS_PER_MONTH: z.coerce.number().int().positive().default(3),
  /**
   * Guided-session turns (add-guided-builder, decision-log 027): purposes
   * build-step/edit are bounded per SESSION (one turn per step, question or
   * outline follow-up) instead of by the per-workflow daily ATTEMPT cap, plus
   * a loose per-workflow daily backstop against a client minting a fresh
   * session id per call. Money stays bounded by the cost caps.
   */
  AI_GUIDED_SESSION_MAX_TURNS: z.coerce.number().int().positive().default(60),
  AI_GUIDED_WORKFLOW_DAILY_TURNS: z.coerce.number().int().positive().default(200),

  // --- Security headers (change harden-for-public-launch, tasks 3.1/3.2) ---

  /**
   * The rollout switch for the app's content security policy (task 3.2):
   * 'true' ships the policy under Content-Security-Policy-Report-Only —
   * browsers evaluate it and POST violations to /api/v1/csp-report, which
   * LOGS them — so one deploy reads the production violations before the
   * policy is enforced. 'false' (the default for every environment after
   * the rollout) enforces.
   */
  CSP_REPORT_ONLY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * The payment provider's SCRIPT origin allowed (only) on the Billing
   * page's CSP. Defaults to Paddle's CDN; a different merchant of record
   * overrides it here instead of widening every page's policy.
   */
  PAYMENT_SCRIPT_ORIGIN: z.string().url().optional(),

  // --- Chat connector vendors (change add-chatgpt-connector, task 2.1) -----

  /**
   * The chat vendors whose redirect callbacks may authorize, as a
   * comma-separated list validated against the known ids at boot
   * (`parseConnectorVendors` in src/connector/redirect-allowlist.ts — the
   * same module that holds the URLs). Default `claude`, so production
   * changes nothing until the owner sets `claude,chatgpt` and restarts
   * (design decision 2: switching a vendor is a restart, not a release).
   * Unknown ids or an empty result fail the parse — a half-typed list must
   * never silently narrow (or widen) the allowlist at the first authorize.
   */
  CONNECTOR_VENDORS: z
    .string()
    .default('claude')
    .transform((v) => parseConnectorVendors(v)),
})
  // Cross-field rules: a half-configured Postmark mailer — or a production
  // deployment whose alerts would land nowhere a human reads — must fail at
  // startup, not at the first verification email or the first lost run.
  .superRefine((env, ctx) => {
    // The Postmark rules only bite when Postmark is selected; the production
    // honesty rules below run for every mailer.
    if (env.MAILER === 'postmark') {
      if (!env.POSTMARK_TOKEN) {
        ctx.addIssue({ code: 'custom', path: ['POSTMARK_TOKEN'], message: 'POSTMARK_TOKEN is required when MAILER=postmark' })
      }
      if (!env.POSTMARK_FROM) {
        ctx.addIssue({ code: 'custom', path: ['POSTMARK_FROM'], message: 'POSTMARK_FROM is required when MAILER=postmark' })
      }
    }
    // superRefine runs AFTER transforms: TRUST_PROXY is already
    // string[] | undefined here.
    if (env.TRUST_PROXY !== undefined && env.TRUST_PROXY.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: 'TRUST_PROXY is set but parses to no addresses (comma-separated list expected)' })
    }
    if (env.NODE_ENV === 'production' && !env.ALERTS_WEBHOOK_URL && !env.ALERTS_EMAIL) {
      ctx.addIssue({ code: 'custom', path: ['ALERTS_WEBHOOK_URL'], message: 'ALERTS_WEBHOOK_URL or ALERTS_EMAIL is required when NODE_ENV=production — alerts must reach a person, never fall back to stderr' })
    }
    if (env.NODE_ENV === 'production' && env.ALERTS_EMAIL && env.MAILER !== 'postmark') {
      ctx.addIssue({ code: 'custom', path: ['ALERTS_EMAIL'], message: 'ALERTS_EMAIL requires MAILER=postmark when NODE_ENV=production — a console mailer never reaches a person' })
    }
    // Billing (add-billing): the same production-honesty shape as the alert
    // rules above. Enforcement switched on without the provider credentials
    // would fail at the first checkout — and a webhook without its secret
    // would silently reject every event — so fail at boot instead.
    if (env.NODE_ENV === 'production' && env.BILLING_ENFORCED) {
      if (!env.PADDLE_API_KEY) {
        ctx.addIssue({ code: 'custom', path: ['PADDLE_API_KEY'], message: 'PADDLE_API_KEY is required when NODE_ENV=production and BILLING_ENFORCED=true' })
      }
      if (!env.PADDLE_WEBHOOK_SECRET) {
        ctx.addIssue({ code: 'custom', path: ['PADDLE_WEBHOOK_SECRET'], message: 'PADDLE_WEBHOOK_SECRET is required when NODE_ENV=production and BILLING_ENFORCED=true' })
      }
      if (!env.PADDLE_PRICE_ID_SOLO) {
        ctx.addIssue({ code: 'custom', path: ['PADDLE_PRICE_ID_SOLO'], message: 'PADDLE_PRICE_ID_SOLO is required when NODE_ENV=production and BILLING_ENFORCED=true' })
      }
      if (!env.PADDLE_PRICE_ID_SOLO_PILOT) {
        ctx.addIssue({ code: 'custom', path: ['PADDLE_PRICE_ID_SOLO_PILOT'], message: 'PADDLE_PRICE_ID_SOLO_PILOT is required when NODE_ENV=production and BILLING_ENFORCED=true' })
      }
    }
    // Hosted AI (add-hosted-ai-drafting): switching the route on without its
    // full configuration would fail at the first drafting turn (or bill
    // nothing and cap nothing) — and the scripted test vendor must never
    // answer production traffic. Fail at boot instead.
    if (env.AI_VENDOR !== undefined) {
      const aiRequired: Array<[keyof Env, string]> = [
        ['AI_API_KEY', 'AI_API_KEY'],
        ['AI_MODEL', 'AI_MODEL'],
        ['AI_INPUT_USD_PER_MTOK', 'AI_INPUT_USD_PER_MTOK'],
        ['AI_OUTPUT_USD_PER_MTOK', 'AI_OUTPUT_USD_PER_MTOK'],
        ['AI_MONTHLY_CAP_USD', 'AI_MONTHLY_CAP_USD'],
        ['AI_WORKFLOW_DAILY_ATTEMPTS', 'AI_WORKFLOW_DAILY_ATTEMPTS'],
      ]
      for (const [key, label] of aiRequired) {
        if (env[key] === undefined) {
          ctx.addIssue({ code: 'custom', path: [key], message: `${label} is required when AI_VENDOR is set` })
        }
      }
      // A build model without its prices would be billed at another model's.
      for (const group of [
        ['AI_BUILD_MODEL', 'AI_BUILD_INPUT_USD_PER_MTOK', 'AI_BUILD_OUTPUT_USD_PER_MTOK'],
        ['AI_BUILD_STRONG_MODEL', 'AI_BUILD_STRONG_INPUT_USD_PER_MTOK', 'AI_BUILD_STRONG_OUTPUT_USD_PER_MTOK'],
      ] as const) {
        if (!group.some((key) => env[key] !== undefined)) continue
        for (const key of group) {
          if (env[key] === undefined) {
            ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required when another setting of its group is set` })
          }
        }
      }
      if (env.NODE_ENV === 'production' && env.AI_VENDOR === 'scripted') {
        ctx.addIssue({ code: 'custom', path: ['AI_VENDOR'], message: 'AI_VENDOR=scripted is the test fake and is not allowed when NODE_ENV=production' })
      }
    }
  })

export type Env = z.infer<typeof envSchema>

/** Parse an arbitrary env source (defaults to process.env). Pure, no caching. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source)
}

let cached: Env | null = null

/** Lazily parsed + cached env for the running server process (main.ts). */
export function getEnv(): Env {
  cached ??= loadEnv()
  return cached
}

/** Test-only: drop the cache so a later getEnv() re-reads process.env. */
export function resetEnvCacheForTests(): void {
  cached = null
}

const databaseUrlSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
})

/**
 * Narrow parse for tools that only need the database (db:migrate, tests):
 * no AUTH_SECRET etc. required for a pure migration run.
 */
export function loadDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string {
  return databaseUrlSchema.parse(source).DATABASE_URL
}
