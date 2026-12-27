import { BookOpen, Check, Eye, EyeOff, FolderOpen, RefreshCw, Search, Upload } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BootstrapData, DocumentSummary, KnowledgeIndexStatus, KnowledgeSearchHit } from '../../shared/types'
import Modal from './Modal'
import MarkdownContent from './MarkdownContent'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

export default function KnowledgePage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const [docs, setDocs] = useState<DocumentSummary[]>(bootstrap.documents)
  const [query, setQuery] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [uploading, setUploading] = useState(false)
  const [status, setStatus] = useState<KnowledgeIndexStatus>({ documentCount: 0, chunkCount: 0, indexedAt: '' })
  const [reindexing, setReindexing] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [hits, setHits] = useState<KnowledgeSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerIds, setPickerIds] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)
  const [testOpen, setTestOpen] = useState(false)

  useEffect(() => {
    setDocs(bootstrap.documents)
  }, [bootstrap.documents])

  useEffect(() => {
    window.workbench.knowledge.status().then(setStatus).catch(() => undefined)
  }, [bootstrap.documents])

  const sources = docs.filter((doc) => doc.enabled)
  const available = docs.filter((doc) => !doc.enabled)
  const keyword = query.trim().toLowerCase()
  const filteredSources = sources.filter((doc) => {
    if (!keyword) return true
    return [doc.title, doc.type, doc.content].some((value) => value.toLowerCase().includes(keyword))
  })
  const pickerKeyword = pickerQuery.trim().toLowerCase()
  const pickerDocs = available.filter((doc) => {
    if (!pickerKeyword) return true
    return [doc.title, doc.type, doc.content].some((value) => value.toLowerCase().includes(pickerKeyword))
  })

  const refresh = async (): Promise<void> => {
    await onRefresh()
    setStatus(await window.workbench.knowledge.status())
  }

  const upload = async (): Promise<void> => {
    if (uploading) return
    setUploading(true)
    setMessage('')
    setError('')
    try {
      const imported = await window.workbench.documents.import({ enabled: true })
      if (imported.length) {
        setMessage(`已上传 ${imported.length} 份文件并加入知识库`)
        await refresh()
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '上传文件失败')
    } finally {
      setUploading(false)
    }
  }

  const removeSource = async (doc: DocumentSummary): Promise<void> => {
    if (busyId) return
    setBusyId(doc.id)
    setMessage('')
    setError('')
    try {
      const next = await window.workbench.documents.update(doc.id, { enabled: false })
      setDocs((current) => current.map((item) => item.id === next.id ? next : item))
      setMessage(`已移出知识库：${next.title}（仍保留在项目文档中）`)
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '移出知识库失败')
    } finally {
      setBusyId('')
    }
  }

  const openPicker = (): void => {
    setPickerQuery('')
    setPickerIds(new Set())
    setPickerOpen(true)
  }

  const togglePicker = (documentId: string): void => {
    setPickerIds((current) => {
      const next = new Set(current)
      if (next.has(documentId)) next.delete(documentId)
      else next.add(documentId)
      return next
    })
  }

  const addSelected = async (): Promise<void> => {
    if (adding || pickerIds.size === 0) return
    setAdding(true)
    setMessage('')
    setError('')
    try {
      const selectedIds = Array.from(pickerIds)
      for (const documentId of selectedIds) {
        await window.workbench.documents.update(documentId, { enabled: true })
      }
      setMessage(`已将 ${selectedIds.length} 份文档加入知识库`)
      setPickerOpen(false)
      setPickerIds(new Set())
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '加入知识库失败')
    } finally {
      setAdding(false)
    }
  }

  const reindex = async (): Promise<void> => {
    if (reindexing) return
    setReindexing(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.knowledge.reindex()
      setStatus(next)
      setMessage(`索引完成：${next.documentCount} 份知识来源，${next.chunkCount} 个片段`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '重建索引失败')
    } finally {
      setReindexing(false)
    }
  }

  const search = async (): Promise<void> => {
    if (!searchText.trim() || searching) return
    setSearching(true)
    setError('')
    try {
      setHits(await window.workbench.knowledge.search(searchText.trim()))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '检索失败')
    } finally {
      setSearching(false)
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">KNOWLEDGE BASE</div>
          <h1>知识库</h1>
          <p className="subtle">知识库是项目文档的检索层：可以上传文件，也可以从已有项目文档中选择知识来源；未选中的文档不会参与 AI 检索。</p>
        </div>
        <div className="head-actions">
          <span className="tag navy"><BookOpen size={13} /> {sources.length} 份知识来源</span>
          <button className="btn" type="button" disabled={uploading} onClick={() => void upload()}>
            {uploading ? <RefreshCw size={14} className="spin" /> : <Upload size={14} />}
            上传文件
          </button>
          <button className="btn" type="button" onClick={openPicker}>
            <FolderOpen size={14} />
            从项目文档选择
          </button>
          <button className="btn primary" type="button" disabled={reindexing} onClick={() => void reindex()}>
            {reindexing ? <RefreshCw size={14} className="spin" /> : <RefreshCw size={14} />}
            重建索引
          </button>
        </div>
      </div>

      <div className="knowledge-stats">
        <div className="panel stat-card"><strong>{docs.length}</strong><span>项目文档</span><small>当前项目全部文档</small></div>
        <div className="panel stat-card"><strong>{sources.length}</strong><span>知识来源</span><small>已启用并参与检索</small></div>
        <div className="panel stat-card"><strong>{available.length}</strong><span>可加入文档</span><small>尚未加入知识库</small></div>
        <div className="panel stat-card"><strong>{status.chunkCount}</strong><span>索引片段</span><small>{status.indexedAt ? `索引于 ${status.indexedAt.slice(0, 19).replace('T', ' ')}` : '尚未建立索引'}</small></div>
      </div>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <section className="panel knowledge-panel">
        <div className="panel-heading compact">
          <div>
            <div className="eyebrow">KNOWLEDGE SOURCES</div>
            <h3>知识来源</h3>
          </div>
          <div className="knowledge-panel-actions">
            <button className="btn tiny" type="button" onClick={() => setTestOpen(true)}>
              <Search size={12} /> 本地检索测试
            </button>
            <span className="tag gray">{filteredSources.length} 份</span>
          </div>
        </div>
        <div className="docs-search knowledge-search">
          <Search size={14} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索知识来源" />
        </div>
        <div className="knowledge-list">
          {filteredSources.map((doc) => (
            <div className={`knowledge-row enabled`} key={doc.id}>
              <span className="docs-type-badge">{doc.type.slice(0, 1)}</span>
              <div className="knowledge-copy">
                <strong>{doc.title}</strong>
                <small>{doc.type} · {doc.updatedAt} · {doc.content.length} 字符</small>
              </div>
              <span className="tag gray">{doc.status}</span>
              <button className="btn tiny" type="button" disabled={busyId === doc.id} onClick={() => void removeSource(doc)}>
                {busyId === doc.id ? <RefreshCw size={12} className="spin" /> : <EyeOff size={12} />}
                移出知识库
              </button>
            </div>
          ))}
          {filteredSources.length === 0 ? (
            <div className="empty-state">
              还没有知识来源。可以点击「上传文件」，或从项目文档中选择已有文件加入知识库。
            </div>
          ) : null}
        </div>
        <div className="knowledge-note">知识来源来自项目文档；移出知识库只停用检索，不会删除原文档。当前使用本地哈希嵌入做分块与检索测试。</div>
      </section>

      <Modal
        open={pickerOpen}
        title="从项目文档选择知识来源"
        eyebrow="SELECT KNOWLEDGE SOURCES"
        subtitle="选择的文档会加入知识库并参与 AI 检索，仍保留在项目文档中。"
        size="lg"
        onClose={() => { if (!adding) setPickerOpen(false) }}
        footer={(
          <>
            <button className="btn" type="button" disabled={adding} onClick={() => setPickerOpen(false)}>取消</button>
            <button className="btn primary" type="button" disabled={adding || pickerIds.size === 0} onClick={() => void addSelected()}>
              {adding ? <RefreshCw size={14} className="spin" /> : <Check size={14} />}
              加入知识库（{pickerIds.size}）
            </button>
          </>
        )}
      >
        <div className="docs-search knowledge-picker-search">
          <Search size={14} />
          <input value={pickerQuery} onChange={(event) => setPickerQuery(event.target.value)} placeholder="搜索标题、类型或正文" />
        </div>
        <div className="knowledge-picker-list">
          {pickerDocs.map((doc) => (
            <label className={`knowledge-picker-row ${pickerIds.has(doc.id) ? 'selected' : ''}`} key={doc.id}>
              <input type="checkbox" checked={pickerIds.has(doc.id)} onChange={() => togglePicker(doc.id)} />
              <span className="docs-type-badge">{doc.type.slice(0, 1)}</span>
              <span className="knowledge-copy">
                <strong>{doc.title}</strong>
                <small>{doc.type} · {doc.status} · {doc.content.length} 字符</small>
              </span>
            </label>
          ))}
          {pickerDocs.length === 0 ? (
            <div className="empty-state">所有项目文档都已加入知识库</div>
          ) : null}
        </div>
      </Modal>

      <Modal
        open={testOpen}
        title="本地检索测试"
        eyebrow="LOCAL RETRIEVAL TEST"
        subtitle="使用本地哈希嵌入测试知识来源检索，不调用外部模型。"
        size="lg"
        onClose={() => setTestOpen(false)}
        footer={<button className="btn" type="button" onClick={() => setTestOpen(false)}>关闭</button>}
      >
        <div className="knowledge-test-modal">
          <div className="knowledge-test-meta">
            <span className="tag gray">本地哈希嵌入 · 384 维</span>
            <span>当前参与检索：{sources.length} 份知识来源</span>
          </div>
          <div className="knowledge-search-row">
            <div className="docs-search">
              <Search size={14} />
              <input
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') void search() }}
                placeholder="输入问题，测试知识检索"
              />
            </div>
            <button className="btn" type="button" disabled={searching || !searchText.trim()} onClick={() => void search()}>
              {searching ? <RefreshCw size={14} className="spin" /> : <Search size={14} />}
              检索
            </button>
          </div>
          <div className="knowledge-hits">
            {hits.map((hit, index) => (
              <div className="knowledge-hit" key={`${hit.documentId}-${hit.chunkIndex}`}>
                <div className="knowledge-hit-head">
                  <span className="tag navy">[{index + 1}] {hit.documentTitle}</span>
                  <small>片段 {hit.chunkIndex + 1} · 相似度 {hit.score.toFixed(3)}</small>
                </div>
                <div className="knowledge-hit-content">
                  <MarkdownContent content={hit.content} />
                </div>
              </div>
            ))}
            {!searching && hits.length === 0 && !searchText.trim() ? <div className="empty-state">输入问题后点击检索，查看命中的知识片段。</div> : null}
            {searchText.trim() && !searching && hits.length === 0 ? <div className="empty-state">没有检索到相关内容</div> : null}
          </div>
        </div>
      </Modal>
    </>
  )
}
