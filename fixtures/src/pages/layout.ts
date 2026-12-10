export interface LayoutOptions {
  title: string
  /** Mount base path ('' for the normal portal, '/drift' for the drifted one). */
  base: string
  /** When set, the header shows the signed-in user and a sign-out button. */
  username?: string
  body: string
}

const STYLES = `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; margin: 0; color: #1c2733; background: #f6f8fa; }
    .site-header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.75rem 1.5rem; background: #1f4e79; color: #ffffff; }
    .brand { margin: 0; font-weight: 700; }
    .signout-form button { background: #ffffff; color: #1f4e79; border: 1px solid #ffffff; border-radius: 4px; cursor: pointer; }
    main { max-width: 46rem; margin: 1.5rem auto; padding: 1.5rem 2rem; background: #ffffff; }
    h1 { margin-top: 0; }
    .signin-form { display: grid; gap: 0.75rem; max-width: 20rem; }
    .field { display: grid; gap: 0.25rem; }
    .field label { font-weight: 600; }
    input { padding: 0.4rem 0.5rem; }
    button { padding: 0.4rem 0.9rem; cursor: pointer; }
    .error { color: #b00020; font-weight: 600; }
    .account-summary { background: #eef4fa; padding: 0.75rem 1rem; border-radius: 4px; }
    .account-summary dl { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 0.15rem 1rem; }
    .account-summary dt { font-weight: 600; }
    .account-summary dd { margin: 0; }
    .filters { display: flex; align-items: center; gap: 0.5rem; margin: 1rem 0; }
    .statements-table { border-collapse: collapse; width: 100%; }
    .statements-table th, .statements-table td { border: 1px solid #ccd6e0; padding: 0.4rem 0.6rem; text-align: left; }
    .notices-table { border-collapse: collapse; width: 100%; }
    .notices-table th, .notices-table td { border: 1px solid #ccd6e0; padding: 0.4rem 0.6rem; text-align: left; }
    .result { min-height: 1.5rem; font-size: 1.1rem; }
    .accepted { color: #0a7d33; font-weight: 700; }
    .ignored { color: #c62828; font-weight: 700; }
    .controls { margin: 1rem 0; }
    .captcha-widget { display: flex; align-items: center; gap: 1rem; padding: 1rem; border: 1px solid #ccd6e0; border-radius: 4px; max-width: 24rem; background: #fafafa; }
    .captcha-box { width: 1.5rem; height: 1.5rem; border: 2px solid #55606a; border-radius: 4px; display: inline-grid; place-items: center; font-size: 0.85rem; background: #ffffff; }
    .hint { color: #55606a; }
`

export function layout(options: LayoutOptions): string {
  const signedOutHeader = '  <p class="brand">Fixture Portal</p>'
  const signedInHeader = `${signedOutHeader}
  <form class="signout-form" method="POST" action="${options.base}/signout">
    <button type="submit">Sign out</button>
  </form>`

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${options.title}</title>
  <style>${STYLES}</style>
</head>
<body>
<header class="site-header">
${options.username === undefined ? signedOutHeader : signedInHeader}
</header>
<main>
${options.body}
</main>
</body>
</html>
`
}
