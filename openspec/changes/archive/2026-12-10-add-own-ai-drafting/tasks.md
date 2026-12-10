## 1. Drafting core

- [x] 1.1 `packages/drafting`: schema guide generated from `schema.v1.json` at build time; prompt builder (masked recording, notes, marked inputs, rules, standing-answer constraints)
- [x] 1.2 Answer parser (fenced JSON, questions capped at three), validation feedback turn, turn state; unit tests with recorded fixture answers (valid, invalid, prose-wrapped, four questions, injected instructions in page text)

## 2. Providers

- [x] 2.1 `DraftingProvider` interface; route D (copy and paste) provider
- [x] 2.2 Route B Anthropic provider: direct-browser-access header, tested-model list, untested warning, error mapping (bad key, quota, network)
- [x] 2.3 Key storage outside backup, export and uninstall payloads, with a test per builder; optional host permission requested on add, released on remove; manifest and permission-warning check

## 3. Questions

- [x] 3.1 Standing questions asked in the panel before the first turn, written into `cases` (needs `add-readiness-check` group 1)
- [x] 3.2 Model questions shown three at most per turn; answers sent in the next turn

## 4. Self-test loop

- [x] 4.1 Valid draft → draft version (`origin: ai`) → readiness self-test (needs `add-readiness-check` group 3); masked failure report back to the model
- [x] 4.2 Attempt limits (3 per session, 10 per workflow per day); at the limit, show the draft with the report and keep it

## 5. Disclosure, docs and checks

- [x] 5.1 Record the browser-call (CORS) check for OpenAI and Google in the decision log; add their providers only if supported
- [x] 5.2 First-draft disclosure on routes B and D; "show what is sent" view; privacy-policy paragraph; claims audit rows; reviewer-notes paragraph
- [x] 5.3 End-to-end on the fixture portal with a scripted fake provider: record → draft → standing answers → self-test fails once → revised draft passes → approval screen
