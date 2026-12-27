import { ArrowUpRight, Check, CircleDot, ClipboardList, GitBranch, ListChecks, RefreshCw, ShieldAlert, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BootstrapData, RiskItem } from '../../shared/types'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
  onOpenRequirement: (requirementId: string) => void
  onOpenControl?: () => void
  onOpenPrd?: () => void
}

interface BoardTodo {
  id: string
  title: string
  detail: string
  priority: string
  kind: string
  target: 'requirement' | 'control' | 'prd' | 'none'
  requirementId?: string
}

interface BoardRisk {
  id: string
  severity: RiskItem['severity']
  title: string
  detail: string
  suggestion?: string
  versionLabel?: string
  riskType?: string
  requirementId?: string
}

type BoardDrawerType = 'todos' | 'risks' | 'requirements'

const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 }

function buildTodos(bootstrap: BootstrapData): BoardTodo[] {
  const todos: BoardTodo[] = []
  const { requirements, sandboxItems, prd, versions } = bootstrap
  for (const requirement of requirements) {
    if (requirement.deliveryStatus === '已产出') continue
    if (requirement.refineStatus !== '已完善') {
      todos.push({
        id: `refine-${requirement.id}`,
        title: `完善需求：${requirement.title}`,
        detail: `当前完善状态：${requirement.refineStatus} · 交付状态：${requirement.deliveryStatus}`,
        priority: requirement.priority,
        kind: '需求完善',
        target: 'requirement',
        requirementId: requirement.id
      })
      continue
    }
    if ((requirement.designStatus || '待确认') !== '已确认') {
      todos.push({
        id: `design-${requirement.id}`,
        title: `确认设计：${requirement.title}`,
        detail: `设计状态：${requirement.designStatus || '待确认'}`,
        priority: requirement.priority,
        kind: '设计确认',
        target: 'requirement',
        requirementId: requirement.id
      })
      continue
    }
    todos.push({
      id: `deliver-${requirement.id}`,
      title: `推进交付：${requirement.title}`,
      detail: `交付状态：${requirement.deliveryStatus}`,
      priority: requirement.priority,
      kind: '交付推进',
      target: 'requirement',
      requirementId: requirement.id
    })
  }
  for (const item of sandboxItems.filter((entry) => entry.status === 'pending').slice(0, 3)) {
    todos.push({
      id: `sandbox-${item.id}`,
      title: `确认待执行操作：${item.title}`,
      detail: item.description || 'P0 操作需要人工确认后才会执行。',
      priority: 'P0',
      kind: '待确认',
      target: 'control'
    })
  }
  const currentVersion = versions.find((version) => version.isCurrent)
  if (requirements.length > 0 && !prd) {
    todos.push({
      id: 'prd-missing',
      title: '生成当前版本 PRD',
      detail: `版本 ${currentVersion?.label || '当前版本'} 还没有 PRD。`,
      priority: 'P1',
      kind: 'PRD',
      target: 'prd'
    })
  }
  return todos.sort((left, right) => (PRIORITY_RANK[left.priority] ?? 9) - (PRIORITY_RANK[right.priority] ?? 9))
}

function buildRisks(riskItems: RiskItem[], bootstrap: BootstrapData): BoardRisk[] {
  const risks: BoardRisk[] = riskItems.map((item) => ({
    id: item.id,
    severity: item.severity,
    title: item.title,
    detail: item.detail,
    suggestion: item.suggestion,
    versionLabel: item.versionLabel,
    riskType: item.riskType,
    requirementId: item.requirementId
  }))
  const pendingSandbox = bootstrap.sandboxItems.filter((item) => item.status === 'pending').length
  if (pendingSandbox > 0) {
    risks.push({
      id: 'risk-sandbox',
      severity: '高',
      title: `${pendingSandbox} 个 P0 操作等待确认`,
      detail: '未确认的删除、项目切换或外部写入操作不会执行，但可能阻塞当前任务。',
      suggestion: '到总控的沙箱中确认或丢弃。'
    })
  }
  const requirements = bootstrap.requirements
  const noPoints = requirements.filter((requirement) => (requirement.pointCount || 0) === 0)
  if (noPoints.length > 0) {
    risks.push({
      id: 'risk-points',
      severity: '中',
      title: `${noPoints.length} 条需求还没有拆分需求点`,
      detail: '需求点为空会影响设计、原型、PRD 与验收范围，建议先拆分可交付的需求点。',
      suggestion: '进入需求详情的「需求点」页签补充。'
    })
  }
  const unconfirmed = requirements.filter((requirement) => (requirement.designStatus || '待确认') !== '已确认')
  if (unconfirmed.length > 0) {
    risks.push({
      id: 'risk-design',
      severity: '中',
      title: `${unconfirmed.length} 条需求设计尚未确认`,
      detail: '需求设计未确认时，原型和 PRD 可能基于未稳定的方案生成。',
      suggestion: '在需求设计页签检查影响范围和关键流程后确认。'
    })
  }
  const rank: Record<BoardRisk['severity'], number> = { 高: 0, 中: 1, 低: 2 }
  return risks.sort((left, right) => rank[left.severity] - rank[right.severity])
}

export default function BoardPage({ bootstrap, onRefresh, onOpenRequirement, onOpenControl, onOpenPrd }: Props): React.JSX.Element {
  const { requirements, flowCards } = bootstrap
  const project = bootstrap.project!
  const flow = flowCards[0]
  const currentVersion = bootstrap.versions.find((version) => version.isCurrent)
  const [risks, setRisks] = useState<RiskItem[]>([])
  const [riskLoading, setRiskLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [drawer, setDrawer] = useState<BoardDrawerType | null>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const drawerCloseRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    let cancelled = false
    setRiskLoading(true)
    window.workbench.memory.risks('').then((list) => {
      if (!cancelled) setRisks(list)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : '加载风险提示失败')
    }).finally(() => {
      if (!cancelled) setRiskLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [project.id, bootstrap.requirements, bootstrap.versions])

  useEffect(() => {
    if (!drawer) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusTimer = window.setTimeout(() => drawerCloseRef.current?.focus(), 0)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDrawer(null)
      if (event.key === 'Tab' && drawerRef.current) {
        const focusable = Array.from(drawerRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )).filter((element) => element.offsetParent !== null)
        if (!focusable.length) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        const active = document.activeElement
        if (event.shiftKey && (active === first || !drawerRef.current.contains(active))) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (active === last || !drawerRef.current.contains(active))) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(focusTimer)
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
      previousFocusRef.current?.focus()
    }
  }, [drawer])

  const todos = useMemo(() => buildTodos(bootstrap), [bootstrap])
  const riskHints = useMemo(() => buildRisks(risks, bootstrap), [risks, bootstrap])
  const visibleTodos = todos.slice(0, 8)
  const visibleRisks = riskHints.slice(0, 8)
  const visibleRequirements = requirements.slice(0, 30)
  const priorityCounts = ['P0', 'P1', 'P2', 'P3'].map((priority) => ({
    priority,
    count: todos.filter((todo) => todo.priority === priority).length
  }))
  const severityCounts = (['高', '中', '低'] as const).map((severity) => ({
    severity,
    count: riskHints.filter((risk) => risk.severity === severity).length
  }))
  const deliveryCounts = ['待设计', '设计中', '待评审', '已产出'].map((status) => ({
    status,
    count: requirements.filter((requirement) => requirement.deliveryStatus === status).length
  }))

  const refresh = async (): Promise<void> => {
    if (refreshing) return
    setRefreshing(true)
    setError('')
    try {
      await onRefresh()
      setRisks(await window.workbench.memory.risks(''))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '刷新看板失败')
    } finally {
      setRefreshing(false)
    }
  }

  const openTodo = (todo: BoardTodo): void => {
    if (todo.requirementId) {
      onOpenRequirement(todo.requirementId)
      return
    }
    if (todo.target === 'control') onOpenControl?.()
    if (todo.target === 'prd') onOpenPrd?.()
  }

  return (
    <div className="board-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">BOARD</div>
          <h1>看板</h1>
          <p className="subtle">当前项目：{project.name}。聚合重点待办、风险提示、当前需求与流程路径。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? <RefreshCw size={15} className="spin" /> : <RefreshCw size={15} />}
            刷新看板
          </button>
        </div>
      </div>

      <section className="hero">
        <div className="hero-main">
          <div className="eyebrow">CURRENT PROJECT</div>
          <div className="hero-title-row">
            <h2>{project.name}</h2>
            <span className="hero-stage">{project.stage} · {currentVersion?.label || '未选择版本'}</span>
          </div>
          <p>{project.summary}</p>
          <div className="hero-progress-row">
            <div className="progress"><i style={{ width: `${project.progress}%` }} /></div>
            <span>{project.progress}%</span>
            <span>{todos.length} 项重点待办</span>
            <span>{riskHints.length} 条风险提示</span>
            <span>{requirements.length} 条需求</span>
          </div>
        </div>
        <div className="hero-ai">
          <div className="hero-ai-title"><span className="spark">✦</span>AI 当前关注</div>
          <p>优先处理未完成的 P0 / P1 需求、尚未确认的设计和跨版本风险；点击待办或风险可直接进入对应内容。</p>
          <div className="hero-actions">
            <button className="btn light small" type="button" onClick={() => void refresh()}>刷新风险与待办</button>
          </div>
        </div>
      </section>

      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <div className="board-command-grid">
        <section className="panel command-card command-todos">
          <div className="command-head">
            <span className="command-icon"><ListChecks size={18} /></span>
            <div className="command-title">
              <div className="eyebrow">PRIORITIES</div>
              <h3>重点待办</h3>
              <p>需求阶段、待确认操作与版本 PRD 自动生成</p>
            </div>
            <span className="command-count">{todos.length}<small>项</small></span>
          </div>
          <div className="command-metrics">
            {priorityCounts.map((item) => (
              <span className={`command-metric metric-${item.priority.toLowerCase()}`} key={item.priority}>
                <em>{item.priority}</em><strong>{item.count}</strong>
              </span>
            ))}
          </div>
          <div className="command-body board-todo-list">
            {visibleTodos.map((todo) => (
              <button
                className={`board-todo-item ${todo.target === 'none' ? 'static' : ''}`}
                key={todo.id}
                type="button"
                disabled={todo.target === 'none' || (!todo.requirementId && todo.target === 'control' && !onOpenControl) || (!todo.requirementId && todo.target === 'prd' && !onOpenPrd)}
                onClick={() => openTodo(todo)}
              >
                <span className={`board-todo-priority priority-${todo.priority.toLowerCase()}`}>{todo.priority}</span>
                <span className="board-todo-copy">
                  <strong>{todo.title}</strong>
                  <small>{todo.detail}</small>
                </span>
                <span className="tag gray">{todo.kind}</span>
                <ArrowUpRight size={14} />
              </button>
            ))}
            {visibleTodos.length === 0 ? <div className="command-empty">当前没有需要优先处理的待办</div> : null}
          </div>
          <div className="command-foot">
            <span>{todos.length > visibleTodos.length ? `还有 ${todos.length - visibleTodos.length} 项，按优先级排序` : '点击待办进入对应需求或页面'}</span>
            <button className="command-more" type="button" onClick={() => setDrawer('todos')}>更多 <ArrowUpRight size={12} /></button>
          </div>
        </section>

        <section className="panel command-card command-risks">
          <div className="command-head">
            <span className="command-icon danger"><ShieldAlert size={18} /></span>
            <div className="command-title">
              <div className="eyebrow">RISK SIGNALS</div>
              <h3>风险提示</h3>
              <p>跨版本风险与项目状态预警</p>
            </div>
            <span className="command-count danger">{riskLoading ? '…' : riskHints.length}<small>条</small></span>
          </div>
          <div className="command-metrics">
            {severityCounts.map((item) => (
              <span className={`command-metric metric-${item.severity === '高' ? 'high' : item.severity === '中' ? 'mid' : 'low'}`} key={item.severity}>
                <em>{item.severity}风险</em><strong>{item.count}</strong>
              </span>
            ))}
          </div>
          <div className="command-body board-risk-list">
            {visibleRisks.map((risk) => (
              <button
                className={`board-risk-item severity-${risk.severity === '高' ? 'high' : risk.severity === '中' ? 'mid' : 'low'}`}
                key={risk.id}
                type="button"
                disabled={!risk.requirementId}
                onClick={() => { if (risk.requirementId) onOpenRequirement(risk.requirementId) }}
              >
                <div className="board-risk-head">
                  <span className={`tag ${risk.severity === '高' ? 'danger-tag' : 'gray'}`}>{risk.severity}</span>
                  <strong>{risk.title}</strong>
                  {risk.versionLabel ? <span className="tag gray">{risk.versionLabel}</span> : null}
                </div>
                <p>{risk.detail}</p>
                {risk.suggestion ? <small>建议：{risk.suggestion}</small> : null}
              </button>
            ))}
            {!riskLoading && visibleRisks.length === 0 ? (
              <div className="command-empty"><Check size={15} /> 暂无风险提示</div>
            ) : null}
          </div>
          <div className="command-foot">
            <span>{riskHints.length > visibleRisks.length ? `还有 ${riskHints.length - visibleRisks.length} 条风险提示` : '风险按严重程度排序，点击进入对应需求'}</span>
            <button className="command-more" type="button" onClick={() => setDrawer('risks')}>更多 <ArrowUpRight size={12} /></button>
          </div>
        </section>

        <section className="panel command-card command-requirements">
          <div className="command-head">
            <span className="command-icon"><ClipboardList size={18} /></span>
            <div className="command-title">
              <div className="eyebrow">REQUIREMENTS</div>
              <h3>当前需求</h3>
              <p>需求交付状态与版本分布</p>
            </div>
            <span className="command-count">{requirements.length}<small>条</small></span>
          </div>
          <div className="command-metrics">
            {deliveryCounts.map((item) => (
              <span className="command-metric metric-status" key={item.status}>
                <em>{item.status}</em><strong>{item.count}</strong>
              </span>
            ))}
          </div>
          <div className="command-body requirement-list">
            {visibleRequirements.map((requirement) => (
              <button
                className="requirement-row"
                key={requirement.id}
                type="button"
                title={`打开需求：${requirement.title}`}
                onClick={() => onOpenRequirement(requirement.id)}
              >
                <span className="requirement-id" title={requirement.requirementNo || requirement.id.toUpperCase()}>{requirement.requirementNo || shortRequirementId(requirement.id)}</span>
                <span className="requirement-copy">
                  <strong>{requirement.title}</strong>
                  <small>{requirement.versionLabel} · {requirement.priority} · {requirement.refineStatus}</small>
                </span>
                <span className="tag green">{requirement.deliveryStatus}</span>
                <ArrowUpRight size={15} />
              </button>
            ))}
            {visibleRequirements.length === 0 ? <div className="command-empty">当前项目还没有需求</div> : null}
          </div>
          <div className="command-foot">
            <span>{requirements.length > visibleRequirements.length ? `还有 ${requirements.length - visibleRequirements.length} 条需求` : '点击需求查看设计、原型与产物'}</span>
            <button className="command-more" type="button" onClick={() => setDrawer('requirements')}>更多 <ArrowUpRight size={12} /></button>
          </div>
        </section>

        <section className="panel command-card command-flow">
          <div className="command-head">
            <span className="command-icon"><GitBranch size={18} /></span>
            <div className="command-title">
              <div className="eyebrow">FLOWRAG · MINIMUM PATH</div>
              <h3>流程路径</h3>
              <p>当前项目的显式关键路径</p>
            </div>
            <span className="command-count">{flow ? flow.steps.length : 0}<small>步</small></span>
          </div>
          <div className="command-metrics">
            <span className="command-metric metric-status"><em>路径状态</em><strong>{flow ? '已配置' : '未配置'}</strong></span>
            <span className="command-metric metric-status"><em>流程卡片</em><strong>{flowCards.length}</strong></span>
          </div>
          <div className="command-body">
            {flow ? (
              <div className="flow-preview">
                <div className="flow-title"><CircleDot size={15} /> {flow.title}</div>
                <p>{flow.summary}</p>
                <div className="flow-steps">
                  {flow.steps.map((step, index) => (
                    <div className="flow-step" key={step.id}>
                      <span className="flow-step-index">{index + 1}</span>
                      <div>
                        <strong>{step.label}</strong>
                        <small>{step.note}</small>
                      </div>
                      {index < flow.steps.length - 1 ? <span className="flow-connector">→</span> : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="command-empty command-empty-large">
                <CircleDot size={22} />
                <strong>当前项目还没有流程卡片</strong>
                <span>在流程配置中补充关键步骤后，这里会显示最短路径。</span>
              </div>
            )}
          </div>
          <div className="command-foot">显式流程路径优先于普通知识检索</div>
        </section>
      </div>
      {drawer ? createPortal(
        <div
          className="board-drawer-backdrop"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setDrawer(null) }}
        >
          <aside className="board-drawer" role="dialog" aria-modal="true" aria-label="看板详情" ref={drawerRef}>
            <header className="board-drawer-head">
              <div>
                <div className="eyebrow">
                  {drawer === 'todos' ? 'ALL PRIORITIES' : drawer === 'risks' ? 'ALL RISK SIGNALS' : 'ALL REQUIREMENTS'}
                </div>
                <h2>{drawer === 'todos' ? '全部重点待办' : drawer === 'risks' ? '全部风险提示' : '全部当前需求'}</h2>
                <p>
                  {drawer === 'todos'
                    ? `共 ${todos.length} 项，按优先级排序`
                    : drawer === 'risks'
                      ? `共 ${riskHints.length} 条，按严重程度排序`
                      : `共 ${requirements.length} 条需求`}
                </p>
              </div>
              <button className="modal-close" type="button" title="关闭" aria-label="关闭" ref={drawerCloseRef} onClick={() => setDrawer(null)}>
                <X size={18} />
              </button>
            </header>
            {drawer === 'todos' ? (
              <>
                <div className="command-metrics board-drawer-metrics">
                  {priorityCounts.map((item) => (
                    <span className={`command-metric metric-${item.priority.toLowerCase()}`} key={item.priority}>
                      <em>{item.priority}</em><strong>{item.count}</strong>
                    </span>
                  ))}
                </div>
                <div className="board-drawer-body board-todo-list">
                  {todos.map((todo) => (
                    <button
                      className={`board-todo-item ${todo.target === 'none' ? 'static' : ''}`}
                      key={todo.id}
                      type="button"
                      disabled={todo.target === 'none' || (!todo.requirementId && todo.target === 'control' && !onOpenControl) || (!todo.requirementId && todo.target === 'prd' && !onOpenPrd)}
                      onClick={() => { setDrawer(null); openTodo(todo) }}
                    >
                      <span className={`board-todo-priority priority-${todo.priority.toLowerCase()}`}>{todo.priority}</span>
                      <span className="board-todo-copy">
                        <strong>{todo.title}</strong>
                        <small>{todo.detail}</small>
                      </span>
                      <span className="tag gray">{todo.kind}</span>
                      <ArrowUpRight size={14} />
                    </button>
                  ))}
                  {todos.length === 0 ? <div className="command-empty">当前没有需要优先处理的待办</div> : null}
                </div>
              </>
            ) : null}
            {drawer === 'risks' ? (
              <>
                <div className="command-metrics board-drawer-metrics">
                  {severityCounts.map((item) => (
                    <span className={`command-metric metric-${item.severity === '高' ? 'high' : item.severity === '中' ? 'mid' : 'low'}`} key={item.severity}>
                      <em>{item.severity}风险</em><strong>{item.count}</strong>
                    </span>
                  ))}
                </div>
                <div className="board-drawer-body board-risk-list">
                  {riskHints.map((risk) => (
                    <button
                      className={`board-risk-item severity-${risk.severity === '高' ? 'high' : risk.severity === '中' ? 'mid' : 'low'}`}
                      key={risk.id}
                      type="button"
                      disabled={!risk.requirementId}
                      onClick={() => { setDrawer(null); if (risk.requirementId) onOpenRequirement(risk.requirementId) }}
                    >
                      <div className="board-risk-head">
                        <span className={`tag ${risk.severity === '高' ? 'danger-tag' : 'gray'}`}>{risk.severity}</span>
                        <strong>{risk.title}</strong>
                        {risk.versionLabel ? <span className="tag gray">{risk.versionLabel}</span> : null}
                      </div>
                      <p>{risk.detail}</p>
                      {risk.suggestion ? <small>建议：{risk.suggestion}</small> : null}
                    </button>
                  ))}
                  {riskHints.length === 0 ? <div className="command-empty"><Check size={15} /> 暂无风险提示</div> : null}
                </div>
              </>
            ) : null}
            {drawer === 'requirements' ? (
              <div className="board-drawer-body requirement-list">
                {requirements.map((requirement) => (
                  <button
                    className="requirement-row"
                    key={requirement.id}
                    type="button"
                    title={`打开需求：${requirement.title}`}
                    onClick={() => { setDrawer(null); onOpenRequirement(requirement.id) }}
                  >
                    <span className="requirement-id" title={requirement.requirementNo || requirement.id.toUpperCase()}>{requirement.requirementNo || shortRequirementId(requirement.id)}</span>
                    <span className="requirement-copy">
                      <strong>{requirement.title}</strong>
                      <small>{requirement.versionLabel} · {requirement.priority} · {requirement.refineStatus}</small>
                    </span>
                    <span className="tag green">{requirement.deliveryStatus}</span>
                    <ArrowUpRight size={15} />
                  </button>
                ))}
                {requirements.length === 0 ? <div className="command-empty">当前项目还没有需求</div> : null}
              </div>
            ) : null}
          </aside>
        </div>,
        document.body
      ) : null}
    </div>
  )
}

function shortRequirementId(id: string): string {
  const suffix = id.split('-').filter(Boolean).pop() || id
  const compact = suffix.length > 8 ? suffix.slice(-8) : suffix
  return id.toLowerCase().startsWith('req-') ? `REQ-${compact.toUpperCase()}` : compact.toUpperCase()
}
