const serviceUrl = document.getElementById('serviceUrl')
const token = document.getElementById('token')
const status = document.getElementById('status')
const list = document.getElementById('list')

function saveSettings() {
  chrome.storage.local.set({ vaultFillServiceUrl: serviceUrl.value.trim(), vaultFillToken: token.value.trim() })
}

function setStatus(text, error = false) {
  status.textContent = text
  status.className = error ? 'status error' : 'status'
}

async function activeTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  return tabs[0]
}

function fillFields(credential) {
  const setFieldValue = (element, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const visible = (element) => element.offsetParent !== null && !element.disabled && !element.readOnly
  const inputs = Array.from(document.querySelectorAll('input')).filter(visible)
  const passwordInput = inputs.find((input) => input.type === 'password')
  if (!passwordInput) return { ok: false, error: '当前页面没有找到密码输入框' }
  const passwordIndex = inputs.indexOf(passwordInput)
  const before = inputs.slice(0, passwordIndex).filter((input) => ['text', 'email', 'tel'].includes(input.type) || !input.type)
  const usernameInput = before[before.length - 1]
    || inputs.find((input) => ['text', 'email', 'tel'].includes(input.type) || !input.type)
  if (usernameInput && credential.username) {
    setFieldValue(usernameInput, credential.username)
  }
  setFieldValue(passwordInput, credential.password)
  passwordInput.focus()
  return { ok: true }
}

function renderCredentials(credentials) {
  list.innerHTML = ''
  if (!credentials.length) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = '当前页面没有匹配的可自动填充凭据'
    list.appendChild(empty)
    return
  }
  for (const credential of credentials) {
    const card = document.createElement('div')
    card.className = 'card'
    const title = document.createElement('strong')
    title.textContent = credential.site
    const environment = document.createElement('small')
    environment.textContent = credential.environment || '未分组环境'
    const meta = document.createElement('div')
    meta.className = 'meta'
    meta.textContent = `${credential.username || '未填写账号'} · ${credential.url || '未填写网址'}`
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '填充当前页面'
    button.addEventListener('click', async () => {
      const tab = await activeTab()
      if (!tab?.id) return
      try {
        const result = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: fillFields,
          args: [{ username: credential.username, password: credential.password }]
        })
        const outcome = result?.[0]?.result
        if (outcome?.ok) setStatus(`已填充：${credential.site}`)
        else setStatus(outcome?.error || '页面填充失败', true)
      } catch (error) {
        setStatus(error instanceof Error ? error.message : '页面填充失败', true)
      }
    })
    card.append(title, environment, meta, button)
    list.appendChild(card)
  }
}

async function loadCredentials() {
  saveSettings()
  const base = serviceUrl.value.trim().replace(/\/$/, '')
  const secret = token.value.trim()
  if (!base || !secret) {
    setStatus('请先填写服务地址和访问令牌', true)
    return
  }
  const tab = await activeTab()
  if (!tab?.url || !/^https?:/i.test(tab.url)) {
    setStatus('当前页面不是 http/https 页面', true)
    return
  }
  setStatus('正在读取凭据…')
  list.innerHTML = ''
  try {
    const response = await fetch(`${base}/v1/credentials?url=${encodeURIComponent(tab.url)}`, {
      headers: { Authorization: `Bearer ${secret}` }
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || `服务返回 ${response.status}`)
    setStatus(`匹配到 ${data.credentials?.length || 0} 条凭据`)
    renderCredentials(data.credentials || [])
  } catch (error) {
    setStatus(error instanceof Error ? error.message : '读取凭据失败', true)
  }
}

chrome.storage.local.get(['vaultFillServiceUrl', 'vaultFillToken']).then((settings) => {
  serviceUrl.value = settings.vaultFillServiceUrl || ''
  token.value = settings.vaultFillToken || ''
})

serviceUrl.addEventListener('change', saveSettings)
token.addEventListener('change', saveSettings)
document.getElementById('save').addEventListener('click', () => {
  saveSettings()
  setStatus('设置已保存')
})
document.getElementById('load').addEventListener('click', loadCredentials)
