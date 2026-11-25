const INSTALL_MARKER_KEY = 'installedMarker'
const INSTALL_MARKER_VALUE = 'mini-extension-installed'

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ [INSTALL_MARKER_KEY]: INSTALL_MARKER_VALUE })
})

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message !== null && typeof message === 'object' && message.type === 'ping') {
    sendResponse({ pong: true })
  }
  // No async work before sendResponse, so no `return true` is needed.
})
