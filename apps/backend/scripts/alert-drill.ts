import { argv, env, exit } from "node:process";
import { LogAlerts } from "../src/jobs/alerts.js";
import { EmailAlerts } from "../src/jobs/alerts-email.js";
import { WebhookAlerts } from "../src/jobs/alerts-webhook.js";
import type { Alerts } from "../src/jobs/alerts.js";
import { PostmarkMailer } from "../src/auth/postmark-mailer.js";
import type { Mailer } from "../src/auth/mailer.js";

/**
 * Alert drill (owner-tasks §1.2): fires ONE `self-check-failed` drill alert
 * through the SAME Alerts channel production uses, built from the SAME env
 * the server reads (src/server.ts's selection: ALERTS_WEBHOOK_URL wins, then
 * ALERTS_EMAIL through the resolved Mailer, else stderr LogAlerts).
 *
 * Why this script exists: the self-check (jobs/self-check.ts) has no switch
 * that makes it fail on demand, so proving that an alert reaches a PERSON
 * needs a manual trigger. The webhook channel already has one
 * (deploy/alerts-webhook.mjs); this script is the equivalent for BOTH
 * channels — most importantly the email channel, which cannot be exercised
 * by that mirror because it drives the production EmailAlerts class
 * (rate-limited, Postmark-backed) rather than re-implementing the POST.
 *
 * Like postmark-smoke.ts, the drill deliberately bypasses the database:
 * alert() never writes email_log or any table — the ops channels are
 * fire-and-forget by contract, and the human seeing the message IS the test.
 *
 * SAFE BY DEFAULT:
 * - DRY RUN unless `--yes` is passed (prints the channel it resolved and the
 *   exact alert it WOULD fire; makes NO network requests and NO sends).
 * - With no channel configured (neither ALERTS_WEBHOOK_URL nor ALERTS_EMAIL)
 *   `--yes` refuses: a drill through stderr proves nothing — the whole point
 *   of §1.2 is that a person, not a log, receives the alert.
 * - The webhook URL is only ever printed REDACTED (host + path length).
 *
 * Run (from the repo root, on the server, with the env sourced):
 *   export ALERTS_WEBHOOK_URL="$(sudo sed -n 's/^ALERTS_WEBHOOK_URL=//p' /etc/bwa/bwa.env)"
 *   # or, for the email channel, POSTMARK_* + ALERTS_EMAIL the same way
 *   pnpm --filter @bwa/backend exec tsx scripts/alert-drill.ts            # dry run
 *   pnpm --filter @bwa/backend exec tsx scripts/alert-drill.ts --yes      # fire
 */

interface Options {
  yes: boolean;
}

function usage(): string {
  return [
    "Fire one self-check-failed DRILL alert through the production Alerts channel (owner-tasks §1.2).",
    "",
    "No flags required. The channel is resolved from the environment exactly",
    "like the server resolves it (src/server.ts):",
    "  1. $ALERTS_WEBHOOK_URL → WebhookAlerts (POSTs the alert JSON),",
    "  2. else $ALERTS_EMAIL  → EmailAlerts through MAILER=postmark",
    "     (requires POSTMARK_TOKEN + POSTMARK_FROM, like production does),",
    "  3. else stderr (LogAlerts) — refused with --yes: a drill must reach a person.",
    "",
    "On the server the values live in /etc/bwa/bwa.env; export the ones for the",
    "channel you configured (owner-tasks §1.2 step 1) before running this.",
    "",
    "Optional:",
    "  --yes             Actually fire. Without it: dry run, nothing is sent.",
    "  --help            This text.",
  ].join("\n");
}

/** Host + path length only — a Slack/Discord webhook URL is itself a secret. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/…(${parsed.pathname.length + (parsed.search?.length ?? 0)} chars)`;
  } catch {
    return "…(unparseable URL)";
  }
}

const args = argv.slice(2);
const isHelp = args.includes("--help") || args.includes("-h");
if (isHelp) {
  console.log(usage());
  exit(0);
}
const options: Options = { yes: args.includes("--yes") };

// --- Resolve the channel EXACTLY like src/server.ts ------------------------

const webhookUrl = env.ALERTS_WEBHOOK_URL;
const alertsEmail = env.ALERTS_EMAIL;
let resolved: string;
let alerts: Alerts;
const deliveryErrors: unknown[] = [];
if (webhookUrl) {
  resolved = `webhook ${redactUrl(webhookUrl)}`;
  // onError collects instead of only logging, so the script can exit non-zero
  // when the POST failed — the class itself must stay silent by contract.
  alerts = new WebhookAlerts({
    url: webhookUrl,
    onError: (error) => {
      deliveryErrors.push(error);
      console.error(error instanceof Error ? error.message : error);
    },
  });
} else if (alertsEmail) {
  if (env.MAILER !== "postmark" || !env.POSTMARK_TOKEN || !env.POSTMARK_FROM) {
    console.error(
      "alert-drill: ALERTS_EMAIL is set but the mailer is not usable for a real send:",
      [
        env.MAILER !== "postmark"
          ? '  MAILER must be "postmark" (production rule: a console mailer never reaches a person)'
          : undefined,
        env.POSTMARK_TOKEN ? undefined : "  POSTMARK_TOKEN is missing",
        env.POSTMARK_FROM ? undefined : "  POSTMARK_FROM is missing",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    exit(1);
  }
  const mailer: Mailer = new PostmarkMailer({
    serverToken: env.POSTMARK_TOKEN,
    from: env.POSTMARK_FROM,
  });
  resolved = `email → ${alertsEmail} (Postmark)`;
  alerts = new EmailAlerts({
    mailer,
    to: alertsEmail,
    onError: (error) => {
      deliveryErrors.push(error);
      console.error(error instanceof Error ? error.message : error);
    },
  });
} else {
  resolved = "stderr (LogAlerts)";
  alerts = new LogAlerts();
}

console.log("alert-drill: configuration");
console.log(`  channel: ${resolved}`);
console.log(`  mailer:  ${env.MAILER ?? "(unset → console)"}`);

const alert = {
  kind: "self-check-failed" as const,
  message: "DRILL — scheduled alert drill (owner-tasks §1.2), not a real failure",
  details: { drill: "scripts/alert-drill.ts" },
};

if (!options.yes) {
  console.log("\nalert-drill: DRY RUN — nothing sent. The alert that --yes would fire:");
  console.log(`  kind:    ${alert.kind}`);
  console.log(`  message: ${alert.message}`);
  console.log(`  details: ${JSON.stringify(alert.details)}`);
  if (resolved.startsWith("stderr")) {
    console.log(
      "\nalert-drill: NO alert channel is configured in this environment — a drill here proves nothing.",
      "\n  Set ALERTS_WEBHOOK_URL or ALERTS_EMAIL in /etc/bwa/bwa.env (owner-tasks §1.2 step 1), restart, and re-run.",
    );
  }
  exit(0);
}

if (resolved.startsWith("stderr")) {
  console.error(
    "\nalert-drill: refusing to fire: no alert channel is configured (ALERTS_WEBHOOK_URL / ALERTS_EMAIL).",
    "\n  A drill through stderr proves nothing — set a channel in /etc/bwa/bwa.env first (owner-tasks §1.2 step 1).",
  );
  exit(1);
}

// Fire. alert() NEVER throws (channel contract), so delivery problems are
// only visible through the onError sink wired above.
await alerts.alert(alert);

if (deliveryErrors.length > 0) {
  console.error(
    `\nalert-drill: FIRED but delivery FAILED (${deliveryErrors.length} error(s) above).`,
  );
  console.error("Fix the channel configuration and re-run — a person has NOT been reached.");
  exit(1);
}

console.log(
  "\nalert-drill: FIRED without errors. Acceptance is NOT delivery — confirm NOW that a PERSON saw it:",
);
console.log(
  "  webhook: the message appeared in Slack/Discord (phone notification, not just a 200).",
);
console.log(
  '  email:   the mail is in the ops inbox (check spam), subject "[BWA alert] self-check-failed: …".',
);
console.log(
  "Then record date + channel + result as the next free decision-log entry (owner-tasks §1.2 step 4).",
);
