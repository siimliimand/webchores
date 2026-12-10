/**
 * Bundle check (change harden-for-public-launch, task 2.3): the BUILT
 * extension must contain no dynamic code execution and no remote script
 * URLs — the Web Store's "own logic only" expectation and the interpreter's
 * fixed-vocabulary promise, pinned against the actual bundle the way
 * manifest.test.ts pins the permission policy.
 *
 * Scans every JS/HTML file of `.output/chrome-mv3` — or
 * `.output/chrome-mv3-store` when STORE_THIN=1 (same variant selection as
 * the build and manifest.test.ts). Runs AFTER `wxt build` via
 * `pnpm --filter @bwa/extension test:manifest` (CI runs it explicitly).
 *
 * What the checks pin:
 * - no `eval(...)` call — the word with a word boundary before it and an
 *   opening paren after, so `medieval(` or `evaluation` never match;
 * - no `new Function(...)` — dynamic code construction is eval by another
 *   name;
 * - no remote script loading — no `<script src="http…">` in any shipped
 *   HTML and no `import("https://…")` in any bundle: the extension runs
 *   only the logic compiled into the package (workflow documents are DATA,
 *   validated against the shipped schema, never executed as code).
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const STORE_THIN = process.env.STORE_THIN === "1";
const OUTPUT_DIR_NAME = STORE_THIN ? "chrome-mv3-store" : "chrome-mv3";

/** The patterns that must not appear in any shipped JS bundle. */
const FORBIDDEN_JS_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "eval(…)", pattern: /\beval\s*\(/ },
  { name: "new Function(…)", pattern: /\bnew\s+Function\b/ },
  { name: 'import("https://…") — a remote dynamic import', pattern: /\bimport\s*\(\s*["']https?:\/\// },
];

/** Every JS/HTML file under `dir`, recursively, as `/`-relative paths. */
function collectFiles(dir: string, prefix = ""): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry);
    const relative = prefix === "" ? entry : `${prefix}/${entry}`;
    if (statSync(full).isDirectory()) files.push(...collectFiles(full, relative));
    else if (/\.(js|mjs|html)$/i.test(entry)) files.push(relative);
  }
  return files;
}

function readOutput(relative: string): string {
  const path = new URL(`../.output/${OUTPUT_DIR_NAME}/${relative}`, import.meta.url);
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Error(
      STORE_THIN
        ? `cannot read ${relative} — run \`STORE_THIN=1 pnpm --filter @bwa/extension build\` first (the bundle check runs after a build, with the SAME env).`
        : `cannot read ${relative} — run \`pnpm --filter @bwa/extension build\` first (the bundle check runs after a build).`,
    );
  }
}

describe(`bundle check: no dynamic code, no remote scripts (${STORE_THIN ? "chrome-mv3-store" : "chrome-mv3"})`, () => {
  let files: string[];
  try {
    files = collectFiles(new URL(`../.output/${OUTPUT_DIR_NAME}/`, import.meta.url).pathname);
  } catch {
    throw new Error(
      STORE_THIN
        ? ".output/chrome-mv3-store not found — run `STORE_THIN=1 pnpm --filter @bwa/extension build` first."
        : ".output/chrome-mv3 not found — run `pnpm --filter @bwa/extension build` first (test:manifest runs after a build).",
    );
  }

  test("the build produced JS and HTML to check", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((file) => /\.html$/i.test(file))).toBe(true);
    expect(files.some((file) => /\.js$/i.test(file))).toBe(true);
  });

  test("no bundle calls eval or constructs Function dynamically", () => {
    for (const file of files.filter((candidate) => /\.(js|mjs)$/i.test(candidate))) {
      const source = readOutput(file);
      for (const { name, pattern } of FORBIDDEN_JS_PATTERNS) {
        const match = pattern.exec(source);
        // The failure names the file, the pattern and ±60 chars of context —
        // a human must see WHAT to remove without re-running anything.
        expect(
          match === null,
          match === null
            ? `${file}: no ${name}`
            : `${file}: found ${name} at ${match.index}: …${source.slice(Math.max(0, match.index - 60), match.index + 60)}…`,
        ).toBe(true);
      }
    }
  });

  test("no HTML ships a remote script tag", () => {
    for (const file of files.filter((candidate) => /\.html$/i.test(candidate))) {
      const source = readOutput(file);
      const matches = [...source.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)];
      for (const match of matches) {
        const src = match[1] ?? "";
        expect(
          /^https?:\/\//i.test(src),
          `${file}: <script src="${src}"> must be a package-relative path, never a remote URL`,
        ).toBe(false);
      }
    }
  });

  test("no bundle dynamically imports a remote URL (data, not code, comes from outside)", () => {
    for (const file of files.filter((candidate) => /\.(js|mjs)$/i.test(candidate))) {
      const source = readOutput(file);
      // A URL literal that NAMES a script file is a script reference even
      // outside import() — e.g. injected script elements. The backend/API
      // origins carry JSON, never .js paths.
      const match = /["']https?:\/\/[^"']+\.m?js["']/i.exec(source);
      expect(
        match === null,
        match === null
          ? `${file}: no remote .js/.mjs URL literal`
          : `${file}: remote script URL at ${match.index}: ${match[0]}`,
      ).toBe(true);
    }
  });
});
