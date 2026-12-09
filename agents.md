# Working agreement

## Delegation rule

When the user asks me to implement something, I act as project manager, not as the coder:

1. **Plan the work** — read the relevant OpenSpec change (proposal, design, delta specs, tasks), decide which task groups or tasks form units of work, and in what order.
2. **Delegate to subagents** — spawn one or many `general` subagents (via the `subagent` tool) and have them do the actual work: writing code, tests, fixtures, configs, docs. Use `explore` subagents for codebase questions. Run independent units in parallel (background subagents); sequence dependent ones.
3. **Give each subagent full context** — subagents start with a fresh context window. Every prompt must carry what they need: the file paths involved, the spec/design decisions that apply, conventions to follow, and the exact deliverable expected. Do not rely on them reading this conversation.
4. **Review, don't trust** — after each subagent finishes, check its output myself (read the changed files, run the tests/validators), and fix or re-dispatch what is wrong.
5. **Integrate and report** — merge the results into one coherent state, run the project's validation (`openspec validate`, tests, CI steps), tick off completed tasks in the change's `tasks.md`, commit with a clear message, and summarize to the user what was done, by which unit of work, and what remains.

## Production server (task 9.12)

Deployed via SSH (key auth from this machine): `ssh siim@185.213.25.5`.

- **App directory**: `/var/www/ai-browser-automation`
- **OS**: Ubuntu 24.04, x86_64, 6 CPUs, 11 GB RAM, 290 GB disk, 4 GB swap — plenty.
- **sudo requires a password** — privileged steps (nginx config, TLS cert, /var/www ownership) are handed to the user as scripts; everything else runs as `siim`.
- **`siim` is in the docker group** → Postgres runs as a Docker container (no apt needed); `POSTGRES_VERSION=16` to match the runbook's client tools.
- **nginx (system service) owns ports 80/443** — it is the reverse proxy; do NOT install Caddy (it would conflict). Other products live on this box: PagePocket (frontend on 127.0.0.1:3000, microservices, MySQL, Redis) and a server-app on 127.0.0.1:8000.
- **BWA backend binds `127.0.0.1:3100`** (3000 is taken by PagePocket).
- **Email**: Postmark deliberately LAST — start with `MAILER=console` (emails visible in logs), add Postmark when preparing the Web Store build.
- Deviations from `deploy/README.md` (written for a blank Ubicloud VM): nginx replaces Caddy (same proxy contract: `/api/*` → backend, everything else → static SPA; or `WEB_DIST` Fastify-static mode), port 3100 replaces 3000, Postgres is a local Docker container instead of Ubicloud managed.
- **LIVE since 2026-12-09: `https://bwa.pagepocket.app`** — one origin (design 15), behind Cloudflare proxy (orange). nginx sites-available/bwa.pagepocket.app: 443 with Let's Encrypt origin cert (`certbot certonly --nginx`), `snippets/cloudflare-realip.conf` included (CF edge IPs → real client IPs), all traffic proxied to `127.0.0.1:3100`. Health, SPA root and SPA fallback verified through CF.
- Postgres lives in Docker (`bwa-postgres`, postgres:16-alpine, named volume `bwa-pgdata`, loopback-only port). Secrets in `/etc/bwa/bwa.env` (root 600) — read via `sudo sed -n` when needed; never print them.
- **Known limitation (follow-up before the store build):** the backend has no `trustProxy` support, so `request.ip` is a Cloudflare edge IP — per-IP rate limits (pairing failures) are keyed by edge IP, not client IP. nginx already sends correct `X-Forwarded-For`; the fix is a small env-gated `trustProxy` option in `apps/backend/src/server.ts`.
- Deploy updates: `rsync -a --exclude node_modules --exclude .git ./ siim@185.213.25.5:/var/www/ai-browser-automation/` then rebuild web/backend and run `pnpm db:migrate` (explicit, never at boot).
