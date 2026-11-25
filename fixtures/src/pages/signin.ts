import { escapeHtml } from './html.js'
import { layout } from './layout.js'

export interface SigninPageOptions {
  base: string
  /** Shown in a role="alert" paragraph when the last attempt failed. */
  error?: string
}

export function signinPage(options: SigninPageOptions): string {
  const error = options.error === undefined ? '' : escapeHtml(options.error)
  const errorParagraph =
    error === '' ? '' : `  <p class="error" role="alert">${error}</p>\n`

  const body = `  <h1>Sign in</h1>
${errorParagraph}  <form id="signin-form" class="signin-form" method="POST" action="${options.base}/signin">
    <div class="field">
      <label for="username">Username</label>
      <input id="username" name="username" type="text" autocomplete="username" required>
    </div>
    <div class="field">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
    </div>
    <button type="submit" form="signin-form">Sign in</button>
  </form>`

  return layout({ title: 'Sign in', base: options.base, body })
}
