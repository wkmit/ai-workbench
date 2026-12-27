import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ClipboardList,
  FileText,
  GitBranch,
  Layers,
  MonitorSmartphone,
  Sparkles
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { BootstrapData } from '../../shared/types'
import type { AppView } from './App'
import { usePersonalization } from './personalization'

interface Props {
  bootstrap: BootstrapData
  onNavigate: (view: AppView) => void
  onOpenRequirement: (requirementId: string) => void
  onUsePrompt: (text: string) => void
}

type MoveTarget = { requirementId: string } | { view: AppView }

interface NextMove {
  id: string
  kind: string
  title?: string
  titleKey?: string
  detailKey: string
  detailVars?: Record<string, string>
  priority: string
  target: MoveTarget
}

const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 }

const STARTER_PROMPTS = [
  {
    label: '交付体检',
    text: '请检查当前项目与版本的交付链路，告诉我还缺哪些产物，以及下一步先做什么。'
  },
  {
    label: '风险扫描',
    text: '请基于项目里的已有证据，列出当前版本最大的三个交付风险，并给每一条标注依据和建议动作。'
  },
  {
    label: '需求澄清',
    text: '请把当前待确认的需求整理成一份澄清问题清单，按优先级排序，并指出每条需求缺失的信息。'
  }
]

function buildNextMoves(bootstrap: BootstrapData): NextMove[] {
  const moves: NextMove[] = []
  for (const requirement of bootstrap.requirements) {
    if (requirement.deliveryStatus === '已产出') continue
    if (requirement.refineStatus !== '已完善') {
      moves.push({
        id: `refine-${requirement.id}`,
        kind: '需求完善',
        title: requirement.title,
        detailKey: '完善状态：{status}',
        detailVars: { status: requirement.refineStatus },
        priority: requirement.priority,
        target: { requirementId: requirement.id }
      })
      continue
    }
    if ((requirement.designStatus || '待确认') !== '已确认') {
      moves.push({
        id: `design-${requirement.id}`,
        kind: '设计确认',
        title: requirement.title,
        detailKey: '设计状态：{status}',
        detailVars: { status: requirement.designStatus || '待确认' },
        priority: requirement.priority,
        target: { requirementId: requirement.id }
      })
      continue
    }
    moves.push({
      id: `deliver-${requirement.id}`,
      kind: '交付推进',
      title: requirement.title,
      detailKey: '交付状态：{status}',
      detailVars: { status: requirement.deliveryStatus },
      priority: requirement.priority,
      target: { requirementId: requirement.id }
    })
  }
  for (const item of bootstrap.sandboxItems.filter((entry) => entry.status === 'pending').slice(0, 3)) {
    moves.push({
      id: `sandbox-${item.id}`,
      kind: '待确认操作',
      title: item.title,
      detailKey: '需要你确认后才会执行。',
      priority: 'P0',
      target: { view: 'control' }
    })
  }
  const currentVersion = bootstrap.versions.find((version) => version.isCurrent)
  if (bootstrap.requirements.length > 0 && !bootstrap.prd) {
    moves.push({
      id: 'prd-missing',
      kind: '版本产物',
      titleKey: '生成当前版本 PRD',
      detailKey: '版本 {label} 还没有 PRD。',
      detailVars: { label: currentVersion?.label || '当前版本' },
      priority: 'P1',
      target: { view: 'prd' }
    })
  }
  return moves.sort((left, right) => (PRIORITY_RANK[left.priority] ?? 9) - (PRIORITY_RANK[right.priority] ?? 9))
}

export default function OverviewPage({
  bootstrap,
  onNavigate,
  onOpenRequirement,
  onUsePrompt
}: Props): React.JSX.Element {
  const { t } = usePersonalization()
  const { project, workspace } = bootstrap
  const activeProject = project!
  const currentVersion = bootstrap.versions.find((version) => version.isCurrent) || bootstrap.versions[0]
  const [prototypeCount, setPrototypeCount] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    setPrototypeCount(null)
    window.workbench.prototypes.list(activeProject.id).then((list) => {
      if (!cancelled) setPrototypeCount(list.length)
    }).catch(() => {
      if (!cancelled) setPrototypeCount(-1)
    })
    return () => {
      cancelled = true
    }
  }, [activeProject.id, bootstrap.requirements.length])

  const moves = useMemo(() => buildNextMoves(bootstrap), [bootstrap])
  const fallbackMove: NextMove = bootstrap.requirements.length === 0
    ? {
        id: 'start-first-requirement',
        kind: '从零开始',
        titleKey: '录入第一条需求',
        detailKey: '用一条真实需求，启动这个项目的交付链路。',
        priority: '',
        target: { view: 'requirements' }
      }
    : {
        id: 'review-delivery',
        kind: '收尾复盘',
        titleKey: '梳理交付物并确认基线',
        detailKey: '推进队列已清空，可以检查产物、确认基线或开启下一版本。',
        priority: '',
        target: { view: 'delivery' }
      }
  const topMove = moves[0] || fallbackMove
  const moveCount = moves.length
  const moveTitle = (move: NextMove): string => move.titleKey ? t(move.titleKey) : move.title || ''
  const moveDetail = (move: NextMove): string => {
    const vars = move.detailVars ? { ...move.detailVars } : undefined
    if (vars?.status) vars.status = t(vars.status)
    return t(move.detailKey, vars)
  }

  const requirements = bootstrap.requirements
  const totalRequirements = requirements.length
  const confirmedDesign = requirements.filter((item) => item.designStatus === '已确认').length
  const delivered = requirements.filter((item) => item.deliveryStatus === '已产出').length
  const points = requirements.reduce((sum, item) => sum + (item.pointCount || 0), 0)
  const pendingSandbox = bootstrap.sandboxItems.filter((item) => item.status === 'pending').length
  const documents = bootstrap.documents.filter((item) => item.enabled !== false)
  const prdReady = Boolean(bootstrap.prd)
  const assetCount = documents.length + Math.max(0, prototypeCount || 0)

  const stageBase = [
    {
      key: 'intake',
      step: '01',
      title: t('需求澄清'),
      description: t('把想法整理成可验证的需求点。'),
      value: String(totalRequirements),
      unit: t('条需求'),
      extra: t('{count} 个需求点', { count: points }),
      view: 'requirements' as AppView,
      icon: ClipboardList,
      ready: totalRequirements > 0,
      partial: totalRequirements > 0
    },
    {
      key: 'design',
      step: '02',
      title: t('设计确认'),
      description: t('确认流程、规则、权限与影响范围。'),
      value: totalRequirements === 0 ? '—' : `${confirmedDesign}/${totalRequirements}`,
      unit: t('已确认'),
      extra: totalRequirements === 0 ? t('等待需求进入') : confirmedDesign === totalRequirements ? t('设计范围已就绪') : t('还有设计待确认'),
      view: 'requirements' as AppView,
      icon: GitBranch,
      ready: totalRequirements > 0 && confirmedDesign === totalRequirements,
      partial: confirmedDesign > 0
    },
    {
      key: 'prototype',
      step: '03',
      title: t('交互原型'),
      description: t('把关键页面和流程变成可交互原型。'),
      value: prototypeCount === null || prototypeCount < 0 ? '—' : String(prototypeCount),
      unit: t('个原型'),
      extra: prototypeCount === null ? t('正在读取原型') : prototypeCount < 0 ? t('暂时无法读取原型') : prototypeCount > 0 ? t('已有可试用的初稿') : t('还没有生成原型'),
      view: 'prototypes' as AppView,
      icon: MonitorSmartphone,
      ready: (prototypeCount || 0) > 0,
      partial: (prototypeCount || 0) > 0
    },
    {
      key: 'artifacts',
      step: '04',
      title: t('版本产物'),
      description: t('用 BRP、PRD 与项目文档对齐交付。'),
      value: String(documents.length),
      unit: t('份文档'),
      extra: prdReady ? t('当前版本 PRD 已生成') : t('当前版本 PRD 待生成'),
      view: 'delivery' as AppView,
      icon: FileText,
      ready: documents.length > 0 && prdReady,
      partial: documents.length > 0 || prdReady
    },
    {
      key: 'delivery',
      step: '05',
      title: t('交付确认'),
      description: t('检查产物、确认基线并推进上线。'),
      value: totalRequirements === 0 ? '—' : `${delivered}/${totalRequirements}`,
      unit: t('已产出'),
      extra: t('当前版本 {status}', { status: t(currentVersion?.releaseStatus || '未上线') }),
      view: 'delivery' as AppView,
      icon: Layers,
      ready: totalRequirements > 0 && delivered === totalRequirements && prdReady,
      partial: delivered > 0 || prdReady
    }
  ]

  const stages = stageBase.map((stage) => ({
    ...stage,
    state: stage.ready ? 'ready' : stage.partial ? 'progress' : 'todo'
  }))
  let focusStage = stages.findIndex((stage) => stage.state !== 'ready')
  if (focusStage < 0) focusStage = stages.length - 1

  const handleMove = (move: NextMove): void => {
    if ('requirementId' in move.target) {
      onOpenRequirement(move.target.requirementId)
      return
    }
    onNavigate(move.target.view)
  }

  const heroLine = totalRequirements === 0
    ? t('这个项目还没有需求。从第一条真实需求开始，或者让总控帮你拆解。')
    : t('当前版本 {version}：已确认设计 {confirmed}/{total}，已产出 {delivered}/{total}。把需求、设计、原型与文档收进一条清晰的交付链路。', {
        version: currentVersion?.label || '',
        confirmed: confirmedDesign,
        total: totalRequirements,
        delivered
      })

  const ledger = [
    {
      key: 'requirements',
      label: t('需求'),
      value: totalRequirements,
      helper: t('{count} 个需求点', { count: points }),
      view: 'requirements' as AppView,
      icon: ClipboardList,
      quiet: false
    },
    {
      key: 'design',
      label: t('设计确认'),
      value: confirmedDesign,
      helper: totalRequirements === 0 ? t('等待第一条需求') : t('覆盖 {confirmed}/{total} 条', { confirmed: confirmedDesign, total: totalRequirements }),
      view: 'requirements' as AppView,
      icon: GitBranch,
      quiet: false
    },
    {
      key: 'assets',
      label: t('资产沉淀'),
      value: assetCount,
      helper: t('文档 {docs} 份 · 原型 {protos}', {
        docs: documents.length,
        protos: prototypeCount === null ? t('读取中') : prototypeCount < 0 ? '—' : prototypeCount
      }),
      view: 'docs' as AppView,
      icon: FileText,
      quiet: false
    },
    {
      key: 'pending',
      label: t('待你确认'),
      value: pendingSandbox,
      helper: pendingSandbox > 0 ? t('P0 操作等待确认') : t('当前没有待确认操作'),
      view: 'control' as AppView,
      icon: Check,
      quiet: pendingSandbox === 0
    }
  ]

  return (
    <div className="overview-page">
      <section className="overview-hero" aria-labelledby="overview-hero-title">
        <div className="overview-hero-copy">
          <p className="overview-hero-kicker">
            <span className="overview-live-dot" aria-hidden="true" />
            {currentVersion?.label || t('当前版本')} · {activeProject.name}
          </p>
          <h1 id="overview-hero-title">
            {t('把需求，')}<span>{t('推成交付。')}</span>
          </h1>
          <p className="overview-hero-lede">{heroLine}</p>
          <div className="overview-hero-actions">
            <button className="overview-btn is-primary" type="button" onClick={() => onNavigate('control')}>
              <Sparkles size={16} />
              {t('进入总控')}
              <ArrowUpRight size={15} />
            </button>
            <button className="overview-btn is-ghost" type="button" onClick={() => onNavigate('delivery')}>
              <Layers size={15} />
              {t('打开交付中心')}
            </button>
          </div>
        </div>

        <button className={`overview-next-card ${topMove.priority ? `priority-${topMove.priority.toLowerCase()}` : ''}`} type="button" onClick={() => handleMove(topMove)}>
          <span className="overview-next-top">
            <span className="overview-next-label">
              <span className="overview-next-ping" aria-hidden="true" />
              {t('现在最值得做')}
            </span>
            <span className="overview-next-count">{moveCount > 0 ? t('{count} 项待推进', { count: moveCount }) : totalRequirements === 0 ? t('从第一条需求开始') : t('队列已清空')}</span>
          </span>
          <span className="overview-next-kind">
            {t(topMove.kind)}
            {topMove.priority ? <i>{topMove.priority}</i> : null}
          </span>
          <strong>{moveTitle(topMove)}</strong>
          <span className="overview-next-detail">{moveDetail(topMove)}</span>
          <span className="overview-next-go">
            {t('去处理')}
            <ArrowUpRight size={16} />
          </span>
        </button>
      </section>

      <section className="overview-ledger" aria-label={t('项目信号')}>
        {ledger.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.key}
              type="button"
              className={`overview-ledger-cell ${item.quiet ? 'is-quiet' : ''}`}
              onClick={() => onNavigate(item.view)}
            >
              <span className="overview-ledger-icon"><Icon size={17} /></span>
              <span className="overview-ledger-copy">
                <span className="overview-ledger-label">{item.label}</span>
                <strong>{item.value}</strong>
                <small>{item.helper}</small>
              </span>
              <ArrowUpRight className="overview-ledger-arrow" size={15} />
            </button>
          )
        })}
      </section>

      <div className="overview-work">
        <section className="overview-flow" aria-labelledby="overview-flow-title">
          <header className="overview-section-head">
            <div>
              <span className="overview-section-kicker">{t('交付链路')}</span>
              <h2 id="overview-flow-title">{t('从需求，到交付')}</h2>
              <p>{t('五个环节对准同一版本。点开任意一环，直接进入对应工作区。')}</p>
            </div>
            <button className="overview-text-link" type="button" onClick={() => onNavigate('delivery')}>
              {t('交付中心')}
              <ArrowRight size={14} />
            </button>
          </header>

          <div className="overview-flow-grid">
            {stages.map((stage, index) => {
              const Icon = stage.icon
              return (
                <button
                  key={stage.key}
                  type="button"
                  className={`overview-flow-step is-${stage.state} ${index === focusStage ? 'is-current' : ''}`}
                  onClick={() => onNavigate(stage.view)}
                  aria-current={index === focusStage ? 'step' : undefined}
                >
                  <span className="overview-flow-top">
                    <span className="overview-flow-number">{stage.step}</span>
                    <span className="overview-flow-icon"><Icon size={17} /></span>
                  </span>
                  <span className="overview-flow-status">
                    {index === focusStage ? t('当前环节') : stage.state === 'ready' ? t('已就绪') : stage.state === 'progress' ? t('进行中') : t('待开始')}
                  </span>
                  <strong>{stage.title}</strong>
                  <span className="overview-flow-metric">
                    <b>{stage.value}</b>
                    {stage.unit}
                  </span>
                  <span className="overview-flow-extra">{stage.extra}</span>
                  <span className="overview-flow-desc">{stage.description}</span>
                  <span className="overview-flow-enter">
                    {t('进入{title}', { title: stage.title })}
                    <ArrowRight size={13} aria-hidden="true" />
                  </span>
                </button>
              )
            })}
          </div>
        </section>

        <section className="overview-queue" aria-labelledby="overview-queue-title">
          <header className="overview-section-head">
            <div>
              <span className="overview-section-kicker">{t('下一步')}</span>
              <h2 id="overview-queue-title">{t('推进队列')}</h2>
              <p>{moveCount > 0 ? t('按优先级整理出 {count} 项待推进事项。', { count: moveCount }) : totalRequirements === 0 ? t('还没有需求，先把第一条放进来。') : t('需要你接手的推进事项都已经完成。')}</p>
            </div>
          </header>

          {moves.length > 0 ? (
            <div className="overview-queue-list">
              {moves.slice(0, 4).map((move) => (
                <button
                  key={move.id}
                  type="button"
                  className="overview-move"
                  onClick={() => handleMove(move)}
                  title={`${t(move.kind)}：${moveTitle(move)} · ${moveDetail(move)}`}
                  aria-label={`${t(move.kind)}：${moveTitle(move)}，${moveDetail(move)}`}
                >
                  <span className={`overview-move-badge priority-${move.priority.toLowerCase()}`}>{move.priority}</span>
                  <span className="overview-move-copy">
                    <span>{t(move.kind)}</span>
                    <strong>{moveTitle(move)}</strong>
                    <small>{moveDetail(move)}</small>
                  </span>
                  <ArrowUpRight className="overview-move-go" size={16} />
                </button>
              ))}
            </div>
          ) : (
            <div className="overview-queue-empty">
              <span className="overview-queue-empty-icon"><Check size={20} /></span>
              <strong>{totalRequirements === 0 ? t('还没有待推进事项') : t('推进队列已清空')}</strong>
              <p>{totalRequirements === 0 ? t('先记录第一条需求，或让总控帮你一起拆解。') : t('可以复盘产物、确认基线，或者开启下一个版本。')}</p>
            </div>
          )}

          <footer className="overview-queue-foot">
            <span>{moveCount > 4 ? t('还有 {count} 项在完整队列中', { count: moveCount - 4 }) : t('与看板使用同一份项目数据')}</span>
            <button className="overview-text-link" type="button" onClick={() => onNavigate('board')}>
              {t('打开看板')}
              <ArrowRight size={14} />
            </button>
          </footer>
        </section>
      </div>

      <section className="overview-starters" aria-labelledby="overview-starters-title">
        <div className="overview-starters-head">
          <div>
            <span className="overview-section-kicker">{t('AI 起手式')}</span>
            <h2 id="overview-starters-title">{t('把下一步，交给总控。')}</h2>
          </div>
          <p>{t('选一条现成指令，只会写入总控输入框；是否发送由你决定。')}</p>
        </div>
        <div className="overview-starter-grid">
          {STARTER_PROMPTS.map((prompt, index) => (
            <button key={prompt.label} type="button" className="overview-starter" onClick={() => onUsePrompt(t(prompt.text))}>
              <span className="overview-starter-top">
                <span className="overview-starter-no">0{index + 1}</span>
                <span className="overview-starter-write">{t('写入总控')} <ArrowUpRight size={14} /></span>
              </span>
              <strong>{t(prompt.label === '需求澄清' ? '需求澄清清单' : prompt.label)}</strong>
              <span className="overview-starter-text">{t(prompt.text)}</span>
            </button>
          ))}
        </div>
        <p className="overview-starters-foot">
          <Sparkles size={13} />
          {t('当前工作空间：{name} · 所有内容只保存在这台设备上', { name: workspace.name })}
        </p>
      </section>
    </div>
  )
}
