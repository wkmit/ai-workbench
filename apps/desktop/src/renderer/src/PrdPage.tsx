import { ArrowLeft, Braces, Camera, Check, Download, FilePlus2, GitCompare, History, Pencil, Plus, RefreshCw, RotateCcw, Save, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BootstrapData, PrdDocument, PrdRevision, PrdScreenshot, PrdSection } from '../../shared/types'
import Modal from './Modal'
import MarkdownContent from './MarkdownContent'
import DropdownSelect from './DropdownSelect'
import DocumentToc from './DocumentToc'
import { extractMarkdownHeadings } from '../../shared/markdownOutline'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
  focusVersionId?: string
}

const TEMPLATES = [
  { id: 'standard', label: '标准 PRD' },
  { id: 'review', label: '评审版 PRD' },
  { id: 'lite', label: '轻量 PRD' },
  { id: 'ralph', label: 'Ralph 用户故事 PRD' }
]

export default function PrdPage({ bootstrap, onRefresh, focusVersionId }: Props): React.JSX.Element {
  const { versions, businessUnits } = bootstrap
  const project = bootstrap.project!
  const initialVersion = versions.find((version) => version.id === project.currentVersionId) || versions.find((version) => version.isCurrent) || versions[0]
  const [selectedVersionId, setSelectedVersionId] = useState(initialVersion?.id || '')
  const [prd, setPrd] = useState<PrdDocument | null>(initialVersion?.id === project.currentVersionId ? bootstrap.prd : null)
  const [revisions, setRevisions] = useState<PrdRevision[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [template, setTemplate] = useState('standard')
  const [editMode, setEditMode] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editVersion, setEditVersion] = useState('')
  const [editSections, setEditSections] = useState<PrdSection[]>([])
  const [compareRevisionId, setCompareRevisionId] = useState('')
  const [screenshots, setScreenshots] = useState<Array<PrdScreenshot & { dataUrl: string }>>([])
  const [capturing, setCapturing] = useState(false)
  const autoShotRef = useRef('')
  const [view, setView] = useState<'list' | 'detail'>('list')
  const [versionDocs, setVersionDocs] = useState<Record<string, PrdDocument | null>>({})
  const [docsLoading, setDocsLoading] = useState(false)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [compareOpen, setCompareOpen] = useState(false)
  const [unitFilter, setUnitFilter] = useState(initialVersion?.businessUnitId || 'all')

  const scopedVersions = useMemo(
    () => unitFilter === 'all' ? versions : versions.filter((version) => version.businessUnitId === unitFilter),
    [unitFilter, versions]
  )
  const unitOptions = useMemo(() => [
    { value: 'all', label: '全部业务单元', meta: `${versions.length} 个版本` },
    ...businessUnits.map((unit) => ({
      value: unit.id,
      label: unit.name,
      meta: `${versions.filter((version) => version.businessUnitId === unit.id).length} 个版本${initialVersion?.businessUnitId === unit.id ? ' · 当前版本' : ''}`
    }))
  ], [businessUnits, versions, initialVersion?.businessUnitId])

  useEffect(() => {
    if (unitFilter !== 'all' && !businessUnits.some((unit) => unit.id === unitFilter)) {
      setUnitFilter(businessUnits.some((unit) => unit.id === initialVersion?.businessUnitId)
        ? initialVersion?.businessUnitId || ''
        : businessUnits[0]?.id || 'all')
    }
  }, [businessUnits, unitFilter, initialVersion?.businessUnitId])

  useEffect(() => {
    if (!focusVersionId) return
    const target = versions.find((version) => version.id === focusVersionId)
    if (!target) return
    setSelectedVersionId(focusVersionId)
    setUnitFilter(target.businessUnitId)
    setView('detail')
  }, [focusVersionId, versions])

  useEffect(() => {
    if (view !== 'list') return
    let cancelled = false
    setDocsLoading(true)
    Promise.all(versions.map(async (version) => {
      try {
        return [version.id, await window.workbench.prd.get(version.id)] as const
      } catch {
        return [version.id, null] as const
      }
    })).then((entries) => {
      if (!cancelled) setVersionDocs(Object.fromEntries(entries))
    }).finally(() => {
      if (!cancelled) setDocsLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [view, versions])

  const loadRevisions = async (versionId: string): Promise<void> => {
    if (!versionId) {
      setRevisions([])
      return
    }
    setRevisions(await window.workbench.prd.revisions(versionId))
  }

  const loadScreenshots = async (versionId: string): Promise<void> => {
    if (!versionId) {
      setScreenshots([])
      return
    }
    setScreenshots(await window.workbench.prd.screenshots(versionId))
  }

  useEffect(() => {
    if (view !== 'detail') return
    if (!selectedVersionId) {
      setPrd(null)
      setRevisions([])
      setScreenshots([])
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setEditMode(false)
    setCompareRevisionId('')
    setHistoryOpen(false)
    setCompareOpen(false)
    setUpdateOpen(false)
    setScreenshots([])
    Promise.all([window.workbench.prd.get(selectedVersionId), window.workbench.prd.revisions(selectedVersionId)])
      .then(([next, revisionList]) => {
        if (cancelled) return
        setPrd(next)
        setRevisions(revisionList)
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : '加载 PRD 失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    void loadScreenshots(selectedVersionId).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [selectedVersionId, view])

  const generate = async (): Promise<void> => {
    if (!selectedVersionId || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.prd.generate(selectedVersionId, template)
      setPrd(next)
      setUpdateOpen(false)
      setMessage('PRD 已更新并同步最新资料')
      await loadRevisions(selectedVersionId)
      await loadScreenshots(selectedVersionId)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '生成 PRD 失败')
    } finally {
      setBusy(false)
    }
  }

  const beginEdit = (): void => {
    if (!prd) return
    setEditMode(true)
    setEditTitle(prd.title)
    setEditVersion(prd.version)
    setEditSections(prd.sections.map((section) => ({ ...section })))
    setMessage('')
    setError('')
  }

  const updateSection = (index: number, patch: Partial<PrdSection>): void => {
    setEditSections((current) => current.map((section, sectionIndex) => sectionIndex === index ? { ...section, ...patch } : section))
  }

  const save = async (): Promise<void> => {
    if (!selectedVersionId || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.prd.save(selectedVersionId, {
        title: editTitle.trim(),
        version: editVersion.trim(),
        sections: editSections
      })
      setPrd(next)
      setEditMode(false)
      setMessage('PRD 已保存并生成历史版本')
      await loadRevisions(selectedVersionId)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存 PRD 失败')
    } finally {
      setBusy(false)
    }
  }

  const captureScreenshots = async (): Promise<void> => {
    if (!selectedVersionId || capturing) return
    setCapturing(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.prd.captureScreenshots(selectedVersionId)
      setPrd(next)
      await loadScreenshots(selectedVersionId)
      setMessage('已根据当前版本最新原型更新线上页面截图')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '刷新 PRD 页面截图失败')
    } finally {
      setCapturing(false)
    }
  }

  useEffect(() => {
    if (!prd || !selectedVersionId || capturing) return
    if (prd.screenshots.length > 0) return
    const token = `${selectedVersionId}:${prd.id}`
    if (autoShotRef.current === token) return
    autoShotRef.current = token
    void captureScreenshots()
  }, [prd?.id, prd?.screenshots.length, selectedVersionId, capturing])

  const restore = async (revision: PrdRevision): Promise<void> => {
    if (!window.confirm(`确认回滚到 ${new Date(revision.updatedAt).toLocaleString('zh-CN')} 的版本？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.prd.restore(revision.id)
      setPrd(next)
      setEditMode(false)
      setHistoryOpen(false)
      setMessage('PRD 已回滚')
      await loadRevisions(selectedVersionId)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '回滚 PRD 失败')
    } finally {
      setBusy(false)
    }
  }

  const selectedRevision = revisions.find((revision) => revision.id === compareRevisionId) || null
  const openDetail = (versionId: string): void => {
    setSelectedVersionId(versionId)
    setView('detail')
    setMessage('')
    setError('')
  }

  const openCompare = (revisionId?: string): void => {
    const targetId = revisionId || compareRevisionId || revisions[0]?.id || ''
    if (!targetId) {
      setError('当前版本还没有历史版本可对比')
      return
    }
    setCompareRevisionId(targetId)
    setHistoryOpen(false)
    setCompareOpen(true)
  }

  const exportPrd = async (format: 'docx' | 'pdf' | 'md'): Promise<void> => {
    if (!prd || !selectedVersionId || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.delivery.exportDocument({ kind: 'prd', versionId: selectedVersionId, format })
      if (!result.canceled) setMessage(`PRD 已导出 ${format.toUpperCase()}：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出 PRD 失败')
    } finally {
      setBusy(false)
    }
  }

  const screenshotSectionIndex = useMemo(() => {
    if (!prd?.sections.length) return -1
    const placeholder = prd.sections.findIndex((section) => section.body.includes('[原型截图：'))
    if (placeholder >= 0) return placeholder
    const direct = prd.sections.findIndex((section) => /页面|原型|交互|界面|prototype/i.test(`${section.title}\n${section.body}`))
    if (direct >= 0) return direct
    const withShot = prd.sections.findIndex((section) => screenshots.some((shot) => section.body.includes(shot.requirementTitle) || section.body.includes(shot.screenTitle)))
    return withShot >= 0 ? withShot : 0
  }, [prd, screenshots])

  const headings = useMemo(() => {
    if (!prd) return []
    return prd.sections.flatMap((section, index) => {
      const key = section.id || `s-${index + 1}`
      return [
        { id: `prd-${key}`, text: section.title, level: 2 },
        ...extractMarkdownHeadings(section.body, `prd-${key}-`, 4)
      ]
    })
  }, [prd])

  const renderInlineScreenshot = (shot: PrdScreenshot & { dataUrl: string }): ReactNode => (
    <figure className="prd-inline-screenshot" key={shot.id}>
      <img src={shot.dataUrl} alt={`${shot.requirementTitle} · ${shot.screenTitle}`} />
      <figcaption>
        <strong>{shot.screenTitle}</strong>
        <small>{shot.requirementTitle}</small>
      </figcaption>
    </figure>
  )

  const renderSectionContent = (section: PrdSection, index: number): ReactNode => {
    const sectionShots = index === screenshotSectionIndex ? screenshots : []
    const idPrefix = `prd-${section.id || `s-${index + 1}`}-`
    if (!sectionShots.length) return <MarkdownContent content={section.body} idPrefix={idPrefix} />
    const used = new Set<string>()
    const parts: ReactNode[] = []
    let buffer: string[] = []
    const hasPlaceholders = section.body.includes('原型截图')
    const flush = (): void => {
      if (buffer.some((line) => line.trim())) {
        parts.push(<MarkdownContent content={buffer.join('\n')} idPrefix={idPrefix} key={`md-${index}-${parts.length}`} />)
      }
      buffer = []
    }
    for (const line of section.body.split('\n')) {
      const matchedShots = sectionShots.filter((shot) => !used.has(shot.id) && (
        hasPlaceholders
          ? line.includes('原型截图') && (line.includes(`[原型截图：${shot.requirementTitle}`) || line.includes(shot.requirementTitle) || line.includes(shot.screenTitle))
          : !line.trim().startsWith('#') && shot.screenTitle && line.includes(shot.screenTitle)
      ))
      if (matchedShots.length) {
        flush()
        for (const matched of matchedShots) {
          parts.push(renderInlineScreenshot(matched))
          used.add(matched.id)
        }
      } else {
        buffer.push(line)
      }
    }
    flush()
    for (const shot of sectionShots) {
      if (!used.has(shot.id)) parts.push(renderInlineScreenshot(shot))
    }
    return <div className="prd-section-flow">{parts}</div>
  }
  const diff = useMemo(() => {
    if (!prd || !selectedRevision) return []
    return diffLines(prdToLines(selectedRevision), prdToLines(prd))
  }, [prd, selectedRevision])
  const selectedVersion = versions.find((version) => version.id === selectedVersionId)
  const selectedVersionUnit = businessUnits.find((unit) => unit.id === selectedVersion?.businessUnitId)

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">{view === 'list' ? 'PRD STUDIO' : 'PRD DETAIL'}</div>
          <h1>{view === 'list' ? 'PRD 工坊' : `${selectedVersion?.label || prd?.version || ''} PRD`}</h1>
          <p className="subtle">
            {view === 'list'
              ? '按业务单元与版本维护 PRD：先选择业务单元，再查看该单元下的版本与 PRD 状态；进入详情后可分别使用更新 PRD、手动编辑、历史版本与版本对比。'
              : '当前版本的 PRD 详情；更新、编辑、历史版本与版本对比使用独立按钮与弹窗，线上截图随 PRD 正文展示。'}
          </p>
        </div>
        <div className="head-actions">
          {view === 'detail' ? (
            <button className="btn" type="button" onClick={() => { setView('list'); setMessage(''); setError('') }}>
              <ArrowLeft size={14} /> 返回版本列表
            </button>
          ) : null}
          <span className="tag purple">{versions.length} 个版本</span>
          {view === 'detail' && selectedVersion?.isCurrent ? <span className="tag green">当前版本</span> : null}
        </div>
      </div>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      {view === 'list' ? (
        <section className="panel prd-list-panel">
          <div className="panel-heading compact">
            <div>
              <div className="eyebrow">VERSION PRDS</div>
              <h3>版本列表</h3>
              <p>每个版本独立归属于自己的业务单元与一份 PRD；选择业务单元后只展示该单元下的版本，点击「详情」进入版本。</p>
            </div>
            <span className="tag gray">{scopedVersions.length} / {versions.length} 个版本</span>
          </div>
          <div className="prd-unit-filter">
            <label className="prd-unit-filter-label">
              <span>业务单元</span>
              <DropdownSelect
                value={unitFilter}
                options={unitOptions}
                onChange={(value) => {
                  setUnitFilter(value)
                  setMessage('')
                  setError('')
                }}
                ariaLabel="按业务单元筛选 PRD 版本"
              />
            </label>
            <span className="prd-unit-filter-summary">
              {unitFilter === 'all'
                ? `当前展示全部 ${versions.length} 个版本`
                : `当前单元 ${businessUnits.find((unit) => unit.id === unitFilter)?.name || '未选择'} · ${scopedVersions.length} 个版本`}
            </span>
          </div>
          <div className="prd-version-table">
            <div className="prd-version-head">
              <span>版本</span>
              <span>发布状态</span>
              <span>PRD 状态</span>
              <span>文档版本</span>
              <span>更新时间</span>
              <span>操作</span>
            </div>
            {scopedVersions.map((version) => {
              const doc = versionDocs[version.id]
              const unitName = businessUnits.find((unit) => unit.id === version.businessUnitId)?.name || '未归属业务单元'
              return (
                <div className="prd-version-row" key={version.id}>
                  <div className="prd-version-copy">
                    <strong>{version.label}</strong>
                    {version.isCurrent ? <span className="tag green">当前</span> : null}
                    <small>{unitName} · {version.date}</small>
                  </div>
                  <span className={`tag ${version.releaseStatus === '已上线' ? 'green' : version.releaseStatus === '开发中' ? 'orange' : 'gray'}`}>{version.releaseStatus || version.status}</span>
                  <span className={`tag ${doc ? 'navy' : 'gray'}`}>{docsLoading ? '加载中…' : doc ? '已生成' : '未生成'}</span>
                  <span className="prd-list-meta">{doc?.version || '—'}</span>
                  <span className="prd-list-meta">{formatDocTime(doc?.updatedAt || '--')}</span>
                  <div className="prd-list-actions">
                    <button className="btn tiny" type="button" onClick={() => openDetail(version.id)}>详情</button>
                  </div>
                </div>
              )
            })}
            {!versions.length ? <div className="empty-state">当前项目还没有版本。</div> : null}
            {versions.length > 0 && !scopedVersions.length ? (
              <div className="empty-state">
                {unitFilter === 'all' ? '当前项目还没有版本。' : '这个业务单元下还没有版本，请切换其他业务单元或全部业务单元。'}
              </div>
            ) : null}
          </div>
        </section>
      ) : (
        <section className="prd-document panel">
          {loading ? (
            <div className="empty-state"><RefreshCw size={18} className="spin" /> 正在加载 PRD</div>
          ) : prd ? (
            <>
              <div className="prd-document-head">
                <div>
                  <div className="eyebrow">VERSION PRD · {selectedVersionUnit?.name || '未归属业务单元'} · {selectedVersion?.label || prd.version}</div>
                  <h2>{prd.title}</h2>
                  <p>文档版本 {prd.version} · 更新于 {formatDocTime(prd.updatedAt)} · {revisions.length} 个历史版本</p>
                </div>
                <div className="prd-document-actions">
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportPrd('docx')}><Download size={13} /> Word</button>
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportPrd('pdf')}><Download size={13} /> PDF</button>
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportPrd('md')}><Download size={13} /> Markdown</button>
                  <button className="btn tiny" type="button" onClick={() => setUpdateOpen(true)}><RefreshCw size={13} /> 更新 PRD</button>
                  <button className="btn tiny" type="button" onClick={beginEdit}><Pencil size={13} /> 手动编辑</button>
                  <button className="btn tiny" type="button" onClick={() => setHistoryOpen(true)}><History size={13} /> 历史版本</button>
                  <button className="btn tiny" type="button" onClick={() => openCompare()}><GitCompare size={13} /> 版本对比</button>
                </div>
              </div>

              <div className="doc-reader-layout">
                <DocumentToc headings={headings} />
                <div className="prd-sections doc-reader-content">
                  {prd.sections.map((section, index) => (
                    <article className="prd-section" key={section.id}>
                      <div className="prd-section-head">
                        <h3 id={`prd-${section.id || `s-${index + 1}`}`}>{section.title}</h3>
                        {index === screenshotSectionIndex ? (
                          <button className="btn tiny" type="button" disabled={capturing} onClick={() => void captureScreenshots()}>
                            {capturing ? <RefreshCw size={12} className="spin" /> : <Camera size={12} />} 更新截图
                          </button>
                        ) : null}
                      </div>
                      {renderSectionContent(section, index)}
                    </article>
                  ))}
                </div>
              </div>

              <div className="docs-foot">
                <span>PRD 内容保存在工作空间 SQLite</span>
                <span>自动同步到项目文档 · 按业务单元 / 版本归类</span>
              </div>
            </>
          ) : (
            <div className="prd-empty">
              <div className="placeholder-icon"><Braces size={28} /></div>
              <h2>这个版本还没有 PRD</h2>
              <p>点击「更新 PRD」选择模板后生成 PRD 草稿，再进入手动编辑。</p>
              <button className="btn primary" type="button" disabled={busy} onClick={() => setUpdateOpen(true)}>
                <FilePlus2 size={15} /> 更新 PRD
              </button>
            </div>
          )}
        </section>
      )}

      <Modal
        open={updateOpen}
        title={prd ? '更新 PRD' : '生成 PRD'}
        eyebrow={`UPDATE PRD · ${selectedVersion?.label || ''}`}
        subtitle="本地模板生成：基于当前版本的需求、BRP、原型与代码库记忆同步 PRD，并刷新线上页面截图。需要强约束生成与交付校验时，请使用「交付中心」。"
        size="md"
        onClose={() => setUpdateOpen(false)}
        footer={(
          <>
            <button className="btn" type="button" onClick={() => setUpdateOpen(false)}>取消</button>
            <button className="btn primary" type="button" disabled={busy} onClick={() => void generate()}>
              {busy ? <RefreshCw size={14} className="spin" /> : <FilePlus2 size={14} />} {prd ? '确认更新 PRD' : '生成 PRD 草稿'}
            </button>
          </>
        )}
      >
        <div className="prd-update-view">
          <p className="prd-update-note">此入口是本地模板拼装，不调用模型。更新会基于当前版本的最新需求、BRP、原型与代码库记忆重新生成 PRD 章节，并保留已有线上截图；当前内容会先记录为历史版本，可对比或回滚。需要按版本上下文与强约束生成标准草稿时，请前往「交付中心」。</p>
          <label className="prd-template-select">
            <span>PRD 模板</span>
            <select value={template} onChange={(event) => setTemplate(event.target.value)}>
              {TEMPLATES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
        </div>
      </Modal>

      <Modal
        open={editMode}
        title="手动编辑 PRD"
        eyebrow={`EDIT PRD · ${selectedVersion?.label || prd?.version || ''}`}
        subtitle="编辑标题、文档版本与章节内容；保存后会生成新的历史版本。"
        size="xl"
        onClose={() => setEditMode(false)}
        footer={(
          <>
            <button className="btn" type="button" onClick={() => setEditMode(false)}>取消</button>
            <button className="btn primary" type="button" disabled={busy} onClick={() => void save()}>
              {busy ? <RefreshCw size={13} className="spin" /> : <Save size={13} />} 保存 PRD
            </button>
          </>
        )}
      >
        <div className="prd-edit-meta">
          <input value={editTitle} onChange={(event) => setEditTitle(event.target.value)} placeholder="PRD 标题" />
          <input value={editVersion} onChange={(event) => setEditVersion(event.target.value)} placeholder="文档版本" />
        </div>
        <div className="prd-editor">
          {editSections.map((section, index) => (
            <div className="prd-editor-section" key={section.id || index}>
              <div className="prd-editor-section-head">
                <input value={section.title} onChange={(event) => updateSection(index, { title: event.target.value })} placeholder="章节标题" />
                <button className="icon-btn" type="button" title="删除章节" onClick={() => setEditSections((current) => current.filter((_, sectionIndex) => sectionIndex !== index))}><Trash2 size={13} /></button>
              </div>
              <textarea value={section.body} onChange={(event) => updateSection(index, { body: event.target.value })} rows={5} placeholder="章节内容" />
            </div>
          ))}
          <button className="btn small" type="button" onClick={() => setEditSections((current) => [...current, { id: `s-${Date.now()}`, title: `${current.length + 1}. 新章节`, body: '' }])}><Plus size={13} /> 新增章节</button>
        </div>
      </Modal>

      <Modal
        open={historyOpen}
        title="历史版本"
        eyebrow={`PRD HISTORY · ${selectedVersion?.label || ''}`}
        subtitle="查看该版本 PRD 的保存历史；可对比当前版本或回滚到历史版本。"
        size="lg"
        onClose={() => setHistoryOpen(false)}
      >
        {revisions.length ? (
          <div className="prd-revision-list">
            {revisions.map((revision, index) => (
              <div className="prd-revision-row" key={revision.id}>
                <span className="tag navy">v{revisions.length - index}</span>
                <div className="prd-revision-copy">
                  <strong>{revision.title}</strong>
                  <small>{new Date(revision.updatedAt).toLocaleString('zh-CN')} · {revision.source}</small>
                </div>
                <button className="btn tiny" type="button" onClick={() => openCompare(revision.id)}><GitCompare size={12} /> 对比</button>
                <button className="btn tiny" type="button" onClick={() => void restore(revision)}><RotateCcw size={12} /> 回滚</button>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-state">还没有历史版本。</div>
        )}
      </Modal>

      <Modal
        open={compareOpen}
        title="PRD 版本对比"
        eyebrow={selectedRevision ? `DIFF · ${new Date(selectedRevision.updatedAt).toLocaleString('zh-CN')} → 当前` : 'DIFF'}
        subtitle="绿色为当前版本新增，橙色为历史版本被移除或替换的内容。"
        size="xl"
        onClose={() => setCompareOpen(false)}
      >
        {revisions.length ? (
          <>
            <div className="prd-compare-toolbar">
              <label className="form-field">
                <span>对比历史版本</span>
                <select value={compareRevisionId} onChange={(event) => setCompareRevisionId(event.target.value)}>
                  {revisions.map((revision, index) => (
                    <option key={revision.id} value={revision.id}>v{revisions.length - index} · {new Date(revision.updatedAt).toLocaleString('zh-CN')} · {revision.source}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="prd-diff">
              <div className="prd-diff-lines">
                {diff.map((line, index) => (
                  <div className={`prd-diff-line ${line.type}`} key={index}>
                    <span>{line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}</span>
                    <code>{line.text || ' '}</code>
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          <div className="empty-state">当前版本还没有历史版本可对比。</div>
        )}
      </Modal>

    </>
  )
}

function prdToLines(prd: { title: string; version: string; sections: PrdSection[] }): string[] {
  return [
    `# ${prd.title}`,
    `文档版本：${prd.version}`,
    ...prd.sections.flatMap((section) => [`## ${section.title}`, ...section.body.split('\n')])
  ]
}

function formatDocTime(value: string): string {
  if (!value || value === '--') return '—'
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('zh-CN') : value
}

function diffLines(before: string[], after: string[]): Array<{ type: 'same' | 'add' | 'remove'; text: string }> {
  const rows = before.length
  const cols = after.length
  const table = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0))
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let col = cols - 1; col >= 0; col -= 1) {
      table[row][col] = before[row] === after[col]
        ? table[row + 1][col + 1] + 1
        : Math.max(table[row + 1][col], table[row][col + 1])
    }
  }
  const result: Array<{ type: 'same' | 'add' | 'remove'; text: string }> = []
  let row = 0
  let col = 0
  while (row < rows && col < cols) {
    if (before[row] === after[col]) {
      result.push({ type: 'same', text: before[row] })
      row += 1
      col += 1
    } else if (table[row + 1][col] >= table[row][col + 1]) {
      result.push({ type: 'remove', text: before[row] })
      row += 1
    } else {
      result.push({ type: 'add', text: after[col] })
      col += 1
    }
  }
  while (row < rows) result.push({ type: 'remove', text: before[row++] })
  while (col < cols) result.push({ type: 'add', text: after[col++] })
  return result
}
