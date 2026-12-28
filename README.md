# WebChores: Browser Workflow Automation

A Chrome extension that runs small browser chores that only read websites, on a schedule, **on your own computer, in your own Chrome**. Examples are downloading the monthly statement from a billing portal, saving a report page every Monday, or watching a list for new items and emailing you a count.

Live at **[webchores.com](https://webchores.com)**.

- **A workflow is data, not code.** It is a JSON document: a fixed vocabulary of plain steps and the list of sites it may visit. Nothing outside that vocabulary runs.
- **You approve every workflow.** Before anything runs, the extension shows each step, each site and each permission in plain language. Approving it is the moment Chrome asks for access to that site. The extension never asks for access to all sites.
- **It runs locally.** Runs happen in their own unfocused window while you keep working. If your computer is off when a run is due, the run waits and catches up later. There is no cloud browser, and your session cookies never leave your machine.
- **The account is optional.** Pairing with the server adds backup and restore, run history, failure and missed-run emails, and AI drafting. Without an account, everything else still works.

## Features

| Area | What it does |
| --- | --- |
| **Fetch workflows** | Navigate, type, click, select, wait, assert, extract, transform, branch and loop, then save results with `download` (page fetch, blob capture or `chrome.downloads` watch) or `save_page` (HTML or visible text) |
| **Watch workflows** | Extract a list, compare it with the last run and report new or removed items (`email_notice`, count-only by default) |
| **Scheduling** | Cron plus timezone triggers with DST-correct occurrence math, late-run windows, catch-up policies (`latest` / `each`), a per-site hourly cap and one active run per device |
| **Sign-in handling** | No credentials in workflows. When a session has expired, the run pauses with "sign-in requested", you sign in yourself, and the run resumes |
| **Recorder** | Record your clicks into a masked recording that can be turned into a workflow draft |
| **AI drafting** | Draft a workflow from a recording with your own API key, through the hosted service, or from Claude or ChatGPT through an MCP connector (`/mcp`). A draft always arrives unapproved |
| **Safety rails** | Write steps are refused, workflows containing secrets are refused, and the site boundary is enforced on every URL. Locators are ranked semantic-first with an ambiguity rule. Every change to a workflow shows a version diff with a change note |
| **Observability** | A step log per run, with checks and the locator that matched, but no page content. The web dashboard shows run history, emails for failures and missed runs, and a "while your computer was off" summary |

## Architecture

A pnpm monorepo, TypeScript throughout.

```
apps/
  extension/         Chrome MV3 extension (WXT + React): side panel, service-worker runner host,
                     on-device stores, recorder, Chrome PageAdapter
  backend/           Fastify + Drizzle + PostgreSQL + pg-boss: accounts (Better Auth, TOTP),
                     device pairing, sync/backup, run ingest, missed-run detector, email,
                     AI drafting, MCP connector, billing
  web/               React + Vite account app: sign-in, 2FA, pairing, devices, workflow
                     dashboard, run history
packages/
  workflow-schema/   Zod schema + validator, JSON Schema export, cron/occurrence math, diffing
  interpreter/       Pure, resumable, event-driven run engine (no chrome.*, no DOM, no timers)
  drafting/          Provider-agnostic AI drafting: prompts, schema guide, parsing, repair loop
e2e/                 Playwright: the real extension in Chrome against the fixture portal
fixtures/            Local fixture portal (sign-in, statements, the three download methods)
workflows/           Example and soak workflows
deploy/              Production runbook: systemd units, backups, restore drill, proxy config
docs/                Plans, decision log, store listing, privacy/legal, security review
openspec/            Specs and change proposals (spec-driven development)
```

The engine (`@bwa/interpreter`) knows nothing about the browser. The extension provides a `PageAdapter`, persists the run state as plain JSON after every event, and supplies the watchdogs through `chrome.alarms`. The engine can therefore be tested in plain Node, and a run survives a service-worker restart or a Chrome restart.

In production, one origin serves everything: `/api/*` goes to the backend and every other path goes to the static web app. That means one certificate, same-origin cookies and no CORS.

## A workflow

```json
{
  "id": "fixture_portal_statements",
  "schema": "1.0",
  "version": 1,
  "name": "Fixture portal statements check",
  "kind": "fetch",
  "permissions": { "domains": ["portal.fixture.test"], "writes": false },
  "inputs": {},
  "steps": [
    {
      "id": "s1",
      "type": "navigate",
      "url": "http://portal.fixture.test:8765/signin",
      "expect": { "textVisible": "Sign in" },
      "onFail": "stop"
    },
    {
      "id": "s5",
      "type": "assert",
      "target": { "locators": ["role=table[name=Monthly statements]", "text=Monthly statements"] },
      "expect": { "textVisible": "January 2026" }
    }
  ]
}
```

The full schema is in [`packages/workflow-schema/schema.v1.json`](packages/workflow-schema/schema.v1.json). More examples are in [`workflows/`](workflows). Any change to a workflow's content must bump `version`, because devices skip an import whose `(id, version)` they have already seen.

## Getting started

Requirements: **Node ≥ 22**, **pnpm 9** and **Docker** (for local Postgres).

```sh
pnpm install

# Checks across the whole repo
pnpm typecheck
pnpm lint
pnpm test            # every unit test, one vitest run
pnpm e2e             # builds the extension, then runs Playwright against the fixture portal
```

The workspace packages are type-checked, and the backend is built, with TypeScript 7. The repo root (lint) and `e2e` stay on 5.9: a package that imports `typescript` as a library needs the older version, because version 7 no longer has that interface (decision-log 066).

### Extension

```sh
pnpm --filter @bwa/extension dev      # then load .output/chrome-mv3 as an unpacked extension
pnpm --filter @bwa/extension build    # production build → .output/chrome-mv3
```

Two build-time variables set the backend: `BWA_DEFAULT_BACKEND_URL` (the backend the extension pairs with) and `PROD_WEB_ORIGIN` (the web app origin allowed in `externally_connectable`). `pnpm --filter @bwa/extension package:store` builds the Chrome Web Store variant, which has the recorder compiled out.

### Backend and web app

```sh
docker compose -f apps/backend/docker-compose.dev.yml up -d postgres
cp apps/backend/.env.example apps/backend/.env     # set AUTH_SECRET, WEB_ORIGIN=http://localhost:5173, …
pnpm --filter @bwa/backend db:migrate
pnpm --filter @bwa/backend dev                     # API on :3000
pnpm --filter @bwa/web dev                         # web on :5173 (proxies /api → :3000)
```

With `MAILER=console` (the dev default), emails such as verification links are printed to the backend log. Each app's own README has more detail: [backend](apps/backend/README.md), [extension](apps/extension/README.md), [web](apps/web/README.md), [interpreter](packages/interpreter/README.md), [e2e](e2e/README.md).

## Permissions

The extension requests only `storage`, `alarms`, `sidePanel`, `scripting`, `power`, `offscreen` and `activeTab` (the page in front, after a click on the icon) at install, and none of these shows a warning. Two kinds of access are optional and requested per workflow when you approve it: access to that workflow's sites, and `downloads`. A test (`src/manifest.test.ts`) fails the build if `debugger`, `tabs`, `webNavigation`, `background` or other broad permissions are ever added.

## Deployment

See [`deploy/README.md`](deploy/README.md). It covers a single EU VM, Postgres 16, Postmark for email, systemd units, a reverse proxy (Caddy or nginx), daily `age`-encrypted backups and a restore drill. CI (`.github/workflows/ci.yml`) runs the dependency audit, typecheck, lint, unit tests, the extension build, the manifest guard and the e2e suite. `store-package.yml` builds the store zip.

## Development process

Work is spec-driven with [OpenSpec](https://github.com/Fission-AI/OpenSpec). Capabilities live in `openspec/specs/`, and proposed and archived changes live in `openspec/changes/`. Product and architecture decisions, each with its reasoning and what would trigger revisiting it, are in [`docs/decision-log.md`](docs/decision-log.md).

## Status

Pilot stage. The backend and web app are live at webchores.com, and the extension is going through Chrome Web Store review as an unlisted listing. Billing is in progress.

## License

[Functional Source License 1.1, Apache 2.0 Future License](LICENSE) (FSL-1.1-ALv2).

You may use, modify and redistribute this code for any purpose except a competing commercial product or service. Internal use, education, research and professional services are explicitly allowed. Two years after each version is released, that version also becomes available under the Apache License 2.0.
