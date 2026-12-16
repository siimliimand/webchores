# WebChores

Chrome extension that runs read-only browser workflows on the user's own computer, plus a backend and web app. `README.md` covers the architecture and setup.

## Checks

```sh
pnpm typecheck
pnpm lint
pnpm test                                   # all unit tests
pnpm vitest run <path>                      # one test file
pnpm --filter @bwa/extension build          # then: pnpm --filter @bwa/extension test:manifest
pnpm e2e                                    # slow: real extension in Chrome
pnpm exec openspec validate <change>        # after editing an OpenSpec change
```

Run the checks that cover what you changed before calling it done, and report failures as they are.

## Working rules

- Work is spec-driven. For work that belongs to an OpenSpec change, read its proposal, design, delta specs and tasks in `openspec/changes/<name>/` first, and tick off `tasks.md` as tasks are finished. The `openspec-*` skills cover the workflow: explore, propose, continue, apply, verify, sync, archive.
- Always run OpenSpec as `pnpm exec openspec`, also where a skill says plain `openspec`: the global one is an older version used by other projects. After upgrading it, run `pnpm exec openspec update`.
- Product and architecture decisions go in `docs/decision-log.md`. Check it before reversing existing behaviour.
- `packages/interpreter` stays pure: no `chrome.*`, no DOM, no timers.
- `permissions.request` origins must be `http://…` or `https://…`, never `*://…` (Chrome rejects them).
- Any content change to a workflow file must bump its `version`. Hand-written fixes also need a `changeNote`.

## Subagents

Work directly by default. Use subagents only when they clearly pay off:

- **Broad searches** across many files: `Explore`, on Haiku or Sonnet.
- **Two or more large, independent parts** with a settled contract between them: one Sonnet subagent each, in parallel, never editing the same files.
- **Risky changes** (auth, billing, permissions, migrations): one fresh reviewer on Opus.

Keep small fixes, tightly connected code, production deploys and anything involving secrets in the main session. Give each subagent the file paths, the decisions that apply and the expected result, then review its changes and run the checks yourself.

## Read when relevant

- `docs/production-server.md`: before any deploy or server work. The server's sudo password is `SERVER_SUDO_PASSWORD` in the repo-root `.env` (gitignored): use it for sudo steps on the server, piping it through ssh stdin with `sudo -S` (never in argv, never printed, never committed, never rsynced). Never print secrets or rsync `.env`.
- `docs/soak-findings.md`: before writing or fixing workflows for real sites.
- `docs/owner-tasks.md`: what is waiting on the owner.
