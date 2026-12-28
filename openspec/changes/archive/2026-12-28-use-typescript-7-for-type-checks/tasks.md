# Tasks

The change belongs to no phase of the implementation plan, so the tasks are in order of dependency.

## 1. Move the packages to TypeScript 7

- [x] 1.1 Keep the current output for comparison: build the backend with 5.9 into a temporary folder outside the repo (`tsc -p tsconfig.build.json --outDir <folder>`). Verify it holds as many files as a fresh `apps/backend/dist`.
- [x] 1.2 Add `"types": ["node"]` to the `tsconfig.json` of `packages/workflow-schema`, `packages/interpreter` and `packages/drafting`. Verify `pnpm typecheck` still passes on 5.9.
- [x] 1.3 Set `typescript` to `^7.1.2` in `packages/workflow-schema`, `packages/interpreter`, `packages/drafting`, `fixtures`, `apps/web`, `apps/extension` and `apps/backend`, then run `pnpm install`. Verify that `tsc --version` says 7.1 in those seven and 5.9.3 in the root and `e2e`, and that `pnpm-lock.yaml` changes no unrelated dependency.
- [x] 1.4 Verify `pnpm typecheck` passes and takes under 10 s on the owner's machine. Note the time here. *Result: 7.6 to 9.3 s in three runs with video renders of another project using about four cores; 10.9 s once, right after the install. 28.5 s on 5.9 the same evening.*
- [x] 1.5 Verify the checker really checks: put one type error in a source file of each of the seven packages, see an error reported for all seven, and take the errors out again (`git diff` shows none left).

## 2. Check the backend build

- [x] 2.1 Run `pnpm --filter @bwa/backend build` and compare `apps/backend/dist` with the folder from 1.1, without source maps. Verify that the only differences are import lines with the same meaning, and list them here. *Result: 184 files; the one difference is in `src/server.js`, `import Fastify, {} from 'fastify'` became `import Fastify from 'fastify'`.*
- [x] 2.2 Start the built backend locally the way `deploy/bwa-api.service` does, against the local database. Verify it starts and answers a request.

## 3. Record the decision

- [x] 3.1 Add an entry to `docs/decision-log.md`: which packages use which version and why, with the revisit trigger "`typescript-eslint` supports TypeScript 7". Verify it has the next free number.
- [x] 3.2 Add a short note next to the check commands in `README.md`: a package that imports `typescript` as a library stays on 5.9. Verify the commands listed there still run as written.

## 4. Whole-repo checks

- [x] 4.1 Run `pnpm lint`, `pnpm test`, and the extension build followed by `pnpm --filter @bwa/extension test:manifest`. Verify all pass, with no fewer unit tests than before (4,966 passed and 393 skipped on 2026-12-27).
- [x] 4.2 Run `pnpm e2e`. Verify it passes, including `extension-pick-mode.spec.ts`, which still needs 5.9. *Result: 98 of 98 passed on 2026-12-27, run as three shards at once with the local database on.*

## Workflow follow-up

- After the owner has the change pushed, check that both CI jobs pass. This confirms the native program installs on a fresh Linux machine.
