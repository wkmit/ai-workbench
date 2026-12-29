/* Performs the loopback request on behalf of the content script so the page
 * never talks to the local fill service directly. */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'vault-fill-intent' || typeof message.url !== 'string') return false
  if (!/^https?:\/\//i.test(message.url)) {
    sendResponse({ credential: null })
    return false
  }
  chrome.storage.local.get(['vaultFillServiceUrl', 'vaultFillToken']).then(async (settings) => {
    const base = String(settings.vaultFillServiceUrl || '').trim().replace(/\/$/, '')
    const token = String(settings.vaultFillToken || '').trim()
    if (!base || !token) {
      sendResponse({ credential: null })
      return
    }
    try {
      const response = await fetch(`${base}/v1/fill-intent?url=${encodeURIComponent(message.url)}`, {
        headers: { Authorization: `Bearer ${token}` }
      })
      if (!response.ok) {
        sendResponse({ credential: null })
        return
      }
      const data = await response.json()
      sendResponse({ credential: data && data.credential ? data.credential : null })
    } catch (error) {
      sendResponse({ credential: null })
    }
  }).catch(() => sendResponse({ credential: null }))
  return true
})
