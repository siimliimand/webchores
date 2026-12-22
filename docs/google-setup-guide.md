# Google files: owner setup guide

Covers `docs/owner-tasks.md` §10 (10.1 to 10.6) and the hand tasks 1.1, 1.2 and 9.2 of
`add-condition-paths-tabs-and-google-files`. Do them in this order. Google's console menus move
around; the names below are the ones to look for. Never paste a client secret anywhere: this
setup needs none (Chrome-extension clients have no secret, and the picker uses a public key).

## 1. Project and consent screen (10.1)

1. Open https://console.cloud.google.com and sign in with the account that should own WebChores' Google presence.
2. Project picker (top bar) → **New project** → name `WebChores` → Create. Select it.
3. **APIs & Services → Library**. Enable four APIs: **Google Sheets API**, **Google Docs API**,
   **Google Drive API**, **Google Picker API**.
4. Write down the **project number** (Dashboard → Project info). It is the Picker "app id" later.
5. **APIs & Services → OAuth consent screen** (may be called *Google Auth Platform → Branding*):
   - User type **External**.
   - App name `WebChores`, support email `support@webchores.com`, logo (optional).
   - Authorized domain `webchores.com`; home page `https://webchores.com`; privacy policy
     `https://webchores.com/legal/privacy`; terms `https://webchores.com/legal/terms`.
   - Developer contact email: yours.
6. **Data access / Scopes** → add exactly one scope: `https://www.googleapis.com/auth/drive.file`.
   Add no other.
7. **Audience**: add your own Google account (and the test account of 10.5) as **test users** while it is in Testing.

## 2. OAuth clients (10.2 and the web client of 10.6)

**Extension clients** (one per extension id):
1. Get the id: Chrome → `chrome://extensions` → Developer mode → the unpacked `.output/chrome-mv3`
   extension → copy the **ID**. For the store: the Item ID in the Chrome Web Store developer dashboard
   (a draft item has one before it is published).
   Unpacked ids change if the folder path changes. If yours does, tell me: I add a fixed `key` to the manifest.
2. **APIs & Services → Credentials → Create credentials → OAuth client ID** → application type
   **Chrome extension** → paste the id → Create. Copy the **client id**
   (`123…apps.googleusercontent.com`). Repeat for the second id.

**Web client** (for the file page):
1. Create credentials → OAuth client ID → **Web application**, name `WebChores file page`.
2. Authorized JavaScript origins: `https://webchores.com` and, for local work, `http://localhost:5173`.
   No redirect URIs needed.
3. Copy this client id.

**API key** (for the Picker):
1. Create credentials → **API key**. Open it → **Application restrictions: Websites** →
   add `https://webchores.com/*` (and `http://localhost:5173/*`).
2. **API restrictions** → restrict to **Google Picker API**. Copy the key (it is public by nature; the restrictions protect it).

## 3. Give the builds their settings

- **Extension build** (your machine, release):
  ```sh
  BWA_GOOGLE_CLIENT_ID=<extension client id for the id you are building for> \
  PROD_WEB_ORIGIN=https://webchores.com pnpm --filter @bwa/extension build
  pnpm --filter @bwa/extension test:manifest
  ```
  Dev id → dev client id; store id → store client id. Without the variable the build reads
  `BWA_GOOGLE_CLIENT_ID` from the repo-root `.env`; with neither it fails (decision 063). A build without
  Google says so: the thin store build (`STORE_THIN=1`) or `BWA_NO_GOOGLE=1`. Or send me the ids and I run it.
- **Web build** (on the server, then restart not needed, it is static): in
  `/var/www/ai-browser-automation`, build with the three values in the environment:
  ```sh
  VITE_GOOGLE_CLIENT_ID=<web client id> VITE_GOOGLE_API_KEY=<api key> \
  VITE_GOOGLE_APP_ID=<project number> pnpm --filter @bwa/web build
  ```
  (Or give me the three values and I deploy it; they are not secrets, but keep them out of git.)

## 4. Spike 1.1: can the extension use a file picked on our page?

1. Load the dev build (step 3, dev client id) in Chrome. Open the side panel → Settings → **Connect Google**,
   accept the permission prompt and Google's consent (you may see "unverified app": Continue, you are a test user).
2. Build a workflow that reads a value, press **Save data** → choose **A Google Sheet I have** → **Choose a Sheet** → the file
   page opens → pick a Sheet. Expected: the card shows the file name and the Sheet's column names. (For a finished workflow the
   same choice is on its page: **Choose a Google file**.)
3. Run the workflow; check the rows land in the Sheet.
4. Repeat: after restarting Chrome (no prompt expected); with a second Chrome profile/account; and after
   withdrawing access at https://myaccount.google.com/permissions (expected: panel says sign in again).
5. Write the results into `docs/decision-log.md` (decision 045, "Spikes still open") or tell me and I do it.
   If step 2 or 3 fails (the extension cannot open the picked file) stop and tell me: design decision 11 is revised.

## 5. Real picker and the page policy (10.6)

1. Open `https://webchores.com/google-file?...` through the panel's choose button (the link carries a one-time code),
   with DevTools → Console open.
2. Look for lines like `Refused to load the script/frame ... violates Content Security Policy`. (Production policy is
   report-only, so nothing is blocked, but the lines still show.) Copy every blocked URL to me.
   I widen `googleFileCsp` by exactly those and redeploy the backend.
3. Only after that, ask me to turn the policy from report-only to enforced (open item 2.1 in the security review).

## 6. Spike 1.2: two tabs in a background window

1. In the dev build make a workflow that opens the tab `main` and a second tab (builder: **Open another tab…**) and
   goes between them (**Go to**) in a repeat of about 30 items.
2. Start the run, then put other windows in front of the automation window and leave it behind them.
3. Expected: the run ends `succeeded`, every item read from the right tab. Note any hang, empty read or
   "tab did not load". Report pass/fail to me (or write it in the decision log).

## 7. Approve the texts (10.4)

Read these and tell me what to change; reply "approved" when fine:
`docs/store/privacy-policy.md` (section "Google files" and the `identity` row), `docs/legal/terms-of-service.md` §1,
`docs/store/listing.md` ("Google files" paragraph), `docs/store/reviewer-notes.md`, `docs/store/claims-audit.md` (rows G1 to G9).

## 8. Verification by Google (10.3), start now

1. Consent screen → **Publish app** (move from Testing to In production). Testing mode makes tokens expire after 7 days.
2. `drive.file` is normally a non-sensitive scope, so Google asks for **brand verification** only (name, logo,
   domain ownership via Search Console for `webchores.com`, working privacy policy link). If the console asks for a
   scope justification or a demo video, say: "adds rows and cell values to a Sheet/Doc the user picks (a Sheet while the run goes on, a Doc after it succeeds), never changing a filled cell unless the user allowed that column."
3. Until verified, users see an "unverified app" warning and a 100-user cap. Typical wait: days to weeks.

## 9. Manual pass with a real account (9.2, 10.5)

1. Make a Google account used only for testing (or use a spare one) and add it as a test user (step 1.7).
2. In Drive, make a Sheet with the header row `title` and `url` in row 1 (or leave empty to test the header being written).
3. Record or build the workflow from the task: ads filtered by type and price, different paths, a second tab, one row per ad.
4. Check each: test run adds nothing; real run adds rows once; running twice adds each row once per run;
   Wi-Fi off during the send → rows wait, then arrive; wrong header → panel says which column is missing;
   Disconnect Google → nothing is sent afterwards; Doc destination adds lines.
5. Write what you saw (pass/fail per line) in `docs/soak-findings.md` and tell me.

## 10. Release order

Extension release (conditions and tabs) first → verification passes → build with the store client id →
`test:manifest` → store upload with the approved texts. Deploying the backend/web earlier is harmless:
nothing on the server calls Google.
