import { app } from 'electron'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import type { VaultFillStatus } from '../shared/types'
import { decryptLocalSecret } from './secrets'
import type { WorkspaceManager } from './workspace'
import { pythonRequest } from './pythonSidecar'

function hostOf(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return value.trim().toLowerCase().replace(/^www\./, '')
  }
}

function matchesDomain(host: string, patterns: string[], fallbackUrl: string): boolean {
  const domains = patterns.length ? patterns : fallbackUrl ? [hostOf(fallbackUrl)] : []
  return domains.some((domain) => {
    const clean = hostOf(domain)
    if (!clean) return false
    if (clean.startsWith('*.')) {
      const suffix = clean.slice(2)
      return host === suffix || host.endsWith(`.${suffix}`)
    }
    return host === clean || host.endsWith(`.${clean}`)
  })
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  })
  res.end(payload)
}

export class VaultFillServer {
  private server: http.Server | null = null
  private token = ''
  private port = 0
  private intents: Array<{ token: string; entryId: string; projectId: string; host: string; expiresAt: number }> = []

  constructor(private readonly manager: WorkspaceManager) {}

  private extensionPath(): string {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'vault-fill-extension')
      : path.join(app.getAppPath(), 'resources', 'vault-fill-extension')
  }

  status(): VaultFillStatus {
    return {
      running: Boolean(this.server),
      port: this.port,
      token: this.token,
      url: this.port ? `http://127.0.0.1:${this.port}` : '',
      extensionPath: this.extensionPath()
    }
  }

  async start(): Promise<VaultFillStatus> {
    if (this.server) return this.status()
    this.token = randomBytes(32).toString('hex')
    this.server = http.createServer((request, response) => {
      void this.handle(request, response).catch((error) => {
        writeJson(response, 500, { error: error instanceof Error ? error.message : '服务内部错误' })
      })
    })
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject)
      this.server?.listen(0, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    this.port = typeof address === 'object' && address ? address.port : 0
    return this.status()
  }

  async stop(): Promise<VaultFillStatus> {
    const server = this.server
    this.server = null
    this.port = 0
    this.token = ''
    this.intents = []
    if (server) {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    return this.status()
  }

  /** Register a short-lived, single-use fill request for one selected entry. */
  prepareIntent(entryId: string, targetUrl = ''): { token: string; expiresIn: number } {
    if (!this.server) throw new Error('填充服务未启动')
    if (!this.manager.getCurrent()) throw new Error('工作空间尚未打开')
    const db = this.manager.getDb()
    const project = db.getProject()
    const entry = db.listVaultEntries(project.id).find((item) => item.id === entryId)
    if (!entry) throw new Error('密码条目不存在')
    if (entry.type !== 'website') throw new Error('仅网站类型凭据支持打开网址')
    if (!entry.allowAutoFill) throw new Error('该条目未开启自动填充权限')
    let parsed: URL
    try {
      parsed = new URL((targetUrl || entry.url || '').trim())
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('仅支持 http/https')
    } catch {
      throw new Error('url 参数必须是有效的 http/https 地址')
    }
    const host = hostOf(parsed.toString())
    if (!matchesDomain(host, entry.allowedDomains, entry.url)) {
      throw new Error('目标网址不在该条目的自动填充域名范围内')
    }
    const token = randomBytes(24).toString('hex')
    const expiresIn = 120
    this.intents = this.intents.filter((item) => item.expiresAt > Date.now())
    this.intents.push({ token, entryId, projectId: project.id, host, expiresAt: Date.now() + expiresIn * 1000 })
    return { token, expiresIn }
  }

  private authorized(request: http.IncomingMessage): boolean {
    const header = String(request.headers.authorization || '')
    const expected = `Bearer ${this.token}`
    if (!this.token || header.length !== expected.length) return false
    return timingSafeEqual(Buffer.from(header), Buffer.from(expected))
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, OPTIONS'
      })
      response.end()
      return
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      writeJson(response, 200, { ok: true, service: 'ai-workbench-vault-fill', version: 1 })
      return
    }
    if (!this.authorized(request)) {
      writeJson(response, 401, { error: '缺少或无效的填充服务令牌' })
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/status') {
      writeJson(response, 200, { ok: true, version: 1 })
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/credentials') {
      if (!this.manager.getCurrent()) {
        writeJson(response, 503, { error: '工作空间尚未打开' })
        return
      }
      const target = url.searchParams.get('url') || ''
      let host = ''
      try {
        const parsed = new URL(target)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('仅支持 http/https')
        host = hostOf(parsed.toString())
      } catch {
        writeJson(response, 400, { error: 'url 参数必须是有效的 http/https 地址' })
        return
      }
      const db = this.manager.getDb()
      const project = db.getProject()
      const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
      const py = await pythonRequest<{ credentials?: Array<{
        id: string; site: string; url: string; username: string; passwordEncrypted: string
        environment: string; strength: string
      }> }>(dbFile, 'vault_fill_candidates', { projectId: project.id, targetUrl: target }, 30000)
      if (py?.credentials) {
        const credentials = []
        for (const item of py.credentials) {
          try {
            const password = decryptLocalSecret(item.passwordEncrypted)
            credentials.push({
              id: item.id, site: item.site, url: item.url, username: item.username, password,
              environment: item.environment, strength: item.strength
            })
            const audit = await pythonRequest<{ ok?: boolean }>(dbFile, 'vault_record_audit', {
              projectId: project.id, entryId: item.id, action: '自动填充请求', detail: `${host} · ${item.site}`
            }, 15000)
            if (!audit?.ok) db.recordVaultAudit(project.id, item.id, '自动填充请求', `${host} · ${item.site}`)
          } catch {
            // 当前系统用户无法解密时，不向调用方返回该条目。
          }
        }
        writeJson(response, 200, { credentials })
        return
      }
      const environmentNames = new Map(db.listEnvironments(project.id).map((environment) => [environment.id, environment.name]))
      const credentials = []
      for (const entry of db.listVaultEntries(project.id)) {
        if (entry.type !== 'website') continue
        if (!entry.allowAutoFill) continue
        if (!matchesDomain(host, entry.allowedDomains, entry.url)) continue
        try {
          const password = decryptLocalSecret(db.getVaultEntryEncrypted(entry.id))
          credentials.push({
            id: entry.id,
            site: entry.site,
            url: entry.url,
            username: entry.username,
            password,
            environment: environmentNames.get(entry.environmentId) || '',
            strength: entry.strength
          })
          db.recordVaultAudit(project.id, entry.id, '自动填充请求', `${host} · ${entry.site}`)
        } catch {
          // 当前系统用户无法解密时，不向调用方返回该条目。
        }
      }
      writeJson(response, 200, { credentials })
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/fill-intent') {
      if (!this.manager.getCurrent()) {
        writeJson(response, 503, { error: '工作空间尚未打开' })
        return
      }
      const target = url.searchParams.get('url') || ''
      let host = ''
      try {
        const parsed = new URL(target)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('仅支持 http/https')
        host = hostOf(parsed.toString())
      } catch {
        writeJson(response, 400, { error: 'url 参数必须是有效的 http/https 地址' })
        return
      }
      const db = this.manager.getDb()
      const project = db.getProject()
      this.intents = this.intents.filter((item) => item.expiresAt > Date.now())
      const index = this.intents.findIndex((item) => item.projectId === project.id && item.host === host)
      let credential: {
        id: string; site: string; url: string; username: string; password: string; environment: string; strength: string
      } | null = null
      if (index >= 0) {
        const [intent] = this.intents.splice(index, 1)
        const entry = db.listVaultEntries(project.id).find((item) => item.id === intent.entryId)
        if (entry && entry.type === 'website' && entry.allowAutoFill && matchesDomain(host, entry.allowedDomains, entry.url)) {
          try {
            const password = decryptLocalSecret(db.getVaultEntryEncrypted(entry.id))
            const environment = db.listEnvironments(project.id).find((item) => item.id === entry.environmentId)?.name || ''
            credential = {
              id: entry.id, site: entry.site, url: entry.url, username: entry.username, password,
              environment, strength: entry.strength
            }
            db.recordVaultAudit(project.id, entry.id, '自动填充请求（打开网址）', `${host} · ${entry.site}`)
          } catch {
            // 当前系统用户无法解密时不返回凭据。
          }
        }
      }
      writeJson(response, 200, { credential })
      return
    }
    writeJson(response, 404, { error: '接口不存在' })
  }
}
