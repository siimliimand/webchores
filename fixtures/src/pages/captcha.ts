import { layout } from './layout.js'

const CAPTCHA_IMAGE = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='60'%3E%3Crect width='100%25' height='100%25' fill='%23dddddd'/%3E%3Ctext x='30' y='42' font-family='monospace' font-size='28' fill='%23333333'%3E7G4K%3C/text%3E%3C/svg%3E`

/**
 * Captcha placeholder: never auto-passes. Clicking the checkbox marks it checked
 * after one second; nothing else happens afterwards.
 */
export function captchaPage(): string {
  const body = `  <h1>Verify</h1>
  <p>This placeholder never passes on its own.</p>
  <div class="captcha-widget">
    <img class="captcha-image" alt="Captcha challenge" src="${CAPTCHA_IMAGE}" width="160" height="60">
    <div id="captcha-checkbox" class="captcha-box" role="checkbox" aria-checked="false" aria-label="I am not a robot" tabindex="0"></div>
  </div>
  <script>
    (function () {
      var box = document.getElementById('captcha-checkbox')
      if (box === null) return
      box.addEventListener('click', function () {
        if (box.getAttribute('aria-checked') === 'true') return
        setTimeout(function () {
          box.setAttribute('aria-checked', 'true')
          box.textContent = 'Checked'
        }, 1000)
      })
    })()
  </script>`

  return layout({ title: 'Verify', base: '', body })
}
