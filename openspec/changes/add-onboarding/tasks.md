## 1. Copy and state

- [x] 1.1 `src/onboarding/copy.ts` (every card, the expectation lines, the single-session note, the "what version 1 can do" card) and state keys in `chrome.storage.local`, excluded from backup and export; test that the keys are excluded

## 2. Side panel

- [x] 2.1 `OnboardingView`: the four skippable cards, the profile question with both answers, the first-site card reusing "Allow on this site"; shown once; `HelpMenu` reopens it; a no-network test
- [x] 2.2 Schedule view: expectation line by trigger frequency + bank line (pure function with tests)
- [x] 2.3 Approval view: single-session note next to the early-check switch, once per workflow
- [x] 2.4 Write refusals (recorder review, import, drafting) link to the "what version 1 can do" card

## 3. Docs and checks

- [x] 3.1 Claims-audit rows for every `copy.ts` key, and a test that each key appears in `docs/store/claims-audit.md`; reviewer-notes sentence
- [x] 3.2 End-to-end: fresh profile → guide → allow fixture site → record → schedule shows the expectation line → approval shows the single-session note
