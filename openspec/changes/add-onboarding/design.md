## Context

The side panel has views for account, plan, drafting, readiness, approval and on-demand runs, with logic in `*-logic.ts` files tested without the DOM. The store listing and `docs/store/claims-audit.md` already state the pause-not-failure model. `trigger.earlyCheck` exists (`harden-run-correctness`). The extension cannot tell which Chrome profile it runs in, and does not try to.

## Goals / Non-Goals

**Goals:** a new user learns the five facts that cost pilot support time, at the moment each one matters, without a call.

**Non-Goals:** detecting the profile, detecting single-session sites automatically, any network or analytics.

## Decisions

1. **Static, bundled, local.** The cards are React components with copy from `copy.ts`. No remote content (Web Store rule: the extension ships its own logic and content). State is two keys in `chrome.storage.local`, excluded from backup (it is per device).

2. **The profile advice is a question, not a detector.** "Do you share this computer, or work by hand in the same portal while jobs run?" Yes → the dedicated-profile card with its four costs and a "how to" link to Chrome's own help page about profiles. No → "Your normal profile is fine; runs use their own window." We store nothing about the answer.

3. **The expectations line is chosen by trigger frequency only.** A cron that fires more than once a week gives "daily or weekly: hands-free most of the time on sites that keep you signed in". Otherwise it gives "monthly: sign in once, then automatic". The bank line is always appended. The extension does not guess the site type.

4. **Shown once, re-openable.** The first-run guide shows when `onboardingSeenAt` is absent and is marked seen on finish or skip. The single-session note shows once per workflow id. Help reopens everything.

5. **Claims audit coupling.** Each card's claim gets a row in `claims-audit.md` pointing at the code that makes it true. A test asserts that every key exported from `copy.ts` appears in the audit file, so new copy cannot ship unaudited.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `onboarding` | Whole new capability | `background` opt-in toggle (spike 5) |
| `sign-in-handling` | — (Final Plan 2.7 "What to tell users" is a delta in `onboarding`) | — |

## Risks / Trade-offs

- [Users skip the guide] → each fact also appears at its moment (scheduling, approval, refusal), so skipping loses nothing essential.
- [The copy drifts from the product] → the claims-audit test makes every claim traceable.
