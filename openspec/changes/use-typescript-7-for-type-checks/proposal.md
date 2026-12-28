# Proposal

## Why

`pnpm typecheck` takes about 30 s on the owner's machine and runs before every piece of work is called done, and again in CI. TypeScript 7 has a native compiler: in a trial copy of this repo the same command took 6.6 s and found no new errors.

## What Changes

- The seven workspace packages `packages/*`, `apps/*` and `fixtures` use TypeScript 7.1 for `typecheck`. `apps/backend` also uses it for its production `build`.
- The repo root and `e2e` stay on TypeScript 5.9: the lint tool does not support version 7, and one e2e test uses the compiler's old programming interface.
- `packages/workflow-schema`, `packages/interpreter` and `packages/drafting` name their Node types in `tsconfig.json`, because version 7 no longer includes them by itself.
- The decision and the condition for dropping 5.9 are recorded in `docs/decision-log.md`, with a short note in `README.md`.

No command, CI step or deploy step changes its name. Nothing changes for users of the extension or web app.

**Not included:** running the unit tests without isolation (`--no-isolate`). It is a separate choice with its own risk of tests affecting each other.

**Milestones:** none. This is developer tooling and covers no implementation-plan milestone. It can run in parallel with all open changes. It touches no product code, but it does edit `pnpm-lock.yaml` and `package.json` files, so a change that adds a dependency at the same time needs its lockfile regenerated.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. No product behaviour changes, so the change sets `skip_specs: true`.

## Impact

- **Files:** seven `package.json` files, three `tsconfig.json` files, `pnpm-lock.yaml`, `README.md`, `docs/decision-log.md`.
- **Dependencies:** `typescript` 7.1.2 is added next to 5.9.3. It brings one native program for the machine's platform. Both are development dependencies.
- **Backend build:** compiled by version 7 from the next deploy on. Its JavaScript was identical in the trial, except for one import line with the same meaning.
- **CI and the server:** both install from the lockfile and get the Linux x64 program.
