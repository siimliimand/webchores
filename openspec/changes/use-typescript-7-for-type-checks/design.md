# Design

## Context

See proposal.md for the motivation. What shapes the approach:

- Every package declares its own `typescript` and calls `tsc` from its own `node_modules/.bin`, so pnpm can give packages different versions.
- The main entry of `typescript` 7 only gives the version. The old programming interface (`ts.transpileModule` and so on) is gone from it.
- Two places need that old interface: `typescript-eslint` at the root (8.74.0, and also the newest 8.77.0, accept `>=4.8.4 <6.1.0`) and `e2e/tests/extension-pick-mode.spec.ts`, which calls `ts.transpileModule`.
- Vite, WXT, Vitest and tsx do not use the `typescript` package to compile. WXT lists it as an optional peer, `>=5.4`.

**Trial, 2026-12-27.** A clone of commit `f2b0441` with exactly the edits proposed here, on the owner's 12-core machine:

| Check | TypeScript 5.9 | With this change |
|---|---|---|
| `pnpm typecheck` | 30.1 s | 6.6 s and 6.7 s (two runs) |
| of which `e2e`, still on 5.9 | not measured | 3.5 s when run alone |
| `pnpm lint` | passes | passes |
| `pnpm test` | 4,966 passed, 393 skipped | the same |
| Extension build and manifest guard | build passes | both pass |
| Backend build | 184 files | 184 files |

The e2e tests were not run in the trial.

## Goals / Non-Goals

**Goals:**
- `pnpm typecheck` in under 10 s on the owner's machine, with the same strictness.
- One rule that says which version a package uses, and why.

**Non-Goals:**
- Faster lint, unit tests or e2e tests.
- New compiler options, or cleaning up code that only version 7 would allow.
- Changing how the backend is started or deployed.

## Decisions

### 1. The version is chosen per package

Packages that only call `tsc` move to `^7.1.2`. Packages that import `typescript` as a library stay on `^5.9.3`: the root and `e2e`.

- *Alternative: both versions in one package under an alias.* Both provide a command called `tsc`, so which one runs would depend on install order.
- *Alternative: a preview package (`@typescript/native-preview`).* No longer needed, as 7.1.2 is the stable release.
- *Alternative: wait for `typescript-eslint` to support version 7.* Its support date is unknown, and lint does not stand in the way of the other packages.

### 2. `e2e` stays on 5.9 for now

Moving it means replacing `ts.transpileModule` in a test that checks that pointing at Delete deletes nothing. That test should not change only to save part of 3.5 s.

### 3. The backend build moves together with its type check

One compiler then checks and builds the backend. The trial compared the output of both versions, leaving out source maps, whose contents differ. One line differed, in `src/server.js`: `import Fastify, {} from 'fastify'` became `import Fastify from 'fastify'`. The meaning is the same.

- *Alternative: keep 5.9 for the build.* It needs both versions in one package (decision 1), and code could pass the check and then fail in the build on the server.

### 4. The three packages name `"types": ["node"]`

Version 5.9 includes every installed `@types` package by itself; version 7 includes only the named ones. Naming `node` keeps what these packages see today. It goes in each package and not in `tsconfig.base.json`, because `apps/web` and `fixtures` pass without it, and Node types in the web app would hide mistakes.

`packages/interpreter` must stay free of Node and browser calls, so leaving Node types out would be a useful guard. It is not possible yet: one of its tests uses `setImmediate`, and it imports `packages/workflow-schema`, whose `parity.ts` uses `node:fs`.

## Baseline Coverage

| Capability | Implemented | Deferred |
|---|---|---|
| All baseline capabilities | None: tooling only, no requirement is touched | None |

## Risks / Trade-offs

- [Two versions can disagree about a type] → Code is checked by the version of its own package. `e2e` also checks the `fixtures` and `packages/workflow-schema` sources it imports with 5.9, so those must satisfy both; `pnpm typecheck` runs both.
- [The new checker silently checks less] → A deliberate type error in each of the seven packages must make `pnpm typecheck` fail before the change is called done.
- [The native program is missing where optional dependencies are skipped] → CI and the deploy steps use `pnpm install --frozen-lockfile`, which includes them. The first CI run confirms it for Linux x64.
- [The backend behaves differently after a deploy] → Compare the output again on the final code, and start the built backend locally before the next deploy.
- [An editor still uses 5.9 and shows something else] → `pnpm typecheck` decides.

## Migration Plan

1. Land the change and let CI pass.
2. The next normal backend deploy builds with version 7. No separate deploy is needed.

**Rollback:** set the seven packages back to `^5.9.3` and run `pnpm install`. The `types` lines can stay, as they are also right for 5.9.
