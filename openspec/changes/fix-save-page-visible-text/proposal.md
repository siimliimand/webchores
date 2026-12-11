## Why

Soak finding 4 (agents.md, first real-site workflow on x.com): a `save_page` step with `kind: "text"` saved about 285 KB, most of it `<script>` payloads such as `__INITIAL_STATE__`. The implementation uses the body's `textContent` with every whitespace run collapsed, so the copy contains script and style text, the text of hidden elements, and no line breaks at all. The `file-capture` baseline promises "a readable HTML or text copy". This copy is not readable, and when it is attached to a notice email (`add-email-file-attachments`) it also sends the page's embedded state, which can hold data the user never saw, through our server.

## What Changes

- `kind: "text"` saves the page's **visible text**: the title, then the rendered text of the body with line breaks at block boundaries. Script, style, `noscript` and `template` contents, and elements that are not rendered (`hidden`, `display: none`, `visibility: hidden`), are left out. Same-origin open shadow roots and same-origin iframes are included in document order, as the recorder already walks them.
- In Chrome the content script uses the browser's own rendered-text algorithm (`innerText`) per root; the DOM-walk fallback with the same exclusions keeps the jsdom unit tests meaningful.
- The page-capture stats of a text save report what was excluded (script and style elements, hidden elements), so the step log shows why a copy is smaller than the page.
- No schema change: `kind` keeps its two values and its default (`html`). The meaning of `text` changes in the extension that ships the step vocabulary, so approved workflows need no new version. The release note says so.

Out of scope: the `html` snapshot (it already removes scripts), a third kind, text extraction from PDFs or images, and the Watch `compare` reader.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `file-capture`: a text page copy holds only what the page shows.

## Impact

- `apps/extension/src/content/inpageCore.ts` (`serializePageInDocument` text branch, new visible-text walker), `inpage.ts` (stats on the result message), their tests with fixture pages (hidden elements, inline state scripts, shadow DOM, same-origin iframe).
- `packages/interpreter`: `fakeAdapter.ts` mirrors the new text semantics so interpreter tests stay honest.
- `packages/workflow-schema/src/render.ts`: the plain-language view says "save the page's visible text".
- `fixtures/`: a page with a large inline state script and hidden text, used by the unit tests and one e2e assertion.
- Milestones: M1.6/M1.7 hardening from the soak (`add-core-runner` 10.5, finding 4).
- **Runs in parallel with** `add-soak-evidence-report` and `add-chatgpt-connector` (no shared files), and with the in-flight `add-store-thin-build`. No migration.
