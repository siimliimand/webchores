# Store build and submission runbook

The procedure for producing, verifying and submitting the Chrome Web Store build of the extension (`add-store-thin-build`, design.md decisions 6 and 7). Related docs owned elsewhere: `docs/store/listing.md`, `docs/store/reviewer-notes.md`, `docs/store/sample-test-checklist.md`, `docs/store/submission-and-follow-up.md`, `docs/store/claims-audit.md`.

Everything here assumes the repo state AFTER the `add-store-thin-build` change is merged to `master`. Git operations are done by the orchestrator; the commands are written out below.

---

## 0. Prerequisites

1. **Sample ships in the build.** The manifest guard (`apps/extension/src/manifest.test.ts`, sample test) fails if `.output/chrome-mv3/sample-workflow.json` is absent — or `.output/chrome-mv3-store/sample-workflow.json` for the store variant (the guard reads whichever dir the `STORE_THIN` env selected, same as the build). NOTE (found 2026-12-09): WXT 0.21.5 resolves `publicDir` against the project root, NOT `srcDir`, so with `srcDir: 'src'` the file at `src/public/` is **not copied today**. `wxt.config.ts` needs `publicDir: 'src/public'` (or the file moves to `apps/extension/public/`) — orchestrator-owned fix; until it lands, `package:store` and `test:manifest` abort by design.
2. **`zip` (Info-ZIP) on PATH** for `scripts/store-pack.mjs` (`apt-get install zip`; every GitHub ubuntu runner has it). No npm dependency is added for packaging.
3. **Node 22 + pnpm 9.15.9** (same as CI).
4. **Repository variables set in GitHub** (Settings → Secrets and variables → Actions → Variables): `PROD_WEB_ORIGIN` and `BWA_DEFAULT_BACKEND_URL` = `https://webchores.com` (one origin serves API + web app). `.github/workflows/store-package.yml` reads both at build time; **unset they stay empty and the zip carries the compiled-in `https://webchores.com` default** (`wxt.config.ts`), so an unset build still pairs — the variables exist so a future origin move needs only a GitHub settings change, and they must be set to the same `https://webchores.com` the source compiles in. Do not skip this.

## 1. Branch and tag (orchestrator; design decision 7)

The store build is a tagged configuration of the same extension, built from `master` after merge:

```sh
git checkout master && git pull
git checkout -b store-build          # long-lived branch; one per store iteration if preferred
git tag -a store/v1 -m "Store thin build v1"
git push origin store-build store/v1
```

- Tag format: `store/v<n>`, incremented per submission iteration (`store/v2` for a fix round after reviewer objections).
- The tag push triggers `.github/workflows/store-package.yml`, which builds, guards, warning-checks, packages and uploads `browser-workflow-automation-store` as a workflow artifact.
- Record the tag's commit SHA (`git rev-parse store/v1^{commit}`) in the decision log next to the submission entry — it is the soak-parity anchor (§4).

## 2. Build, package, verify

The submission artefact is the **STORE_THIN build variant** (add-store-thin-build task 1.5): `STORE_THIN=1` (wxt.config.ts) compiles the recorder out — WXT's `filterEntrypoints` drops the unlisted capture pair `recorder-capture.js`/`recorder-observe.js` from the output, and the compile-time constant dead-code-eliminates the recorder session wiring (background) and the panel's recorder UI — into `.output/chrome-mv3-store`, a third variant directory next to `-e2e`. The DEFAULT build keeps the recorder fully functional in `.output/chrome-mv3` — that is the soak build (§4) and is untouched by any of this. Every script below reads the same env and self-selects the variant's directory; `store-pack.mjs` additionally HARD-ABORTS if any `recorder-*.js` file appears in the store output, and `test:manifest` (run with `STORE_THIN=1`) asserts the same.

```sh
pnpm install --frozen-lockfile
PROD_WEB_ORIGIN=https://webchores.com \
BWA_DEFAULT_BACKEND_URL=https://webchores.com \
pnpm --filter @bwa/extension package:store     # STORE_THIN=1 on both: wxt build, then scripts/store-pack.mjs
STORE_THIN=1 pnpm --filter @bwa/extension test:manifest   # 8 guards incl. the shipped-sample + recorder-free checks
STORE_THIN=1 node apps/extension/scripts/check-permission-warnings.mjs   # must print PASS, exit 0
```

(The CI workflow runs the same four steps with `STORE_THIN: "1"` set at job level; the env vars come from the repo variables set in §0.4. Build locally with them only when verifying by hand.)

`store-pack.mjs` excludes `*.map` and dotfiles, writes `apps/extension/dist-store/browser-workflow-automation-store.zip` (git-ignored — never commit it), verifies the archive's central directory against the walked file list, and prints the listing + byte size (measured 2026-12-09, store variant: 16 files, ~386 KB zip — the recorder pair and its bundle weight are absent). `manifest.json` sits at the archive root, as the store requires.

Then verify the artefact behaves like the reviewer's first five minutes:

1. **Load unpacked:** unzip the zip to a fresh directory (`unzip browser-workflow-automation-store.zip -d /tmp/store-check`) and load THAT directory — never the raw `.output` dir — via `chrome://extensions` → Developer mode → Load unpacked. This proves the zip itself is what loads (the exact file the reviewer installs).
2. **Sample present:** the extension's import UI lists/accepts the bundled `sample-workflow.json` (it ships at the package root).
3. **Import → approve → run smoke:** import the sample → validation passes → approval screen requests the one host permission (`www.rfc-editor.org`) and `downloads` → approve → run → badge updates and `Samples/rfc2324.txt` lands in Downloads. Full checklist: `docs/store/sample-test-checklist.md`.
4. **Warning smoke on the load-unpacked install:** Chrome's install-time warning list for the unpacked load shows **no permission warnings** (matches §3).

## 3. Permission-warning checks (task 2.4, design decision 6)

Three layers, all must be clean before submission:

**a) Local approximation (CI gate).** `node apps/extension/scripts/check-permission-warnings.mjs` reads the built manifest, splits required/optional/host, prints the expected warning per required permission, and enforces the store policy (required set exactly `storage alarms sidePanel scripting power offscreen activeTab`; the `manifest.test.ts` forbidden list — `debugger notifications tabs tabGroups webNavigation background` — absent everywhere; zero install-time `host_permissions`). Expected output ends `PASS: manifest is warning-clean — zero expected install-time warnings.`

The expected install-time warnings it prints (strings from <https://developer.chrome.com/docs/extensions/reference/permissions-list>, retrieved 2026-12-09):

| manifest entry                              | documented install-time warning                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `storage`                                   | none                                                                                                     |
| `alarms`                                    | none                                                                                                     |
| `sidePanel`                                 | none                                                                                                     |
| `scripting`                                 | none (host warnings only come with install-time `host_permissions`, of which the default build has zero) |
| `power`                                     | none                                                                                                     |
| `offscreen`                                 | none                                                                                                     |
| `activeTab`                                 | none                                                                                                     |
| `downloads` (OPTIONAL only)                 | none at install; the runtime grant prompt says "Manage your downloads."                                  |
| `http://*/*`, `https://*/*` (OPTIONAL host) | none at install; per-site prompt inside the approval click                                               |

Total expected install-time warnings: **0**.

**b) Authoritative: `chrome.management.getPermissionWarningsByManifest`** — what Chrome itself computes for this manifest. In Chrome with the built extension loaded unpacked: `chrome://extensions` → WebChores: Browser Workflow Automation → "service worker" link → in that console:

```js
const manifestJson = await (await fetch(chrome.runtime.getURL("manifest.json"))).text();
chrome.management.getPermissionWarningsByManifest(manifestJson, (warnings) =>
  console.log(warnings),
);
```

(This function does not require the `management` permission.) Expected: `[]` — an empty array. Any entry is a finding to fix before submission.

**c) Extension Update Testing Tool** (<https://chromewebstore.google.com/detail/extension-update-testing-tool/gkfnipemdpnalkhacnkhmahhbpkpnblf>): upload the zip the way the store pipeline will. For the FIRST submission there is no prior version to diff against — it validates the package and shows the warnings the reviewer sees at install. For every later iteration (`store/v2`, …) it diffs against the live version; expected: **no new permission warnings** in the diff. Fix every finding before resubmitting (task 2.4).

## 4. Same artefact runs in the soak (design decision 7)

Reviewers see the `store/v<n>` zip; the two-week soak runs the same commit's build, so a review question can be answered from the soak machine. Parity is **per commit, not per byte**: the soak loads the DEFAULT build (`wxt build` → `.output/chrome-mv3`) of the tagged commit; the CI e2e job runs that same commit's E2E build (`E2E_AUTO_GRANT=1`, separate `.output/chrome-mv3-e2e` output directory, plus test-only fixture host permissions and an install-time `downloads` grant for headless prompting — documented in `wxt.config.ts`; production behaviour is untouched).

Explicit check on the soak machine, after tagging and building there:

```sh
cd /path/to/browser-workflow-automation && git fetch --tags && git rev-parse HEAD   # must print the store/v1 SHA from §1
git status --porcelain   # must be empty — no local drift between tag and soak checkout
pnpm install --frozen-lockfile
pnpm --filter @bwa/extension build && pnpm --filter @bwa/extension test:manifest   # same guards, same commit
```

Record the printed SHA next to the tag SHA in the decision log (one line: "soak runs store/v1 @ `<sha>`"). The soak device then loads the freshly built `.output/chrome-mv3` (Chrome → Load unpacked → reload). Soak config and findings live in `docs/soak-findings.md`.

## 5. Submission-day checklist

1. §2 build + package + smoke: done on the `store/v<n>` zip, not on a stale build.
2. §3a script PASS; §3b `getPermissionWarningsByManifest` → `[]`; §3c Update Testing Tool → no warnings/new warnings.
3. `docs/store/claims-audit.md`: every listing claim maps to a shipped feature; nothing claims recorder/AI/billing.
4. Listing text, privacy policy URL, assets per `docs/store/listing.md`; reviewer notes per `docs/store/reviewer-notes.md` (design summary, policy mapping, import/edit/run walkthrough, pair/restore/approve walkthrough with the test account from task 1.6).
5. Reviewer test account + backed-up workflow exist and restore arrives as an unapproved draft (task 1.6, design decision 10).
6. Visibility: **Unlisted** (design decision 10). Submit. Log date + item ID in `docs/decision-log.md`.
7. Post-submission monitoring, reviewer-exchange log and the follow-up flow: `docs/store/submission-and-follow-up.md`. On approval tag the approved artefact; on objections follow design decision 8 (two-week fix budget; appeal; stop rule).

## 6. `externally_connectable` finding (design decision 6, investigated 2026-12-09)

**Decision: the production origin STAYS in the default build. Do not drop it for the store submission.**

Evidence:

- The shipped background service worker registers `onMessageExternal` (`src/entrypoints/background.ts:1110`) handling exactly ONE message type: `bring-window-forward` (`src/lib/protocol.ts:577`).
- The sign-in email deep-links to `https://webchores.com/bring-forward?ext=<extensionId>&site=<site>` (`apps/web/src/lib/bringForward.ts:49` — the link contract; origin LIVE since 2026-12-09 per `docs/decision-log.md` 008-era entries), and that landing page sends the message to the extension (`apps/web/src/lib/bringForward.ts:100`). That is the "sign-in email link" decision 6 names — it ships, so the origin ships.
- `externally_connectable` is a manifest KEY, not a permission: it adds no install warning (decision 6 says as much), so it costs the warning budget nothing.
- Reviewer-facing surface is minimal: the web app can only ask the extension to focus an existing automation window; nothing is fetched, executed or configured from the web. If it is removed, the email's bring-forward button dead-ends (web app shows "extension didn't respond") — a UX regression for the paired path, which decision 10 explicitly includes in the review.

`wxt.config.ts` and the `manifest.test.ts` externally_connectable pin are therefore left unchanged. If the store team ever objects to the key, dropping `${PROD_WEB_ORIGIN}/*` from `EXTERNALLY_CONNECTABLE_MATCHES` (wxt.config.ts) plus the matching `manifest.test.ts` expectation is the one-line revert path — documented here, not pre-emptively applied.
