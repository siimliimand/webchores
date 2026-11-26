# @bwa/web — the web app

The minimal React + Vite + TS app (task 9.10) on top of the task-group-6
bring-forward landing page, which is unchanged: one route
(`/bring-forward`), one job — ask Chrome to bring the automation window
forward when a site needs the user to sign in.

The rest of the app is the account UI: sign-up/sign-in (with the TOTP
challenge), email verification, password reset, two-factor enrolment,
device pairing + management, the workflow dashboard, run history and run
detail. Plain styles, hand-rolled router, no framework beyond React — every
decision lives in tested pure modules under `src/lib/`, the pages are thin
renderers.

## Routes

| Path | Page | Auth |
|---|---|---|
| `/` | Dashboard: workflow table (name, active version, last-run chip, relative finish) + devices summary | session |
| `/signin` | Sign-in; when the response is the 2FA challenge, the code input + backup-code alternative | none |
| `/signup` | Sign-up → "check your email" | none |
| `/verify-email?token=…` | Landing for the verification token (client verifies via API) | none |
| `/reset-password` | Request a reset link (redirects back here) | none |
| `/reset-password?token=…` | Set the new password | none |
| `/totp` | Two-factor: enrol (QR + secret + backup codes ONCE + confirm code) / disable (password) | session |
| `/pairing` | Issue a pairing code: `XXXX-XXXX` large + 10-minute countdown | session |
| `/devices` | Device list + Remove (with confirm) | session |
| `/workflows/:id` | Run history, keyset "Load older" pagination | session |
| `/runs/:id` | Run detail: summary + step log table (content-free) | session |
| `/bring-forward` | The email landing page (task 6.3, untouched) | public |

No router library: `src/lib/router.ts` parses `location.pathname` +
`location.search` into a route object (pure, vitest-pinned), `src/App.tsx`
renders it, `src/nav.tsx` provides a real-anchor `Link` with click
interception. `RequireSession` checks the Better Auth session once on mount
and redirects anonymous visitors to `/signin` (bring-forward stays public).

## Dev setup (backend + proxy)

```sh
docker compose -f apps/backend/docker-compose.dev.yml up -d postgres
cp apps/backend/.env.example apps/backend/.env   # then export or direnv it
pnpm --filter @bwa/backend db:migrate
pnpm --filter @bwa/backend dev                   # API on :3000 (PORT env)
pnpm --filter @bwa/web dev                       # web on :5173, strictPort
```

The dev server proxies `/api` → `http://localhost:3000` (the backend's
`PORT` default; override the target with `BWA_API_TARGET`). That makes the
API same-origin for the browser: the Better Auth session cookie just works,
no CORS anywhere. The proxy does NOT rewrite Host/Origin — the backend's
Better Auth origin check compares the browser's `Origin` header against
`trustedOrigins`, so dev `.env` MUST set:

```
WEB_ORIGIN=http://localhost:5173
```

Without it, authenticated POSTs (`/api/auth/*`) get 403 `INVALID_ORIGIN`
(sign-up works anyway — it sends no cookies; sign-in starts failing once a
cookie exists, e.g. after a previous session). The `/api/v1/*` routes
protect themselves via the `SameSite=Lax` session cookie instead.

Both `:5173` and `:3000` are hard commitments: 5173 is pinned by
`strictPort` because the extension manifest's `externally_connectable`
allows exactly that origin (see `vite.config.ts`), and 3000 is the backend
default. If another project occupies them, the dev servers fail loudly.

## The auth flows as the user sees them

1. **Sign up** (`/signup`) with name + email + password → "check your
   email". Sign-in refuses until the address is verified (403).
2. **Verify** by the email's link. The email goes through the `Mailer`
   interface — `MAILER=console` (the dev default) prints it to the BACKEND's
   log, token included, instead of sending. Copy the link or the token from
   there; `/verify-email?token=…` completes it in the app. Postmark sends
   for real in production.
3. **Sign in** (`/signin`). With two-factor enabled the same form first
   returns a challenge (`{twoFactorRedirect: true}` + challenge cookie): the
   password was right, the page asks for the 6-digit authenticator code, or
   a one-time backup code instead.
4. **Two-factor** (`/totp`): confirm password → QR (scan) + the secret as
   text (type by hand) → backup codes shown ONCE with an explicit "I saved
   them" gate → confirm with a live code → done. Disable asks for the
   password (that is Better Auth's contract; there is no code-based
   disable).
5. **Pair a device** (`/pairing`): the big button issues a code, shown as
   `XXXX-XXXX` with a live 10-minute countdown; enter it in the extension's
   side panel. Codes are single-use; issuing a new one replaces the display
   (old codes still die server-side on expiry). Rate limiting lives on the
   redeem side (`PAIRING_MAX_FAILURES`), not here.
6. **Forgot password** (`/reset-password`): request → email (console in
   dev) → the reset link lands back on `/reset-password?token=…` → set the
   new password → all previous sessions are revoked server-side.

## Data surface (all session-cookie authenticated)

- `GET /api/v1/workflows` → the dashboard table; `lastRun` drives the
  status chip (succeeded green · failed-and-notified/expired-missed red ·
  sign-in-requested/ask-human amber · skipped-duplicate/stopped-by-user
  grey — unknown statuses render verbatim, never colour-guessed).
- `GET /api/v1/workflows/:id/runs?limit&before` → run history, newest
  first; "Load older" sends the oldest loaded `startedAt` as `before` (the
  keyset). A short page ends paging — the API has no total count.
- `GET /api/v1/runs/:id` → run detail + step log table (seq, step, type,
  status, duration, matched locator, checks with expected values, error —
  metadata only, no page content).
- `POST /api/v1/devices/pairing-code`, `GET /api/v1/devices`,
  `DELETE /api/v1/devices/:id` (Remove asks for confirmation; the backend
  also withdraws that device's schedules).

Response parsing is defensive (`src/lib/api.ts`): a 200 whose body does not
match the pinned shape is an honest `invalid-response` error, never a
guessed success. Error envelopes (`{error, details}`) become `ApiError`
with the backend code attached.

## Where the pure logic lives (and is tested)

`src/lib/*.test.ts` (plain Node, same pattern as `bringForward.test.ts`):
`router.ts` (parsing + protection), `statusChip.ts` (status → tone/label),
`time.ts` (relative time, countdown, durations — `now` injected),
`api.ts` (wire shapes + parsers + the fetch client, fetch/base injected),
`runsPage.ts` (pagination state machine), `totp.ts` (otpauth URI parse,
enable-response parse, challenge signal), `qr.ts` (URI → SVG via `uqr`).
Components only render.

## Commands

```sh
pnpm --filter @bwa/web dev        # port 5173, strictPort + /api proxy
pnpm --filter @bwa/web build      # static dist/
pnpm --filter @bwa/web typecheck
pnpm --filter @bwa/web test       # pure decision-logic tests
```

## Deploy (task 9.12) — nothing new to configure

The API host must serve, on ONE origin:

1. **The static `dist/`** built by `pnpm --filter @bwa/web build`.
2. **`/api/**`** — the backend (it already mounts `/api/auth/*` and
   `/api/v1/*` under whatever host serves it).
3. **SPA fallback**: any other GET path serves `dist/index.html` (the
   router reads real paths — `/devices`, `/workflows/:id` … must not 404 at
   the HTTP layer).

No new env or secrets for the web app itself: the client uses same-origin
`/api/auth` + `/api/v1` by design. Set `WEB_ORIGIN` to that origin in the
backend env (trusted-origin + email links — already the deploy wave's job).
The extension manifest's `externally_connectable` lists the production
origin since the deploy wave (task 9.12: default build =
dev origins + `https://backend.example.invalid/*`, override with
`PROD_WEB_ORIGIN` at build time).

## The email link format (the bring-forward contract)

```
<origin>/bring-forward?ext=<extensionId>&site=<site>
```

- `<origin>` — dev: `http://localhost:5173` (also `http://127.0.0.1:5173`).
  These are exactly the origins listed in `externally_connectable.matches`
  in `apps/extension/wxt.config.ts`; the production origin joined them at
  deploy (task 9.12).
- `<extensionId>` — the installed extension's `chrome.runtime.id`.
- `<site>` — the site key (registrable domain) that needs sign-in, as it
  appears on `SignInRequestStatus.site` in the status snapshot.

Task group 8 (the email) builds its links in this shape; if the shape ever
changes, `src/lib/bringForward.ts` (`parseSearchParams`) and this README
move together.

### Bring-forward behaviour (unchanged)

The whole decision lives in the pure module `src/lib/bringForward.ts`
(vitest-tested, plain Node); the page component only renders.

1. **Chrome with the extension installed and this origin allowed** — the
   page sends `{ type: 'bring-window-forward', site }` to the extension id
   through `chrome.runtime.sendMessage` (`externally_connectable`), and
   shows:
   - ok → "The automation window was brought forward."
   - failure → the honest error sentence (browser/extension detail when
     there is one).
2. **Anything else** (no `ext` in the link, another browser, extension not
   installed, origin not allowed) → the fallback guidance:
   "Open Chrome on your computer and sign in — the automation window can be
   brought forward from the side panel."

An email cannot focus a window by itself — the fallback text is the
designed degradation, not an error.
