/**
 * Manifest guard (task 4.1): pins the permission policy of the BUILT
 * manifest in `.output/chrome-mv3/manifest.json` — or
 * `.output/chrome-mv3-store/manifest.json` when STORE_THIN=1 (same variant
 * selection as the build; see OUTPUT_DIR_NAME below). The store variant
 * additionally asserts the recorder-free build (bottom describe).
 *
 * Runs AFTER `wxt build` via `pnpm --filter @bwa/extension test:manifest`
 * (CI runs it explicitly right after the build step). It FAILS if anyone
 * adds a forbidden permission (`tabs`, `debugger`, `background`, …) or drops
 * one of the required ones — the install-warning budget is a product
 * decision (Final Plan "Permissions" table, design.md decision 8), not a
 * bundler side effect.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { googleClientId } from "./buildConfig/googleClientId";

/** Exactly the required set from wxt.config.ts (no install warnings). */
const REQUIRED_PERMISSIONS = ["storage", "alarms", "sidePanel", "scripting", "power", "offscreen", "activeTab"];

/** Ship-without list: decision-log 001 (`background`, `debugger`) + Final Plan ("Avoided"). */
const FORBIDDEN_PERMISSIONS = [
  "debugger",
  "notifications",
  "tabs",
  "tabGroups",
  "webNavigation",
  "background",
];

const DEV_ORIGINS = ["http://localhost:5173/*", "http://127.0.0.1:5173/*"];

/**
 * Build-VARIANT selection, the same env style the build itself uses
 * (wxt.config.ts STORE_THIN / E2E_AUTO_GRANT): the test reads whichever
 * output dir the preceding build produced, so the SAME guards run per
 * variant — `STORE_THIN=1 pnpm --filter @bwa/extension test:manifest` pins
 * the store build, the plain run pins the default build.
 */
const STORE_THIN = process.env.STORE_THIN === "1";
const OUTPUT_DIR_NAME = STORE_THIN ? "chrome-mv3-store" : "chrome-mv3";

/**
 * The production web origin (task 9.12). Mirrors src/lib/config.ts: the
 * default is the production origin itself (`https://webchores.com`,
 * DEFAULT_BACKEND_URL's compiled-in fallback — design 15: one origin serves
 * API + web); an override at BUILD time
 * (`PROD_WEB_ORIGIN=… pnpm --filter @bwa/extension build`) is honoured here
 * because the test reads the same process env the build used in CI pipelines
 * that set both. Nothing else may appear in externally_connectable.matches.
 */
const PROD_ORIGIN = (process.env.PROD_WEB_ORIGIN || "https://webchores.com").replace(
  /\/+$/,
  "",
);

/** Minimal typed shape of the manifest keys under test (no `any`). */
interface ManifestJson {
  readonly name?: unknown;
  readonly permissions?: unknown;
  readonly optional_permissions?: unknown;
  readonly host_permissions?: unknown;
  readonly optional_host_permissions?: unknown;
  readonly externally_connectable?: { readonly matches?: unknown };
  readonly action?: { readonly default_title?: unknown; readonly default_popup?: unknown };
  readonly side_panel?: { readonly default_path?: unknown };
}

function readManifest(): ManifestJson {
  const path = new URL(`../.output/${OUTPUT_DIR_NAME}/manifest.json`, import.meta.url);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(
      STORE_THIN
        ? "manifest.json not found in .output/chrome-mv3-store — run `STORE_THIN=1 pnpm --filter @bwa/extension build` first (test:manifest runs after a build, with the SAME env)."
        : "manifest.json not found — run `pnpm --filter @bwa/extension build` first (test:manifest runs after a build).",
    );
  }
  return JSON.parse(text) as ManifestJson;
}

function permissionList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`manifest.${label} is missing or not a string[]`);
  }
  return value as string[];
}

/** Tolerant variant for keys that may legitimately be absent (e.g. host_permissions). */
function optionalPermissionList(value: unknown): string[] {
  return Array.isArray(value) ? permissionList(value, "(array)") : [];
}

describe(`built ${STORE_THIN ? "chrome-mv3-store" : "chrome-mv3"} manifest`, () => {
  const manifest = readManifest();

  test("required permissions are EXACTLY the required set", () => {
    expect(permissionList(manifest.permissions, "permissions").sort()).toEqual(
      [...REQUIRED_PERMISSIONS].sort(),
    );
  });

  // `identity` is optional and exists ONLY in a build with a Google client id
  // (BWA_GOOGLE_CLIENT_ID, never the store-thin build): add-condition-paths-tabs-and-google-files 6.1.
  const GOOGLE_CLIENT_ID = googleClientId({ env: process.env, cwd: process.cwd() });
  const GOOGLE_BUILD = !STORE_THIN && GOOGLE_CLIENT_ID !== "";

  test("downloads is the only optional permission (plus identity in a build with a Google client id)", () => {
    expect(permissionList(manifest.optional_permissions, "optional_permissions")).toEqual(
      GOOGLE_BUILD ? ["downloads", "identity"] : ["downloads"],
    );
  });

  test("the oauth2 key and its single scope exist only in a build with a Google client id", () => {
    const oauth2 = (manifest as unknown as { oauth2?: { client_id?: string; scopes?: string[] } }).oauth2;
    if (!GOOGLE_BUILD) {
      expect(oauth2).toBeUndefined();
      return;
    }
    expect(oauth2?.client_id).toBe(GOOGLE_CLIENT_ID);
    expect(oauth2?.scopes).toEqual(["https://www.googleapis.com/auth/drive.file"]);
  });

  /**
   * Own-AI drafting permission check (add-own-ai-drafting task 2.3): the
   * provider API origins (drafting/keys.ts PROVIDER_ORIGINS) must stay
   * grantable AT ADD TIME — i.e. both wildcard schemes remain in
   * `optional_host_permissions` (requested via permissions.request when a
   * key is added, released on remove; design.md decision 5 / migration
   * plan). OPTIONAL host permissions add no install-time warning, and
   * `host_permissions` stays EMPTY in the default build — no install-time
   * warning change, exactly the migration plan's claim. wxt.config.ts
   * already declares both: this test pins it against regression.
   */
  test("provider origins stay request-at-add-time (optional host permissions; no install-time grant)", () => {
    const optionalHost = optionalPermissionList(manifest.optional_host_permissions);
    expect(optionalHost).toContain("https://*/*");
    expect(optionalHost).toContain("http://*/*");
    // The provider origin patterns themselves must NOT be baked in — they
    // are per-provider add-time requests, not manifest entries.
    expect(optionalHost).not.toContain("https://api.anthropic.com/*");
    expect(optionalHost).not.toContain("https://generativelanguage.googleapis.com/*");
    // Default + store builds keep ZERO install-time host permissions (the
    // e2e build's fixture-domain grant is a separate variant this test
    // never runs against).
    expect(optionalPermissionList(manifest.host_permissions)).toEqual([]);
  });

  test("no forbidden permission anywhere in the manifest", () => {
    const all = [
      ...permissionList(manifest.permissions, "permissions"),
      ...permissionList(manifest.optional_permissions, "optional_permissions"),
      ...optionalPermissionList(manifest.host_permissions),
      ...optionalPermissionList(manifest.optional_host_permissions),
    ];
    expect(all.filter((permission) => FORBIDDEN_PERMISSIONS.includes(permission))).toEqual([]);
  });

  test("externally_connectable lists exactly the origins of this build variant", () => {
    const matches = permissionList(
      manifest.externally_connectable?.matches,
      "externally_connectable.matches",
    );
    // Dev origins (the vite dev server) are present on BOTH variants.
    for (const origin of DEV_ORIGINS) {
      expect(matches).toContain(origin);
    }
    // Variant marker: only the E2E_AUTO_GRANT build carries `downloads` as a
    // REQUIRED permission (see wxt.config.ts). It decides which
    // externally_connectable set this manifest must carry — the origin list
    // is a manifest key, not a permission; this test pins it too.
    const isE2EBuild = permissionList(manifest.permissions, "permissions").includes("downloads");
    const expected = isE2EBuild ? [...DEV_ORIGINS] : [...DEV_ORIGINS, `${PROD_ORIGIN}/*`];
    expect([...matches].sort()).toEqual([...expected].sort());
  });

  test("every externally connectable origin is a whole web address", () => {
    for (const match of (manifest.externally_connectable?.matches ?? []) as string[]) {
      expect(match).toMatch(/^https?:\/\/[^/]+\/\*$/);
    }
  });

  test("side panel is registered", () => {
    expect(manifest.side_panel?.default_path).toBe("sidepanel.html");
  });

  test("the icon has a tooltip and no popup (a popup would stop the click from opening the panel)", () => {
    expect(manifest.action?.default_title).toBe("Open WebChores");
    expect(manifest.action?.default_popup).toBeUndefined();
  });

  test("name", () => {
    expect(manifest.name).toBe("WebChores: Browser Workflow Automation");
  });

  test("the Web Store accepts the version and description", () => {
    const { version, description = "" } = manifest as ManifestJson & {
      version: string;
      description?: string;
    };
    // Not all zeros, and at most 132 characters of description.
    expect(version).toMatch(/[1-9]/);
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(132);
  });

  /**
   * The bundled sample ships (add-store-thin-build tasks 1.2 + 1.5): WXT
   * copies `src/public/sample-workflow.json` verbatim to the output root,
   * so it lands in the store zip at its top level. The reviewer imports it
   * through the same validate → approval → permissions path as any user
   * file — nothing in the build is pre-approved. This guard fails the
   * store build if the sample is missing, renamed, or stops matching the
   * shipped schema ('1.0') and step kind ('fetch').
   */
  test("the bundled sample workflow ships in the built output", () => {
    const path = new URL(`../.output/${OUTPUT_DIR_NAME}/sample-workflow.json`, import.meta.url);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      throw new Error(
        `sample-workflow.json not found in .output/${OUTPUT_DIR_NAME} — the store build must ship the bundled sample (src/public/sample-workflow.json).`,
      );
    }
    const sample = JSON.parse(text) as { schema?: unknown; kind?: unknown };
    expect(sample.schema).toBe("1.0");
    expect(sample.kind).toBe("fetch");
  });

  /**
   * Store-variant guards (add-store-thin-build tasks 1.2/1.5): the
   * STORE_THIN build ships NO recorder (proposal: "no recorder and no
   * AI"). WXT's `filterEntrypoints` exclusion must have kept the unlisted
   * recorder capture pair (`recorder-capture.js`/`recorder-observe.js`,
   * dynamically registered during recording sessions) out of the output —
   * these tests run ONLY when the manifest under test IS the store build
   * (STORE_THIN=1) and fail the packaging gate on any recorder-*.js file
   * anywhere in the built tree. The default build legitimately contains
   * them and is NOT pinned to their absence.
   */
  describe.skipIf(!STORE_THIN)("store variant (STORE_THIN=1): recorder-free build", () => {
    function listFiles(dir: string, base = dir, acc: string[] = []): string[] {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) listFiles(fullPath, base, acc);
        else if (entry.isFile()) acc.push(fullPath);
      }
      return acc;
    }

    const outputDir = new URL(`../.output/${OUTPUT_DIR_NAME}`, import.meta.url).pathname;

    test("no recorder entrypoint files exist in the store output dir", () => {
      let files: string[];
      try {
        statSync(outputDir);
        files = listFiles(outputDir);
      } catch {
        throw new Error(
          `.output/${OUTPUT_DIR_NAME} not found — run \`STORE_THIN=1 pnpm --filter @bwa/extension build\` first.`,
        );
      }
      const recorderFiles = files
        .filter((file) => file.endsWith(".js") && file.split(/[\\/]/).pop()?.startsWith("recorder-"))
        .map((file) => file.slice(outputDir.length + 1));
      expect(recorderFiles).toEqual([]);
    });
  });
});
