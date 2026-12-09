/**
 * Store packaging (task 1.5): zip an ALREADY-BUILT extension output
 * directory into a Web-Store-ready archive at
 * `dist-store/browser-workflow-automation-store.zip`.
 *
 * The source directory follows the build VARIANT (wxt.config.ts), selected
 * by the same env the build used:
 *
 *   STORE_THIN=1  → `.output/chrome-mv3-store` (the thin, recorder-free
 *                   store variant — this is what `package:store` builds)
 *   (unset)       → `.output/chrome-mv3` (the default/production build)
 *
 * Builds NOTHING itself — run `wxt build` (or the `package:store` script)
 * first. The script:
 *
 *   1. walks the built output in Node,
 *   2. EXCLUDES every `*.map` (sourcemaps must not ship) and every dotfile
 *      (`.vite/` metadata, `.DS_Store`, …),
 *   3. HARD GUARD (store variant): when STORE_THIN=1, aborts if ANY
 *      `recorder-*.js` file is present — the store build must ship NO
 *      recorder entrypoints (add-store-thin-build proposal: "no recorder"),
 *      so a stale/mis-configured build can never be zipped for submission,
 *   4. feeds the remaining files to the system `zip` CLI in SORTED order
 *      (deterministic entry order — the archive always reads the same),
 *   5. verifies the result by parsing the zip's central directory in Node
 *      (entry set must match the walked list exactly; nothing smuggled in,
 *      nothing truncated), and
 *   6. prints the file listing and the archive's byte size.
 *
 * REQUIREMENT: the Info-ZIP `zip` CLI must be on PATH
 * (`apt-get install zip` / `brew install zip`; every GitHub ubuntu runner
 * has it). No npm dependency is added for packaging — Node built-ins plus
 * the system zip only. The CLI is preferred over a hand-rolled writer
 * because store integrity (correct CRC-32, local+central headers) is
 * battle-tested; upload failures caused by a subtly wrong zip would cost a
 * whole review round.
 *
 * Determinism: entry ORDER and the file SET are deterministic. Info-ZIP
 * stores each file's mtime, so two rebuilds are not byte-identical — the
 * Chrome Web Store does not require that (it re-signs the package anyway).
 * `manifest.json` lands at the archive ROOT (zip runs with cwd = the
 * output dir), which the store requires.
 */

import { spawnSync } from "node:child_process";
import { readdirSync, statSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_DIR = fileURLToPath(new URL("..", import.meta.url));
/** Build-variant selection — the SAME env the `wxt build` ran with (wxt.config.ts STORE_THIN). */
const STORE_THIN = process.env.STORE_THIN === "1";
/** The thin store variant's output dir when STORE_THIN=1; default build otherwise. */
const SOURCE_DIR = join(EXTENSION_DIR, ".output", STORE_THIN ? "chrome-mv3-store" : "chrome-mv3");
const OUT_DIR = join(EXTENSION_DIR, "dist-store");
const ZIP_PATH = join(OUT_DIR, "browser-workflow-automation-store.zip");

/** Files that must be at the archive root for a loadable/store package. */
const MUST_INCLUDE = ["manifest.json", "background.js", "sample-workflow.json"];

/** True when any path segment is a dotfile (`.vite/…`, `.DS_Store`, …). */
function hasDotSegment(relativePath) {
  return relativePath.split(sep).some((segment) => segment.startsWith("."));
}

/** Recursive walk returning relative paths, excluding dotfiles and *.map. */
function walkFiles(dir, base = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const fullPath = join(dir, entry.name);
    const relPath = relative(base, fullPath);
    if (entry.isDirectory()) {
      walkFiles(fullPath, base, acc);
    } else if (entry.isFile()) {
      if (hasDotSegment(relPath)) continue; // dotfiles never ship
      if (relPath.endsWith(".map")) continue; // sourcemaps never ship
      acc.push(relPath);
    }
  }
  return acc;
}

/* ------------------------------------------------------------------ */
/* Minimal ZIP central-directory reader (verification, no deps)        */
/* ------------------------------------------------------------------ */

/**
 * Parses the End-of-Central-Directory record + central directory and
 * returns `{ name, size }` per entry. Throws when the file is not a valid
 * zip — that IS the verification: a truncated or malformed archive fails
 * the script instead of failing a store upload a week later.
 */
function readCentralDirectory(zipPath) {
  const buf = readFileSync(zipPath);
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  // EOCD is at most 22 bytes + 64 KiB comment from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0)
    throw new Error("store-pack: zip has no End-of-Central-Directory record — archive is invalid");
  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(offset) !== CD_SIG) {
      throw new Error(`store-pack: corrupt central directory at entry ${i} — archive is invalid`);
    }
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen);
    entries.push({ name, size: uncompressedSize });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, commentLen: buf.readUInt16LE(eocd + 20) };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const manifestPath = join(SOURCE_DIR, "manifest.json");
try {
  statSync(manifestPath);
} catch {
  console.error(
    `store-pack: ${SOURCE_DIR} has no manifest.json — run \`wxt build\` first (or use \`pnpm --filter @bwa/extension package:store\`).`,
  );
  process.exit(1);
}

if (spawnSync("zip", ["--version"], { stdio: "ignore" }).error) {
  console.error(
    "store-pack: the Info-ZIP `zip` CLI is not on PATH — install it (`apt-get install zip` / `brew install zip`).",
  );
  process.exit(1);
}

const files = walkFiles(SOURCE_DIR).sort(); // deterministic entry order
for (const required of MUST_INCLUDE) {
  if (!files.includes(required)) {
    console.error(
      `store-pack: built output is missing "${required}" — the store build must ship it. Aborting.`,
    );
    process.exit(1);
  }
}

// HARD GUARD (store variant, add-store-thin-build): the STORE_THIN build
// ships NO recorder — the wxt `filterEntrypoints` exclusion must have kept
// the unlisted capture pair (`recorder-capture.js`/`recorder-observe.js`)
// out of the output. Any recorder-*.js file here means the zip would be
// built from a stale or non-store build — refuse to package it.
if (STORE_THIN) {
  const recorderFiles = files.filter(
    (file) => file.endsWith(".js") && basename(file).startsWith("recorder-"),
  );
  if (recorderFiles.length > 0) {
    console.error(
      `store-pack: STORE_THIN=1 but the output contains recorder entrypoint files: ${recorderFiles.join(", ")} — the store build must ship NO recorder. Aborting.`,
    );
    process.exit(1);
  }
}

mkdirSync(OUT_DIR, { recursive: true });
// Info-ZIP UPDATES an existing archive (it adds new and keeps stale entries,
// e.g. content-hashed chunks renamed by a rebuild), which the verification
// below correctly rejects — so every run starts from a fresh file.
rmSync(ZIP_PATH, { force: true });
// -X strips uid/gid + timestamp extra fields; -@ reads the file list from
// stdin (one path per line) so entry order is exactly our sorted list and
// no directory entries are created. cwd = SOURCE_DIR keeps manifest.json at
// the archive root (a store requirement).
const zipRun = spawnSync("zip", ["-X", "-q", ZIP_PATH, "-@"], {
  cwd: SOURCE_DIR,
  input: `${files.join("\n")}\n`,
  encoding: "utf8",
});
if (zipRun.error || zipRun.status !== 0) {
  console.error(
    `store-pack: zip failed (exit ${zipRun.status}) — ${zipRun.stderr ?? zipRun.error ?? ""}`,
  );
  process.exit(1);
}

// Verify the archive against the walked list, then print the listing.
const { entries } = readCentralDirectory(ZIP_PATH);
const expected = files.slice().sort();
const actual = entries.map((entry) => entry.name).sort();
if (actual.length !== expected.length || actual.some((name, i) => name !== expected[i])) {
  console.error(
    "store-pack: zip contents do not match the walked file list — archive is invalid. Aborting.",
  );
  process.exit(1);
}
const leaked = actual.filter(
  (name) => name.endsWith(".map") || name.split("/").some((segment) => segment.startsWith(".")),
);
if (leaked.length > 0) {
  console.error(
    `store-pack: excluded files leaked into the archive: ${leaked.join(", ")} — aborting.`,
  );
  process.exit(1);
}

const zipBytes = statSync(ZIP_PATH).size;
console.log(`store-pack: ${ZIP_PATH}`);
console.log(`store-pack: ${entries.length} files, ${zipBytes} bytes (zip)`);
for (const entry of entries) {
  console.log(`  ${String(entry.size).padStart(9)}  ${entry.name}`);
}
console.log(
  "store-pack: OK — upload dist-store/browser-workflow-automation-store.zip to the Chrome Web Store.",
);
