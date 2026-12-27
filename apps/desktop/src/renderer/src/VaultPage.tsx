import { Check, ChevronLeft, ChevronRight, Copy, Download, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, Trash2, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  BootstrapData,
  ProjectEnvironment,
  VaultEntry,
  VaultAudit,
  VaultFillStatus
} from '../../shared/types'
import Modal from './Modal'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

const ENV_KINDS = ['本地', '测试', '预发', '生产', '其他']

function formatVaultAuditTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

export default function VaultPage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const [environments, setEnvironments] = useState<ProjectEnvironment[]>(bootstrap.environments)
  const [entries, setEntries] = useState<VaultEntry[]>(bootstrap.vaultEntries)
  const [selectedEnvId, setSelectedEnvId] = useState(
    bootstrap.environments.find((env) => env.isCurrent)?.id || bootstrap.environments[0]?.id || ''
  )
  const [selectedEntryId, setSelectedEntryId] = useState('')
  const [revealedId, setRevealedId] = useState('')
  const [revealedPassword, setRevealedPassword] = useState('')

  const [envFormMode, setEnvFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingEnvId, setEditingEnvId] = useState('')
  const [envName, setEnvName] = useState('')
  const [envKind, setEnvKind] = useState('本地')
  const [envBaseUrl, setEnvBaseUrl] = useState('')
  const [envCurrent, setEnvCurrent] = useState(false)

  const [entryFormMode, setEntryFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingEntryId, setEditingEntryId] = useState('')
  const [entryEnvId, setEntryEnvId] = useState('')
  const [entrySite, setEntrySite] = useState('')
  const [entryUrl, setEntryUrl] = useState('')
  const [entryUsername, setEntryUsername] = useState('')
  const [entryPassword, setEntryPassword] = useState('')
  const [entryNote, setEntryNote] = useState('')
  const [entryAllowReveal, setEntryAllowReveal] = useState(true)
  const [entryAllowCopy, setEntryAllowCopy] = useState(true)
  const [entryAllowAutoFill, setEntryAllowAutoFill] = useState(false)
  const [entryAllowedDomains, setEntryAllowedDomains] = useState('')

  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [audit, setAudit] = useState<VaultAudit[]>([])
  const [auditTotal, setAuditTotal] = useState(0)
  const [auditPage, setAuditPage] = useState(1)
  const [auditPageSize, setAuditPageSize] = useState(10)
  const [auditLoading, setAuditLoading] = useState(false)
  const auditRequestRef = useRef(0)
  const [fillStatus, setFillStatus] = useState<VaultFillStatus | null>(null)
  const [fillBusy, setFillBusy] = useState(false)

  const loadAudit = async (page = auditPage, pageSize = auditPageSize): Promise<void> => {
    const requestId = ++auditRequestRef.current
    setAuditLoading(true)
    try {
      const result = await window.workbench.vault.audit({ page, pageSize })
      if (requestId !== auditRequestRef.current) return
      setAudit(result.items)
      setAuditTotal(result.total)
      setAuditPage(result.page)
      setAuditPageSize(result.pageSize)
    } catch {
      // Keep the last successful page visible when a refresh fails.
    } finally {
      if (requestId === auditRequestRef.current) setAuditLoading(false)
    }
  }

  useEffect(() => {
    setEnvironments(bootstrap.environments)
    setEntries(bootstrap.vaultEntries)
    if (selectedEnvId && !bootstrap.environments.some((env) => env.id === selectedEnvId)) {
      setSelectedEnvId(bootstrap.environments.find((env) => env.isCurrent)?.id || bootstrap.environments[0]?.id || '')
    }
  }, [bootstrap.environments, bootstrap.vaultEntries, selectedEnvId])

  useEffect(() => {
    if (selectedEntryId && !entries.some((entry) => entry.id === selectedEntryId)) {
      setSelectedEntryId('')
    }
  }, [entries, selectedEntryId])

  useEffect(() => {
    void loadAudit(1, auditPageSize)
  }, [entries])

  useEffect(() => {
    window.workbench.vaultFill.status().then(setFillStatus).catch(() => undefined)
  }, [])

  const visibleEntries = entries.filter((entry) => entry.environmentId === selectedEnvId)
  const selectedEntry = entries.find((entry) => entry.id === selectedEntryId) || null
  const selectedEnv = environments.find((env) => env.id === selectedEnvId) || null

  const selectEnvironment = (envId: string): void => {
    setSelectedEnvId(envId)
    const first = entries.find((entry) => entry.environmentId === envId)
    setSelectedEntryId(first?.id || '')
    setRevealedId('')
    setRevealedPassword('')
  }

  const beginCreateEnv = (): void => {
    setEnvFormMode('create')
    setEditingEnvId('')
    setEnvName('')
    setEnvKind('本地')
    setEnvBaseUrl('')
    setEnvCurrent(false)
    setError('')
    setMessage('')
  }

  const beginEditEnv = (env: ProjectEnvironment): void => {
    setEnvFormMode('edit')
    setEditingEnvId(env.id)
    setEnvName(env.name)
    setEnvKind(env.kind)
    setEnvBaseUrl(env.baseUrl)
    setEnvCurrent(env.isCurrent)
    setError('')
    setMessage('')
  }

  const saveEnv = async (): Promise<void> => {
    if (!envName.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if (envFormMode === 'edit' && editingEnvId) {
        await window.workbench.environments.update(editingEnvId, {
          name: envName.trim(),
          kind: envKind,
          baseUrl: envBaseUrl.trim(),
          isCurrent: envCurrent
        })
        setMessage('环境已保存')
      } else {
        await window.workbench.environments.create({
          name: envName.trim(),
          kind: envKind,
          baseUrl: envBaseUrl.trim(),
          isCurrent: envCurrent
        })
        setMessage('环境已创建')
      }
      setEnvFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存环境失败')
    } finally {
      setBusy(false)
    }
  }

  const deleteEnv = async (env: ProjectEnvironment): Promise<void> => {
    if (!window.confirm(`确认删除环境「${env.name}」？`)) return
    setError('')
    setMessage('')
    try {
      await window.workbench.environments.remove(env.id)
      setSelectedEntryId('')
      setMessage('环境已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除环境失败')
    }
  }

  const beginCreateEntry = (): void => {
    setEntryFormMode('create')
    setEditingEntryId('')
    setEntryEnvId(selectedEnvId)
    setEntrySite('')
    setEntryUrl('')
    setEntryUsername('')
    setEntryPassword('')
    setEntryNote('')
    setEntryAllowReveal(true)
    setEntryAllowCopy(true)
    setEntryAllowAutoFill(false)
    setEntryAllowedDomains('')
    setError('')
    setMessage('')
  }

  const beginEditEntry = (entry: VaultEntry): void => {
    setEntryFormMode('edit')
    setEditingEntryId(entry.id)
    setEntryEnvId(entry.environmentId)
    setEntrySite(entry.site)
    setEntryUrl(entry.url)
    setEntryUsername(entry.username)
    setEntryPassword('')
    setEntryNote(entry.note)
    setEntryAllowReveal(entry.allowReveal)
    setEntryAllowCopy(entry.allowCopy)
    setEntryAllowAutoFill(entry.allowAutoFill)
    setEntryAllowedDomains(entry.allowedDomains.join('\n'))
    setError('')
    setMessage('')
  }

  const saveEntry = async (): Promise<void> => {
    if (!entrySite.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if (entryFormMode === 'edit' && editingEntryId) {
        const next = await window.workbench.vault.update(editingEntryId, {
          environmentId: entryEnvId,
          site: entrySite.trim(),
          url: entryUrl.trim(),
          username: entryUsername.trim(),
          note: entryNote.trim(),
          allowReveal: entryAllowReveal,
          allowCopy: entryAllowCopy,
          allowAutoFill: entryAllowAutoFill,
          allowedDomains: entryAllowedDomains.split('\n').map((item) => item.trim()).filter(Boolean),
          password: entryPassword.trim() || undefined
        })
        setEntries((current) => current.map((entry) => entry.id === next.id ? next : entry))
        setSelectedEnvId(next.environmentId)
        setSelectedEntryId(next.id)
        setMessage('密码条目已保存')
      } else {
        if (!entryPassword.trim()) throw new Error('密码不能为空')
        const created = await window.workbench.vault.create({
          environmentId: entryEnvId,
          site: entrySite.trim(),
          url: entryUrl.trim(),
          username: entryUsername.trim(),
          password: entryPassword,
          note: entryNote.trim(),
          allowReveal: entryAllowReveal,
          allowCopy: entryAllowCopy,
          allowAutoFill: entryAllowAutoFill,
          allowedDomains: entryAllowedDomains.split('\n').map((item) => item.trim()).filter(Boolean)
        })
        setEntries((current) => [...current, created])
        setSelectedEnvId(created.environmentId)
        setSelectedEntryId(created.id)
        setMessage('密码条目已创建')
      }
      setEntryFormMode(null)
      setRevealedId('')
      setRevealedPassword('')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存密码条目失败')
    } finally {
      setBusy(false)
    }
  }

  const deleteEntry = async (): Promise<void> => {
    if (!selectedEntry || busy) return
    if (!window.confirm(`确认删除密码条目「${selectedEntry.site}」？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.workbench.vault.remove(selectedEntry.id)
      setEntries((current) => current.filter((entry) => entry.id !== selectedEntry.id))
      setSelectedEntryId('')
      setRevealedId('')
      setRevealedPassword('')
      setMessage('密码条目已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除密码条目失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleReveal = async (): Promise<void> => {
    if (!selectedEntry) return
    if (revealedId === selectedEntry.id) {
      setRevealedId('')
      setRevealedPassword('')
      return
    }
    setError('')
    try {
      const password = await window.workbench.vault.reveal(selectedEntry.id)
      setRevealedId(selectedEntry.id)
      setRevealedPassword(password)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '读取密码失败')
    }
  }

  const exportVault = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.vault.exportVault()
      if (!result.canceled) setMessage(`密码箱已导出：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出密码箱失败')
    } finally {
      setBusy(false)
    }
  }

  const importVault = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.vault.importVault()
      if (!result.canceled) {
        setMessage(`密码箱导入完成：${result.entries || 0} 个条目，${result.environments || 0} 个新环境`)
        await onRefresh()
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导入密码箱失败')
    } finally {
      setBusy(false)
    }
  }

  const startFillService = async (): Promise<void> => {
    if (fillBusy) return
    setFillBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.vaultFill.start()
      setFillStatus(next)
      setMessage(`本地安全填充服务已启动：${next.url}`)
      void loadAudit(1, auditPageSize)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '启动本地填充服务失败')
    } finally {
      setFillBusy(false)
    }
  }

  const stopFillService = async (): Promise<void> => {
    if (fillBusy) return
    setFillBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.vaultFill.stop()
      setFillStatus(next)
      setMessage('本地安全填充服务已停止')
      void loadAudit(1, auditPageSize)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '停止本地填充服务失败')
    } finally {
      setFillBusy(false)
    }
  }

  const copy = async (value: string, label: string): Promise<void> => {
    if (!value) return
    try {
      await window.workbench.clipboard.write(value)
      setMessage(`${label}已复制到剪贴板`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '复制失败')
    }
  }

  const copyPassword = async (): Promise<void> => {
    if (!selectedEntry) return
    try {
      await window.workbench.vault.copyPassword(selectedEntry.id)
      setMessage('密码已复制到剪贴板')
      void loadAudit(1, auditPageSize)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '复制密码失败')
    }
  }

  const generatePassword = (): void => {
    setEntryPassword(generateStrongPassword())
  }

  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / auditPageSize))
  const auditStart = auditTotal ? (auditPage - 1) * auditPageSize + 1 : 0
  const auditEnd = Math.min(auditPage * auditPageSize, auditTotal)

  return (
    <div className="vault-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">SECURE VAULT</div>
          <h1>密码箱</h1>
          <p className="subtle">按项目与环境管理访问凭据。密码通过系统安全存储加密后保存到本地 SQLite，列表不返回明文。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" disabled={busy} onClick={() => void importVault()}><Upload size={14} /> 导入</button>
          <button className="btn" type="button" disabled={busy} onClick={() => void exportVault()}><Download size={14} /> 导出</button>
          <button className="btn" type="button" onClick={beginCreateEnv}><Plus size={14} /> 新建环境</button>
          <button className="btn primary" type="button" onClick={beginCreateEntry} disabled={!environments.length}>
            <Plus size={15} /> 新建密码条目
          </button>
          <span className="tag navy">{entries.length} 个条目</span>
        </div>
      </div>

      <Modal
        open={Boolean(envFormMode)}
        title={envFormMode === 'edit' ? '编辑环境' : '新建环境'}
        eyebrow={envFormMode === 'edit' ? 'EDIT ENVIRONMENT' : 'NEW ENVIRONMENT'}
        subtitle="环境用于对密码条目分组，不代表已经连接。"
        onClose={() => setEnvFormMode(null)}
      >
          <div className="vault-form-grid">
            <label className="form-field">
              <span>环境名称</span>
              <input value={envName} onChange={(event) => setEnvName(event.target.value)} placeholder="例如：生产环境" />
            </label>
            <label className="form-field">
              <span>类型</span>
              <select value={envKind} onChange={(event) => setEnvKind(event.target.value)}>
                {ENV_KINDS.map((kind) => <option key={kind}>{kind}</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>基础地址</span>
              <input value={envBaseUrl} onChange={(event) => setEnvBaseUrl(event.target.value)} placeholder="https://..." />
            </label>
            <label className="vault-check">
              <input type="checkbox" checked={envCurrent} onChange={(event) => setEnvCurrent(event.target.checked)} />
              <span>设为当前环境</span>
            </label>
            <div className="vault-form-foot">
              <span>环境用于对密码条目分组，不代表已经连接。</span>
              <button className="btn primary" type="button" disabled={busy || !envName.trim()} onClick={() => void saveEnv()}>
                {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {envFormMode === 'edit' ? '保存环境' : '创建环境'}
              </button>
            </div>
          </div>
      </Modal>

      <Modal
        open={Boolean(entryFormMode)}
        title={entryFormMode === 'edit' ? '编辑密码条目' : '新建密码条目'}
        eyebrow={entryFormMode === 'edit' ? 'EDIT CREDENTIAL' : 'NEW CREDENTIAL'}
        subtitle="密码会先加密，再写入 SQLite；列表与 bootstrap 不返回明文。"
        size="lg"
        onClose={() => setEntryFormMode(null)}
      >
          <div className="vault-form-grid">
            <label className="form-field">
              <span>站点名称</span>
              <input value={entrySite} onChange={(event) => setEntrySite(event.target.value)} placeholder="例如：客户管理后台" />
            </label>
            <label className="form-field">
              <span>所属环境</span>
              <select value={entryEnvId} onChange={(event) => setEntryEnvId(event.target.value)}>
                {environments.map((env) => <option key={env.id} value={env.id}>{env.name} · {env.kind}</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>网址</span>
              <input value={entryUrl} onChange={(event) => setEntryUrl(event.target.value)} placeholder="https://..." />
            </label>
            <label className="form-field">
              <span>账号</span>
              <input value={entryUsername} onChange={(event) => setEntryUsername(event.target.value)} placeholder="用户名 / 邮箱" autoComplete="off" />
            </label>
            <label className="form-field vault-form-wide">
              <span>密码 {entryFormMode === 'edit' ? '（留空表示不修改）' : ''}</span>
              <div className="secret-generate">
                <input type="password" value={entryPassword} onChange={(event) => setEntryPassword(event.target.value)} placeholder="输入密码" autoComplete="new-password" />
                <button className="btn tiny" type="button" onClick={generatePassword}>生成</button>
              </div>
            </label>
            <label className="form-field vault-form-wide">
              <span>备注</span>
              <input value={entryNote} onChange={(event) => setEntryNote(event.target.value)} placeholder="用途、权限范围或注意事项" />
            </label>
            <div className="vault-permission-grid">
              <label className="vault-check">
                <input type="checkbox" checked={entryAllowReveal} onChange={(event) => setEntryAllowReveal(event.target.checked)} />
                <span>允许查看密码</span>
              </label>
              <label className="vault-check">
                <input type="checkbox" checked={entryAllowCopy} onChange={(event) => setEntryAllowCopy(event.target.checked)} />
                <span>允许复制密码</span>
              </label>
              <label className="vault-check">
                <input type="checkbox" checked={entryAllowAutoFill} onChange={(event) => setEntryAllowAutoFill(event.target.checked)} />
                <span>允许浏览器自动填充</span>
              </label>
            </div>
            <label className="form-field vault-form-wide">
              <span>允许自动填充的域名（每行一个，支持 *.example.com；留空则使用站点网址域名）</span>
              <textarea
                value={entryAllowedDomains}
                onChange={(event) => setEntryAllowedDomains(event.target.value)}
                rows={2}
                placeholder={'example.com\n*.example.com'}
              />
            </label>
            <div className="vault-form-foot">
              <span>密码会先加密，再写入 SQLite；查看、复制与自动填充分别受权限控制。</span>
              <button className="btn primary" type="button" disabled={busy || !entrySite.trim() || !entryEnvId} onClick={() => void saveEntry()}>
                {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {entryFormMode === 'edit' ? '保存条目' : '创建条目'}
              </button>
            </div>
          </div>
      </Modal>

      <div className="vault-page-scroll">
      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <section className="panel vault-fill-panel">
        <div className="panel-heading compact">
          <div>
            <div className="eyebrow">LOCAL SECURE FILL SERVICE</div>
            <h3>本地安全填充服务</h3>
            <p>只监听 127.0.0.1，浏览器扩展通过临时令牌请求当前项目、允许自动填充且匹配域名的凭据。</p>
          </div>
          <span className={`tag ${fillStatus?.running ? 'green' : 'gray'}`}>{fillStatus?.running ? '运行中' : '未启动'}</span>
        </div>
        {fillStatus?.running ? (
          <div className="vault-fill-details">
            <div className="vault-fill-detail">
              <span>服务地址</span>
              <code>{fillStatus.url}</code>
              <button className="btn tiny" type="button" onClick={() => void copy(fillStatus.url, '服务地址')}>复制</button>
            </div>
            <div className="vault-fill-detail">
              <span>访问令牌</span>
              <code>{fillStatus.token}</code>
              <button className="btn tiny" type="button" onClick={() => void copy(fillStatus.token, '访问令牌')}>复制</button>
            </div>
            <div className="vault-fill-detail">
              <span>浏览器扩展目录</span>
              <code>{fillStatus.extensionPath}</code>
              <button className="btn tiny" type="button" onClick={() => void copy(fillStatus.extensionPath, '扩展目录')}>复制</button>
            </div>
          </div>
        ) : (
          <div className="vault-fill-off">启动后生成临时令牌；切换工作空间或退出应用后令牌失效。浏览器扩展目录位于上方，可加载已解压扩展。</div>
        )}
        {!fillStatus?.running && fillStatus?.extensionPath ? (
          <div className="vault-fill-detail vault-fill-extension-path">
            <span>浏览器扩展目录</span>
            <code>{fillStatus.extensionPath}</code>
            <button className="btn tiny" type="button" onClick={() => void copy(fillStatus.extensionPath, '扩展目录')}>复制</button>
          </div>
        ) : null}
        <div className="vault-fill-actions">
          {fillStatus?.running ? (
            <button className="btn danger" type="button" disabled={fillBusy} onClick={() => void stopFillService()}>
              {fillBusy ? <RefreshCw size={14} className="spin" /> : null} 停止填充服务
            </button>
          ) : (
            <button className="btn primary" type="button" disabled={fillBusy} onClick={() => void startFillService()}>
              {fillBusy ? <RefreshCw size={14} className="spin" /> : null} 启动填充服务
            </button>
          )}
          <span className="vault-fill-hint">扩展需要 Chrome / Edge 开发者模式加载，详细步骤见扩展目录 README。</span>
        </div>
      </section>

      <div className="vault-layout">
        <section className="vault-side panel">
          <div className="vault-side-head">
            <div>
              <div className="eyebrow">ENVIRONMENTS</div>
              <h3>环境</h3>
            </div>
            <button className="icon-btn" type="button" title="新建环境" onClick={beginCreateEnv}><Plus size={14} /></button>
          </div>
          <div className="vault-env-list">
            {environments.map((env) => (
              <div className={`vault-env-row ${env.id === selectedEnvId ? 'active' : ''}`} key={env.id}>
                <button type="button" className="vault-env-main" onClick={() => selectEnvironment(env.id)}>
                  <span className="vault-env-kind">{env.kind}</span>
                  <span className="vault-env-copy">
                    <strong>{env.name}</strong>
                    <small>{entries.filter((entry) => entry.environmentId === env.id).length} 个条目</small>
                  </span>
                  {env.isCurrent ? <span className="tag green">当前</span> : null}
                </button>
                <button className="icon-btn" type="button" title="编辑环境" onClick={() => beginEditEnv(env)}><Pencil size={12} /></button>
                <button className="icon-btn" type="button" title="删除环境" onClick={() => void deleteEnv(env)}><Trash2 size={12} /></button>
              </div>
            ))}
          </div>
          <div className="vault-side-divider" />
          <div className="vault-side-head">
            <div>
              <div className="eyebrow">CREDENTIALS · {selectedEnv?.name || '未选择环境'}</div>
              <h3>密码条目</h3>
            </div>
            <span className="tag gray">{visibleEntries.length}</span>
          </div>
          <div className="vault-entry-list">
            {visibleEntries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={`vault-entry-row ${entry.id === selectedEntryId ? 'active' : ''}`}
                onClick={() => {
                  setSelectedEntryId(entry.id)
                  setRevealedId('')
                  setRevealedPassword('')
                }}
              >
                <span className="vault-entry-icon"><KeyRound size={15} /></span>
                <span className="vault-entry-copy">
                  <strong>{entry.site}</strong>
                  <small>{entry.username || '未填写账号'} · {entry.strength}</small>
                </span>
              </button>
            ))}
            {visibleEntries.length === 0 ? <div className="empty-state">当前环境还没有密码条目</div> : null}
          </div>
          <div className="vault-side-note">同一环境、同一地址可以保存多个账号；条目只在本地保存。</div>
        </section>

        <section className="vault-detail panel">
          {selectedEntry ? (
            <>
              <div className="vault-detail-head">
                <div>
                  <div className="eyebrow">SELECTED CREDENTIAL · {selectedEntry.id.toUpperCase()}</div>
                  <h2>{selectedEntry.site}</h2>
                  <p>{selectedEntry.note || '本地保存的访问凭据'}</p>
                </div>
                <div className="vault-detail-tags">
                  <span className={`tag ${selectedEntry.strength === '强' ? 'green' : selectedEntry.strength === '中' ? 'orange' : 'gray'}`}>密码强度 {selectedEntry.strength}</span>
                  <span className="tag navy">{selectedEnv?.name || '未知环境'}</span>
                  {selectedEntry.passwordUpdatedAt && Date.now() - new Date(selectedEntry.passwordUpdatedAt).getTime() > 90 * 86400000 ? (
                    <span className="tag orange">建议轮换密码</span>
                  ) : selectedEntry.passwordUpdatedAt ? (
                    <span className="tag green">密码已记录更新日期</span>
                  ) : null}
                  <span className={`tag ${selectedEntry.allowReveal ? 'green' : 'gray'}`}>{selectedEntry.allowReveal ? '允许查看' : '禁止查看'}</span>
                  <span className={`tag ${selectedEntry.allowCopy ? 'green' : 'gray'}`}>{selectedEntry.allowCopy ? '允许复制' : '禁止复制'}</span>
                  <span className={`tag ${selectedEntry.allowAutoFill ? 'green' : 'gray'}`}>{selectedEntry.allowAutoFill ? '允许填充' : '禁止填充'}</span>
                </div>
              </div>
              <div className="credentials-grid">
                <div className="credential-cell">
                  <span>站点</span>
                  <strong>{selectedEntry.site}</strong>
                </div>
                <div className="credential-cell">
                  <span>网址</span>
                  <strong>{selectedEntry.url || '未填写'}</strong>
                </div>
                <div className="credential-cell wide">
                  <span>账号</span>
                  <strong>{selectedEntry.username || '未填写'}</strong>
                  <button className="reveal-btn" type="button" onClick={() => void copy(selectedEntry.username, '账号')}><Copy size={12} /> 复制</button>
                </div>
                <div className="credential-cell wide">
                  <span>密码</span>
                  <strong>{revealedId === selectedEntry.id ? revealedPassword : '••••••••••••'}</strong>
                  <button className="reveal-btn" type="button" disabled={!selectedEntry.allowReveal} onClick={() => void toggleReveal()}>
                    {revealedId === selectedEntry.id ? <><EyeOff size={12} /> 隐藏</> : <><Eye size={12} /> 显示</>}
                  </button>
                  <button className="reveal-btn" type="button" disabled={!selectedEntry.allowCopy} onClick={() => void copyPassword()}><Copy size={12} /> 复制</button>
                </div>
                <div className="credential-cell">
                  <span>最近更新</span>
                  <strong>{selectedEntry.updatedAt}</strong>
                </div>
                <div className="credential-cell">
                  <span>密码更新于</span>
                  <strong>{selectedEntry.passwordUpdatedAt ? new Date(selectedEntry.passwordUpdatedAt).toLocaleDateString('zh-CN') : '待记录'}</strong>
                </div>
                <div className="credential-cell">
                  <span>所属环境</span>
                  <strong>{selectedEnv?.name || '未知环境'} · {selectedEnv?.kind || ''}</strong>
                </div>
                <div className="credential-cell wide">
                  <span>允许自动填充域名</span>
                  <strong>{selectedEntry.allowedDomains.length ? selectedEntry.allowedDomains.join('、') : '使用站点网址域名'}</strong>
                </div>
              </div>
              <div className="vault-detail-actions">
                <button className="btn primary" type="button" onClick={() => beginEditEntry(selectedEntry)}><Pencil size={14} /> 编辑条目</button>
                <button className="btn danger" type="button" disabled={busy} onClick={() => void deleteEntry()}><Trash2 size={14} /> 删除条目</button>
              </div>
              <div className="security-note">
                <strong>安全边界：</strong>密码使用系统安全存储（Windows DPAPI / macOS Keychain）加密后保存。查看、复制与浏览器自动填充分别受条目权限控制；填充服务只监听 127.0.0.1，并要求临时令牌。
              </div>
            </>
          ) : (
            <div className="vault-empty">
              <div className="no-project-icon"><KeyRound size={28} /></div>
              <h2>选择或新建一个密码条目</h2>
              <p>左侧选择环境与条目，右侧可以显示、复制、编辑或删除。密码不会在列表中明文展示。</p>
            </div>
          )}
        </section>
      </div>
      {auditTotal > 0 || audit.length > 0 ? (
        <section className="panel vault-audit-panel" aria-busy={auditLoading}>
          <div className="panel-heading compact vault-audit-head">
            <div>
              <div className="eyebrow">VAULT AUDIT</div>
              <h3>密码箱审计</h3>
            </div>
            <div className="vault-audit-head-actions">
              <span className="tag gray">{auditTotal} 条</span>
              <button
                className="icon-btn"
                type="button"
                title="刷新审计记录"
                aria-label="刷新审计记录"
                disabled={auditLoading}
                onClick={() => void loadAudit(auditPage, auditPageSize)}
              >
                <RefreshCw size={14} className={auditLoading ? 'spin' : ''} />
              </button>
            </div>
          </div>
          <div className="vault-audit-toolbar">
            <span>显示第 {auditStart}–{auditEnd} 条，共 {auditTotal} 条</span>
            <label>
              每页
              <select
                aria-label="每页显示条数"
                value={auditPageSize}
                onChange={(event) => {
                  const nextSize = Number(event.target.value)
                  setAuditPageSize(nextSize)
                  setAuditPage(1)
                  void loadAudit(1, nextSize)
                }}
              >
                <option value={10}>10 条</option>
                <option value={20}>20 条</option>
                <option value={50}>50 条</option>
                <option value={100}>100 条</option>
              </select>
            </label>
          </div>
          <div className="vault-audit-table">
            <div className="vault-audit-table-head" aria-hidden="true">
              <span>时间</span>
              <span>操作</span>
              <span>详情</span>
            </div>
            <div className="vault-audit-list">
              {audit.map((item) => (
                <div className="vault-audit-row" key={item.id}>
                  <time dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString('zh-CN')}>{formatVaultAuditTime(item.createdAt)}</time>
                  <span className="tag navy">{item.action}</span>
                  <span title={item.detail}>{item.detail}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="vault-audit-footer">
            <span>第 {auditPage} / {auditTotalPages} 页</span>
            <div className="vault-audit-pager">
              <button
                className="btn tiny"
                type="button"
                disabled={auditLoading || auditPage <= 1}
                onClick={() => void loadAudit(auditPage - 1, auditPageSize)}
              >
                <ChevronLeft size={13} /> 上一页
              </button>
              <button
                className="btn tiny"
                type="button"
                disabled={auditLoading || auditPage >= auditTotalPages}
                onClick={() => void loadAudit(auditPage + 1, auditPageSize)}
              >
                下一页 <ChevronRight size={13} />
              </button>
            </div>
          </div>
        </section>
      ) : null}
      </div>
    </div>
  )
}

function generateStrongPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*'
  const bytes = new Uint32Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (value) => alphabet[value % alphabet.length]).join('')
}
