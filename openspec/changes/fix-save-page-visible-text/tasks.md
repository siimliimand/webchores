## 1. Extraction (phase 1 hardening, soak finding 4)

- [x] 1.1 Fixture page in `fixtures/`: large inline state script, a `display:none` block, a `[hidden]` element, an open shadow root with visible text, a same-origin iframe and a cross-origin iframe, block and inline elements for line-break checks
- [x] 1.2 Visible-text walker in `inpageCore.ts` with the design's exclusion and line-break rules; unit tests per delta scenario against the fixture in jsdom
- [x] 1.3 Chrome path: per-root `innerText` with the walker's shadow-root and frame stitching; extend capture stats (`scriptsRemoved`, `hiddenSkipped`, `framesSkipped`) through `inpage.ts` to the step log
- [x] 1.4 e2e: run a `save_page` text step on the fixture and assert the file's lines, the absence of script text, and that `innerText` and walker output agree

## 2. Consistency

- [x] 2.1 `packages/interpreter/src/fakeAdapter.ts` text semantics match the walker; interpreter tests updated
- [x] 2.2 `packages/workflow-schema/src/render.ts`: plain-language line "Save the page's visible text"; render test
- [x] 2.3 Remove the "textContent semantics" note in `inpageCore.ts`; release note line in the store change log; strike soak finding 4 in `agents.md` as fixed with the commit
