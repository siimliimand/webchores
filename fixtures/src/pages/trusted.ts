import { layout } from './layout.js'

/**
 * Control page for the "plain page events only" failure path: the button reacts
 * only to `isTrusted === true` click events, so synthetic clicks
 * (`element.click()` from a content script) produce the red ignored span.
 */
export function trustedPage(): string {
  const body = `  <h1>Trusted events only</h1>
  <p>Only real user or automation-driver (CDP) trusted events are accepted here.</p>
  <div class="controls">
    <button id="trusted-button" type="button">Trusted only</button>
  </div>
  <p id="result" class="result" role="status" aria-live="polite"></p>
  <script>
    (function () {
      var button = document.getElementById('trusted-button')
      var result = document.getElementById('result')
      if (button === null || result === null) return
      button.addEventListener('click', function (event) {
        var span = document.createElement('span')
        if (event.isTrusted) {
          span.textContent = 'Accepted'
          span.className = 'accepted'
        } else {
          span.textContent = 'Ignored untrusted event'
          span.className = 'ignored'
        }
        result.replaceChildren(span)
      })
    })()
  </script>`

  return layout({ title: 'Trusted events only', base: '', body })
}
