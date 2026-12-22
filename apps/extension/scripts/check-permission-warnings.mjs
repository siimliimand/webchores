/**
 * Permission-warning check (task 2.4, design.md decision 6): reads the
 * BUILT manifest (`.output/chrome-mv3/manifest.json`, or
 * `.output/chrome-mv3-store/manifest.json` when STORE_THIN=1 — same variant
 * selection as the build and store-pack.mjs) and prints
 *
 *   (a) the exact permission list split required / optional / host,
 *   (b) the EXPECTED Chrome install-time warning per required permission,
 *       hardcoded from the official permission list (see WARNING_TEXT —
 *       all six of ours document NO warning), and
 *   (c) a PASS/FAIL against the store policy: the required set must equal
 *       the pinned REQUIRED_PERMISSIONS and the FORBIDDEN_PERMISSIONS list
 *       (kept IDENTICAL to src/manifest.test.ts) must be absent.
 *
 * Run AFTER `wxt build`: `node apps/extension/scripts/check-permission-warnings.mjs`.
 * Exits 1 on FAIL so CI (store-package.yml) can gate the packaging job.
 *
 * THIS SCRIPT IS A LOCAL APPROXIMATION. The authoritative warnings are the
 * strings Chrome itself computes for the uploaded package:
 *   - `chrome.management.getPermissionWarningsByManifest` run against the
 *     built manifest's JSON in an about://extensions service-worker console
 *     (procedure in docs/store/build-and-submission.md), and
 *   - the Extension Update Testing Tool pass before submission
 *     (https://chromewebstore.google.com/detail/extension-update-testing-tool/gkfnipemdpnalkhacnkhmahhbpkpnblf).
 *
 * Warning sources (retrieved 2026-12-09):
 *   https://developer.chrome.com/docs/extensions/reference/permissions-list
 *   — `storage`, `alarms`, `sidePanel`, `scripting`, `power`, `offscreen`, `activeTab`
 *   each document NO "Warning displayed" line, i.e. no install-time
 *   warning. Optional permissions (`optional_permissions`) and
 *   `optional_host_permissions` add NO install warning: Chrome asks at the
 *   runtime grant click instead (our approval-screen flow).
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_DIR = fileURLToPath(new URL("..", import.meta.url));
// Build-variant selection (store-pack.mjs / wxt.config.ts): the same
// STORE_THIN env the build ran with picks the output dir — the thin store
// variant lands in `.output/chrome-mv3-store`, the default build in
// `.output/chrome-mv3`. Run this script with the SAME env as the build.
const STORE_THIN = process.env.STORE_THIN === "1";
const OUTPUT_DIR = join(EXTENSION_DIR, ".output", STORE_THIN ? "chrome-mv3-store" : "chrome-mv3");
const MANIFEST_PATH = join(OUTPUT_DIR, "manifest.json");

/** Pinned required set — MUST match wxt.config.ts / src/manifest.test.ts. */
const REQUIRED_PERMISSIONS = ["storage", "alarms", "sidePanel", "scripting", "power", "offscreen", "activeTab"];

/** Ship-without list — kept IDENTICAL to src/manifest.test.ts. */
const FORBIDDEN_PERMISSIONS = [
  "debugger",
  "notifications",
  "tabs",
  "tabGroups",
  "webNavigation",
  "background",
];

/**
 * Expected install-time warning per permission, from the official
 * permissions list (URL + date cited in the header). A permission missing
 * from this map documents NO warning — asserted via NO_WARNING.
 */
const WARNING_TEXT = {
  storage: null, // no "Warning displayed" in the official list
  alarms: null, // no "Warning displayed" in the official list
  sidePanel: null, // no "Warning displayed" in the official list
  scripting: null, // no warning by itself; host warnings come only with install-time host_permissions (we have NONE)
  power: null, // no "Warning displayed" in the official list
  offscreen: null, // no "Warning displayed" in the official list
  activeTab: null, // no "Warning displayed" in the official list
  // OPTIONAL-only in our build → no install warning; the runtime grant
  // prompt says "Manage your downloads" (documented string, shown at the
  // approval click, not at install).
  downloads: "Manage your downloads.",
};

const label = (text) => (text === null ? "(no install warning)" : `"${text}"`);

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

try {
  statSync(MANIFEST_PATH);
} catch {
  fail(`manifest.json not found — run \`pnpm --filter @bwa/extension build\` first.`);
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

const required = manifest.permissions ?? [];
const optional = manifest.optional_permissions ?? [];
const hostPermissions = manifest.host_permissions ?? [];
const optionalHostPermissions = manifest.optional_host_permissions ?? [];

/* (a) The exact permission split. */
console.log("== Built manifest permission split ==");
console.log(`manifest:        ${MANIFEST_PATH}`);
console.log(`name:            ${manifest.name}`);
console.log(`required:        ${JSON.stringify(required)}`);
console.log(`optional:        ${JSON.stringify(optional)}`);
console.log(`host:            ${JSON.stringify(hostPermissions)}`);
console.log(`optional host:   ${JSON.stringify(optionalHostPermissions)}`);

/* (b) Expected install-time warning per REQUIRED permission. */
console.log("\n== Expected install-time warnings (official permissions-list strings) ==");
let hadUnknownRequired = false;
for (const permission of required) {
  if (!(permission in WARNING_TEXT)) {
    console.log(
      `  ${permission}: NOT IN TABLE — treat as a warning-regression and re-check the official list.`,
    );
    hadUnknownRequired = true;
    continue;
  }
  console.log(`  ${permission}: ${label(WARNING_TEXT[permission])}`);
}
console.log(
  "  optional/optional_host permissions add NO install warning (runtime grant prompts only).",
);
const installWarnings = required.filter(
  (permission) => WARNING_TEXT[permission] !== undefined && WARNING_TEXT[permission] !== null,
);
console.log(`  Expected install-time warnings total: ${installWarnings.length}`);

/* (c) PASS/FAIL against the store policy. */
const requiredMatches =
  required.length === REQUIRED_PERMISSIONS.length &&
  [...required].sort().join() === [...REQUIRED_PERMISSIONS].sort().join();
const present = [...required, ...optional, ...hostPermissions, ...optionalHostPermissions];
const forbidden = present.filter((permission) => FORBIDDEN_PERMISSIONS.includes(permission));
const hasInstallTimeHosts = hostPermissions.length > 0;

console.log("\n== Store policy (pinned by src/manifest.test.ts) ==");
console.log(
  `  required set equals ${JSON.stringify([...REQUIRED_PERMISSIONS].sort())}: ${requiredMatches ? "PASS" : "FAIL"}`,
);
console.log(
  `  forbidden list absent everywhere: ${forbidden.length === 0 ? "PASS" : `FAIL (${forbidden.join(", ")})`}`,
);
console.log(
  `  no install-time host_permissions: ${hasInstallTimeHosts ? `FAIL (${JSON.stringify(hostPermissions)})` : "PASS"}`,
);

const ok = requiredMatches && forbidden.length === 0 && !hasInstallTimeHosts && !hadUnknownRequired;
console.log(
  `\n${ok ? "PASS" : "FAIL"}: ${ok ? "manifest is warning-clean — zero expected install-time warnings." : "manifest violates the store permission policy."}`,
);
process.exit(ok ? 0 : 1);
