import { safeStorage } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

interface SecretsFile {
  apiKeyEncrypted?: string
  apiKeysEncrypted?: Record<string, string>
}

export const LEGACY_CREDENTIAL_REF = 'legacy'

export class SecretStore {
  private readonly file: string

  constructor(workspacePath: string) {
    this.file = path.join(workspacePath, '.workbench', 'secrets', 'secrets.json')
  }

  private read(): SecretsFile {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      return JSON.parse(raw) as SecretsFile
    } catch {
      return {}
    }
  }

  private write(file: SecretsFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temp = `${this.file}.tmp`
    fs.writeFileSync(temp, JSON.stringify(file, null, 2), 'utf8')
    fs.renameSync(temp, this.file)
  }

  hasApiKey(credentialRef = LEGACY_CREDENTIAL_REF): boolean {
    const current = this.read()
    if (credentialRef === LEGACY_CREDENTIAL_REF) return Boolean(current.apiKeyEncrypted)
    return Boolean(current.apiKeysEncrypted?.[credentialRef])
  }

  setApiKey(apiKey: string, credentialRef = LEGACY_CREDENTIAL_REF): void {
    const trimmed = apiKey.trim()
    if (!trimmed) throw new Error('API Key 不能为空')
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('当前系统的安全存储不可用，无法保存 API Key')
    }
    const encrypted = safeStorage.encryptString(trimmed).toString('base64')
    const current = this.read()
    if (credentialRef === LEGACY_CREDENTIAL_REF) {
      this.write({ ...current, apiKeyEncrypted: encrypted })
      return
    }
    this.write({
      ...current,
      apiKeysEncrypted: { ...(current.apiKeysEncrypted || {}), [credentialRef]: encrypted }
    })
  }

  getApiKey(credentialRef = LEGACY_CREDENTIAL_REF): string | undefined {
    const current = this.read()
    const encrypted = credentialRef === LEGACY_CREDENTIAL_REF
      ? current.apiKeyEncrypted
      : current.apiKeysEncrypted?.[credentialRef]
    if (!encrypted) return undefined
    if (!safeStorage.isEncryptionAvailable()) return undefined
    try {
      return safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
    } catch {
      return undefined
    }
  }

  clearApiKey(credentialRef = LEGACY_CREDENTIAL_REF): void {
    const current = this.read()
    if (credentialRef === LEGACY_CREDENTIAL_REF) {
      delete current.apiKeyEncrypted
      this.write(current)
      return
    }
    if (current.apiKeysEncrypted) {
      delete current.apiKeysEncrypted[credentialRef]
      if (!Object.keys(current.apiKeysEncrypted).length) delete current.apiKeysEncrypted
    }
    this.write(current)
  }
}

export function encryptLocalSecret(value: string): string {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('当前系统的安全存储不可用，无法保存密码')
  }
  return safeStorage.encryptString(value).toString('base64')
}

export function decryptLocalSecret(value: string): string {
  if (!value) throw new Error('密码不存在')
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('当前系统的安全存储不可用，无法读取密码')
  }
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64'))
  } catch {
    throw new Error('密码解密失败，可能由其他系统账号或机器保存')
  }
}
