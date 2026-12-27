import { Bot, Brain, Check, FileText, ListChecks, RefreshCw, Save, ShieldCheck, Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BootstrapData, MemoryEvolutionRun, MemoryItem, MemorySettings, RiskItem } from '../../shared/types'
import MarkdownContent from './MarkdownContent'
import MemoryBackendSettings from './MemoryBackendSettings'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

type MemoryTab = 'settings' | 'project' | 'version' | 'session'

const TABS: Array<{ id: MemoryTab; label: string }> = [
  { id: 'settings', label: '设定记忆' },
  { id: 'project', label: '项目记忆' },
  { id: 'version', label: '版本记忆' },
  { id: 'session', label: '会话记忆' }
]

const KIND_LABELS: Record<string, string> = {
  project_overview: '项目概要',
  project_existing_logic: '已有功能与原逻辑',
  project_learnings: '项目学习记忆',
  project_flows: '功能流程',
  project_architecture: '主线结构',
  project_core_links: '核心链路',
  project_data_links: '数据交互',
  requirement: '需求记忆',
  version_summary: '版本摘要',
  session_context: '会话上下文'
}

const PROJECT_KIND_ORDER = ['project_overview', 'project_existing_logic', 'project_learnings', 'project_flows', 'project_architecture', 'project_core_links', 'project_data_links']
const VERSION_KIND_ORDER = ['version_summary', 'requirement']

function rankMemoryItem(item: MemoryItem, order: string[]): number {
  const index = order.indexOf(item.kind)
  return index >= 0 ? index : order.length
}

function MemoryContentView({ content }: { content: string }): React.JSX.Element {
  const normalized = content.replace(/^最近回复结论：(.+)$/m, (match, rest: string) => {
    const body = rest.trim()
    if (!body || /^(暂无)$/.test(body)) return '最近回复结论：暂无'
    return `最近回复结论：\n\n${body}`
  })
  return (
    <div className="memory-viewer-content">
      <MarkdownContent content={normalized} />
    </div>
  )
}

function MemoryViewer({ items, emptyText }: { items: MemoryItem[]; emptyText: string }): React.JSX.Element {
  const [activeId, setActiveId] = useState('')

  useEffect(() => {
    if (!items.some((item) => item.id === activeId)) setActiveId(items[0]?.id || '')
  }, [items, activeId])

  if (!items.length) return <div className="empty-state">{emptyText}</div>
  const active = items.find((item) => item.id === activeId) || items[0]

  return (
    <div className="memory-viewer">
      <div className="memory-viewer-list">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`memory-viewer-item ${item.id === active.id ? 'active' : ''}`}
            onClick={() => setActiveId(item.id)}
          >
            <span className="memory-viewer-icon"><FileText size={14} /></span>
            <span className="memory-viewer-copy">
              <strong>{item.title}</strong>
              <small>{KIND_LABELS[item.kind] || item.kind}</small>
            </span>
          </button>
        ))}
      </div>
      <div className="memory-viewer-body">
        <div className="memory-viewer-head">
          {active.title !== (KIND_LABELS[active.kind] || active.kind)
            ? <span className="tag gray">{KIND_LABELS[active.kind] || active.kind}</span>
            : <span />}
          <small>自动维护 · 更新于 {active.updatedAt ? active.updatedAt.slice(0, 10) : '刚刚'}</small>
        </div>
        <h3>{active.title}</h3>
        <MemoryContentView content={active.content} />
      </div>
    </div>
  )
}

export default function MemoryPage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const versions = bootstrap.versions
  const project = bootstrap.project!
  const initialVersion = versions.find((version) => version.id === project.currentVersionId) || versions.find((version) => version.isCurrent) || versions[0]
  const [tab, setTab] = useState<MemoryTab>('project')
  const [selectedVersionId, setSelectedVersionId] = useState(initialVersion?.id || '')
  const [settings, setSettings] = useState<MemorySettings>({ persona: '', boundaries: '', rules: '' })
  const [projectItems, setProjectItems] = useState<MemoryItem[]>([])
  const [versionItems, setVersionItems] = useState<MemoryItem[]>([])
  const [sessionItems, setSessionItems] = useState<MemoryItem[]>([])
  const [risks, setRisks] = useState<RiskItem[]>([])
  const [evolutionRuns, setEvolutionRuns] = useState<MemoryEvolutionRun[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const applyOverview = (data: {
    settings: MemorySettings
    projectItems: MemoryItem[]
    versionItems: MemoryItem[]
    sessionItems: MemoryItem[]
    risks: RiskItem[]
    evolutionRuns: MemoryEvolutionRun[]
  }): void => {
    setSettings(data.settings)
    setProjectItems(data.projectItems)
    setVersionItems(data.versionItems)
    setSessionItems(data.sessionItems)
    setRisks(data.risks)
    setEvolutionRuns(data.evolutionRuns || [])
  }

  const load = async (versionId = selectedVersionId): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      applyOverview(await window.workbench.memory.overview(versionId || undefined))
      // Memory self-evolution may have refreshed built-in skills; keep the app bootstrap in sync.
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '加载记忆失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(selectedVersionId)
  }, [selectedVersionId])

  const saveSettings = async (): Promise<void> => {
    if (busy) return
    setBusy('settings')
    setMessage('')
    setError('')
    try {
      const next = await window.workbench.memory.saveSettings(settings)
      setSettings(next)
      setMessage('设定记忆已保存，将应用于后续总控会话')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存设定记忆失败')
    } finally {
      setBusy('')
    }
  }

  const rebuild = async (): Promise<void> => {
    if (busy) return
    setBusy('rebuild')
    setMessage('')
    setError('')
    try {
      applyOverview(await window.workbench.memory.rebuild(selectedVersionId || undefined))
      await onRefresh()
      setMessage('项目记忆与版本记忆已自动刷新')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '重建记忆失败')
    } finally {
      setBusy('')
    }
  }

  const evolveNow = async (): Promise<void> => {
    if (busy) return
    setBusy('evolve')
    setMessage('')
    setError('')
    try {
      const run = await window.workbench.memory.evolve('manual')
      await load(selectedVersionId)
      await onRefresh()
      setMessage(run.status === 'applied'
        ? `已完成第 ${run.iteration} 次自我迭代，项目学习记忆与自动技能已更新`
        : run.summary)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '自我迭代失败')
    } finally {
      setBusy('')
    }
  }

  const generateRisks = async (): Promise<void> => {
    if (!selectedVersionId || busy) return
    setBusy('risks')
    setMessage('')
    setError('')
    try {
      setRisks(await window.workbench.memory.generateRisks(selectedVersionId))
      await load(selectedVersionId)
      setMessage('版本风险检查完成')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '生成风险检查失败')
    } finally {
      setBusy('')
    }
  }

  const orderedProjectItems = [...projectItems].sort((left, right) => rankMemoryItem(left, PROJECT_KIND_ORDER) - rankMemoryItem(right, PROJECT_KIND_ORDER))
  const orderedVersionItems = [...versionItems].sort((left, right) => rankMemoryItem(left, VERSION_KIND_ORDER) - rankMemoryItem(right, VERSION_KIND_ORDER))
  const orderedSessionItems = [...sessionItems].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const displayedEvolutionRuns = evolutionRuns.filter((run) => run.skillUpdates.length > 0)
  const latestEvolution = displayedEvolutionRuns[0]

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">AI MEMORY</div>
          <h1>AI 记忆</h1>
          <p className="subtle">设定记忆由你维护；项目记忆、版本记忆、会话记忆由工作台根据文档、代码库、需求与产出自动生成、自动切换，无需逐条审核。</p>
        </div>
        <div className="head-actions">
          <span className="tag navy"><Brain size={13} /> 4 类记忆</span>
          <button className="btn primary" type="button" disabled={Boolean(busy)} onClick={() => void evolveNow()}>
            {busy === 'evolve' ? <RefreshCw size={14} className="spin" /> : <Sparkles size={14} />}
            立即自我迭代
          </button>
          <button className="btn" type="button" disabled={Boolean(busy)} onClick={() => void rebuild()}>
            {busy === 'rebuild' ? <RefreshCw size={14} className="spin" /> : <RefreshCw size={14} />}
            刷新记忆
          </button>
        </div>
      </div>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <div className="memory-tabs">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={tab === item.id ? 'active' : ''}
            onClick={() => {
              setTab(item.id)
              setMessage('')
              setError('')
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      {loading ? <div className="panel empty-state"><RefreshCw size={16} className="spin" /> 正在加载记忆</div> : null}

      {!loading && tab === 'settings' ? (
        <section className="panel memory-panel memory-settings-panel">
          <div className="memory-settings-head">
            <div>
              <div className="eyebrow">SETTINGS MEMORY</div>
              <h3>设定记忆</h3>
              <p>由你显式维护，优先级最高，会应用到后续所有总控会话；项目、版本、会话记忆会自动维护。</p>
            </div>
            <span className="memory-settings-badge"><ShieldCheck size={13} /> 工作台不会自动修改</span>
          </div>
          <div className="memory-settings-grid">
            <label className="memory-setting-card">
              <span className="memory-setting-icon"><Bot size={16} /></span>
              <span className="memory-setting-body">
                <span className="memory-setting-title">
                  <strong>AI 人格与角色</strong>
                  <small>控制助手在总控会话中的身份、语气和协作方式</small>
                </span>
                <textarea
                  value={settings.persona}
                  onChange={(event) => setSettings({ ...settings, persona: event.target.value })}
                  rows={3}
                  placeholder="例如：你是资深产品与项目分析助手……"
                />
              </span>
            </label>
            <label className="memory-setting-card">
              <span className="memory-setting-icon"><ShieldCheck size={16} /></span>
              <span className="memory-setting-body">
                <span className="memory-setting-title">
                  <strong>能力边界</strong>
                  <small>说明助手可以做什么、不能做什么、哪些内容必须标注待确认</small>
                </span>
                <textarea
                  value={settings.boundaries}
                  onChange={(event) => setSettings({ ...settings, boundaries: event.target.value })}
                  rows={3}
                  placeholder="例如：只基于项目文档、代码库和记忆输出……"
                />
              </span>
            </label>
            <label className="memory-setting-card wide">
              <span className="memory-setting-icon"><ListChecks size={16} /></span>
              <span className="memory-setting-body">
                <span className="memory-setting-title">
                  <strong>工作规则与偏好</strong>
                  <small>定义默认工作流程、产出标准和偏好，例如先读记忆再产出、跨版本设计时主动检查风险</small>
                </span>
                <textarea
                  value={settings.rules}
                  onChange={(event) => setSettings({ ...settings, rules: event.target.value })}
                  rows={3}
                  placeholder="例如：优先使用项目记忆与版本记忆……"
                />
              </span>
            </label>
          </div>
          <div className="memory-settings-foot">
            <span>修改后仅影响后续会话；已确认的业务产出不会因此改变。</span>
            <button className="btn primary" type="button" disabled={busy === 'settings'} onClick={() => void saveSettings()}>
              {busy === 'settings' ? <RefreshCw size={14} className="spin" /> : <Save size={14} />}
              保存设定记忆
            </button>
          </div>
        </section>
      ) : null}

      {!loading && tab === 'settings' ? <MemoryBackendSettings /> : null}

      {!loading && tab === 'project' ? (
        <>
          <section className="panel memory-panel memory-evolution-panel">
            <div className="panel-heading compact">
              <div>
                <div className="eyebrow">SELF-EVOLUTION</div>
                <h3>项目记忆自我迭代</h3>
                <p>根据已索引代码库、需求与已确认设计自动提炼项目学习记忆，并仅优化内置技能的项目补充层；自定义技能不会被修改。证据未变化时不会重复写入版本。</p>
              </div>
              <span className={`tag ${latestEvolution ? 'green' : 'gray'}`}>{latestEvolution ? `第 ${latestEvolution.iteration} 版` : '尚未迭代'}</span>
            </div>
            {latestEvolution ? (
              <>
                <div className="memory-evolution-stats">
                  <span className="tag gray">代码库 {latestEvolution.stats.repositories}（已索引 {latestEvolution.stats.indexedRepositories}）</span>
                  <span className="tag gray">前端 {latestEvolution.stats.frontendRepositories}</span>
                  <span className="tag gray">需求 {latestEvolution.stats.requirements}（已确认 {latestEvolution.stats.confirmedRequirements}）</span>
                  <span className="tag gray">页面/组件 {latestEvolution.stats.components}</span>
                  <span className="tag gray">接口 {latestEvolution.stats.apis}</span>
                  <span className="tag gray">数据模型 {latestEvolution.stats.tables}</span>
                </div>
                <p className="memory-evolution-summary">{latestEvolution.summary}</p>
                {latestEvolution.changes.length ? (
                  <ul className="memory-evolution-changes">
                    {latestEvolution.changes.slice(0, 5).map((change, index) => <li key={`evolution-change-${index}`}>{change}</li>)}
                  </ul>
                ) : null}
                <div className="memory-evolution-foot">
                  <span><Sparkles size={12} /> 已优化内置技能 {latestEvolution.skillUpdates.length} 个 · 自定义技能保持不变</span>
                  <small>{latestEvolution.createdAt ? new Date(latestEvolution.createdAt).toLocaleString('zh-CN') : ''} · 触发：{latestEvolution.trigger === 'manual' ? '手动' : latestEvolution.trigger === 'auto' ? '自动' : latestEvolution.trigger}</small>
                </div>
                {latestEvolution.skillUpdates.length ? (
                  <div className="memory-evolution-skills">
                    {latestEvolution.skillUpdates.map((update) => (
                      <span className="tag purple" key={update.skillId}>{update.skillName} · v{update.versionNo}</span>
                    ))}
                  </div>
                ) : null}
                {displayedEvolutionRuns.length > 1 ? (
                  <div className="memory-evolution-history">
                    <span>最近迭代</span>
                    {displayedEvolutionRuns.slice(1, 4).map((run) => (
                      <small key={run.id}>第 {run.iteration} 版 · {new Date(run.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })} · {run.summary.replace(/^第 \d+ 次自我迭代：/, '')}</small>
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <div className="empty-state">尚无自迭代记录。加载代码库记忆或录入需求后会自动迭代，也可以点击右上角「立即自我迭代」。</div>
            )}
          </section>
          <section className="panel memory-panel">
            <div className="panel-heading compact">
              <div>
                <div className="eyebrow">PROJECT MEMORY</div>
                <h3>项目记忆（自动维护）</h3>
                <p>包含项目概要、已有功能与原逻辑、项目学习记忆、功能流程、主线结构、核心链路与数据交互链路。</p>
              </div>
              <span className="tag gray">{projectItems.length} 项</span>
            </div>
            <MemoryViewer items={orderedProjectItems} emptyText="暂无项目记忆" />
          </section>
        </>
      ) : null}

      {!loading && tab === 'version' ? (
        <>
          <div className="memory-toolbar">
            <label className="form-field memory-version-select">
              <span>查看版本</span>
              <select value={selectedVersionId} onChange={(event) => setSelectedVersionId(event.target.value)}>
                {versions.map((version) => (
                  <option key={version.id} value={version.id}>{version.label} · {version.releaseStatus}{version.isCurrent ? ' · 当前' : ''}</option>
                ))}
              </select>
            </label>
            <button className="btn" type="button" disabled={!selectedVersionId || busy === 'risks'} onClick={() => void generateRisks()}>
              {busy === 'risks' ? <RefreshCw size={14} className="spin" /> : <RefreshCw size={14} />}
              重新检测跨版本风险
            </button>
          </div>
          <section className="panel memory-panel">
            <div className="panel-heading compact">
              <div>
                <div className="eyebrow">VERSION RISKS</div>
                <h3>跨版本风险预警</h3>
                <p>自动对比当前版本与其他未上线版本的需求、设计、BRP 与原型。</p>
              </div>
              <span className="tag gray">{risks.length} 条</span>
            </div>
            <div className="risk-list">
              {risks.map((risk) => (
                <div className={`risk-card severity-${risk.severity === '高' ? 'high' : risk.severity === '中' ? 'mid' : 'low'}`} key={risk.id}>
                  <div className="risk-card-head">
                    <strong>[{risk.severity}] {risk.title}</strong>
                    <span className="tag gray">{risk.riskType}</span>
                  </div>
                  <p>{risk.detail}</p>
                  <small>建议：{risk.suggestion}</small>
                </div>
              ))}
              {risks.length === 0 ? <div className="empty-state">当前版本暂未发现跨版本风险</div> : null}
            </div>
          </section>
          <section className="panel memory-panel">
            <div className="panel-heading compact">
              <div>
                <div className="eyebrow">VERSION MEMORY</div>
                <h3>版本记忆（自动维护）</h3>
                <p>当前版本未上线需求的设计内容索引，用于后续版本交互验证与风险检测。</p>
              </div>
              <span className="tag gray">{versionItems.length} 项</span>
            </div>
            <MemoryViewer items={orderedVersionItems} emptyText="当前版本暂无记忆内容" />
          </section>
        </>
      ) : null}

      {!loading && tab === 'session' ? (
        <section className="panel memory-panel">
          <div className="panel-heading compact">
            <div>
              <div className="eyebrow">SESSION MEMORY</div>
              <h3>会话记忆（自动维护）</h3>
              <p>每个会话独立记录当前任务与最近结论；切换会话或版本时由工作台自动切换。</p>
            </div>
            <span className="tag gray">{sessionItems.length} 项</span>
          </div>
          <MemoryViewer items={orderedSessionItems} emptyText="还没有会话记忆，在总控中开始对话后会自动生成" />
        </section>
      ) : null}
    </>
  )
}
