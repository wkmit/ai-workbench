import { Check, Download, FileJson, MonitorSmartphone, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BootstrapData, PrototypeSummary, RequirementDetail, VersionSummary } from '../../shared/types'
import { resolveDefaultWorkspaceContext } from '../../shared/contextDefaults'
import Modal from './Modal'
import PrototypePreview from './PrototypePreview'
import DropdownSelect from './DropdownSelect'

interface Props {
  bootstrap: BootstrapData
}

export default function PrototypesPage({ bootstrap }: Props): React.JSX.Element {
  const currentProjectId = bootstrap.project?.id || ''
  const workspaceDefaults = resolveDefaultWorkspaceContext(bootstrap.project, bootstrap.versions, bootstrap.businessUnits)
  const [projectFilter, setProjectFilter] = useState(currentProjectId || 'all')
  const [versionFilter, setVersionFilter] = useState(workspaceDefaults.versionLabel || 'all')
  const [versions, setVersions] = useState<VersionSummary[]>(bootstrap.versions)
  const [prototypes, setPrototypes] = useState<PrototypeSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<RequirementDetail | null>(null)
  const [previewTitle, setPreviewTitle] = useState('')
  const [device, setDevice] = useState<'pc' | 'mobile'>('pc')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    if (projectFilter === 'all') {
      setVersions([])
      setVersionFilter('all')
      return
    }
    window.workbench.projects.versions(projectFilter).then((list) => {
      if (!cancelled) {
        setVersions(list)
        const project = bootstrap.projects.find((item) => item.id === projectFilter)
        const preferred = list.find((version) => version.id === project?.currentVersionId)
          || list.find((version) => version.isCurrent)
          || list[0]
        setVersionFilter(preferred?.label || 'all')
      }
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectFilter])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    window.workbench.prototypes.list(
      projectFilter === 'all' ? undefined : projectFilter,
      versionFilter === 'all' ? undefined : versionFilter
    ).then((list) => {
      if (!cancelled) setPrototypes(list)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : '加载原型失败')
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [projectFilter, versionFilter])

  const openPreview = async (item: PrototypeSummary): Promise<void> => {
    setError('')
    setMessage('')
    try {
      let detail = await window.workbench.requirements.get(item.id)
      if (!detail.prototypeHtml || !detail.prototypeHtml.includes('interactive-prototype-v2')) {
        detail = await window.workbench.requirements.generatePrototype(item.id)
      }
      if (!detail.prototypeHtml) throw new Error('该原型还没有生成 HTML')
      setDevice('pc')
      setPreviewTitle(item.requirementTitle)
      setPreview(detail)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '打开原型失败')
    }
  }

  const exportHtml = async (item: PrototypeSummary): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.prototypes.exportHtml(item.id)
      if (!result.canceled) setMessage(`HTML 原型已导出：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出 HTML 原型失败')
    }
  }

  const exportJson = async (item: PrototypeSummary): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.prototypes.exportJson(item.id)
      if (!result.canceled) setMessage(`通用原型 JSON 已导出：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出通用原型 JSON 失败')
    }
  }

  const projectOptions = [
    { value: 'all', label: '全部项目' },
    ...bootstrap.projects.map((project) => ({
      value: project.id,
      label: project.name,
      meta: project.id === currentProjectId ? '当前项目' : undefined
    }))
  ]
  const versionOptions = [
    { value: 'all', label: '全部版本' },
    ...versions.map((version) => ({
      value: version.label,
      label: version.label,
      meta: version.isCurrent ? '当前版本' : version.releaseStatus
    }))
  ]

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">PROTOTYPES</div>
          <h1>原型</h1>
          <p className="subtle">当前项目下按版本聚合全部需求设计范围的交互原型；支持按项目和版本筛选、PC / 移动端预览与 HTML 导出。</p>
        </div>
        <div className="head-actions">
          <span className="tag navy">{prototypes.length} 个原型</span>
        </div>
      </div>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <div className="panel prototypes-filter">
        <label>
          <span>项目</span>
          <DropdownSelect value={projectFilter} options={projectOptions} onChange={setProjectFilter} ariaLabel="按项目筛选原型" />
        </label>
        <label>
          <span>版本</span>
          <DropdownSelect value={versionFilter} options={versionOptions} onChange={setVersionFilter} ariaLabel="按版本筛选原型" disabled={projectFilter === 'all'} />
        </label>
        <div className="prototypes-filter-note">
          <MonitorSmartphone size={15} />
          原型根据需求点、需求设计与关键流程自动生成；HTML 可直接导入墨刀等支持 HTML 导入的原型工具。
        </div>
      </div>

      {loading ? (
        <div className="panel empty-state"><RefreshCw size={16} className="spin" /> 正在加载原型</div>
      ) : prototypes.length === 0 ? (
        <section className="no-project panel">
          <div className="no-project-icon"><MonitorSmartphone size={30} /></div>
          <h2>还没有原型</h2>
          <p>进入需求详情，打开“版本原型”页签，系统会按版本聚合全部需求设计范围并生成 PC / 移动端交互原型。</p>
        </section>
      ) : (
        <div className="prototype-card-grid">
          {prototypes.map((item) => (
            <section className="panel prototype-card" key={item.id}>
              <div className="prototype-card-top">
                <span className="tag navy">{item.versionLabel}</span>
                <span className="tag gray">{item.projectName}</span>
              </div>
              <h3>{item.requirementTitle}</h3>
              <div className="prototype-card-meta">
                <span>{item.pointCount} 个需求点</span>
                <span>{item.screenCount} 个页面</span>
                <span>PC / 移动端</span>
              </div>
              <div className="prototype-card-date">生成于 {item.generatedAt ? new Date(item.generatedAt).toLocaleString('zh-CN') : '未知时间'}</div>
              <div className="prototype-card-actions">
                <button className="btn small primary" type="button" onClick={() => void openPreview(item)}><MonitorSmartphone size={13} /> 预览</button>
                <button className="btn small" type="button" onClick={() => void exportHtml(item)}><Download size={13} /> 导出 HTML</button>
                <button className="btn small" type="button" onClick={() => void exportJson(item)}><FileJson size={13} /> 通用 JSON</button>
              </div>
            </section>
          ))}
        </div>
      )}

      <Modal
        open={Boolean(preview)}
        title={preview ? `${previewTitle || preview.title} · 交互原型` : '交互原型'}
        eyebrow="PROTOTYPE PREVIEW"
        subtitle={preview ? `${preview.versionLabel} · 由需求自动生成，支持 PC / 移动端预览` : ''}
        size="xl"
        onClose={() => { setPreview(null); setPreviewTitle('') }}
      >
        <div className="req-proto-toolbar">
          <div className="req-proto-device">
            <button type="button" className={device === 'pc' ? 'active' : ''} onClick={() => setDevice('pc')}>PC 端</button>
            <button type="button" className={device === 'mobile' ? 'active' : ''} onClick={() => setDevice('mobile')}>移动端</button>
          </div>
          <div className="req-proto-actions">
            <button className="btn tiny" type="button" onClick={() => { if (preview) void exportHtml({ id: preview.id } as PrototypeSummary) }}>导出 HTML</button>
            <button className="btn tiny" type="button" onClick={() => { if (preview) void exportJson({ id: preview.id } as PrototypeSummary) }}>导出 JSON</button>
          </div>
        </div>
        {preview ? (
          <PrototypePreview html={preview.prototypeHtml} title={preview.title} device={device} />
        ) : null}
      </Modal>
    </>
  )
}
