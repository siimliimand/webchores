## Why

The phase 3 gate is "without our help", and the phase 4 gate is support minutes. Both depend on what a new user is told before their first workflow. Today a fresh install opens the side panel with no guidance. Several things the plans say "onboarding says" have no home:

- **Profile choice** (decision-log 006.3): the normal profile by default, and a dedicated profile offered to people who share a computer or work by hand in the same portal, with its costs named (install again, sign in again, keep a window open, single-session sites can end the user's own session).
- **Sign-in expectations** (Final Plan 2.7, "What to tell users"): how often each kind of job will ask for a sign-in.
- **Single-session sites** (Final Plan 2.7): the early check can end the user's own session in another tab, so onboarding says so and shows the per-workflow switch.
- **Pause, not failure** (decision-log 006, store listing): runs happen only while the computer and Chrome are on and catch up on return.
- **What works** (Final Plan 2.17, "Users expect the AI to automate anything"): read-only jobs only, no saving or sending, one site allowed at a time.

At the pilot these were said on a 45-minute call. Self-service needs them in the product.

## What Changes

- **First-run guide in the side panel:** four short cards shown once on install and re-openable from a Help entry:
  1. What it does and doesn't do (read-only, no passwords seen, asks you to sign in sometimes).
  2. When it runs (only while the computer and Chrome are on; late runs inside a window; an away summary on return).
  3. Which Chrome profile (normal by default; a dedicated-profile option with its costs, and a "do I need this?" question: do you share this computer, or work by hand in the same portal while jobs run?).
  4. Allow your first site (the existing "Allow on this site" action, on the current tab).

  Every card can be skipped. Nothing on these cards is sent anywhere, and no counters leave the device.
- **Sign-in expectation at scheduling:** when a schedule is set, the panel shows one line from the expectations table, chosen by the trigger's frequency (daily or weekly, monthly), plus a note that short-session sites such as banks ask every time.
- **Single-session note at approval:** when a workflow's early check is on, the approval screen says, once per workflow, that the early check opens the site and can sign out a session in another tab, next to the existing switch (`trigger.earlyCheck`).
- **"Not supported" honesty:** when the recorder sees a step it cannot classify as read-only, the existing write refusal links to a short "what version 1 can do" card instead of a bare error.
- **Copy lives in one file** (`src/onboarding/copy.ts`) and is checked against the store listing's claims in the claims audit, so the panel and the listing never disagree.

Out of scope: the `background` permission toggle (waits on spike 5's matrix, decision-log 001 and 006.4), interactive tutorials, video, and email onboarding sequences.

## Capabilities

### New Capabilities

- `onboarding`: the first-run guide, the profile advice, the sign-in expectation at scheduling, the single-session note at approval, and honest limits.

### Modified Capabilities

(none)

## Impact

- `apps/extension`: new `src/onboarding/` (state in `chrome.storage.local`: `onboardingSeenAt`, per-workflow `singleSessionNoteShown`), side panel `OnboardingView` and a `HelpMenu` entry (one mount line in `App.tsx`), a one-line hook each in the schedule and approval views, and the write-refusal link.
- Docs: `docs/store/claims-audit.md` rows for each onboarding claim, and a reviewer-notes sentence (the guide is local and static).
- No backend, no permission change.
- Milestone: phase 3 "AI teaching" self-service onboarding (Final Plan 2.4 steps 1 and 7, 2.7, 2.17; decision-log 006). Needed before the phase 3 gate's "without our help" users arrive.
- **Runs in parallel with** `add-repair-flow`, `add-hosted-ai-drafting`, `add-chat-connector`, `add-launch-metrics` and `harden-for-public-launch`. No dependencies. Shared files: `App.tsx` (one mount line), and the approval view, where `harden-for-public-launch` also adds a restricted-site line; the two lines sit in separate components.
