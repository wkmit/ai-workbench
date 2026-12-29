/* Auto-fill the credential selected when opening a website from the desktop vault.
 *
 * The vault registers a short-lived, single-use fill intent before opening the
 * browser. This content script only asks the local service when a password
 * input exists on the page, consumes the pending intent for this host, fills
 * the account/password fields once, and never stores the password.
 */
(function () {
  function isVisible(element) {
    return element.offsetParent !== null && !element.disabled && !element.readOnly
  }

  function findPasswordInput() {
    const inputs = Array.from(document.querySelectorAll('input')).filter(isVisible)
    const passwordInput = inputs.find((input) => input.type === 'password')
    if (!passwordInput) return null
    const passwordIndex = inputs.indexOf(passwordInput)
    const before = inputs.slice(0, passwordIndex).filter((input) => ['text', 'email', 'tel'].includes(input.type) || !input.type)
    const usernameInput = before[before.length - 1]
      || inputs.find((input) => ['text', 'email', 'tel'].includes(input.type) || !input.type)
    return { usernameInput: usernameInput || null, passwordInput }
  }

  function setFieldValue(element, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function fillFields(credential) {
    const fields = findPasswordInput()
    if (!fields) return { ok: false, error: '当前页面没有找到密码输入框' }
    if (fields.usernameInput && credential.username) setFieldValue(fields.usernameInput, credential.username)
    setFieldValue(fields.passwordInput, credential.password)
    fields.passwordInput.focus()
    return { ok: true }
  }

  function waitForPasswordInput(timeoutMs) {
    return new Promise((resolve) => {
      const started = Date.now()
      const check = () => {
        if (findPasswordInput()) {
          resolve(true)
          return
        }
        if (Date.now() - started >= timeoutMs) {
          resolve(false)
          return
        }
        setTimeout(check, 250)
      }
      check()
    })
  }

  function showToast(text) {
    try {
      const box = document.createElement('div')
      box.textContent = text
      box.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
        'padding:9px 14px', 'border-radius:8px', 'background:#0f2f3f', 'color:#fff',
        'font:12px/1.5 "Microsoft YaHei",sans-serif', 'box-shadow:0 6px 18px rgba(0,0,0,.25)',
        'max-width:300px', 'pointer-events:none'
      ].join(';')
      document.documentElement.appendChild(box)
      setTimeout(() => { box.remove() }, 2600)
    } catch (error) {
      // The toast is best-effort only.
    }
  }

  async function run() {
    if (!/^https?:$/i.test(window.location.protocol)) return
    const ready = await waitForPasswordInput(10000)
    if (!ready) return
    let response
    try {
      response = await chrome.runtime.sendMessage({ type: 'vault-fill-intent', url: window.location.href })
    } catch (error) {
      return
    }
    const credential = response && response.credential
    if (!credential || !credential.password) return
    const outcome = fillFields(credential)
    if (outcome.ok) showToast(`AI 工作台已填充${credential.site ? '：' + credential.site : '账号密码'}`)
  }

  run()
})()
