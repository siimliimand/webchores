document.addEventListener('DOMContentLoaded', () => {
  chrome.storage.local.get(['installedMarker'], (items) => {
    const status = document.getElementById('status')
    if (status === null) return
    status.textContent =
      items.installedMarker === 'mini-extension-installed'
        ? 'install marker present'
        : 'no install marker'
  })
})
