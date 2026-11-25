import { layout } from './layout.js'

export interface DownloadFormPageOptions {
  base: string
  username: string
}

/** Page whose download is a plain `<form method="POST">` server round-trip. */
export function downloadFormPage(options: DownloadFormPageOptions): string {
  const body = `  <h1>Reports</h1>
  <p>The report is generated server-side and returned as an attachment.</p>
  <form id="report-form" class="report-form" method="POST" action="${options.base}/download/form">
    <button type="submit" form="report-form">Download report</button>
  </form>`

  return layout({
    title: 'Reports',
    base: options.base,
    username: options.username,
    body,
  })
}

export interface DownloadBlobPageOptions {
  username: string
}

/** Page whose download is built in page JavaScript as a Blob (no server round-trip). */
export function downloadBlobPage(options: DownloadBlobPageOptions): string {
  const body = `  <h1>Export</h1>
  <p>Building the file in the page; the download never touches the server.</p>
  <div class="actions">
    <button id="export-csv" type="button">Export CSV</button>
  </div>
  <script>
    (function () {
      var button = document.getElementById('export-csv')
      if (button === null) return
      button.addEventListener('click', function () {
        var csv = [
          'month,amount',
          '2026-01,120.00',
          '2026-02,98.50',
          '2026-03,131.20',
          '2026-04,104.90',
          '2026-05,99.99',
          '2026-06,143.10'
        ].join('\\n')
        var blob = new Blob([csv], { type: 'text/csv' })
        var url = URL.createObjectURL(blob)
        var link = document.createElement('a')
        link.href = url
        link.download = 'export.csv'
        document.body.appendChild(link)
        link.click()
        link.remove()
        setTimeout(function () { URL.revokeObjectURL(url) }, 1000)
      })
    })()
  </script>`

  return layout({
    title: 'Export',
    base: '',
    username: options.username,
    body,
  })
}
