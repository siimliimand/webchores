## Context

`serializePageInDocument(doc, 'text')` returns `title + body.textContent` with `\s+` collapsed to one space. The comment in the code records the reason: jsdom's `innerText` is approximate, so visibility was left out. Real Chrome implements `innerText` per the HTML rendered-text algorithm, which excludes non-rendered content and inserts line breaks. The recorder already walks open shadow roots and same-origin frames.

## Goals / Non-Goals

**Goals:** a text copy a person can read, without script payloads or hidden text, identical in meaning in Chrome and in tests.

**Non-Goals:** reader-mode extraction (picking the "main content"), PDF or image text, changing the HTML snapshot.

## Decisions

1. **Chrome uses `innerText`; tests use a walker with the same rules.** The walker is the specification: skip `script`, `style`, `noscript`, `template`, `[hidden]`, and elements whose computed `display` is `none` or `visibility` is `hidden`; emit a newline before and after block-level elements and for `br`; collapse whitespace runs inside a line; trim each line; collapse three or more newlines to two. In Chrome, `innerText` is used per root because it also handles CSS the walker cannot. A test in the e2e suite asserts both produce the same lines on the fixture page.

2. **Shadow roots and frames are appended in document order.** `innerText` does not enter shadow roots or iframes, so the walker visits open shadow roots in place and same-origin iframes as a block. Cross-origin frames are skipped and counted.

3. **No new kind and no new version.** `text` already promises a readable text copy; the old output was a bug against that promise. Adding `visible-text` would keep the broken meaning alive for every existing workflow. Approved workflows keep running; their next text copy is smaller.

4. **Stats name the exclusions.** `scriptsRemoved`, `hiddenSkipped`, `framesSkipped` join the existing capture stats so the step log explains a size drop.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `file-capture` | Pages can be saved as copies: the text copy is now readable as promised | — |

## Risks / Trade-offs

- [Text that is visually hidden but meaningful (collapsed sections) is now left out] → the copy matches what the user sees, which is what "readable copy" means; the HTML kind keeps everything.
- [`innerText` forces layout on huge pages] → it runs once per save step, in the automation window, not in the user's tab.
