import {
  BookOpenText,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitCompare,
  History,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { BootstrapData, DocumentFolder, DocumentRevision, DocumentSummary } from '../../shared/types'
import Modal from './Modal'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
  focusDocumentId?: string
}

const DOC_TYPES = ['会议', '需求', 'PRD', 'BRP', '原型', '设计', '验收', '规则', '风险报告', '文档', '代码', '项目']
const DOC_STATUSES = ['草稿', '已确认']
const ROOT_FOLDER_KEY = '__root__'

export default function DocsPage({ bootstrap, onRefresh, focusDocumentId }: Props): React.JSX.Element {
  const [docs, setDocs] = useState(bootstrap.documents)
  const [folders, setFolders] = useState(bootstrap.documentFolders)
  const [selectedId, setSelectedId] = useState(bootstrap.documents[0]?.id || '')
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [docFormMode, setDocFormMode] = useState<'create' | 'edit' | null>(null)
  const [title, setTitle] = useState('')
  const [type, setType] = useState('会议')
  const [status, setStatus] = useState('草稿')
  const [content, setContent] = useState('')
  const [docFolderId, setDocFolderId] = useState('')
  const [folderFormMode, setFolderFormMode] = useState<'create' | 'rename' | null>(null)
  const [editingFolderId, setEditingFolderId] = useState('')
  const [folderName, setFolderName] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [versions, setVersions] = useState<DocumentRevision[]>([])
  const [compareVersionId, setCompareVersionId] = useState('')
  const [draggedFolderId, setDraggedFolderId] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [filePreview, setFilePreview] = useState<{ mimeType: string; dataUrl: string } | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set())
  const handledFocusDocumentRef = useRef('')

  const keyword = query.trim().toLowerCase()
  const visibleDocs = keyword
    ? docs.filter((doc) => [doc.title, doc.type, doc.content].some((value) => value.toLowerCase().includes(keyword)))
    : docs.filter((doc) => (doc.folderId || null) === selectedFolderId)
  const childFolders = folders.filter((folder) => (folder.parentId || null) === selectedFolderId)
  const selected = visibleDocs.find((doc) => doc.id === selectedId) || visibleDocs[0] || null
  const selectedDocId = selected?.id || ''
  const currentFolder = selectedFolderId ? folders.find((folder) => folder.id === selectedFolderId) || null : null
  const folderCrumbs = folderAncestors(folders, selectedFolderId)
  const topFolders = folders.some((folder) => !folder.parentId)
  const rootCollapsed = collapsedFolders.has(ROOT_FOLDER_KEY)

  useEffect(() => {
    setDocs(bootstrap.documents)
    setFolders(bootstrap.documentFolders)
  }, [bootstrap.documents, bootstrap.documentFolders])

  useEffect(() => {
    if (selectedFolderId && !bootstrap.documentFolders.some((folder) => folder.id === selectedFolderId)) {
      setSelectedFolderId(null)
    }
  }, [bootstrap.documentFolders, selectedFolderId])

  useEffect(() => {
    if (!focusDocumentId) return
    if (handledFocusDocumentRef.current === focusDocumentId) return
    const document = bootstrap.documents.find((doc) => doc.id === focusDocumentId)
    if (!document) return
    handledFocusDocumentRef.current = focusDocumentId
    setSelectedId(document.id)
    setSelectedFolderId(document.folderId || null)
    setQuery('')
    setCollapsedFolders((current) => {
      const next = new Set(current)
      next.delete(ROOT_FOLDER_KEY)
      let cursor = document.folderId || null
      while (cursor) {
        next.delete(cursor)
        const folder = folders.find((item) => item.id === cursor)
        cursor = folder?.parentId || null
      }
      return next
    })
  }, [focusDocumentId, bootstrap.documents, folders])

  useEffect(() => {
    if (!selectedDocId) {
      setVersions([])
      return
    }
    let cancelled = false
    window.workbench.documents.versions(selectedDocId).then((next) => {
      if (!cancelled) setVersions(next)
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [selectedDocId])

  useEffect(() => {
    setFilePreview(null)
    setPreviewOpen(false)
    setPreviewLoading(false)
    setPreviewError('')
  }, [selectedDocId])

  const beginCreateDoc = (): void => {
    setDocFormMode('create')
    setTitle('')
    setType('会议')
    setStatus('草稿')
    setContent('')
    setDocFolderId(selectedFolderId || '')
    setError('')
    setMessage('')
  }

  const beginEditDoc = (): void => {
    if (!selected) return
    setDocFormMode('edit')
    setTitle(selected.title)
    setType(selected.type)
    setStatus(selected.status)
    setContent(selected.content)
    setDocFolderId(selected.folderId || '')
    setError('')
    setMessage('')
  }

  const saveDoc = async (): Promise<void> => {
    if (!title.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if (docFormMode === 'edit' && selected) {
        const next = await window.workbench.documents.update(selected.id, {
          title: title.trim(),
          type,
          status,
          content,
          folderId: docFolderId || null
        })
        setDocs((current) => current.map((doc) => doc.id === next.id ? next : doc))
        setSelectedId(next.id)
        setVersions(await window.workbench.documents.versions(next.id))
        setMessage('文档已保存')
      } else {
        const created = await window.workbench.documents.create({
          title: title.trim(),
          type,
          status,
          content,
          folderId: docFolderId || null
        })
        setDocs((current) => [...current, created])
        setSelectedId(created.id)
        setMessage('文档已创建')
      }
      setDocFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存文档失败')
    } finally {
      setBusy(false)
    }
  }

  const deleteDoc = async (): Promise<void> => {
    if (!selected || busy) return
    if (!window.confirm(`确认删除文档「${selected.title}」？需求中的关联也会一起移除。`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.workbench.documents.remove(selected.id)
      const remaining = docs.filter((doc) => doc.id !== selected.id)
      setDocs(remaining)
      setSelectedId(remaining[0]?.id || '')
      setDocFormMode(null)
      setMessage('文档已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除文档失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleDocEnabled = async (): Promise<void> => {
    if (!selected || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.documents.update(selected.id, { enabled: !selected.enabled })
      setDocs((current) => current.map((doc) => doc.id === next.id ? next : doc))
      setMessage(next.enabled ? '文档已加入知识库' : '文档已移出知识库')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '切换文档状态失败')
    } finally {
      setBusy(false)
    }
  }

  const importDocs = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const imported = await window.workbench.documents.import({ folderId: selectedFolderId })
      if (imported.length) {
        setDocs((current) => [...current, ...imported])
        setSelectedId(imported[0].id)
        setMessage(`已导入 ${imported.length} 份文档`)
        await onRefresh()
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导入文档失败')
    } finally {
      setBusy(false)
    }
  }

  const exportDoc = async (): Promise<void> => {
    if (!selected || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.documents.export(selected.id)
      if (!result.canceled) setMessage(`已导出：${result.path || selected.title}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出文档失败')
    } finally {
      setBusy(false)
    }
  }

  const openPreview = async (doc: DocumentSummary): Promise<void> => {
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewError('')
    setFilePreview(null)
    try {
      if (doc.filePath) {
        const next = await window.workbench.documents.readFile(doc.id)
        setFilePreview(next)
      }
    } catch (caught) {
      setPreviewError(caught instanceof Error ? caught.message : '读取原文件失败')
    } finally {
      setPreviewLoading(false)
    }
  }

  const exportAll = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.documents.exportAll()
      if (!result.canceled) setMessage(`已导出 ${result.count} 份文档：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出全部文档失败')
    } finally {
      setBusy(false)
    }
  }

  const beginCreateFolder = (): void => {
    setFolderFormMode('create')
    setEditingFolderId('')
    setFolderName('')
    setError('')
    setMessage('')
  }

  const beginRenameFolder = (): void => {
    if (!currentFolder) return
    setFolderFormMode('rename')
    setEditingFolderId(currentFolder.id)
    setFolderName(currentFolder.name)
    setError('')
    setMessage('')
  }

  const saveFolder = async (): Promise<void> => {
    if (!folderName.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if (folderFormMode === 'rename' && editingFolderId) {
        await window.workbench.documents.updateFolder(editingFolderId, { name: folderName.trim() })
        setMessage('文件夹已重命名')
      } else {
        await window.workbench.documents.createFolder({ name: folderName.trim(), parentId: selectedFolderId })
        setMessage('文件夹已创建')
        setCollapsedFolders((current) => {
          const next = new Set(current)
          next.delete(ROOT_FOLDER_KEY)
          if (selectedFolderId) next.delete(selectedFolderId)
          return next
        })
      }
      setFolderFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存文件夹失败')
    } finally {
      setBusy(false)
    }
  }

  const deleteFolder = async (): Promise<void> => {
    if (!currentFolder || busy) return
    if (!window.confirm(`确认删除文件夹「${currentFolder.name}」？其中文档和子目录会移动到上一级。`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.workbench.documents.removeFolder(currentFolder.id)
      setSelectedFolderId(currentFolder.parentId || null)
      setFolderFormMode(null)
      setMessage('文件夹已删除，内容已移动到上一级')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除文件夹失败')
    } finally {
      setBusy(false)
    }
  }

  const enterFolder = (folderId: string | null): void => {
    setSelectedFolderId(folderId)
    setQuery('')
    setCollapsedFolders((current) => {
      const next = new Set(current)
      next.delete(ROOT_FOLDER_KEY)
      let cursor = folderId
      while (cursor) {
        next.delete(cursor)
        const folder = folders.find((item) => item.id === cursor)
        cursor = folder?.parentId || null
      }
      return next
    })
    const first = docs.find((doc) => (doc.folderId || null) === folderId)
    setSelectedId(first?.id || '')
  }

  const toggleFolder = (folderId: string): void => {
    setCollapsedFolders((current) => {
      const next = new Set(current)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      return next
    })
  }

  const moveFolder = async (folderId: string, parentId: string | null, targetIndex?: number): Promise<void> => {
    if (!folderId || folderId === parentId) return
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.documents.moveFolder(folderId, parentId, targetIndex)
      setFolders(next)
      setMessage('文件夹已移动')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '移动文件夹失败')
    } finally {
      setDraggedFolderId('')
    }
  }

  const restoreVersion = async (revision: DocumentRevision): Promise<void> => {
    if (!window.confirm(`确认回滚文档到第 ${revision.versionNo} 版？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.documents.restoreVersion(revision.id)
      setDocs((current) => current.map((doc) => doc.id === next.id ? next : doc))
      setSelectedId(next.id)
      setVersions(await window.workbench.documents.versions(next.id))
      setMessage(`文档已回滚到第 ${revision.versionNo} 版`)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '回滚文档失败')
    } finally {
      setBusy(false)
    }
  }

  const compareRevision = versions.find((revision) => revision.id === compareVersionId) || null
  const diff = selected && compareRevision ? diffDocumentLines(compareRevision.content, selected.content) : []
  const selectedFormatLabel = selected
    ? selected.mimeType?.startsWith('image/')
      ? '图片'
      : selected.mimeType === 'application/pdf'
        ? 'PDF'
        : selected.mimeType?.includes('word')
          ? 'Word'
          : selected.filePath
            ? '原文件'
            : 'Markdown / 文本'
    : ''

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">PROJECT DOCUMENTS</div>
          <h1>项目文档</h1>
          <p className="subtle">支持多级目录、文档搜索、按需预览、导入下载、加入/移出知识库；预览支持 Markdown / 文本 / 图片 / PDF / Word 等格式。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" onClick={() => void importDocs()} disabled={busy}><Upload size={14} /> 导入文档</button>
          <button className="btn" type="button" onClick={() => void exportAll()} disabled={busy}><Download size={14} /> 导出全部</button>
          <button className="btn primary" type="button" onClick={beginCreateDoc}>
            <Plus size={15} />
            新建文档
          </button>
          <span className="tag navy">{docs.length} 份文档</span>
        </div>
      </div>

      <Modal
        open={Boolean(docFormMode)}
        title={docFormMode === 'edit' ? '编辑文档' : '新建文档'}
        eyebrow={docFormMode === 'edit' ? 'EDIT DOCUMENT' : 'NEW DOCUMENT'}
        subtitle="文档保存在当前工作空间 SQLite，保存后会更新知识库索引。"
        size="xl"
        onClose={() => setDocFormMode(null)}
      >
          <div className="doc-create-grid">
            <label className="form-field">
              <span>文档标题</span>
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：12 月访谈补充" />
            </label>
            <label className="form-field">
              <span>文档类型</span>
              <select value={type} onChange={(event) => setType(event.target.value)}>
                {DOC_TYPES.map((item) => <option key={item}>{item}</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>状态</span>
              <select value={status} onChange={(event) => setStatus(event.target.value)}>
                {DOC_STATUSES.map((item) => <option key={item}>{item}</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>所在目录</span>
              <select value={docFolderId} onChange={(event) => setDocFolderId(event.target.value)}>
                <option value="">项目文档（根目录）</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>{findFolderPath(folders, folder.id)}</option>
                ))}
              </select>
            </label>
            <label className="form-field doc-create-wide">
              <span>正文（支持简单 Markdown）</span>
              <textarea value={content} onChange={(event) => setContent(event.target.value)} rows={6} placeholder="## 标题&#10;&#10;- 要点" />
            </label>
            <div className="doc-create-foot">
              <span>文档保存在当前工作空间 SQLite</span>
              <button className="btn primary" type="button" disabled={busy || !title.trim()} onClick={() => void saveDoc()}>
                {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {docFormMode === 'edit' ? '保存文档' : '创建文档'}
              </button>
            </div>
          </div>
      </Modal>

      <Modal
        open={Boolean(folderFormMode)}
        title={folderFormMode === 'rename' ? '重命名文件夹' : '新建文件夹'}
        eyebrow={folderFormMode === 'rename' ? 'RENAME FOLDER' : 'NEW FOLDER'}
        subtitle="文件夹支持多级嵌套；删除文件夹会把内容移动到上一级。"
        size="sm"
        onClose={() => setFolderFormMode(null)}
      >
          <div className="folder-form-row">
            <label className="form-field">
              <span>文件夹名称</span>
              <input value={folderName} onChange={(event) => setFolderName(event.target.value)} placeholder="例如：访谈资料" />
            </label>
            <button className="btn primary" type="button" disabled={busy || !folderName.trim()} onClick={() => void saveFolder()}>
              {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />} 保存
            </button>
            <button className="btn" type="button" onClick={() => setFolderFormMode(null)}>取消</button>
          </div>
      </Modal>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <div className="docs-layout">
        <aside className="docs-tree-panel panel">
          <div className="docs-tree-head">
            <div>
              <div className="eyebrow">FOLDERS</div>
              <h3>项目文档</h3>
            </div>
            <button className="icon-btn" type="button" title="新建文件夹" onClick={beginCreateFolder}><FolderPlus size={14} /></button>
          </div>
          <div className="docs-tree">
            <button
              type="button"
              className={`doc-folder-row root ${selectedFolderId === null ? 'active' : ''}`}
              onClick={() => enterFolder(null)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                const folderId = event.dataTransfer.getData('text/plain') || draggedFolderId
                void moveFolder(folderId, null)
              }}
            >
              <span
                className={`doc-tree-toggle ${topFolders ? '' : 'empty'}`}
                role={topFolders ? 'button' : undefined}
                tabIndex={topFolders ? 0 : -1}
                aria-label={rootCollapsed ? '展开目录' : '收起目录'}
                onClick={(event) => {
                  event.stopPropagation()
                  if (topFolders) toggleFolder(ROOT_FOLDER_KEY)
                }}
                onKeyDown={(event) => {
                  if (!topFolders || (event.key !== 'Enter' && event.key !== ' ')) return
                  event.preventDefault()
                  event.stopPropagation()
                  toggleFolder(ROOT_FOLDER_KEY)
                }}
              >
                {topFolders ? rootCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} /> : null}
              </span>
              {rootCollapsed ? <Folder size={14} /> : <FolderOpen size={14} />}
              <span>项目文档</span>
              <small>{docs.length}</small>
            </button>
            {topFolders && !rootCollapsed ? (
              <div className="docs-tree-children">
                <FolderTree
                  folders={folders}
                  docs={docs}
                  parentId={null}
                  activeId={selectedFolderId}
                  collapsedIds={collapsedFolders}
                  onSelect={enterFolder}
                  onToggle={toggleFolder}
                  draggedFolderId={draggedFolderId}
                  onDragStartFolder={setDraggedFolderId}
                  onDropFolder={(folderId, parentId) => void moveFolder(folderId, parentId)}
                />
              </div>
            ) : null}
          </div>
          <div className="docs-tree-note">文件夹支持多级嵌套；拖拽文件夹可调整上级目录；删除文件夹会把内容移动到上一级。</div>
        </aside>

        <section className="docs-main panel">
          <div
            className="docs-main-head"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault()
              const folderId = event.dataTransfer.getData('text/plain') || draggedFolderId
              void moveFolder(folderId, selectedFolderId)
            }}
          >
            <div>
              <div className="eyebrow">{keyword ? 'SEARCH RESULT' : 'CURRENT FOLDER'}</div>
              {!keyword ? (
                <div className="docs-breadcrumb">
                  <button
                    type="button"
                    className={selectedFolderId === null ? 'current' : ''}
                    onClick={() => enterFolder(null)}
                  >
                    项目文档
                  </button>
                  {folderCrumbs.map((folder, index) => (
                    <span className="docs-crumb" key={folder.id}>
                      <span className="docs-crumb-sep">/</span>
                      <button
                        type="button"
                        className={index === folderCrumbs.length - 1 ? 'current' : ''}
                        onClick={() => enterFolder(folder.id)}
                      >
                        {folder.name}
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
              <h2>{keyword ? `搜索：${query}` : currentFolder?.name || '项目文档'}</h2>
              <p>{keyword ? `共 ${visibleDocs.length} 份匹配文档` : `子目录 ${childFolders.length} 个 · 文档 ${visibleDocs.length} 份`}</p>
            </div>
            <div className="docs-main-actions">
              {currentFolder ? (
                <>
                  <button className="btn tiny" type="button" onClick={beginRenameFolder}><Pencil size={12} /> 重命名</button>
                  <button className="btn tiny danger" type="button" onClick={() => void deleteFolder()}><Trash2 size={12} /> 删除目录</button>
                </>
              ) : null}
              <button className="btn tiny" type="button" onClick={beginCreateFolder}><FolderPlus size={12} /> 新建子目录</button>
            </div>
          </div>
          <div className="docs-search">
            <Search size={14} />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索标题、类型或正文" />
          </div>

          {!keyword && childFolders.length > 0 ? (
            <div className="folder-grid">
              {childFolders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  className="folder-card"
                  draggable
                  onDragStart={(event) => {
                    setDraggedFolderId(folder.id)
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', folder.id)
                  }}
                  onDragEnd={() => setDraggedFolderId('')}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    const folderId = event.dataTransfer.getData('text/plain') || draggedFolderId
                    void moveFolder(folderId, folder.id)
                  }}
                  onClick={() => enterFolder(folder.id)}
                >
                  <span className="folder-card-icon"><Folder size={18} /></span>
                  <span className="folder-card-copy">
                    <strong>{folder.name}</strong>
                    <small title={`直接文档 ${docs.filter((doc) => doc.folderId === folder.id).length} 份（含子目录共 ${countDocsInFolder(folders, docs, folder.id)} 份）`}>
                      子目录 {folders.filter((item) => item.parentId === folder.id).length} · 共{' '}
                      {countDocsInFolder(folders, docs, folder.id)} 份
                    </small>
                  </span>
                  <span className="folder-chevron">›</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="docs-table">
            {visibleDocs.map((doc) => (
              <button
                key={doc.id}
                type="button"
                className={`docs-row ${selected?.id === doc.id ? 'active' : ''}`}
                onClick={() => setSelectedId(doc.id)}
              >
                <span className="docs-type-badge">{doc.type.slice(0, 1)}</span>
                <span className="docs-row-copy">
                  <strong>{doc.title}</strong>
                  <small>{doc.updatedAt} · {doc.size} · {doc.type}</small>
                </span>
                <span className={`tag ${doc.status === '草稿' ? 'orange' : doc.status === '已归档' ? 'gray' : 'green'}`}>{doc.status}</span>
                <span className={`tag ${doc.enabled ? 'green' : 'gray'}`}>{doc.enabled ? <Eye size={12} /> : <EyeOff size={12} />}{doc.enabled ? '已入知识库' : '未入知识库'}</span>
              </button>
            ))}
            {visibleDocs.length === 0 ? <div className="empty-state">{keyword ? '没有匹配的文档' : '当前目录还没有文档'}</div> : null}
          </div>
        </section>

        <aside className="docs-detail-card panel">
          {selected ? (
            <>
              <div className="docs-detail-head">
                <div className="eyebrow">DOCUMENT DETAILS</div>
                <h2>{selected.title}</h2>
                <p>{selected.type} · {selected.status} · {selected.updatedAt} · {selected.size}</p>
              </div>
                <div className="docs-preview-actions">
                  <button className="btn primary tiny" type="button" onClick={() => void openPreview(selected)}><Eye size={12} /> 预览文档</button>
                  <button className="btn tiny" type="button" onClick={() => setShowHistory((value) => !value)}><History size={12} /> 历史 {versions.length}</button>
                  <button className="btn tiny" type="button" onClick={beginEditDoc}><Pencil size={12} /> 编辑</button>
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void toggleDocEnabled()}>
                    {selected.enabled ? <EyeOff size={12} /> : <Eye size={12} />} {selected.enabled ? '移出知识库' : '加入知识库'}
                  </button>
                  <button className="btn tiny" type="button" disabled={busy} onClick={() => void exportDoc()}><Download size={12} /> 下载</button>
                  <button className="btn tiny danger" type="button" disabled={busy} onClick={() => void deleteDoc()}><Trash2 size={12} /> 删除</button>
                </div>
              <div className="docs-detail-panel">
                <div className="docs-detail-empty">
                  <div className="docs-detail-icon"><FileText size={28} /></div>
                  <h3>文档已选择，点击预览查看内容</h3>
                  <p>支持 Markdown / TXT / CSV / JSON / HTML、图片、PDF、Word 等多种格式，预览内容按需加载。</p>
                  <div className="docs-detail-actions">
                    <button className="btn primary" type="button" onClick={() => void openPreview(selected)}><Eye size={14} /> 预览文档</button>
                    <button className="btn" type="button" disabled={busy} onClick={() => void exportDoc()}><Download size={14} /> 下载文件</button>
                  </div>
                </div>
                <div className="docs-detail-meta">
                  <div><span>文档类型</span><strong>{selected.type}</strong></div>
                  <div><span>文件格式</span><strong>{selectedFormatLabel}</strong></div>
                  <div><span>状态</span><strong>{selected.status}</strong></div>
                  <div><span>大小</span><strong>{selected.size}</strong></div>
                  <div><span>更新时间</span><strong>{selected.updatedAt}</strong></div>
                  <div><span>所在目录</span><strong>{findFolderPath(folders, selected.folderId) || '项目文档'}</strong></div>
                </div>
              </div>
              <Modal
                open={previewOpen}
                title={selected.title}
                eyebrow="DOCUMENT PREVIEW"
                subtitle={`${selected.type} · ${selectedFormatLabel} · ${selected.status} · ${selected.size}`}
                size="xl"
                onClose={() => setPreviewOpen(false)}
                footer={(
                  <>
                    <button className="btn" type="button" onClick={() => setPreviewOpen(false)}>关闭</button>
                    <button className="btn primary" type="button" disabled={busy} onClick={() => void exportDoc()}><Download size={14} /> 下载文件</button>
                  </>
                )}
              >
                <div className="docs-preview-modal">
                  {previewLoading ? (
                    <div className="empty-state"><RefreshCw size={16} className="spin" /> 正在加载文档预览</div>
                  ) : previewError ? (
                    <div className="form-error" role="alert">{previewError}</div>
                  ) : selected.mimeType?.startsWith('image/') ? (
                    filePreview
                      ? <img className="doc-image-preview" src={filePreview.dataUrl} alt={selected.title} />
                      : <div className="empty-state">图片预览加载失败，可下载原文件查看。</div>
                  ) : selected.mimeType === 'application/pdf' ? (
                    filePreview
                      ? <iframe className="doc-pdf-preview" src={filePreview.dataUrl} title={selected.title} />
                      : <div className="empty-state">PDF 预览加载失败，可下载原文件查看。</div>
                  ) : selected.mimeType?.includes('word') ? (
                    <>
                      <div className="docs-preview-format-note">Word 文档已提取文本用于在线预览；版式细节请下载原文件查看。</div>
                      <DocContent content={selected.content} />
                    </>
                  ) : selected.filePath ? (
                    <div className="empty-state">该文件格式暂不支持在线预览，请下载原文件查看。</div>
                  ) : (
                    <DocContent content={selected.content} />
                  )}
                </div>
              </Modal>
              <Modal
                open={showHistory}
                title="文档历史版本"
                eyebrow="DOCUMENT HISTORY"
                subtitle={`${selected.title} · 共 ${versions.length} 个版本`}
                size="xl"
                onClose={() => { setShowHistory(false); setCompareVersionId('') }}
              >
                <div className="docs-history">
                  <div className="docs-history-list">
                    {versions.map((revision) => (
                      <div className="docs-history-row" key={revision.id}>
                        <span className="tag navy">v{revision.versionNo}</span>
                        <div>
                          <strong>{revision.title}</strong>
                          <small>{new Date(revision.createdAt).toLocaleString('zh-CN')} · {revision.source}</small>
                        </div>
                        <button className="btn tiny" type="button" onClick={() => setCompareVersionId(revision.id)}><GitCompare size={12} /> 对比</button>
                        <button className="btn tiny" type="button" onClick={() => void restoreVersion(revision)}><RotateCcw size={12} /> 回滚</button>
                      </div>
                    ))}
                    {versions.length === 0 ? <div className="empty-state">还没有历史版本</div> : null}
                  </div>
                  {compareRevision ? (
                    <div className="docs-history-diff">
                      <div className="docs-history-diff-head">
                        <span>v{compareRevision.versionNo} → 当前</span>
                        <button className="icon-btn" type="button" title="关闭对比" onClick={() => setCompareVersionId('')}><X size={12} /></button>
                      </div>
                      <div className="prd-diff-lines">
                        {diff.map((line, index) => (
                          <div className={`prd-diff-line ${line.type}`} key={index}>
                            <span>{line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}</span>
                            <code>{line.text || ' '}</code>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </Modal>
              <div className="docs-foot">
                <span><BookOpenText size={13} /> 文档内容来自本地 SQLite</span>
                <span>目录：{findFolderPath(folders, selected.folderId) || '项目文档'}</span>
              </div>
            </>
          ) : (
            <div className="docs-detail-blank">
              <div className="docs-detail-icon"><FileText size={28} /></div>
              <h3>选择一份文档查看详情</h3>
              <p>在左侧目录或搜索结果中点击文档，这里会显示文档信息、操作与内容预览入口。</p>
            </div>
          )}
        </aside>
      </div>
    </>
  )
}

function FolderTree({
  folders,
  docs,
  parentId,
  activeId,
  collapsedIds,
  onSelect,
  onToggle,
  draggedFolderId,
  onDragStartFolder,
  onDropFolder
}: {
  folders: DocumentFolder[]
  docs: DocumentSummary[]
  parentId: string | null
  activeId: string | null
  collapsedIds: Set<string>
  onSelect: (folderId: string | null) => void
  onToggle: (folderId: string) => void
  draggedFolderId: string
  onDragStartFolder: (folderId: string) => void
  onDropFolder: (folderId: string, parentId: string) => void
}): React.JSX.Element {
  return (
    <>
      {folders.filter((folder) => (folder.parentId || null) === parentId).map((folder) => {
        const children = folders.filter((item) => item.parentId === folder.id)
        const collapsed = collapsedIds.has(folder.id)
        return (
          <div className="doc-tree-branch" key={folder.id}>
            <button
              type="button"
              className={`doc-folder-row ${activeId === folder.id ? 'active' : ''}`}
              draggable
              onDragStart={(event) => {
                onDragStartFolder(folder.id)
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', folder.id)
              }}
              onDragEnd={() => onDragStartFolder('')}
              onClick={() => onSelect(folder.id)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                event.stopPropagation()
                const folderId = event.dataTransfer.getData('text/plain') || draggedFolderId
                if (folderId) onDropFolder(folderId, folder.id)
              }}
            >
              <span
                className={`doc-tree-toggle ${children.length ? '' : 'empty'}`}
                role={children.length ? 'button' : undefined}
                tabIndex={children.length ? 0 : -1}
                aria-label={collapsed ? '展开目录' : '收起目录'}
                onClick={(event) => {
                  event.stopPropagation()
                  if (children.length) onToggle(folder.id)
                }}
                onKeyDown={(event) => {
                  if (!children.length || (event.key !== 'Enter' && event.key !== ' ')) return
                  event.preventDefault()
                  event.stopPropagation()
                  onToggle(folder.id)
                }}
              >
                {children.length ? collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} /> : null}
              </span>
              {activeId === folder.id && !collapsed ? <FolderOpen size={14} /> : <Folder size={14} />}
              <span>{folder.name}</span>
              <small>{countDocsInFolder(folders, docs, folder.id)}</small>
            </button>
            {children.length && !collapsed ? (
              <div className="docs-tree-children">
                <FolderTree
                  folders={folders}
                  docs={docs}
                  parentId={folder.id}
                  activeId={activeId}
                  collapsedIds={collapsedIds}
                  onSelect={onSelect}
                  onToggle={onToggle}
                  draggedFolderId={draggedFolderId}
                  onDragStartFolder={onDragStartFolder}
                  onDropFolder={onDropFolder}
                />
              </div>
            ) : null}
          </div>
        )
      })}
    </>
  )
}

function countDocsInFolder(folders: DocumentFolder[], docs: DocumentSummary[], folderId: string): number {
  const ids = new Set([folderId])
  let changed = true
  while (changed) {
    changed = false
    for (const folder of folders) {
      if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
        ids.add(folder.id)
        changed = true
      }
    }
  }
  return docs.filter((doc) => doc.folderId && ids.has(doc.folderId)).length
}

function findFolderPath(folders: DocumentFolder[], folderId: string | null): string {
  if (!folderId) return ''
  const names: string[] = []
  let current = folders.find((folder) => folder.id === folderId)
  while (current) {
    names.unshift(current.name)
    current = current.parentId ? folders.find((folder) => folder.id === current?.parentId) : undefined
  }
  return names.join(' / ')
}

function folderAncestors(folders: DocumentFolder[], folderId: string | null): DocumentFolder[] {
  if (!folderId) return []
  const chain: DocumentFolder[] = []
  let current = folders.find((folder) => folder.id === folderId)
  while (current) {
    chain.unshift(current)
    current = current.parentId ? folders.find((folder) => folder.id === current?.parentId) : undefined
  }
  return chain
}

function DocContent({ content }: { content: string }): React.JSX.Element {
  return (
    <div className="doc-rendered">
      {content.split('\n').map((line, index) => {
        if (line.startsWith('# ')) return <h2 key={index}>{line.slice(2)}</h2>
        if (line.startsWith('## ')) return <h3 key={index}>{line.slice(3)}</h3>
        if (line.startsWith('> ')) return <blockquote className="doc-quote" key={index}>{line.slice(2)}</blockquote>
        if (line.startsWith('- ')) return <div className="doc-bullet" key={index}><span>•</span><span>{line.slice(2)}</span></div>
        if (/^\d+\.\s/.test(line)) return <div className="doc-numbered" key={index}>{line}</div>
        if (!line.trim()) return <div className="doc-gap" key={index} />
        return <p key={index}>{line}</p>
      })}
    </div>
  )
}

function diffDocumentLines(before: string, after: string): Array<{ type: 'same' | 'add' | 'remove'; text: string }> {
  const beforeLines = before.split('\n')
  const afterLines = after.split('\n')
  const rows = beforeLines.length
  const cols = afterLines.length
  const table = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0))
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let col = cols - 1; col >= 0; col -= 1) {
      table[row][col] = beforeLines[row] === afterLines[col]
        ? table[row + 1][col + 1] + 1
        : Math.max(table[row + 1][col], table[row][col + 1])
    }
  }
  const result: Array<{ type: 'same' | 'add' | 'remove'; text: string }> = []
  let row = 0
  let col = 0
  while (row < rows && col < cols) {
    if (beforeLines[row] === afterLines[col]) {
      result.push({ type: 'same', text: beforeLines[row] })
      row += 1
      col += 1
    } else if (table[row + 1][col] >= table[row][col + 1]) {
      result.push({ type: 'remove', text: beforeLines[row] })
      row += 1
    } else {
      result.push({ type: 'add', text: afterLines[col] })
      col += 1
    }
  }
  while (row < rows) result.push({ type: 'remove', text: beforeLines[row++] })
  while (col < cols) result.push({ type: 'add', text: afterLines[col++] })
  return result
}
