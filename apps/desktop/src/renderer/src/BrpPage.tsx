import { ArrowLeft, BookText, Check, Download, FilePlus2, GitCompare, History, Pencil, RefreshCw, RotateCcw, Save } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { BootstrapData, DocumentRevision, DocumentSummary } from '../../shared/types'
import Modal from './Modal'
import MarkdownContent from './MarkdownContent'
import DocumentToc from './DocumentToc'
import { extractMarkdownHeadings } from '../../shared/markdownOutline'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

function brpToLines(doc: { title: string; content: string }): string[] {
  return [`# ${doc.title}`, ...doc.content.split(/\r?\n/)]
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

function stripLeadingTitle(content: string): string {
  return content.replace(/^#\s+[^\n]*\n+/, '')
}

function formatDocTime(value: string): string {
  if (!value) return '—'
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : value
}

export default function BrpPage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const { versions } = bootstrap
  const project = bootstrap.project!
  const initialVersion = versions.find((version) => version.id === project.currentVersionId) || versions.find((version) => version.isCurrent) || versions[0]
  const [view, setView] = useState<'list' | 'detail'>('list')
  const [selectedVersionId, setSelectedVersionId] = useState(initialVersion?.id || '')
  const [doc, setDoc] = useState<DocumentSummary | null>(null)
  const [revisions, setRevisions] = useState<DocumentRevision[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editMode, setEditMode] = useState(false)
  const [editTitle, setEditTitle] = useState('')
  const [editContent, setEditContent] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [versionDocs, setVersionDocs] = useState<Record<string, DocumentSummary | null>>({})
  const [docsLoading, setDocsLoading] = useState(false)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [compareOpen, setCompareOpen] = useState(false)
  const [compareRevisionId, setCompareRevisionId] = useState('')

  const selectedVersion = versions.find((version) => version.id === selectedVersionId)
  const selectedRevision = revisions.find((revision) => revision.id === compareRevisionId) || null
  const headings = useMemo(() => doc ? extractMarkdownHeadings(stripLeadingTitle(doc.content), 'brp-') : [], [doc])
  const diff = useMemo(() => {
    if (!doc || !selectedRevision) return []
    return diffLines(brpToLines(selectedRevision), brpToLines(doc))
  }, [doc, selectedRevision])

  const loadRevisions = async (documentId: string): Promise<void> => {
    if (!documentId) {
      setRevisions([])
      return
    }
    setRevisions(await window.workbench.documents.versions(documentId))
  }

  useEffect(() => {
    if (view !== 'list') return
    let cancelled = false
    setDocsLoading(true)
    Promise.all(versions.map(async (version) => {
      try {
        return [version.id, await window.workbench.brp.get(version.id)] as const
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

  useEffect(() => {
    if (view !== 'detail') return
    if (!selectedVersionId) {
      setDoc(null)
      setRevisions([])
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setEditMode(false)
    setUpdateOpen(false)
    setHistoryOpen(false)
    setCompareOpen(false)
    setCompareRevisionId('')
    window.workbench.brp.get(selectedVersionId)
      .then(async (next) => {
        if (cancelled) return
        setDoc(next)
        if (next) {
          try {
            const list = await window.workbench.documents.versions(next.id)
            if (!cancelled) setRevisions(list)
          } catch {
            if (!cancelled) setRevisions([])
          }
        } else {
          setRevisions([])
        }
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : '加载 BRP 失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedVersionId, view])

  const openDetail = (versionId: string): void => {
    setSelectedVersionId(versionId)
    setView('detail')
    setMessage('')
    setError('')
  }

  const generate = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.brp.generate(selectedVersionId || undefined)
      setDoc(next)
      if (next.versionId) setSelectedVersionId(next.versionId)
      setUpdateOpen(false)
      await loadRevisions(next.id)
      setMessage('已生成 BRP 草稿，并自动保存到项目文档')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '生成 BRP 失败')
    } finally {
      setBusy(false)
    }
  }

  const beginEdit = (): void => {
    if (!doc) return
    setEditMode(true)
    setEditTitle(doc.title)
    setEditContent(doc.content)
    setMessage('')
    setError('')
  }

  const save = async (): Promise<void> => {
    if (busy || !editContent.trim()) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.brp.save(selectedVersionId || undefined, {
        title: editTitle.trim(),
        content: editContent
      })
      setDoc(next)
      setEditMode(false)
      await loadRevisions(next.id)
      setMessage('BRP 已保存并同步到项目文档')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存 BRP 失败')
    } finally {
      setBusy(false)
    }
  }

  const restore = async (revision: DocumentRevision): Promise<void> => {
    if (!window.confirm(`确认回滚到 ${new Date(revision.createdAt).toLocaleString('zh-CN')} 的 BRP 版本？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.documents.restoreVersion(revision.id)
      setDoc(next)
      setHistoryOpen(false)
      await loadRevisions(next.id)
      setMessage('BRP 已回滚到历史版本')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '回滚 BRP 失败')
    } finally {
      setBusy(false)
    }
  }

  const exportBrp = async (format: 'docx' | 'pdf' | 'md'): Promise<void> => {
    if (!doc || !selectedVersionId || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.delivery.exportDocument({ kind: 'brp', versionId: selectedVersionId, format })
      if (!result.canceled) setMessage(`BRP 已导出 ${format.toUpperCase()}：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出 BRP 失败')
    } finally {
      setBusy(false)
    }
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

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">{view === 'list' ? 'BRP · BUSINESS REQUIREMENT PROPOSAL' : 'BRP DETAIL'}</div>
          <h1>{view === 'list' ? 'BRP' : `${selectedVersion?.label || ''} BRP`}</h1>
          <p className="subtle">
            {view === 'list'
              ? 'BRP 是当前版本的纯文字业务需求描述，不包含页面截图；版本列表展示 BRP 状态，进入详情后可更新、手动编辑、查看历史版本与对比。'
              : '当前版本的 BRP 详情；更新、手动编辑、历史版本与版本对比均使用独立按钮与弹窗。'}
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
              <div className="eyebrow">VERSION BRPS</div>
              <h3>版本列表</h3>
              <p>每个版本独立维护一份 BRP；点击「详情」进入版本，所有操作都在详情页通过独立按钮完成。</p>
            </div>
            <span className="tag gray">{versions.length} 个版本</span>
          </div>
          <div className="prd-version-table">
            <div className="prd-version-head brp-version-head">
              <span>版本</span>
              <span>发布状态</span>
              <span>BRP 状态</span>
              <span>更新时间</span>
              <span>操作</span>
            </div>
            {versions.map((version) => {
              const currentDoc = versionDocs[version.id]
              return (
                <div className="prd-version-row brp-version-row" key={version.id}>
                  <div className="prd-version-copy">
                    <strong>{version.label}</strong>
                    {version.isCurrent ? <span className="tag green">当前</span> : null}
                    <small>{version.date}</small>
                  </div>
                  <span className={`tag ${version.releaseStatus === '已上线' ? 'green' : version.releaseStatus === '开发中' ? 'orange' : 'gray'}`}>{version.releaseStatus || version.status}</span>
                  <span className={`tag ${currentDoc ? 'navy' : 'gray'}`}>{docsLoading ? '加载中…' : currentDoc ? '已生成' : '未生成'}</span>
                  <span className="prd-list-meta">{formatDocTime(currentDoc?.updatedAt || '')}</span>
                  <div className="prd-list-actions">
                    <button className="btn tiny" type="button" onClick={() => openDetail(version.id)}>详情</button>
                  </div>
                </div>
              )
            })}
            {!versions.length ? <div className="empty-state">当前项目还没有版本。</div> : null}
          </div>
        </section>
      ) : (
        <section className="prd-document panel">
          {loading ? (
            <div className="empty-state"><RefreshCw size={18} className="spin" /> 正在加载 BRP</div>
          ) : doc ? (
            <>
              <div className="prd-document-head">
                <div>
                  <div className="eyebrow">VERSION BRP · {selectedVersion?.label || '当前版本'}</div>
                  <h2>{doc.title}</h2>
                  <p>纯文字版本描述 · 更新于 {formatDocTime(doc.updatedAt)} · {revisions.length} 个历史版本</p>
                </div>
                <div className="prd-document-actions">
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportBrp('docx')}><Download size={13} /> Word</button>
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportBrp('pdf')}><Download size={13} /> PDF</button>
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportBrp('md')}><Download size={13} /> Markdown</button>
                  <button className="btn tiny" type="button" onClick={() => setUpdateOpen(true)}><RefreshCw size={13} /> 更新 BRP</button>
                  <button className="btn tiny" type="button" onClick={beginEdit}><Pencil size={13} /> 手动编辑</button>
                  <button className="btn tiny" type="button" onClick={() => setHistoryOpen(true)}><History size={13} /> 历史版本</button>
                  <button className="btn tiny" type="button" onClick={() => openCompare()}><GitCompare size={13} /> 版本对比</button>
                </div>
              </div>
              <div className="doc-reader-layout">
                <DocumentToc headings={headings} />
                <div className="brp-content doc-reader-content">
                  <MarkdownContent content={stripLeadingTitle(doc.content)} idPrefix="brp-" />
                </div>
              </div>
              <div className="docs-foot">
                <span>BRP 为纯文字版本描述，不包含截图</span>
                <span>自动保存在项目文档 · 按业务单元 / 版本归类</span>
              </div>
            </>
          ) : (
            <div className="prd-empty">
              <div className="placeholder-icon"><BookText size={28} /></div>
              <h2>这个版本还没有 BRP</h2>
              <p>BRP 是当前版本的纯文字业务需求描述，生成后会自动保存到项目文档。</p>
              <button className="btn primary" type="button" disabled={busy} onClick={() => setUpdateOpen(true)}>
                <FilePlus2 size={15} /> 更新 BRP
              </button>
            </div>
          )}
        </section>
      )}

      <Modal
        open={updateOpen}
        title={doc ? '更新 BRP' : '生成 BRP'}
        eyebrow={`UPDATE BRP · ${selectedVersion?.label || ''}`}
        subtitle="本地模板生成：基于当前版本的需求、业务单元与项目资料同步 BRP；重新生成会覆盖当前手动修改，历史版本保留在项目文档历史中。需要强约束生成与交付校验时，请使用「交付中心」。"
        size="md"
        onClose={() => setUpdateOpen(false)}
        footer={(
          <>
            <button className="btn" type="button" onClick={() => setUpdateOpen(false)}>取消</button>
            <button className="btn primary" type="button" disabled={busy} onClick={() => void generate()}>
              {busy ? <RefreshCw size={14} className="spin" /> : <FilePlus2 size={14} />} {doc ? '确认更新 BRP' : '生成 BRP 草稿'}
            </button>
          </>
        )}
      >
        <p className="prd-update-note">此入口是本地模板拼装，不调用模型。BRP 是版本级纯文字业务需求描述，不包含页面截图；更新后会同步到项目文档并生成历史版本。需要按版本上下文与强约束生成标准草稿时，请前往「交付中心」。</p>
      </Modal>

      <Modal
        open={editMode}
        title="手动编辑 BRP"
        eyebrow={`EDIT BRP · ${selectedVersion?.label || ''}`}
        subtitle="BRP 只保留文字描述；保存后自动同步到项目文档并保留文档历史版本。"
        size="xl"
        onClose={() => setEditMode(false)}
        footer={(
          <>
            <button className="btn" type="button" onClick={() => setEditMode(false)}>取消</button>
            <button className="btn primary" type="button" disabled={busy || !editContent.trim()} onClick={() => void save()}>
              {busy ? <RefreshCw size={13} className="spin" /> : <Save size={13} />} 保存 BRP
            </button>
          </>
        )}
      >
        <div className="prd-edit-meta">
          <input value={editTitle} onChange={(event) => setEditTitle(event.target.value)} placeholder="BRP 标题" />
        </div>
        <div className="prd-editor">
          <textarea
            className="brp-editor"
            value={editContent}
            onChange={(event) => setEditContent(event.target.value)}
            rows={22}
            placeholder="输入当前版本的业务需求文字描述"
          />
        </div>
      </Modal>

      <Modal
        open={historyOpen}
        title="历史版本"
        eyebrow={`BRP HISTORY · ${selectedVersion?.label || ''}`}
        subtitle="查看该版本 BRP 的保存历史；可对比当前版本或回滚到历史版本。"
        size="lg"
        onClose={() => setHistoryOpen(false)}
      >
        {revisions.length ? (
          <div className="prd-revision-list">
            {revisions.map((revision) => (
              <div className="prd-revision-row" key={revision.id}>
                <span className="tag navy">v{revision.versionNo}</span>
                <div className="prd-revision-copy">
                  <strong>{revision.title}</strong>
                  <small>{new Date(revision.createdAt).toLocaleString('zh-CN')} · {revision.source}</small>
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
        title="BRP 版本对比"
        eyebrow={selectedRevision ? `DIFF · ${new Date(selectedRevision.createdAt).toLocaleString('zh-CN')} → 当前` : 'DIFF'}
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
                  {revisions.map((revision) => (
                    <option key={revision.id} value={revision.id}>v{revision.versionNo} · {new Date(revision.createdAt).toLocaleString('zh-CN')} · {revision.source}</option>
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
