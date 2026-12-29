import { ArrowLeft, Check, Code2, Download, GitBranch, Pencil, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { BootstrapData, BusinessUnit, CodeRepository, CodeRepositoryLoadJob, CodeRepositoryUpdatePreview, ProjectSummary } from '../../shared/types'
import DropdownSelect from './DropdownSelect'
import Modal from './Modal'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

type CodeView = 'list' | 'form' | 'detail'

interface RepositoryBindingDraft {
  projectId: string
  businessUnitId: string
  branch: string
}

interface RepositoryFormState {
  name: string
  moduleName: string
  sourceType: 'local' | 'remote'
  source: string
  bindings: RepositoryBindingDraft[]
  description: string
  enabled: boolean
}

const MODULE_PRESETS = ['前端', '后端', 'App 端', '小程序', '公共库']

function emptyForm(overrides: Partial<RepositoryFormState> = {}): RepositoryFormState {
  return {
    name: '',
    moduleName: '',
    sourceType: 'remote',
    source: '',
    bindings: [],
    description: '',
    enabled: true,
    ...overrides
  }
}

function formatLoadedAt(value: string): string {
  if (!value) return '尚未加载'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function detailList(values: string[] | undefined, emptyText: string): string[] {
  return values?.length ? values : [emptyText]
}

function sourceAddress(repository: CodeRepository): string {
  return repository.sourceType === 'remote' ? repository.remoteUrl : repository.path
}

export default function CodePage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const project = bootstrap.project!
  const units = bootstrap.businessUnits
  const projects: ProjectSummary[] = bootstrap.projects
  const [repositories, setRepositories] = useState<CodeRepository[]>([])
  const [view, setView] = useState<CodeView>('list')
  const [selectedId, setSelectedId] = useState('')
  const [editingId, setEditingId] = useState('')
  const [unitFilter, setUnitFilter] = useState('all')
  const [form, setForm] = useState<RepositoryFormState>(() => emptyForm())
  const [branches, setBranches] = useState<string[]>([])
  const [branchFilter, setBranchFilter] = useState('')
  const [branchPickerOpen, setBranchPickerOpen] = useState(false)
  const [branchPickerTarget, setBranchPickerTarget] = useState<number | null>(null)
  const [projectUnits, setProjectUnits] = useState<Record<string, BusinessUnit[]>>({ [project.id]: units })
  const loadedProjectUnitsRef = useRef<Set<string>>(new Set([project.id]))
  const [loadingRepositories, setLoadingRepositories] = useState(true)
  const [loadingBranches, setLoadingBranches] = useState(false)
  const [savingConfig, setSavingConfig] = useState(false)
  const [loadJob, setLoadJob] = useState<CodeRepositoryLoadJob | null>(null)
  const [updatingId, setUpdatingId] = useState('')
  const [updatePreview, setUpdatePreview] = useState<CodeRepositoryUpdatePreview | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const ensureProjectUnits = async (projectId: string): Promise<void> => {
    if (!projectId || loadedProjectUnitsRef.current.has(projectId)) return
    loadedProjectUnitsRef.current.add(projectId)
    try {
      const list = await window.workbench.projects.businessUnits(projectId)
      setProjectUnits((current) => ({ ...current, [projectId]: list }))
    } catch {
      loadedProjectUnitsRef.current.delete(projectId)
    }
  }

  const refreshRepositories = async (): Promise<CodeRepository[]> => {
    const list = await window.workbench.memory.listRepositories()
    setRepositories(list)
    return list
  }

  useEffect(() => {
    let cancelled = false
    setLoadingRepositories(true)
    window.workbench.memory.listRepositories().then((list) => {
      if (!cancelled) setRepositories(list)
    }).catch(() => undefined).finally(() => {
      if (!cancelled) setLoadingRepositories(false)
    })
    return () => { cancelled = true }
  }, [project.id, units.length])

  useEffect(() => {
    if (view === 'detail' && selectedId && !repositories.some((repo) => repo.id === selectedId)) {
      setSelectedId('')
      setView('list')
    }
  }, [repositories, selectedId, view])

  useEffect(() => {
    if (unitFilter === 'all') return
    if (!units.some((unit) => unit.id === unitFilter)) setUnitFilter('all')
  }, [units, unitFilter])

  useEffect(() => {
    setProjectUnits((current) => ({ ...current, [project.id]: units }))
    loadedProjectUnitsRef.current.add(project.id)
  }, [project.id, units])

  useEffect(() => {
    for (const repository of repositories) {
      for (const binding of repository.bindings) {
        void ensureProjectUnits(binding.projectId)
      }
    }
  }, [repositories])

  useEffect(() => {
    let cancelled = false
    window.workbench.memory.repositoryLoadStatus().then((job) => {
      if (!cancelled) setLoadJob(job)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [project.id])

  useEffect(() => {
    if (!loadJob?.running) return
    let cancelled = false
    const timer = window.setInterval(async () => {
      try {
        const job = await window.workbench.memory.repositoryLoadStatus()
        if (cancelled) return
        const wasRunning = loadJob.running
        setLoadJob(job)
        if (wasRunning && !job.running) {
          await refreshRepositories()
          await onRefresh()
          if (job.error) setError(job.error)
          else setMessage(job.message || '代码记忆已在后台加载完成')
        }
      } catch {
        // Keep the current progress state; the next poll retries.
      }
    }, 700)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [loadJob?.running])

  const selectedRepository = repositories.find((repo) => repo.id === selectedId) || null
  const selectedRepositoryIndex = selectedRepository?.index
    || selectedRepository?.bindings.find((binding) => binding.index)?.index
  const coveredUnitCount = units.filter((unit) => repositories.some((repo) => repo.businessUnitIds.includes(unit.id))).length
  const filteredRepositories = repositories.filter((repo) => {
    if (unitFilter === 'all') return true
    return repo.businessUnitIds.includes(unitFilter)
  })
  const filterUnit = unitFilter !== 'all' ? units.find((unit) => unit.id === unitFilter) : null
  const filterLabel = filterUnit?.name || ''
  const branchPickerBinding = branchPickerTarget !== null ? form.bindings[branchPickerTarget] || null : null
  const currentProjectBindings = (repository: CodeRepository): CodeRepository['bindings'] =>
    repository.bindings.filter((binding) => binding.projectId === project.id)
  const projectNameOf = (projectId: string): string => projects.find((item) => item.id === projectId)?.name || projectId
  const unitNameOf = (projectId: string, unitId: string): string =>
    (projectUnits[projectId] || (projectId === project.id ? units : [])).find((item) => item.id === unitId)?.name || unitId
  const isRepositoryLoading = (id: string): boolean => Boolean(
    loadJob?.running && (loadJob.currentRepositoryId === id || loadJob.queuedRepositoryIds.includes(id))
  )
  const pendingRepositories = repositories.filter((repo) =>
    repo.enabled && currentProjectBindings(repo).some((binding) => !binding.index) && !isRepositoryLoading(repo.id))
  const unitRepositoryCount = (unitId: string): number => repositories.filter((repo) => repo.businessUnitIds.includes(unitId)).length
  const editingRepository = editingId ? repositories.find((repo) => repo.id === editingId) || null : null
  const filteredBranches = branchFilter.trim()
    ? branches.filter((item) => item.toLowerCase().includes(branchFilter.trim().toLowerCase()))
    : branches

  const openBranchPicker = (index: number): void => {
    if (!branches.length) {
      setError('请先点击「读取分支」获取分支列表')
      return
    }
    setBranchFilter('')
    setBranchPickerTarget(index)
    setBranchPickerOpen(true)
  }

  const closeBranchPicker = (): void => {
    setBranchPickerOpen(false)
    setBranchPickerTarget(null)
  }

  const openNew = (): void => {
    setMessage('')
    setError('')
    setEditingId('')
    setBranches([])
    setBranchFilter('')
    closeBranchPicker()
    const prefillUnitId = unitFilter !== 'all' && unitFilter !== 'project' ? unitFilter : ''
    setForm(emptyForm({ bindings: [{ projectId: project.id, businessUnitId: prefillUnitId, branch: '' }] }))
    setView('form')
  }

  const openEdit = (repository: CodeRepository): void => {
    setMessage('')
    setError('')
    setEditingId(repository.id)
    setBranches([])
    setBranchFilter('')
    closeBranchPicker()
    setForm(emptyForm({
      name: repository.name,
      moduleName: repository.module || '',
      sourceType: repository.sourceType,
      source: sourceAddress(repository),
      bindings: repository.bindings.map((binding) => ({
        projectId: binding.projectId, businessUnitId: binding.businessUnitId, branch: binding.branch
      })),
      description: repository.description || '',
      enabled: repository.enabled
    }))
    for (const binding of repository.bindings) void ensureProjectUnits(binding.projectId)
    setView('form')
  }

  const openDetail = (repository: CodeRepository): void => {
    setMessage('')
    setError('')
    setSelectedId(repository.id)
    setView('detail')
  }

  const cancelForm = (): void => {
    setError('')
    setBranches([])
    setBranchFilter('')
    closeBranchPicker()
    setView(editingRepository ? 'detail' : 'list')
  }

  const updateBinding = (index: number, patch: Partial<RepositoryBindingDraft>): void => {
    setForm((current) => {
      return {
        ...current,
        bindings: current.bindings.map((binding, currentIndex) =>
          currentIndex === index ? { ...binding, ...patch } : binding)
      }
    })
  }

  const changeBindingProject = (index: number, projectId: string): void => {
    updateBinding(index, { projectId, businessUnitId: '' })
    void ensureProjectUnits(projectId)
  }

  const addBinding = (): void => {
    setForm((current) => ({
      ...current,
      bindings: [...current.bindings, { projectId: project.id, businessUnitId: '', branch: '' }]
    }))
  }

  const removeBinding = (index: number): void => {
    setForm((current) => ({ ...current, bindings: current.bindings.filter((_, currentIndex) => currentIndex !== index) }))
    if (branchPickerOpen) closeBranchPicker()
  }

  const readBranches = async (): Promise<void> => {
    if (!form.source.trim()) {
      setError(form.sourceType === 'remote' ? '请先填写 Git 地址' : '请先填写本地目录路径')
      return
    }
    setLoadingBranches(true)
    setError('')
    setMessage('')
    closeBranchPicker()
    try {
      const list = await window.workbench.memory.branches({ sourceType: form.sourceType, source: form.source.trim() })
      setBranches(list)
      setBranchFilter('')
      if (list.length) {
        setMessage(`已读取 ${list.length} 个分支，请在下方关联行点击「选择分支」`)
      } else {
        setMessage('未读取到分支列表，请检查代码来源或稍后重试')
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '读取分支失败')
    } finally {
      setLoadingBranches(false)
    }
  }

  const saveConfig = async (): Promise<void> => {
    if (!form.source.trim()) {
      setError(form.sourceType === 'remote' ? '请填写 Git 地址' : '请填写本地目录路径')
      return
    }
    setSavingConfig(true)
    setError('')
    setMessage('')
    try {
      const bindings = form.bindings.map((binding) => ({
        projectId: binding.projectId.trim(),
        businessUnitId: binding.businessUnitId.trim(),
        branch: binding.branch.trim()
      }))
      if (!bindings.length) throw new Error('请至少添加一个项目与业务单元的关联')
      for (const binding of bindings) {
        if (!binding.projectId) throw new Error('请选择关联项目')
        if (!binding.businessUnitId) throw new Error('请选择业务单元')
        if (!binding.branch) throw new Error('请为每个业务单元选择分支')
      }
      const input = {
        name: form.name.trim() || undefined,
        module: form.moduleName.trim(),
        sourceType: form.sourceType,
        path: form.sourceType === 'local' ? form.source.trim() : undefined,
        remoteUrl: form.sourceType === 'remote' ? form.source.trim() : undefined,
        description: form.description.trim(),
        enabled: form.enabled,
        bindings
      }
      const saved = editingId
        ? await window.workbench.memory.updateRepository(editingId, input)
        : await window.workbench.memory.createRepository(input)
      await refreshRepositories()
      await onRefresh()
      setView('list')
      setSelectedId(saved.id)
      setUnitFilter('all')
      setEditingId('')
      setBranches([])
      setBranchFilter('')
      closeBranchPicker()
      setMessage(editingId
        ? '代码库配置已更新，项目记忆、版本记忆与《代码库理解》文档已刷新。'
        : '代码库已添加。点击该行的「加载记忆」即可在后台解析，不影响继续使用其他页面。')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存代码库配置失败')
    } finally {
      setSavingConfig(false)
    }
  }

  const startRepositoryLoad = async (repositoryIds: string[], loadedLabel: string): Promise<void> => {
    if (!repositoryIds.length) return
    setError('')
    setMessage('')
    try {
      const job = await window.workbench.memory.startRepositoryLoad(repositoryIds)
      setLoadJob(job)
      setMessage(loadedLabel)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '启动代码记忆加载失败')
    }
  }

  const loadAllPending = async (): Promise<void> => {
    const ids = pendingRepositories.map((repo) => repo.id)
    await startRepositoryLoad(ids, `已开始后台加载 ${ids.length} 个代码库的记忆，可以继续其他操作`)
  }

  const applyUpdate = async (repositoryId: string, name: string): Promise<void> => {
    setUpdatingId(repositoryId)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.memory.applyRepositoryUpdate(repositoryId)
      setRepositories(result.repositories)
      setUpdatePreview(null)
      setMessage(`已更新代码库「${name}」，记忆库与《${result.documentTitle || '代码库理解'}》已同步`)
      await refreshRepositories()
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '更新代码库失败')
    } finally {
      setUpdatingId('')
    }
  }

  const beginUpdate = async (repository: CodeRepository): Promise<void> => {
    if (updatingId) return
    if (!repository.enabled) {
      setError('该代码库已停用，请先在「编辑配置」中启用。')
      return
    }
    setUpdatingId(repository.id)
    setError('')
    setMessage('')
    try {
      const preview = await window.workbench.memory.previewRepositoryUpdate(repository.id)
      if (preview.changed) {
        setUpdatePreview(preview)
        setUpdatingId('')
        return
      }
      await applyUpdate(repository.id, repository.name)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '更新代码库失败')
      setUpdatingId('')
    }
  }

  const cancelUpdate = (): void => {
    const preview = updatePreview
    setUpdatePreview(null)
    if (preview) void window.workbench.memory.discardRepositoryUpdate(preview.repositoryId).catch(() => undefined)
    setMessage('已取消更新，现有记忆库保持不变')
  }

  const removeRepository = async (repository: CodeRepository): Promise<void> => {
    if (!window.confirm(`确认移除代码库「${repository.name}」？`)) return
    setError('')
    setMessage('')
    try {
      await window.workbench.memory.removeRepository(repository.id)
      await refreshRepositories()
      if (selectedId === repository.id) {
        setSelectedId('')
        setView('list')
      }
      await onRefresh()
      setMessage('代码库已移除，项目记忆、版本记忆与文档已更新')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '移除代码库失败')
    }
  }

  const pageTitle = view === 'list' ? '代码库' : view === 'form' ? (editingId ? '编辑代码库' : '新增代码库') : selectedRepository?.name || '代码库详情'
  const pageEyebrow = view === 'list' ? 'CODE LIBRARY' : view === 'form' ? (editingId ? 'EDIT CODE REPOSITORY' : 'NEW CODE REPOSITORY') : 'CODE DETAIL'
  const pageSubtitle = view === 'list'
    ? repositories.length
      ? `当前项目：${project.name}。共 ${repositories.length} 个代码库${coveredUnitCount ? `，覆盖 ${coveredUnitCount} 个业务单元` : ''}。`
      : `当前项目：${project.name}。同一个项目、同一个业务单元都可以关联多个代码库，例如前端、后端、App 端或不同模块。`
    : view === 'form'
      ? `当前项目：${project.name}。${editingId ? '修改代码库的名称、来源以及各项目/业务单元对应的分支；保存后自动刷新项目记忆与理解文档。' : '配置代码库来源后，选择项目、业务单元并为其指定必填分支。'}`
      : `当前项目：${project.name}。查看已有功能、核心设计、核心流程与前端约束。`

  return (
    <div className="code-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">{pageEyebrow}</div>
          <h1>{pageTitle}</h1>
          <p className="subtle">{pageSubtitle}</p>
        </div>
        <div className="head-actions">
          {view === 'list' ? (
            <>
              <span className="tag gray">{repositories.length} 个代码库</span>
              <button className="btn primary" type="button" onClick={openNew}><Plus size={15} /> 新增代码库</button>
            </>
          ) : view === 'form' ? (
            <>
              <button className="btn" type="button" onClick={cancelForm}><ArrowLeft size={14} /> 返回</button>
              <span className="tag navy">{editingId ? '编辑配置' : '新增配置'}</span>
            </>
          ) : (
            <>
              <button className="btn" type="button" onClick={() => { setView('list'); setSelectedId(''); setError('') }}><ArrowLeft size={14} /> 返回列表</button>
              {selectedRepository ? (
                <>
                  <button className="btn" type="button" onClick={() => openEdit(selectedRepository)}><Pencil size={14} /> 编辑配置</button>
                  {selectedRepositoryIndex ? (
                    <button className="btn primary" type="button" disabled={updatingId === selectedRepository.id || !selectedRepository.enabled} onClick={() => void beginUpdate(selectedRepository)}>
                      {updatingId === selectedRepository.id ? <RefreshCw size={14} className="spin" /> : <RefreshCw size={14} />} 更新
                    </button>
                  ) : (
                    <button
                      className="btn primary"
                      type="button"
                      disabled={!selectedRepository.enabled || isRepositoryLoading(selectedRepository.id)}
                      onClick={() => void startRepositoryLoad([selectedRepository.id], '已开始后台加载代码记忆，可以继续其他操作')}
                    >
                      {isRepositoryLoading(selectedRepository.id) ? <RefreshCw size={14} className="spin" /> : <Download size={14} />}
                      {isRepositoryLoading(selectedRepository.id) ? '加载中' : '加载记忆'}
                    </button>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div className="code-page-scroll">
        {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
        {error ? <div className="form-error" role="alert">{error}</div> : null}
        {loadJob?.running ? (
          <div className="code-load-banner" role="status">
            <RefreshCw size={14} className="spin" />
            正在后台加载代码记忆（已完成 {loadJob.completedRepositoryIds.length} / {loadJob.total}）· 你可以继续使用其他页面
          </div>
        ) : null}

        {view === 'list' ? (
          <section className="panel code-list-panel">
            <div className="panel-heading compact">
              <div>
                <div className="eyebrow">PROJECT REPOSITORIES</div>
                <h3>当前项目的代码库</h3>
                <p>同一业务单元可关联多个代码库；一个代码库可关联多个项目与业务单元，每条关联都必须选择对应分支。</p>
              </div>
              <div className="code-list-head-tools">
                {pendingRepositories.length ? (
                  <button className="btn tiny" type="button" disabled={Boolean(loadJob?.running)} onClick={() => void loadAllPending()}>
                    <Download size={12} /> 加载全部未解析（{pendingRepositories.length}）
                  </button>
                ) : null}
                <span className="tag gray">{loadingRepositories ? '加载中…' : `${repositories.length} 个`}</span>
              </div>
            </div>

            <div className="code-scope-bar" role="group" aria-label="按业务单元筛选代码库">
              <button type="button" className={`code-scope-chip ${unitFilter === 'all' ? 'is-active' : ''}`} aria-pressed={unitFilter === 'all'} onClick={() => setUnitFilter('all')}>
                全部 <span>{repositories.length}</span>
              </button>
              {units.map((unit) => (
                <button
                  key={unit.id}
                  type="button"
                  className={`code-scope-chip ${unitFilter === unit.id ? 'is-active' : ''}`}
                  aria-pressed={unitFilter === unit.id}
                  title={`查看「${unit.name}」关联的代码库`}
                  onClick={() => setUnitFilter(unit.id)}
                >
                  {unit.name} <span>{unitRepositoryCount(unit.id)}</span>
                </button>
              ))}
            </div>

            <div className="code-list-table">
              <div className="code-list-head">
                <span>代码库 / 状态</span>
                <span>来源地址</span>
                <span>关联业务单元</span>
                <span>分支</span>
                <span>最近加载</span>
                <span>操作</span>
              </div>
              {filteredRepositories.map((repository) => {
                const loading = isRepositoryLoading(repository.id)
                const projectBindings = currentProjectBindings(repository)
                const unitNames = projectBindings.map((binding) => `${unitNameOf(binding.projectId, binding.businessUnitId)} · ${binding.branch || '未配置分支'}`)
                const branchLabels = Array.from(new Set(projectBindings.map((binding) => binding.branch).filter(Boolean)))
                const hasIndex = projectBindings.some((binding) => Boolean(binding.index))
                const allIndexed = projectBindings.length > 0 && projectBindings.every((binding) => Boolean(binding.index))
                return (
                  <div className={`code-list-row ${repository.enabled ? '' : 'is-disabled'}`} key={repository.id}>
                    <div className="code-repo-cell">
                      <div className="code-repo-title">
                        <span className={`tag ${repository.sourceType === 'remote' ? 'navy' : 'green'}`}>{repository.sourceType === 'remote' ? '在线' : '本地'}</span>
                        <strong title={repository.name}>{repository.name}</strong>
                      </div>
                      <div className="code-repo-badges">
                        {repository.module ? <span className="tag purple">{repository.module}</span> : null}
                        <span className={`tag ${!repository.enabled ? 'orange' : allIndexed ? 'green' : 'orange'}`}>
                          {!repository.enabled ? '已停用' : allIndexed ? '已解析' : '待加载'}
                        </span>
                      </div>
                    </div>
                    <span className="code-list-address" title={sourceAddress(repository)}>{sourceAddress(repository)}</span>
                    <div className="code-unit-tags">
                      {unitNames.length
                        ? unitNames.map((name, index) => <span className="tag gray" key={`${repository.id}-unit-${index}`}>{name}</span>)
                        : <span className="tag gray">当前项目未关联</span>}
                    </div>
                    <span className="code-list-branch" title={branchLabels.join('、') || '未配置分支'}>
                      <GitBranch size={12} />
                      <span className="code-list-branch-name">{branchLabels.length ? branchLabels.join('、') : '未配置分支'}</span>
                    </span>
                    <span className="code-list-time">{formatLoadedAt(repository.lastIndexedAt)}</span>
                    <div className="code-list-actions">
                      <button className="btn tiny" type="button" onClick={() => openDetail(repository)}>详情</button>
                      <button className="icon-btn" type="button" title="编辑配置" aria-label={`编辑代码库 ${repository.name}`} onClick={() => openEdit(repository)}><Pencil size={13} /></button>
                      {hasIndex ? (
                        <button
                          className="btn tiny"
                          type="button"
                          disabled={updatingId === repository.id || !repository.enabled}
                          title={!repository.enabled ? '代码库已停用，启用后再更新' : undefined}
                          onClick={() => void beginUpdate(repository)}
                        >
                          {updatingId === repository.id ? <RefreshCw size={12} className="spin" /> : <RefreshCw size={12} />} 更新
                        </button>
                      ) : (
                        <button
                          className="btn tiny primary"
                          type="button"
                          disabled={loading || !repository.enabled}
                          title={!repository.enabled ? '代码库已停用，启用后再加载' : undefined}
                          onClick={() => void startRepositoryLoad([repository.id], '已开始后台加载代码记忆，可以继续其他操作')}
                        >
                          {loading ? <RefreshCw size={12} className="spin" /> : <Download size={12} />}
                          {loading ? '加载中' : '加载记忆'}
                        </button>
                      )}
                      <button className="icon-btn" type="button" title="移除代码库" aria-label={`移除代码库 ${repository.name}`} onClick={() => void removeRepository(repository)}><Trash2 size={13} /></button>
                    </div>
                  </div>
                )
              })}
              {!filteredRepositories.length ? (
                <div className="code-list-empty">
                  <Code2 size={24} />
                  <strong>{repositories.length ? `「${filterLabel}」下还没有代码库` : '当前项目还没有代码库'}</strong>
                  <span>{repositories.length ? '可以为这个业务单元添加前端、后端或 App 端等多个代码库。' : '同一个项目、同一个业务单元都可以关联多个代码库，例如前端、后端、App 端或不同模块。'}</span>
                  <button className="btn primary" type="button" onClick={openNew}><Plus size={15} /> 新增代码库</button>
                </div>
              ) : null}
            </div>
          </section>
        ) : null}

        {view === 'form' ? (
          <section className="panel code-form-panel">
            <div className="panel-heading compact">
              <div>
                <div className="eyebrow">REPOSITORY CONFIG</div>
                <h3>{editingId ? `编辑「${editingRepository?.name || '代码库'}」` : '配置一个代码库'}</h3>
                <p>一次只配置一个代码库。同一业务单元可重复添加多个代码库，用「模块 / 用途」区分前端、后端、App 端或不同模块。</p>
              </div>
              <span className="tag gray">{units.length} 个业务单元</span>
            </div>

            <div className="code-form-section">
              <div className="code-form-section-head">
                <span className="code-form-step">01</span>
                <div>
                  <h4>基本信息</h4>
                  <p>用名称和模块快速区分同一项目、同一业务单元下的多个代码库。</p>
                </div>
              </div>
              <div className="code-form-grid">
                <label className="form-field">
                  <span>代码库名称 <em>可选</em></span>
                  <input
                    value={form.name}
                    onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                    placeholder="如：订单前端 Web；留空自动使用仓库名"
                  />
                </label>
                <label className="form-field">
                  <span>模块 / 用途 <em>可选</em></span>
                  <input
                    value={form.moduleName}
                    onChange={(event) => setForm((current) => ({ ...current, moduleName: event.target.value }))}
                    placeholder="如：前端、后端、App 端、订单模块"
                  />
                </label>
              </div>
              <div className="code-module-presets" aria-label="常用模块">
                <span>常用：</span>
                {MODULE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={form.moduleName === preset ? 'is-active' : ''}
                    onClick={() => setForm((current) => ({ ...current, moduleName: preset }))}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="code-form-section">
              <div className="code-form-section-head">
                <span className="code-form-step">02</span>
                <div>
                  <h4>代码来源</h4>
                  <p>支持在线 Git 仓库与本地目录。同一仓库只需配置一次，可关联多个项目与业务单元；请先读取分支，再在下方为每个业务单元选择对应分支。</p>
                </div>
              </div>
              <div className="code-source-grid">
                <div className="form-field">
                  <span>来源类型</span>
                  <DropdownSelect
                    value={form.sourceType}
                    options={[{ value: 'remote', label: '在线 Git 仓库' }, { value: 'local', label: '本地目录' }]}
                    onChange={(value) => {
                      const nextType = value === 'local' ? 'local' : 'remote'
                      if (nextType === form.sourceType) return
                      setBranches([])
                      setBranchFilter('')
                      closeBranchPicker()
                      setForm((current) => ({
                        ...current, sourceType: nextType, source: '',
                        bindings: current.bindings.map((binding) => ({ ...binding, branch: '' }))
                      }))
                    }}
                    ariaLabel="代码来源类型"
                  />
                </div>
                <label className="form-field code-source-address">
                  <span>{form.sourceType === 'remote' ? 'Git 地址' : '本地目录路径'}</span>
                  <input
                    value={form.source}
                    onChange={(event) => setForm((current) => ({ ...current, source: event.target.value }))}
                    placeholder={form.sourceType === 'remote' ? 'https://github.com/org/repo.git' : 'D:\\code\\my-project'}
                  />
                </label>
                <button className="btn" type="button" disabled={!form.source.trim() || loadingBranches} onClick={() => void readBranches()}>
                  {loadingBranches ? <RefreshCw size={14} className="spin" /> : <GitBranch size={14} />}
                  读取分支
                </button>
              </div>
            </div>

            <div className="code-form-section">
              <div className="code-form-section-head">
                <span className="code-form-step">03</span>
                <div>
                  <h4>项目、业务单元与分支</h4>
                  <p>同一代码库可关联多个项目与业务单元；每个「项目 + 业务单元」必须指定分支，不同业务单元可以选择相同或不同分支。</p>
                </div>
              </div>
              <div className="code-binding-list">
                {form.bindings.map((binding, index) => {
                  const unitsForProject = projectUnits[binding.projectId] || []
                  return (
                    <div className="code-binding-row" key={index}>
                      <div className="form-field">
                        <span>项目</span>
                        <DropdownSelect
                          value={binding.projectId}
                          options={projects.map((item) => ({ value: item.id, label: item.name }))}
                          onChange={(value) => changeBindingProject(index, value)}
                          ariaLabel="关联项目"
                        />
                      </div>
                      <div className="form-field">
                        <span>业务单元</span>
                        <DropdownSelect
                          value={binding.businessUnitId}
                          options={unitsForProject.map((unit) => ({ value: unit.id, label: unit.name }))}
                          onChange={(value) => updateBinding(index, { businessUnitId: value })}
                          ariaLabel="关联业务单元"
                          disabled={!binding.projectId || !unitsForProject.length}
                        />
                      </div>
                      <label className="form-field">
                        <span>分支 <em>必填</em></span>
                        <input
                          value={binding.branch}
                          onChange={(event) => updateBinding(index, { branch: event.target.value })}
                          placeholder="读取分支后点选，或手动输入"
                        />
                      </label>
                      <button
                        className="btn"
                        type="button"
                        disabled={loadingBranches || !branches.length}
                        onClick={() => openBranchPicker(index)}
                      >
                        <GitBranch size={14} /> 选择分支
                      </button>
                      <button className="icon-btn" type="button" title="移除该关联" onClick={() => removeBinding(index)}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  )
                })}
              </div>
              <div className="code-binding-tools">
                <button className="btn tiny" type="button" onClick={addBinding}>
                  <Plus size={12} /> 添加项目 / 业务单元 / 分支
                </button>
                <span className="code-form-hint">
                  {branches.length
                    ? `已读取 ${branches.length} 个分支，点击各关联行的「选择分支」在弹窗中筛选选择`
                    : '请先在上方点击「读取分支」；也可以在各关联行直接手动输入分支名'}
                </span>
              </div>
              <p className="code-form-hint">
                已添加 {form.bindings.length} 条关联；每个项目 + 业务单元都必须选择一个分支，同一项目下同一业务单元只保留一条关联。
              </p>
            </div>

            <div className="code-form-section">
              <div className="code-form-section-head">
                <span className="code-form-step">04</span>
                <div>
                  <h4>说明与启用</h4>
                  <p>说明会进入代码理解文档与项目记忆，便于 AI 区分不同代码库的职责。</p>
                </div>
              </div>
              <label className="form-field">
                <span>说明 <em>可选</em></span>
                <textarea
                  rows={2}
                  value={form.description}
                  onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))}
                  placeholder="例如：订单服务后端接口仓库，包含订单、支付回调与履约模块"
                />
              </label>
              <label className="code-enable-toggle">
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(event) => setForm((current) => ({ ...current, enabled: event.target.checked }))}
                />
                <span>
                  <strong>启用代码库</strong>
                  <small>停用后不参与项目记忆、版本关联、加载与更新</small>
                </span>
              </label>
            </div>

            <div className="code-form-actions">
              <button className="btn primary" type="button" disabled={savingConfig} onClick={() => void saveConfig()}>
                {savingConfig ? <RefreshCw size={15} className="spin" /> : <Save size={15} />}
                {savingConfig ? '正在保存…' : editingId ? '保存修改' : '保存代码库'}
              </button>
              <button className="btn" type="button" disabled={savingConfig} onClick={cancelForm}>取消</button>
              <span className="code-unit-hint">
                保存只写入配置。{editingId ? '修改关联范围后，项目记忆与版本记忆会自动刷新。' : '保存后回到列表，点击「加载记忆」在后台解析，不影响继续使用其他页面。'}
              </span>
            </div>
          </section>
        ) : null}

        {view === 'detail' && selectedRepository ? (
          <>
            <section className="panel code-detail-panel">
              <div className="panel-heading compact">
                <div>
                  <div className="eyebrow">CODE REPOSITORY</div>
                  <h3>{selectedRepository.name}</h3>
                  <p>当前已有功能与解析结果；更新时会重新读取该代码库并同步记忆与文档。</p>
                </div>
                <div className="code-detail-meta">
                  <span className={`tag ${selectedRepository.sourceType === 'remote' ? 'navy' : 'green'}`}>{selectedRepository.sourceType === 'remote' ? '在线' : '本地'}</span>
                  {selectedRepository.module ? <span className="tag purple">{selectedRepository.module}</span> : null}
                  <span className="tag gray">关联 {selectedRepository.bindings.length} 条</span>
                  <span className={`tag ${!selectedRepository.enabled ? 'orange' : selectedRepository.bindings.some((binding) => binding.index) ? 'green' : 'orange'}`}>
                    {!selectedRepository.enabled ? '已停用' : selectedRepository.bindings.some((binding) => binding.index) ? '已解析' : '待加载'}
                  </span>
                </div>
              </div>
              <div className="code-detail-grid">
                <div><span>代码库名称</span><strong>{selectedRepository.name}</strong></div>
                <div><span>模块 / 用途</span><strong>{selectedRepository.module || '未标注'}</strong></div>
                <div><span>来源地址</span><strong title={sourceAddress(selectedRepository)}>{sourceAddress(selectedRepository)}</strong></div>
                <div><span>分支</span><strong>{Array.from(new Set(selectedRepository.bindings.map((binding) => binding.branch).filter(Boolean))).join('、') || '未配置分支'}</strong></div>
                <div>
                  <span>项目 / 业务单元 / 分支</span>
                  <div className="code-unit-tags code-detail-unit-tags">
                    {selectedRepository.bindings.length
                      ? selectedRepository.bindings.map((binding, index) => (
                        <span className="tag gray" key={`${binding.projectId}-${binding.businessUnitId}-${index}`}>
                          {projectNameOf(binding.projectId)} · {unitNameOf(binding.projectId, binding.businessUnitId)} · {binding.branch || '未配置分支'}
                        </span>
                      ))
                      : <span className="tag gray">未关联项目与业务单元</span>}
                  </div>
                </div>
                <div><span>加载时间</span><strong>{formatLoadedAt(selectedRepository.lastIndexedAt)}</strong></div>
                <div className="code-detail-wide"><span>说明</span><strong title={selectedRepository.description}>{selectedRepository.description || '暂无说明'}</strong></div>
              </div>
              <div className="code-detail-links">
                {selectedRepository.enabled ? (
                  <>
                    <span><Check size={13} /> 已写入项目记忆</span>
                    <span><Check size={13} /> 已纳入版本记忆的关联代码库</span>
                  </>
                ) : (
                  <span className="code-detail-disabled">已停用：不参与项目记忆、版本关联、加载与更新</span>
                )}
                <button className="btn tiny" type="button" onClick={() => openEdit(selectedRepository)}><Pencil size={12} /> 编辑配置</button>
              </div>
            </section>

            {selectedRepositoryIndex ? (
              <>
                <section className="panel code-detail-panel">
                  <div className="panel-heading compact">
                    <div>
                      <div className="eyebrow">DESIGN &amp; CONSTRAINTS</div>
                      <h3>核心设计与前端约束</h3>
                    </div>
                  </div>
                  <div className="code-detail-columns">
                    <div className="code-detail-block">
                      <h4>核心设计</h4>
                      <ul>{detailList(selectedRepositoryIndex.architecture, '暂无架构信息').map((item, index) => <li key={`design-${index}`}>{item}</li>)}</ul>
                    </div>
                    <div className="code-detail-block">
                      <h4>前端约束</h4>
                      <ul>{detailList(selectedRepositoryIndex.frontendConstraints, '暂无前端约束').map((item, index) => <li key={`constraint-${index}`}>{item}</li>)}</ul>
                    </div>
                  </div>
                </section>

                <section className="panel code-detail-panel">
                  <div className="panel-heading compact">
                    <div>
                      <div className="eyebrow">EXISTING CAPABILITIES</div>
                      <h3>当前已有功能</h3>
                      <p>来自代码解析结果，已同步用于项目记忆和总控上下文。</p>
                    </div>
                  </div>
                  <div className="code-detail-columns">
                    <div className="code-detail-block">
                      <h4>核心流程</h4>
                      <ul>{detailList(selectedRepositoryIndex.coreFlows, '暂无核心流程信息').map((item, index) => <li key={`flow-${index}`}>{item}</li>)}</ul>
                    </div>
                    <div className="code-detail-block">
                      <h4>页面与组件</h4>
                      <div className="code-detail-tags">
                        {detailList(selectedRepositoryIndex.components, '暂无组件').slice(0, 60).map((item) => <span className="tag gray" key={`component-${item}`}>{item}</span>)}
                      </div>
                    </div>
                    <div className="code-detail-block">
                      <h4>路由</h4>
                      <div className="code-detail-tags">
                        {detailList(selectedRepositoryIndex.routes, '暂无路由').slice(0, 60).map((item) => <span className="tag gray" key={`route-${item}`}>{item}</span>)}
                      </div>
                    </div>
                    <div className="code-detail-block">
                      <h4>接口</h4>
                      <div className="code-detail-tags">
                        {detailList(selectedRepositoryIndex.apis, '暂无接口').slice(0, 60).map((item) => <span className="tag gray" key={`api-${item}`}>{item}</span>)}
                      </div>
                    </div>
                    <div className="code-detail-block">
                      <h4>数据模型 / 表</h4>
                      <div className="code-detail-tags">
                        {detailList(selectedRepositoryIndex.tables, '暂无数据模型').slice(0, 60).map((item) => <span className="tag gray" key={`table-${item}`}>{item}</span>)}
                      </div>
                    </div>
                  </div>
                </section>
              </>
            ) : (
              <section className="panel code-detail-panel">
                <div className="empty-state">
                  {selectedRepository.enabled
                    ? '该代码库还没有解析结果。点击右上角「加载记忆」，或在列表中点击「加载记忆」开始后台解析。'
                    : '该代码库已停用。请先点击「编辑配置」启用，再加载代码记忆。'}
                </div>
              </section>
            )}
          </>
        ) : null}
      </div>

      <Modal
        open={branchPickerOpen}
        title="选择分支"
        eyebrow="SELECT BRANCH"
        subtitle={branchPickerBinding
          ? `为「${projectNameOf(branchPickerBinding.projectId)} / ${unitNameOf(branchPickerBinding.projectId, branchPickerBinding.businessUnitId)}」选择分支，共 ${branches.length} 个（含本地与远端跟踪分支）。`
          : `共 ${branches.length} 个分支（含本地与远端跟踪分支），可输入关键字筛选后点选。`}
        size="md"
        onClose={closeBranchPicker}
      >
        <div className="code-branch-picker">
          <div className="code-branch-toolbar">
            <input
              className="code-branch-filter"
              value={branchFilter}
              onChange={(event) => setBranchFilter(event.target.value)}
              placeholder={`筛选分支，共 ${branches.length} 个`}
              autoFocus
            />
            {branchFilter.trim() ? (
              <span className="code-branch-hint">{filteredBranches.length} / {branches.length}</span>
            ) : null}
          </div>
          <div className="code-branch-list" role="listbox" aria-label="分支列表">
            {filteredBranches.length ? filteredBranches.map((item) => (
              <button
                key={item}
                type="button"
                role="option"
                aria-selected={(branchPickerBinding?.branch || '').trim() === item}
                className={`code-branch-option ${(branchPickerBinding?.branch || '').trim() === item ? 'is-active' : ''}`}
                onClick={() => {
                  if (branchPickerTarget !== null) updateBinding(branchPickerTarget, { branch: item })
                  closeBranchPicker()
                }}
              >
                <GitBranch size={12} />
                <span>{item}</span>
                {(branchPickerBinding?.branch || '').trim() === item ? <Check size={12} /> : null}
              </button>
            )) : (
              <div className="code-branch-empty">没有匹配的分支</div>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(updatePreview)}
        title="待更新记忆与现有记忆库存在差异"
        eyebrow="MEMORY CONFLICT"
        subtitle={updatePreview ? `代码库：${updatePreview.repositoryName} · 关联范围：${updatePreview.unitName} · 分支 ${updatePreview.branch}。仅比较当前代码库的记忆，其他代码库不受影响。` : ''}
        size="lg"
        onClose={cancelUpdate}
        footer={updatePreview ? (
          <>
            <button className="btn" type="button" onClick={cancelUpdate}>取消，保持现有记忆</button>
            <button className="btn primary" type="button" disabled={updatingId === updatePreview.repositoryId} onClick={() => void applyUpdate(updatePreview.repositoryId, updatePreview.repositoryName)}>
              {updatingId === updatePreview.repositoryId ? <RefreshCw size={14} className="spin" /> : <Check size={14} />} 使用新记忆更新
            </button>
          </>
        ) : null}
      >
        {updatePreview ? (
          <div className="code-conflict-list">
            <p className="code-conflict-note">以下内容会在确认后替换当前代码库的现有记忆，并同步更新代码理解文档。其他代码库的记忆不受影响，请确认是否继续。</p>
            {updatePreview.changes.map((change) => (
              <div className="code-conflict-item" key={change.label}>
                <strong>{change.label}</strong>
                <div className="code-conflict-diff">
                  <div>
                    <span>现有记忆</span>
                    <p>{change.before || '暂无'}</p>
                  </div>
                  <div>
                    <span>待更新记忆</span>
                    <p>{change.after || '暂无'}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </Modal>
    </div>
  )
}
