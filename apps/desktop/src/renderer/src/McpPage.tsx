import { Check, ChevronLeft, ChevronRight, Pencil, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { BootstrapData, McpAuditRecord, McpServer, McpServerStatus, McpTransport } from '../../shared/types'
import Modal from './Modal'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

const TRANSPORTS: McpTransport[] = ['stdio', 'sse', 'http']

function formatAuditTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

function summarizeAuditResult(result: string): string {
  const compact = result.replace(/\s+/g, ' ').trim()
  return compact || '无返回内容'
}

export default function McpPage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const [servers, setServers] = useState<McpServer[]>(bootstrap.mcpServers)
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingId, setEditingId] = useState('')
  const [name, setName] = useState('')
  const [transport, setTransport] = useState<McpTransport>('stdio')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [envText, setEnvText] = useState('')
  const [allowedTools, setAllowedTools] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [statuses, setStatuses] = useState<McpServerStatus[]>([])
  const [audit, setAudit] = useState<McpAuditRecord[]>([])
  const [auditTotal, setAuditTotal] = useState(0)
  const [auditPage, setAuditPage] = useState(1)
  const [auditPageSize, setAuditPageSize] = useState(10)
  const [auditLoading, setAuditLoading] = useState(false)
  const auditRequestRef = useRef(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    setServers(bootstrap.mcpServers)
  }, [bootstrap.mcpServers])

  const loadAudit = async (page = auditPage, pageSize = auditPageSize): Promise<void> => {
    const requestId = ++auditRequestRef.current
    setAuditLoading(true)
    try {
      const result = await window.workbench.mcp.audit({ page, pageSize })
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
    window.workbench.mcp.statuses().then(setStatuses).catch(() => undefined)
    void loadAudit(1, auditPageSize)
  }, [bootstrap.mcpServers])

  const statusOf = (id: string): McpServerStatus | undefined => statuses.find((status) => status.serverId === id)

  const beginCreate = (): void => {
    setFormMode('create')
    setEditingId('')
    setName('')
    setTransport('stdio')
    setCommand('')
    setArgs('')
    setEnvText('')
    setAllowedTools('')
    setEnabled(true)
    setError('')
    setMessage('')
  }

  const beginEdit = (server: McpServer): void => {
    setFormMode('edit')
    setEditingId(server.id)
    setName(server.name)
    setTransport(server.transport)
    setCommand(server.command)
    setArgs(server.args.join('\n'))
    setEnvText(Object.entries(server.env).map(([key, value]) => `${key}=${value}`).join('\n'))
    setAllowedTools(server.allowedTools.join('\n'))
    setEnabled(server.enabled)
    setError('')
    setMessage('')
  }

  const save = async (): Promise<void> => {
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    const argList = args.split('\n').map((item) => item.trim()).filter(Boolean)
    const env = Object.fromEntries(
      envText.split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const index = line.indexOf('=')
          return index > 0 ? [line.slice(0, index).trim(), line.slice(index + 1).trim()] : [line, '']
        })
        .filter(([key]) => Boolean(key))
    )
    const allowList = allowedTools.split('\n').map((item) => item.trim()).filter(Boolean)
    try {
      if (formMode === 'edit' && editingId) {
        const next = await window.workbench.mcp.update(editingId, {
          name: name.trim(),
          transport,
          command: command.trim(),
          args: argList,
          env,
          allowedTools: allowList,
          enabled
        })
        setServers((current) => current.map((item) => item.id === next.id ? next : item))
        setMessage('MCP 配置已保存')
      } else {
        const created = await window.workbench.mcp.create({
          name: name.trim(),
          transport,
          command: command.trim(),
          args: argList,
          env,
          allowedTools: allowList,
          enabled
        })
        setServers((current) => [...current, created])
        setMessage('MCP 配置已创建')
      }
      setFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存 MCP 配置失败')
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (server: McpServer): Promise<void> => {
    setError('')
    try {
      const next = await window.workbench.mcp.update(server.id, { enabled: !server.enabled })
      setServers((current) => current.map((item) => item.id === next.id ? next : item))
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '切换 MCP 状态失败')
    }
  }

  const remove = async (server: McpServer): Promise<void> => {
    if (!window.confirm(`确认删除 MCP 配置「${server.name}」？`)) return
    setError('')
    setMessage('')
    try {
      await window.workbench.mcp.remove(server.id)
      setServers((current) => current.filter((item) => item.id !== server.id))
      setMessage('MCP 配置已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除 MCP 配置失败')
    }
  }

  const connect = async (server: McpServer): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const status = await window.workbench.mcp.connect(server.id)
      setStatuses((current) => [...current.filter((item) => item.serverId !== server.id), status])
      if (status.status === 'connected') setMessage(`已连接：${server.name}（发现 ${status.tools.length} 个工具）`)
      else setError(status.error || 'MCP 连接失败')
      void loadAudit(1, auditPageSize)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'MCP 连接失败')
    }
  }

  const disconnect = async (server: McpServer): Promise<void> => {
    setError('')
    try {
      const next = await window.workbench.mcp.disconnect(server.id)
      setStatuses(next)
      setMessage(`已断开：${server.name}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'MCP 断开失败')
    }
  }

  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / auditPageSize))
  const auditStart = auditTotal ? (auditPage - 1) * auditPageSize + 1 : 0
  const auditEnd = Math.min(auditPage * auditPageSize, auditTotal)

  return (
    <div className="mcp-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">MCP INTEGRATION</div>
          <h1>MCP 接入</h1>
          <p className="subtle">管理本地 MCP 服务配置、连接状态、工具白名单与调用审计。</p>
        </div>
        <div className="head-actions">
          <button className="btn primary" type="button" onClick={beginCreate}>
            <Plus size={15} />
            新增 MCP
          </button>
          <span className="tag navy">{servers.length} 个配置</span>
        </div>
      </div>

      <Modal
        open={Boolean(formMode)}
        title={formMode === 'edit' ? '编辑 MCP 配置' : '新增 MCP 配置'}
        eyebrow={formMode === 'edit' ? 'EDIT MCP' : 'NEW MCP'}
        subtitle="配置 stdio、SSE 或 HTTP MCP 服务；工具白名单与环境变量在连接时生效。"
        size="lg"
        onClose={() => setFormMode(null)}
      >
          <div className="ai-form-grid">
            <label className="form-field">
              <span>名称</span>
              <input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：filesystem" />
            </label>
            <label className="form-field">
              <span>传输方式</span>
              <select value={transport} onChange={(event) => setTransport(event.target.value as McpTransport)}>
                {TRANSPORTS.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
            <label className="form-field ai-form-wide">
              <span>命令 / 地址</span>
              <input value={command} onChange={(event) => setCommand(event.target.value)} placeholder="例如：npx 或 http://127.0.0.1:3000" />
            </label>
            <label className="form-field ai-form-wide">
              <span>参数（每行一个）</span>
              <textarea value={args} onChange={(event) => setArgs(event.target.value)} rows={5} placeholder={'-y\n@modelcontextprotocol/server-filesystem\nD:\\docs'} />
            </label>
            <label className="form-field ai-form-wide">
              <span>环境变量（每行 KEY=VALUE）</span>
              <textarea value={envText} onChange={(event) => setEnvText(event.target.value)} rows={3} placeholder={'BRAVE_API_KEY=...'} />
            </label>
            <label className="form-field ai-form-wide">
              <span>工具白名单（每行一个，留空 = 全部工具）</span>
              <textarea value={allowedTools} onChange={(event) => setAllowedTools(event.target.value)} rows={3} placeholder={'read_file\nlist_directory'} />
            </label>
            <label className="form-field">
              <span>启用状态</span>
              <select value={enabled ? 'enabled' : 'disabled'} onChange={(event) => setEnabled(event.target.value === 'enabled')}>
                <option value="enabled">启用</option>
                <option value="disabled">停用</option>
              </select>
            </label>
            <div className="ai-form-foot">
              <span>保存后刷新配置，连接时启停 MCP 服务。</span>
              <button className="btn primary" type="button" disabled={busy || !name.trim()} onClick={() => void save()}>
                {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {formMode === 'edit' ? '保存配置' : '创建配置'}
              </button>
            </div>
          </div>
      </Modal>

      <div className="mcp-page-scroll">
      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      {servers.length === 0 ? (
        <section className="no-project panel">
          <div className="no-project-icon"><Plug size={30} /></div>
          <div className="eyebrow">NO MCP</div>
          <h2>还没有 MCP 配置</h2>
          <p>可以先登记 MCP 服务的名称、传输方式、命令与参数；当前不会实际连接。</p>
          <button className="btn primary" type="button" onClick={beginCreate}><Plus size={15} /> 新增 MCP</button>
        </section>
      ) : (
        <div className="ai-card-grid">
          {servers.map((server) => (
            <section className={`panel ai-card ${server.enabled ? 'enabled' : 'disabled'}`} key={server.id}>
              <div className="ai-card-head">
                <span className="ai-card-icon"><Plug size={16} /></span>
                <div className="mcp-card-status">
                  <span className={`tag ${server.enabled ? 'green' : 'gray'}`}>{server.enabled ? '启用' : '停用'}</span>
                  <span className={`tag ${statusOf(server.id)?.status === 'connected' ? 'green' : statusOf(server.id)?.status === 'error' ? 'orange' : 'gray'}`}>
                    {statusOf(server.id)?.status === 'connected' ? '已连接' : statusOf(server.id)?.status === 'connecting' ? '连接中' : statusOf(server.id)?.status === 'error' ? '连接失败' : '未连接'}
                  </span>
                </div>
              </div>
              <h3>{server.name}</h3>
              <p>{server.transport} · {server.command || '未配置命令'}</p>
              <div className="mcp-args">
                {server.args.map((arg, index) => <code key={`${server.id}-${index}`}>{arg}</code>)}
                {server.args.length === 0 ? <span className="muted">暂无参数</span> : null}
              </div>
              {statusOf(server.id)?.error ? <div className="mcp-error-text">{statusOf(server.id)?.error}</div> : null}
              {statusOf(server.id)?.tools.length ? (
                <div className="mcp-tools">
                  {statusOf(server.id)?.tools.map((tool) => (
                    <span className="tag gray" key={`${server.id}-${tool.name}`} title={tool.description}>
                      {tool.name}{tool.readOnly ? ' · 只读' : ' · 写入'}
                    </span>
                  ))}
                </div>
              ) : null}
              <div className="ai-card-actions">
                <button className="btn tiny" type="button" onClick={() => void toggle(server)}>{server.enabled ? '停用' : '启用'}</button>
                {statusOf(server.id)?.status === 'connected' ? (
                  <button className="btn tiny" type="button" onClick={() => void disconnect(server)}>断开</button>
                ) : (
                  <button className="btn tiny" type="button" onClick={() => void connect(server)}><RefreshCw size={12} /> 连接</button>
                )}
                <button className="btn tiny" type="button" onClick={() => beginEdit(server)}><Pencil size={12} /> 编辑</button>
                <button className="btn tiny danger" type="button" onClick={() => void remove(server)}><Trash2 size={12} /> 删除</button>
              </div>
            </section>
          ))}
        </div>
      )}
      {auditTotal > 0 || audit.length > 0 ? (
        <section className="panel mcp-audit-panel" aria-busy={auditLoading}>
          <div className="panel-heading compact mcp-audit-head">
            <div>
              <div className="eyebrow">MCP AUDIT</div>
              <h3>工具调用审计</h3>
            </div>
            <div className="mcp-audit-head-actions">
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
          <div className="mcp-audit-toolbar">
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
          <div className="mcp-audit-table">
            <div className="mcp-audit-table-head" aria-hidden="true">
              <span>时间</span>
              <span>服务</span>
              <span>工具</span>
              <span>结果</span>
            </div>
            <div className="mcp-audit-list">
              {audit.map((item) => (
                <div className="mcp-audit-row" key={item.id}>
                  <time dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString('zh-CN')}>{formatAuditTime(item.createdAt)}</time>
                  <span className="tag navy">{item.serverName}</span>
                  <strong title={item.toolName}>{item.toolName}</strong>
                  <small title={item.result}>{summarizeAuditResult(item.result)}</small>
                </div>
              ))}
            </div>
          </div>
          <div className="mcp-audit-footer">
            <span>第 {auditPage} / {auditTotalPages} 页</span>
            <div className="mcp-audit-pager">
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
