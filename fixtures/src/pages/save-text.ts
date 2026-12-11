/**
 * The save_page visible-text fixture (fix-save-page-visible-text task 1.1).
 *
 * Standalone HTML, deliberately NOT layout(): the page must carry no
 * `<style>` and no `<link>` so a text save's script counter sees exactly the
 * four unrendered elements below (2 scripts + noscript + template), and no
 * wrapper markup so the walker's line-break output is exactly predictable.
 * Both the extension unit tests (task 1.2, via the `fixtures/pages` export)
 * and the e2e (task 1.4) build this page — single source of truth.
 *
 * The body order is PINNED (the unit tests assert the extracted text):
 * block elements for the blank-line rhythm, inline elements that must not
 * break a line, three kinds of non-rendered elements, the unrendered
 * noscript/template/script trio with a ≥ 200 KB state payload plus a
 * distinctive leak marker, an open shadow host whose script renders the
 * price, and a same-origin + a cross-origin iframe.
 */

/** ≥ 200 KB of state the visible-text copy must never leak (soak finding 4). */
const STATE_BLOB = `${'S'.repeat(200_000)}STATE-SECRET-MARKER`

export function saveTextPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Visible text fixture</title>
</head>
<body>
  <h1>Quarterly report</h1>
  <p id="p1">Amount <strong>100</strong> euro</p>
  <p id="p2">Line one<br>line two</p>
  <span id="tail">inline tail</span>
  <div id="hidden-div" style="display: none">internal id 42</div>
  <p hidden>hidden paragraph secret</p>
  <p style="visibility: hidden">visibility secret</p>
  <noscript>noscript fallback text</noscript>
  <template id="tpl">template payload text</template>
  <script id="state-script">window.__INITIAL_STATE__ = { blob: "${STATE_BLOB}" }</script>
  <div id="host"></div>
  <script>
    (function () {
      var h = document.getElementById('host')
      if (h === null) return
      var root = h.attachShadow({ mode: 'open' })
      var p = document.createElement('p')
      p.textContent = 'Price: 42 kr'
      root.appendChild(p)
    })()
  </script>
  <iframe id="frame-same" src="/save/frame" title="Same-origin frame"></iframe>
  <iframe id="frame-cross" src="https://frames.cross-origin.example/embed.html" title="Cross-origin frame"></iframe>
</body>
</html>
`
}

/** The same-origin frame's document (`/save/frame`): visible paragraphs, no scripts. */
export function saveTextFramePage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Same-origin frame</title>
</head>
<body>
  <p>Frame paragraph one</p>
  <p>Frame paragraph two</p>
</body>
</html>
`
}
