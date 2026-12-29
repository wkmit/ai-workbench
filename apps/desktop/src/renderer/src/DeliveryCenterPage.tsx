import {
  AlertTriangle,
  ArrowUpRight,
  BookText,
  Braces,
  CheckCircle2,
  Circle,
  Download,
  FileText,
  MonitorSmartphone,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Upload
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { BootstrapData, DeliveryArtifactKind, DeliveryArtifactState, DeliveryExportFormat, DeliveryOverview, DeliveryTemplate, DeliveryTemplateKind, DeliveryTemplateLibrary } from '../../shared/types'
import DropdownSelect from './DropdownSelect'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
  onNavigate: (view: 'brp' | 'prototypes' | 'prd') => void
}

const ARTIFACT_META: Record<DeliveryArtifactKind, { eyebrow: string; icon: React.ComponentType<{ size?: number; strokeWidth?: number }>; tone: string; action: string }> = {
  brp: { eyebrow: 'BUSINESS BASELINE', icon: BookText, tone: 'teal', action: '生成标准 BRP' },
  prototype: { eyebrow: 'INTERACTIVE PROTOTYPE', icon: MonitorSmartphone, tone: 'purple', action: '生成版本原型' },
  prd: { eyebrow: 'DELIVERY SPECIFICATION', icon: Braces, tone: 'orange', action: '生成标准 PRD' }
}

const SOURCE_EMPTY = '—'

function formatTime(value: string): string {
  if (!value) return '未生成'
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('zh-CN', { hour12: false }) : value
}

function sourceTone(state: 'ready' | 'partial' | 'missing'): string {
  if (state === 'ready') return 'ready'
  if (state === 'partial') return 'partial'
  return 'missing'
}

export default function DeliveryCenterPage({ bootstrap, onRefresh, onNavigate }: Props): React.JSX.Element {
  const project = bootstrap.project!
  const initialVersion = bootstrap.versions.find((version) => version.id === project.currentVersionId) || bootstrap.versions.find((version) => version.isCurrent) || bootstrap.versions[0]
  const [versionId, setVersionId] = useState(initialVersion?.id || '')
  const [overview, setOverview] = useState<DeliveryOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [templates, setTemplates] = useState<DeliveryTemplateLibrary | null>(null)
  const brpFileRef = useRef<HTMLInputElement>(null)
  const prdFileRef = useRef<HTMLInputElement>(null)

  const versionOptions = useMemo(() => bootstrap.versions.map((version) => {
    const unit = bootstrap.businessUnits.find((item) => item.id === version.businessUnitId)
    return {
      value: version.id,
      label: `${unit?.name || '未归属单元'} · ${version.label}`,
      meta: version.isCurrent ? '当前版本' : version.releaseStatus
    }
  }), [bootstrap.versions, bootstrap.businessUnits])

  const loadOverview = async (targetVersionId = versionId): Promise<void> => {
    if (!targetVersionId) return
    try {
      const next = await window.workbench.delivery.overview(targetVersionId)
      setOverview(next)
      setVersionId(next.versionId)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '加载交付上下文失败')
    }
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    window.workbench.delivery.overview(versionId || undefined).then((next) => {
      if (!cancelled) {
        setOverview(next)
        setVersionId(next.versionId)
      }
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : '加载交付上下文失败')
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [versionId])

  const loadTemplates = async (): Promise<DeliveryTemplateLibrary> => {
    const library = await window.workbench.delivery.listTemplates()
    setTemplates(library)
    return library
  }

  useEffect(() => {
    let cancelled = false
    window.workbench.delivery.listTemplates().then((library) => {
      if (!cancelled) setTemplates(library)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : '加载项目文档格式失败')
    })
    return () => { cancelled = true }
  }, [project.id])

  const run = async (key: string, action: () => Promise<string | void>): Promise<void> => {
    if (busy) return
    setBusy(key)
    setError('')
    setMessage('')
    try {
      const result = await action()
      if (result) setMessage(result)
      await loadOverview(versionId)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '操作失败')
    } finally {
      setBusy('')
    }
  }

  const generateArtifact = (kind: DeliveryArtifactKind): Promise<void> => run(`generate:${kind}`, async () => {
    if (kind === 'brp') {
      const result = await window.workbench.delivery.generateBrp(versionId)
      return result.message
    }
    if (kind === 'prototype') {
      const result = await window.workbench.prototypes.generateVersion(versionId)
      if (!result?.html) throw new Error('原型生成未返回 HTML')
      return '已按当前版本需求和设计生成版本级整体可交互原型；请核对覆盖范围、页面状态和角色差异。'
    }
    const result = await window.workbench.delivery.generatePrd(versionId)
    return result.message
  })

  const exportDocument = (kind: 'brp' | 'prd', format: DeliveryExportFormat): Promise<void> => run(`export:${kind}:${format}`, async () => {
    const result = await window.workbench.delivery.exportDocument({ kind, versionId, format })
    if (result.canceled) return undefined
    return `${kind.toUpperCase()} 已导出 ${format.toUpperCase()}：${result.path || ''}`
  })

  const exportPrototype = (): Promise<void> => run('export:prototype:html', async () => {
    const result = await window.workbench.prototypes.exportVersionHtml(versionId)
    if (result.canceled) return undefined
    return `版本级可交互原型已导出 HTML：${result.path || ''}`
  })

  const confirmArtifact = async (kind: DeliveryArtifactKind): Promise<void> => {
    if (busy) return
    setBusy(`confirm:${kind}`)
    setError('')
    setMessage('')
    try {
      const artifact = overview?.artifacts.find((item) => item.kind === kind)
      const acceptedWarningIds = [
        ...(artifact?.issues || []).filter((item) => item.severity === 'warn').map((item) => item.id),
        ...(artifact?.review?.issues || []).filter((item) => item.severity === 'warn').map((item) => item.id)
      ]
      const next = await window.workbench.delivery.confirm(versionId, kind, acceptedWarningIds)
      setOverview(next)
      setMessage(`${kind === 'brp' ? 'BRP' : kind === 'prototype' ? '版本级原型' : 'PRD'} 已人工确认基线${acceptedWarningIds.length ? `，并明确接受 ${acceptedWarningIds.length} 项提示` : ''}。之后内容一旦变化，将显示“基线已变更”并要求重新确认。`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '确认基线失败')
    } finally {
      setBusy('')
    }
  }

  const reviewArtifact = async (kind: 'brp' | 'prd'): Promise<void> => {
    if (busy) return
    setBusy(`review:${kind}`)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.delivery.reviewArtifact(versionId, kind)
      setOverview(next)
      const review = next.artifacts.find((item) => item.kind === kind)?.review
      if (!review) return
      setMessage(review.status === 'passed'
        ? `${kind.toUpperCase()} 独立语义审查通过：未发现需要报告的问题。`
        : review.blockCount
          ? `${kind.toUpperCase()} 语义审查发现 ${review.blockCount} 个阻断、${review.warnCount} 个提示，请先处理阻断项并重新审查。`
          : `${kind.toUpperCase()} 语义审查发现 ${review.warnCount} 个提示，可在确认基线时明确接受。`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '运行语义审查失败')
    } finally {
      setBusy('')
    }
  }

  const setPrototypeAnnotations = async (enabled: boolean): Promise<void> => {
    if (!overview || busy) return
    setBusy('prototype-annotations')
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.delivery.setPrototypeAnnotations(enabled, versionId)
      setOverview(next)
      setMessage(enabled
        ? '已开启需求注释区配置。请重新生成版本原型以应用；带注释的版本会在页面右侧显示「需求注释」，PRD 截图仍只截取纯原型。'
        : '已关闭需求注释区配置。请重新生成版本原型以得到纯原型；已有带注释版本在重新生成前保持不变。')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存原型注释配置失败')
    } finally {
      setBusy('')
    }
  }

  const importTemplateFile = async (kind: DeliveryTemplateKind, file: File | undefined): Promise<void> => {
    if (!file || busy) return
    setBusy(`template:import:${kind}`)
    setError('')
    setMessage('')
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '')
        reader.onerror = () => reject(reader.error || new Error('读取模板文档失败'))
        reader.readAsDataURL(file)
      })
      const result = await window.workbench.delivery.importTemplate({ kind, fileName: file.name, base64 })
      setTemplates(result.library)
      setMessage(`已解析「${result.template.name}」的章节结构，识别到 ${result.template.sections.length} 个章节。请核对后点击“启用为项目模板”；未启用前不会影响生成。`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导入模板失败')
    } finally {
      setBusy('')
      if (kind === 'brp' && brpFileRef.current) brpFileRef.current.value = ''
      if (kind === 'prd' && prdFileRef.current) prdFileRef.current.value = ''
    }
  }

  const activateTemplate = async (template: DeliveryTemplate): Promise<void> => {
    if (busy) return
    setBusy(`template:activate:${template.id}`)
    setError('')
    setMessage('')
    try {
      const library = await window.workbench.delivery.activateTemplate(template.id)
      setTemplates(library)
      await loadOverview(versionId)
      setMessage(`已启用 ${template.kind.toUpperCase()} 模板「${template.name} v${template.version}」。后续生成与结构校验将使用该项目格式；Word / PDF / Markdown 导出仍使用工作台内置交付版式。自定义格式需要配置可用模型生成，本地演示草稿仍只支持内置格式。`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '启用模板失败')
    } finally {
      setBusy('')
    }
  }

  const proposeTemplateOptimization = async (template: DeliveryTemplate): Promise<void> => {
    if (busy) return
    setBusy(`template:propose:${template.id}`)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.delivery.proposeTemplateOptimization(template.id)
      setTemplates(result.library)
      setMessage(result.template.optimization
        ? `模板优化建议已生成：${result.template.optimization.summary} 请核对下方建议，采用后将发布新版本。`
        : `当前 ${template.kind.toUpperCase()} 产物未发现模板尚未包含的新章节，无需调整模板结构。`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '生成模板优化建议失败')
    } finally {
      setBusy('')
    }
  }

  const resolveTemplateOptimization = async (template: DeliveryTemplate, accept: boolean): Promise<void> => {
    if (busy) return
    setBusy(`template:${accept ? 'accept' : 'dismiss'}:${template.id}`)
    setError('')
    setMessage('')
    try {
      if (accept) {
        const library = await window.workbench.delivery.acceptTemplateOptimization(template.id)
        setTemplates(library)
        await loadOverview(versionId)
        setMessage(`已采用优化并发布 ${template.kind.toUpperCase()} 模板新版本。旧版本保留在模板历史中，新版本已设为当前项目模板。`)
      } else {
        const result = await window.workbench.delivery.dismissTemplateOptimization(template.id)
        setTemplates(result.library)
        setMessage('已忽略本次模板优化建议，当前模板保持不变。')
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '处理模板优化建议失败')
    } finally {
      setBusy('')
    }
  }

  const openArtifact = (kind: DeliveryArtifactKind): void => {
    if (kind === 'brp') onNavigate('brp')
    else if (kind === 'prototype') onNavigate('prototypes')
    else onNavigate('prd')
  }

  const modelIsLocal = overview?.model.provider === 'demo'
  const modelNeedsConfig = overview?.model.provider !== 'demo' && overview?.model.provider !== 'ollama' && !overview?.model.configured
  const hasVersions = bootstrap.versions.length > 0

  return (
    <div className="delivery-center">
      <div className="page-head delivery-head">
        <div>
          <div className="eyebrow">VERSION DELIVERY · CONTEXT → BASELINE → PROTOTYPE → SPEC</div>
          <h1>交付中心</h1>
          <p className="subtle">以业务版本为边界，先看上下文是否就绪，再按「BRP 业务基线 → 版本级整体原型 → 带截图 PRD」链条产出。生成只写草稿，结构校验通过才显示“结构就绪”。</p>
        </div>
        <div className="head-actions delivery-head-actions">
          <span className="tag navy"><ShieldCheck size={12} /> 强约束校验</span>
          <button className="btn" type="button" disabled={busy === 'refresh'} onClick={() => void run('refresh', async () => { await loadOverview(versionId); return '已重新检查当前版本上下文与校验结果。' })}>
            <RefreshCw size={14} className={busy === 'refresh' ? 'spin' : ''} /> 重新检查
          </button>
        </div>
      </div>

      {message ? <div className="form-success delivery-banner"><CheckCircle2 size={15} /> <span>{message}</span></div> : null}
      {error ? <div className="form-error delivery-banner" role="alert"><AlertTriangle size={15} /> <span>{error}</span></div> : null}

      <section className="panel delivery-version-bar">
        <div className="delivery-version-pick">
          <span className="delivery-version-label">当前交付版本</span>
          <DropdownSelect value={versionId} options={versionOptions} onChange={(value) => { setVersionId(value); setMessage(''); setError('') }} ariaLabel="选择交付版本" wide disabled={!hasVersions} />
        </div>
        <div className="delivery-version-copy">
          <strong>{overview?.versionLabel || initialVersion?.label || '暂无版本'}</strong>
          {overview?.unitName ? <span className="tag">{overview.unitName}</span> : null}
          <p>{overview?.versionGoal || '当前版本还没有填写目标说明。可以先在项目页补充，再生成交付物。'}</p>
        </div>
        <div className={`delivery-model-badge ${modelIsLocal || modelNeedsConfig ? 'local' : 'model'}`}>
          <Sparkles size={14} />
          <div>
            <span>{modelIsLocal ? '演示模式 · 本地结构化草稿' : modelNeedsConfig ? '尚未配置模型' : overview?.model.name || '已配置模型'}</span>
            <small>{modelIsLocal || modelNeedsConfig ? '不调用模型，不伪装成 AI 生成' : '生成通过强约束预检后才写入草稿'}</small>
          </div>
        </div>
      </section>

      <section className="panel delivery-template-panel">
        <div className="delivery-template-head">
          <div>
            <div className="eyebrow">PROJECT DOCUMENT FORMAT · PERSONAL</div>
            <h2>项目文档格式</h2>
            <p>每个项目可分别配置 BRP、PRD 格式。上传实际 Word / Markdown 文档只会解析章节结构、表格表头与术语；不复制业务事实。导入后先确认为候选，再手动启用。项目模板作用于生成与结构校验，导出仍使用工作台内置交付版式。</p>
          </div>
          <span className="tag gray">只影响当前项目</span>
        </div>
        <div className="delivery-template-kinds">
          {renderTemplateKind('brp')}
          {renderTemplateKind('prd')}
        </div>
        <input ref={brpFileRef} className="delivery-template-file" type="file" accept=".docx,.md,.markdown,.txt" onChange={(event) => void importTemplateFile('brp', event.target.files?.[0])} />
        <input ref={prdFileRef} className="delivery-template-file" type="file" accept=".docx,.md,.markdown,.txt" onChange={(event) => void importTemplateFile('prd', event.target.files?.[0])} />
      </section>

      {!hasVersions ? <div className="panel empty-state">当前项目还没有版本，请先在项目页创建版本。</div> : loading && !overview ? (
        <div className="panel delivery-loading"><RefreshCw size={18} className="spin" /> 正在检查项目上下文…</div>
      ) : overview ? (
        <>
          <section className="delivery-section">
            <div className="delivery-section-head">
              <div>
                <div className="eyebrow">CONTEXT INVENTORY</div>
                <h2>项目上下文就绪情况</h2>
              </div>
              <span className="delivery-section-note">只使用当前项目、业务单元与版本可回链的资料</span>
            </div>
            <div className="delivery-sources">
              {overview.sources.map((source) => (
                <article key={source.key} className={`delivery-source ${sourceTone(source.state)}`}>
                  <div className="delivery-source-top">
                    {source.state === 'ready' ? <CheckCircle2 size={15} /> : source.state === 'partial' ? <AlertTriangle size={15} /> : <Circle size={15} />}
                    <strong>{source.label}</strong>
                    <span className="delivery-source-count">{source.count || SOURCE_EMPTY}</span>
                  </div>
                  <p title={source.detail}>{source.detail}</p>
                </article>
              ))}
            </div>
          </section>

          <section className="delivery-section">
            <div className="delivery-section-head">
              <div>
                <div className="eyebrow">ARTIFACT PIPELINE</div>
                <h2>版本交付物</h2>
              </div>
              <span className="delivery-section-note">草稿 → 结构校验 → 人工核对；原型截图随 PRD 一起导出</span>
            </div>
            <div className="delivery-artifacts">
              {overview.artifacts.map((artifact) => renderArtifactCard(artifact))}
            </div>
          </section>
        </>
      ) : null}
    </div>
  )

  function renderArtifactCard(artifact: DeliveryArtifactState): React.JSX.Element {
    const meta = ARTIFACT_META[artifact.kind]
    const Icon = meta.icon
    const blockers = artifact.issues.filter((item) => item.severity === 'block')
    const warnings = artifact.issues.filter((item) => item.severity === 'warn')
    const generating = busy === `generate:${artifact.kind}`
    const confirming = busy === `confirm:${artifact.kind}`
    const reviewing = busy === `review:${artifact.kind}`
    const usingModel = Boolean(overview?.model.configured && overview?.model.provider !== 'demo')
    const review = artifact.review
    const reviewLabel = review.status === 'passed' ? '语义审查通过' : review.status === 'stale' ? '语义审查已过期' : review.status === 'issues' ? `${review.blockCount} 阻断 · ${review.warnCount} 提示` : '尚未运行语义审查'
    const reviewTone = review.status === 'passed' ? 'green' : review.status === 'issues' && review.blockCount > 0 ? 'orange' : review.status === 'not_run' || review.status === 'stale' ? 'gray' : 'orange'
    const reviewBlocked = usingModel && review.status !== 'passed'
    const readyLabel = artifact.confirmed ? '已确认基线' : artifact.stale ? '基线已变更' : artifact.ready ? '结构就绪' : artifact.exists ? '有待处理项' : '尚未生成'
    const readyTone = artifact.confirmed ? 'green' : artifact.stale ? 'orange' : artifact.ready ? 'green' : artifact.exists ? 'orange' : 'gray'
    const description = artifact.kind === 'brp'
      ? '版本需求整体的业务描述：背景、目标、范围、角色、能力、流程、规则、依赖与验收口径。'
      : artifact.kind === 'prototype'
        ? '版本需求整体的可交互前端：入口、导航、页面、状态与角色差异，不是生产前端。'
        : '版本内整合 BRP、原型截图，并补齐规则、数据、异常、权限和验收的交付规格。'
    return (
      <article className={`panel delivery-artifact tone-${meta.tone}`} key={artifact.kind}>
        <header className="delivery-artifact-head">
          <div className={`delivery-artifact-icon tone-${meta.tone}`}><Icon size={19} /></div>
          <div className="delivery-artifact-title">
            <div className="eyebrow">{meta.eyebrow}</div>
            <h3>{artifact.label}</h3>
          </div>
          <span className={`tag ${readyTone}`}>{readyLabel}</span>
        </header>
        <p className="delivery-artifact-desc">{description}</p>
        {artifact.kind === 'prototype' ? (
          <div className="delivery-annotation-config">
            <label className="delivery-annotation-check">
              <input
                type="checkbox"
                checked={Boolean(overview?.prototypeAnnotationsEnabled)}
                disabled={Boolean(busy)}
                onChange={(event) => void setPrototypeAnnotations(event.target.checked)}
              />
              <span><strong>在原型中包含「需求注释」区</strong><small>由产品确认是否开启；开启后重新生成原型生效，关闭则输出纯原型。</small></span>
            </label>
            <p>原型为交互初稿，视觉样式待产品 / 业务讨论确认；注释区不属于产品界面，PRD 截图始终使用纯原型。</p>
          </div>
        ) : null}
        <div className="delivery-artifact-meta">
          <span>{artifact.summary}</span>
          <small>{artifact.confirmed ? `已确认于 ${formatTime(artifact.confirmedAt)} · 更新于 ${formatTime(artifact.updatedAt)}` : artifact.stale ? '内容在确认后发生变化，请复核并重新确认基线。' : artifact.exists ? `更新于 ${formatTime(artifact.updatedAt)}` : '生成后保存在当前版本，支持导出与历史查看'}</small>
        </div>
        <div className="delivery-issue-summary">
          <span className={blockers.length ? 'has-block' : 'clear'}><strong>{blockers.length}</strong> 阻断</span>
          <span className={warnings.length ? 'has-warn' : 'clear'}><strong>{warnings.length}</strong> 提示</span>
        </div>
        <div className="delivery-issues">
          {blockers.length === 0 && warnings.length === 0 ? (
            <div className="delivery-issue passed"><CheckCircle2 size={13} /> <span>{artifact.exists ? '必需章节、需求覆盖、来源与结构校验通过。' : '生成后自动运行必需章节、需求覆盖、来源与结构校验。'}</span></div>
          ) : (
            <>
              {blockers.slice(0, 4).map((item) => <div className="delivery-issue block" key={item.id}><AlertTriangle size={13} /> <span>{item.message}</span></div>)}
              {warnings.slice(0, 3).map((item) => <div className="delivery-issue warn" key={item.id}><Circle size={12} /> <span>{item.message}</span></div>)}
              {artifact.issues.length > 7 ? <div className="delivery-issue-more">另有 {artifact.issues.length - 7} 项问题，查看详情页或重新检查。</div> : null}
            </>
          )}
        </div>
        {artifact.kind !== 'prototype' && artifact.exists ? (
          <div className={`delivery-review-box review-${review.status}`}>
            <div className="delivery-review-head">
              <div><ShieldCheck size={13} /><strong>独立语义审查</strong><span className={`tag ${reviewTone}`}>{reviewLabel}</span></div>
              <button className="btn tiny" type="button" disabled={Boolean(busy) || !usingModel || blockers.length > 0} title={!usingModel ? '演示 / 未配置模型不调用语义审查；实际配置模型并重新生成后可用。' : blockers.length ? '请先处理确定性阻断项。' : undefined} onClick={() => void reviewArtifact(artifact.kind as 'brp' | 'prd')}>
                {reviewing ? <RefreshCw size={12} className="spin" /> : <Sparkles size={12} />} {reviewing ? '审查中…' : review.status === 'not_run' ? '运行语义审查' : '重新审查'}
              </button>
            </div>
            {!usingModel ? <p>当前为演示 / 未配置模型：只执行规则、来源与覆盖校验，不伪装进行模型语义审查。实际配置模型后，确认基线前必须先通过语义审查。</p>
              : review.status === 'stale' ? <p>产物内容在审查后已变化，旧审查结果不再有效，请重新审查。</p>
              : review.status === 'not_run' ? <p>独立审查会使用一次新的模型调用，只返回有原文依据的问题，不直接改写产物。</p>
              : review.issues.length === 0 ? <p>独立语义审查未发现需要报告的问题 · {formatTime(review.reviewedAt)}</p>
              : (
                <div className="delivery-review-issues">
                  {review.issues.slice(0, 6).map((item) => (
                    <div className={`delivery-review-issue ${item.severity}`} key={item.id}>
                      <strong>{item.severity === 'block' ? '阻断' : '提示'} · {item.sectionTitle || item.ruleId}</strong>
                      <span>{item.reason}</span>
                      {item.suggestion ? <small>建议：{item.suggestion}</small> : null}
                    </div>
                  ))}
                  {review.issues.length > 6 ? <small>另有 {review.issues.length - 6} 项语义审查问题。</small> : null}
                  {review.status === 'issues' && review.blockCount === 0 ? <small>语义提示可在确认基线时一并明确接受；阻断项必须先修复。</small> : null}
                </div>
              )}
          </div>
        ) : null}
        <div className="delivery-artifact-actions">
          <button className="btn primary" type="button" disabled={Boolean(busy)} onClick={() => void generateArtifact(artifact.kind)}>
            {generating ? <RefreshCw size={14} className="spin" /> : <Sparkles size={14} />} {generating ? '生成中…' : artifact.exists ? `重新${meta.action}` : meta.action}
          </button>
          {artifact.exists && artifact.ready && !artifact.confirmed ? (
            <button className="btn" type="button" disabled={Boolean(busy) || reviewBlocked} title={reviewBlocked ? '实际模型使用下，确认基线前必须先通过独立语义审查。' : '确认基线并接受当前全部提示项'} onClick={() => void confirmArtifact(artifact.kind)}>
              {confirming ? <RefreshCw size={14} className="spin" /> : <CheckCircle2 size={14} />} {artifact.stale ? '重新确认基线' : '确认基线'}
            </button>
          ) : null}
          <button className="btn" type="button" onClick={() => openArtifact(artifact.kind)}><ArrowUpRight size={13} /> {artifact.kind === 'prototype' ? '查看原型' : '查看 / 编辑'}</button>
        </div>
        {artifact.kind === 'prototype' ? (
          <div className="delivery-export-row">
            <button className="delivery-export-btn" type="button" disabled={!artifact.exists || Boolean(busy)} onClick={() => void exportPrototype()}><Download size={13} /> 导出 HTML</button>
          </div>
        ) : (
          <div className="delivery-export-row">
            <button className="delivery-export-btn" type="button" disabled={!artifact.exists || Boolean(busy)} onClick={() => void exportDocument(artifact.kind as 'brp' | 'prd', 'docx')}><FileText size={13} /> Word</button>
            <button className="delivery-export-btn" type="button" disabled={!artifact.exists || Boolean(busy)} onClick={() => void exportDocument(artifact.kind as 'brp' | 'prd', 'pdf')}><Download size={13} /> PDF</button>
            <button className="delivery-export-btn" type="button" disabled={!artifact.exists || Boolean(busy)} onClick={() => void exportDocument(artifact.kind as 'brp' | 'prd', 'md')}><FileText size={13} /> Markdown</button>
            <small className="delivery-template-source">导出使用工作台内置交付版式；项目模板仅作用于生成与结构校验。</small>
          </div>
        )}
      </article>
    )
  }

  function renderTemplateKind(kind: DeliveryTemplateKind): React.JSX.Element {
    const list = templates?.[kind] || []
    const active = list.find((item) => item.status === 'active') || null
    const inheritedFromPrd = kind === 'brp' && !active ? (templates?.prd || []).find((item) => item.status === 'active') || null : null
    const displayTemplate = active || inheritedFromPrd
    const displaySections = displayTemplate
      ? inheritedFromPrd ? displayTemplate.sections.filter((section) => !/截图|原型预览|界面预览|原型附录/.test(section.title)) : displayTemplate.sections
      : []
    const requiredCount = displaySections.filter((section) => section.required !== false).length
    const optionalCount = displaySections.length - requiredCount
    const candidates = list.filter((item) => item.status === 'candidate')
    const archived = list.filter((item) => item.status === 'archived')
    const label = kind === 'brp' ? 'BRP' : 'PRD'
    const importing = busy === `template:import:${kind}`
    const optimization = active?.optimization || null
    const proposeBusy = active ? busy === `template:propose:${active.id}` : false
    const optimizeBusy = active ? busy === `template:accept:${active.id}` || busy === `template:dismiss:${active.id}` : false
    return (
      <div className={`delivery-template-kind ${displayTemplate ? 'is-custom' : ''}`} key={kind}>
        <div className="delivery-template-kind-head">
          <div>
            <span className="delivery-template-kind-label">{label} 文档格式</span>
            <h3>{active ? `${active.name} · v${active.version}` : inheritedFromPrd ? `沿用 PRD 格式 · ${inheritedFromPrd.name} v${inheritedFromPrd.version}` : '内置默认格式'}</h3>
          </div>
          <button className="btn small" type="button" disabled={Boolean(busy)} onClick={() => { if (kind === 'brp') brpFileRef.current?.click(); else prdFileRef.current?.click() }}>
            {importing ? <RefreshCw size={13} className="spin" /> : <Upload size={13} />} 导入{label}文档
          </button>
        </div>
        {inheritedFromPrd ? (
          <>
            <p className="delivery-template-source">BRP 未单独上传模板，沿用 PRD 项目格式「{inheritedFromPrd.name} v{inheritedFromPrd.version}」，自动排除截图相关章节（BRP 为纯文字）。</p>
            <details className="delivery-template-outline">
              <summary>{requiredCount} 个必需章节 · {optionalCount} 个可选章节 · 查看解析结果</summary>
              <ol>{displaySections.map((section) => <li key={section.normalized}>{section.title}{section.required === false ? <em className="delivery-template-optional">可选</em> : null}</li>)}</ol>
            </details>
          </>
        ) : active ? (
          <>
            <p className="delivery-template-source">
              {active.id.startsWith('builtin:')
                ? '来源：系统初始化模板 · 已设为本项目当前格式（可上传自己的模板替换，或从当前产出学习优化）'
                : `来源：${active.sourceFileName} · ${active.sourceFormat.toUpperCase()} · 已设为本项目当前格式`}
            </p>
            <details className="delivery-template-outline">
              <summary>{requiredCount} 个必需章节 · {optionalCount} 个可选章节 · 查看解析结果</summary>
              <ol>{active.sections.map((section) => <li key={section.normalized}>{section.title}{section.required === false ? <em className="delivery-template-optional">可选</em> : null}</li>)}</ol>
              {(active.outline || []).length ? <div className="delivery-template-tables">子结构：{(active.outline || []).map((item) => item.title).join('；')}</div> : null}
              {active.tableHeaders.length ? <div className="delivery-template-tables">识别到表格：{active.tableHeaders.slice(0, 4).map((headers) => headers.slice(0, 4).join(' / ')).join('；')}</div> : null}
            </details>
            <div className="delivery-template-actions">
              <button className="btn tiny" type="button" disabled={Boolean(busy)} onClick={() => void proposeTemplateOptimization(active)}>
                {proposeBusy ? <RefreshCw size={12} className="spin" /> : <Sparkles size={12} />} 从当前产出学习优化
              </button>
              <span>{requiredCount} 章必需 · {optionalCount} 章可选 · 仅结构规则</span>
            </div>
            {optimization ? (
              <div className="delivery-template-optimization">
                <strong><Sparkles size={13} /> 模板优化建议</strong>
                <p>{optimization.summary}</p>
                <div className="delivery-template-new-sections">{optimization.addedSections.map((title) => <span key={title}>+ {title}</span>)}</div>
                <small>{optimization.basis}</small>
                <div className="delivery-template-actions">
                  <button className="btn tiny primary" type="button" disabled={Boolean(busy)} onClick={() => void resolveTemplateOptimization(active, true)}>{optimizeBusy ? <RefreshCw size={12} className="spin" /> : <CheckCircle2 size={12} />} 采用并发布 v{active.version + 1}</button>
                  <button className="btn tiny" type="button" disabled={Boolean(busy)} onClick={() => void resolveTemplateOptimization(active, false)}>忽略</button>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <p className="delivery-template-source">当前使用系统初始化模板的章节与校验规则。上传你们项目的实际 {label} 文档即可解析为项目格式。</p>
        )}
        {candidates.length ? (
          <div className="delivery-template-candidates">
            <span>待确认的导入模板</span>
            {candidates.map((template) => (
              <div className="delivery-template-candidate" key={template.id}>
                <div><strong>{template.name} · v{template.version}</strong><small>{template.sourceFileName} · {template.sections.length} 个章节</small></div>
                <button className="btn tiny primary" type="button" disabled={Boolean(busy)} onClick={() => void activateTemplate(template)}>启用为项目模板</button>
              </div>
            ))}
          </div>
        ) : null}
        {archived.length ? (
          <details className="delivery-template-archive">
            <summary>历史版本（{archived.length}）</summary>
            {archived.map((template) => (
              <div key={template.id} className="delivery-template-candidate">
                <div><strong>{template.name} · v{template.version}</strong><small>{template.sections.length} 个章节 · 已归档</small></div>
                <button className="btn tiny" type="button" disabled={Boolean(busy)} onClick={() => void activateTemplate(template)}>回退启用</button>
              </div>
            ))}
          </details>
        ) : null}
      </div>
    )
  }
}
