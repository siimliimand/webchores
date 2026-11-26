# @bwa/web — the bring-forward landing page

The minimal web app of task group 6 (design.md decision 10): the page the
sign-in **email** links to. One route, one job — ask Chrome to bring the
automation window forward when a site needs the user to sign in, and say so
honestly when that is not possible.

## The email link format (the contract)

```
<origin>/bring-forward?ext=<extensionId>&site=<site>
```

- `<origin>` — dev: `http://localhost:5173` (also `http://127.0.0.1:5173`).
  These are exactly the origins listed in `externally_connectable.matches`
  in `apps/extension/wxt.config.ts`; the production origin is appended there
  at deploy (task 9.12).
- `<extensionId>` — the installed extension's `chrome.runtime.id`.
- `<site>` — the site key (registrable domain) that needs sign-in, as it
  appears on `SignInRequestStatus.site` in the status snapshot.

Task group 8 (the email) builds its links in this shape; if the shape ever
changes, `src/lib/bringForward.ts` (`parseSearchParams`) and this README
move together.

## Behaviour

The whole decision lives in the pure module `src/lib/bringForward.ts`
(vitest-tested, plain Node); `src/App.tsx` only renders.

1. **Chrome with the extension installed and this origin allowed** — the
   page sends `{ type: 'bring-window-forward', site }` to the extension id
   through `chrome.runtime.sendMessage` (`externally_connectable`), and
   shows:
   - ok → “The automation window was brought forward.”
   - failure → the honest error sentence (browser/extension detail when
     there is one).
2. **Anything else** (no `ext` in the link, another browser, extension not
   installed, origin not allowed) → the fallback guidance:
   “Open Chrome on your computer and sign in — the automation window can be
   brought forward from the side panel.”

An email cannot focus a window by itself — the fallback text is the
designed degradation, not an error.

## Commands

```
pnpm --filter @bwa/web dev   # port 5173, strictPort (see vite.config.ts)
pnpm --filter @bwa/web build # static dist/
pnpm --filter @bwa/web test  # pure decision-logic tests
```
