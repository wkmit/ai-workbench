import { ArrowUpRight, Check, ChevronRight, Download, Factory, FolderKanban, FolderPlus, GitBranch, Pencil, Plus, RefreshCw, Scissors, Search, Trash2, Upload, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { UNSCHEDULED_VERSION_ID } from '../../shared/types'
import type { BootstrapData, BusinessUnit, ProjectSummary, VersionSplitCandidate, VersionSplitRecord, VersionSummary } from '../../shared/types'
import Modal from './Modal'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
  onOpenRequirements?: (target: { versionId?: string; businessUnitId?: string }) => void
}

const PROJECT_COLORS = ['#0b7285', '#3b6ea5', '#7a5aa6', '#b0662e', '#2c7f56', '#5a6b7b']
const UNIT_STATUSES = ['进行中', '规划中', '已暂停']

export default function ProjectsPage({ bootstrap, onRefresh, onOpenRequirements }: Props): React.JSX.Element {
  const {
    project, projects, businessUnits, versions,
    requirements = [], documents = [], flowCards = [], sessions = [],
    skills = [], workflows = [], mcpServers = [], prd = null
  } = bootstrap
  const [projectFormMode, setProjectFormMode] = useState<'create' | 'edit' | null>(null)
  const [projectName, setProjectName] = useState('')
  const [shortName, setShortName] = useState('')
  const [projectSummary, setProjectSummary] = useState('')
  const [projectStage, setProjectStage] = useState('启动')
  const [projectProgress, setProjectProgress] = useState('0')
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectMessage, setProjectMessage] = useState('')
  const [projectError, setProjectError] = useState('')
  const [projectListOpen, setProjectListOpen] = useState(false)
  const [selectedUnitId, setSelectedUnitId] = useState('')
  const [unitMoreOpen, setUnitMoreOpen] = useState(false)
  const [versionMoreOpen, setVersionMoreOpen] = useState(false)

  const [unitFormMode, setUnitFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingUnitId, setEditingUnitId] = useState('')
  const [unitName, setUnitName] = useState('')
  const [unitDescription, setUnitDescription] = useState('')
  const [unitOwner, setUnitOwner] = useState('我')
  const [unitStatus, setUnitStatus] = useState('进行中')
  const [unitBusy, setUnitBusy] = useState(false)

  const [versionFormMode, setVersionFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingVersionId, setEditingVersionId] = useState('')
  const [label, setLabel] = useState('')
  const [summary, setSummary] = useState('')
  const [releaseStatus, setReleaseStatus] = useState('未上线')
  const [unitId, setUnitId] = useState(businessUnits[0]?.id || '')
  const [versionBusy, setVersionBusy] = useState(false)
  const [versionMessage, setVersionMessage] = useState('')
  const [versionError, setVersionError] = useState('')
  const [splitSourceId, setSplitSourceId] = useState('')
  const [splitCandidates, setSplitCandidates] = useState<VersionSplitCandidate[]>([])
  const [splitTarget, setSplitTarget] = useState('')
  const [splitNewLabel, setSplitNewLabel] = useState('')
  const [splitPointIds, setSplitPointIds] = useState<Set<string>>(new Set())
  const [splitLoading, setSplitLoading] = useState(false)
  const [splitBusy, setSplitBusy] = useState(false)
  const [splitError, setSplitError] = useState('')
  const [splitLogs, setSplitLogs] = useState<VersionSplitRecord[]>([])
  const [projectQuery, setProjectQuery] = useState('')

  const filteredProjects = useMemo(() => {
    const query = projectQuery.trim().toLowerCase()
    if (!query) return projects
    return projects.filter((item) => [item.name, item.summary, item.stage].some((value) => value.toLowerCase().includes(query)))
  }, [projectQuery, projects])

  const currentVersion = versions.find((version) => version.isCurrent) || versions[0]
  const selectedUnit = businessUnits.find((unit) => unit.id === selectedUnitId) || businessUnits[0]
  const orderedBusinessUnits = selectedUnit
    ? [selectedUnit, ...businessUnits.filter((unit) => unit.id !== selectedUnit.id)]
    : []
  const visibleBusinessUnits = orderedBusinessUnits.slice(0, 2)
  const linkedVersions = versions.filter((version) => version.businessUnitId === selectedUnit?.id)
  const orderedVersions = [...linkedVersions].sort((left, right) => Number(right.isCurrent) - Number(left.isCurrent))
  const visibleVersions = orderedVersions.slice(0, 2)
  const requirementPoints = requirements.reduce((sum, item) => sum + (item.pointCount || 0), 0)
  const enabledDocuments = documents.filter((item) => item.enabled).length
  const enabledSkills = skills.filter((item) => item.enabled).length
  const enabledWorkflows = workflows.filter((item) => item.enabled).length
  const enabledMcpServers = mcpServers.filter((item) => item.enabled).length
  const totalMessages = sessions.reduce((sum, item) => sum + (item.messageCount || 0), 0)
  const recentActivity = useMemo(() => {
    const items: Array<{ kind: string; title: string; at: string }> = [
      ...documents.map((item) => ({ kind: '文档', title: item.title, at: item.updatedAt })),
      ...sessions.map((item) => ({ kind: '会话', title: item.title, at: item.updatedAt })),
      ...skills.map((item) => ({ kind: '技能', title: item.name, at: item.updatedAt })),
      ...workflows.map((item) => ({ kind: '工作流', title: item.name, at: item.updatedAt }))
    ]
    return items
      .filter((item) => item.title && item.at)
      .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
      .slice(0, 5)
  }, [documents, sessions, skills, workflows])

  useEffect(() => {
    if (!businessUnits.some((unit) => unit.id === unitId)) {
      setUnitId(businessUnits[0]?.id || '')
    }
  }, [businessUnits, unitId])

  useEffect(() => {
    if (!businessUnits.length) {
      setSelectedUnitId('')
      return
    }
    if (businessUnits.some((unit) => unit.id === selectedUnitId)) return
    const preferred = currentVersion?.businessUnitId
    setSelectedUnitId(businessUnits.some((unit) => unit.id === preferred) ? preferred || '' : businessUnits[0].id)
  }, [businessUnits, selectedUnitId, currentVersion?.businessUnitId])

  useEffect(() => {
    if (!project) {
      setSplitLogs([])
      return
    }
    let cancelled = false
    window.workbench.projects.versionSplits().then((logs) => {
      if (!cancelled) setSplitLogs(logs)
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [project?.id])

  const beginCreateProject = (): void => {
    setProjectFormMode('create')
    setProjectName('')
    setShortName('')
    setProjectSummary('')
    setProjectStage('启动')
    setProjectProgress('0')
    setProjectError('')
    setProjectMessage('')
  }

  const beginEditProject = (): void => {
    if (!project) return
    setProjectFormMode('edit')
    setProjectName(project.name)
    setShortName(project.short)
    setProjectSummary(project.summary)
    setProjectStage(project.stage)
    setProjectProgress(String(project.progress))
    setProjectError('')
    setProjectMessage('')
  }

  const saveProject = async (): Promise<void> => {
    if (!projectName.trim() || projectBusy) return
    setProjectBusy(true)
    setProjectError('')
    setProjectMessage('')
    try {
      if (projectFormMode === 'edit' && project) {
        await window.workbench.projects.update(project.id, {
          name: projectName.trim(),
          shortName: shortName.trim(),
          summary: projectSummary.trim(),
          stage: projectStage,
          progress: Number(projectProgress) || 0
        })
        setProjectMessage('项目已保存')
      } else {
        await window.workbench.projects.create({
          name: projectName.trim(),
          shortName: shortName.trim() || undefined,
          summary: projectSummary.trim() || undefined,
          stage: projectStage,
          color: PROJECT_COLORS[projects.length % PROJECT_COLORS.length]
        })
        setProjectMessage('项目已创建，并已自动生成主业务单元与初始版本 v0.1')
      }
      setProjectFormMode(null)
      await onRefresh()
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '保存项目失败')
    } finally {
      setProjectBusy(false)
    }
  }

  const deleteProject = async (target: ProjectSummary): Promise<void> => {
    if (!target || projectBusy) return
    const wasCurrent = target.id === project?.id
    if (!window.confirm(`确认删除项目「${target.name}」？项目下的需求、文档、PRD、会话与版本会一起删除。`)) return
    setProjectBusy(true)
    setProjectError('')
    setProjectMessage('')
    try {
      await window.workbench.projects.remove(target.id)
      if (wasCurrent) {
        setProjectFormMode(null)
        setUnitFormMode(null)
        setVersionFormMode(null)
        setProjectListOpen(false)
      }
      setProjectMessage(`项目「${target.name}」已删除`)
      await onRefresh()
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '删除项目失败')
    } finally {
      setProjectBusy(false)
    }
  }

  const setCurrentProject = async (projectId: string): Promise<void> => {
    if (projectBusy) return
    setProjectBusy(true)
    setProjectError('')
    setProjectMessage('')
    try {
      await window.workbench.projects.setCurrent(projectId)
      setProjectFormMode(null)
      setUnitFormMode(null)
      setVersionFormMode(null)
      setProjectMessage('当前项目已切换')
      await onRefresh()
      setProjectListOpen(false)
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '切换项目失败')
    } finally {
      setProjectBusy(false)
    }
  }

  const exportProject = async (): Promise<void> => {
    if (projectBusy || !project) return
    setProjectBusy(true)
    setProjectError('')
    setProjectMessage('')
    try {
      const result = await window.workbench.projects.exportProject()
      if (!result.canceled) setProjectMessage(`项目已导出：${result.path || ''}`)
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '导出项目失败')
    } finally {
      setProjectBusy(false)
    }
  }

  const importProject = async (): Promise<void> => {
    if (projectBusy) return
    setProjectBusy(true)
    setProjectError('')
    setProjectMessage('')
    try {
      const result = await window.workbench.projects.importProject()
      if (!result.canceled) {
        setProjectMessage(`项目已导入并切换：${result.project?.name || ''}`)
        await onRefresh()
      }
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '导入项目失败')
    } finally {
      setProjectBusy(false)
    }
  }

  const beginCreateUnit = (): void => {
    setUnitFormMode('create')
    setEditingUnitId('')
    setUnitName('')
    setUnitDescription('')
    setUnitOwner('我')
    setUnitStatus('进行中')
    setProjectError('')
    setProjectMessage('')
  }

  const beginEditUnit = (unit: BusinessUnit): void => {
    setUnitFormMode('edit')
    setEditingUnitId(unit.id)
    setUnitName(unit.name)
    setUnitDescription(unit.description)
    setUnitOwner(unit.owner)
    setUnitStatus(unit.status)
    setProjectError('')
    setProjectMessage('')
  }

  const saveUnit = async (): Promise<void> => {
    if (!unitName.trim() || unitBusy) return
    setUnitBusy(true)
    setProjectError('')
    setProjectMessage('')
    try {
      if (unitFormMode === 'edit' && editingUnitId) {
        await window.workbench.projects.updateUnit(editingUnitId, {
          name: unitName.trim(),
          description: unitDescription.trim(),
          owner: unitOwner.trim(),
          status: unitStatus
        })
        setProjectMessage('业务单元已保存')
      } else {
        await window.workbench.projects.createUnit({
          name: unitName.trim(),
          description: unitDescription.trim(),
          owner: unitOwner.trim(),
          status: unitStatus
        })
        setProjectMessage('业务单元已新增')
      }
      setUnitFormMode(null)
      await onRefresh()
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '保存业务单元失败')
    } finally {
      setUnitBusy(false)
    }
  }

  const deleteUnit = async (unit: BusinessUnit): Promise<void> => {
    if (!window.confirm(`确认删除业务单元「${unit.name}」？`)) return
    setProjectError('')
    setProjectMessage('')
    try {
      await window.workbench.projects.removeUnit(unit.id)
      setUnitFormMode(null)
      setProjectMessage('业务单元已删除')
      await onRefresh()
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : '删除业务单元失败')
    }
  }

  const beginCreateVersion = (): void => {
    setVersionFormMode('create')
    setEditingVersionId('')
    setLabel('')
    setSummary('')
    setReleaseStatus('未上线')
    setUnitId(selectedUnit?.id || businessUnits[0]?.id || '')
    setVersionMessage('')
    setVersionError('')
  }

  const beginEditVersion = (version: VersionSummary): void => {
    setVersionFormMode('edit')
    setEditingVersionId(version.id)
    setLabel(version.label)
    setSummary(version.summary)
    setReleaseStatus(version.releaseStatus || '未上线')
    setUnitId(version.businessUnitId)
    setVersionMessage('')
    setVersionError('')
  }

  const saveVersion = async (): Promise<void> => {
    if (!label.trim() || !unitId || versionBusy) return
    setVersionBusy(true)
    setVersionError('')
    setVersionMessage('')
    try {
      if (versionFormMode === 'edit' && editingVersionId) {
        await window.workbench.projects.updateVersion(editingVersionId, {
          label: label.trim(),
          summary: summary.trim(),
          releaseStatus,
          businessUnitId: unitId
        })
        setVersionMessage('版本已保存')
      } else {
        await window.workbench.projects.createVersion({
          label: label.trim(),
          summary: summary.trim(),
          releaseStatus,
          businessUnitId: unitId
        })
        setVersionMessage('版本已创建')
      }
      setVersionFormMode(null)
      await onRefresh()
    } catch (caught) {
      setVersionError(caught instanceof Error ? caught.message : '保存版本失败')
    } finally {
      setVersionBusy(false)
    }
  }

  const deleteVersion = async (version: VersionSummary): Promise<void> => {
    if (!window.confirm(`确认删除版本「${version.label}」？`)) return
    setVersionError('')
    setVersionMessage('')
    try {
      await window.workbench.projects.removeVersion(version.id)
      setVersionFormMode(null)
      setVersionMessage('版本已删除')
      await onRefresh()
    } catch (caught) {
      setVersionError(caught instanceof Error ? caught.message : '删除版本失败')
    }
  }

  const beginSplitVersion = async (version: VersionSummary): Promise<void> => {
    setSplitSourceId(version.id)
    setSplitCandidates([])
    setSplitPointIds(new Set())
    setSplitTarget('')
    setSplitNewLabel('')
    setSplitError('')
    setVersionMessage('')
    setVersionError('')
    setSplitLoading(true)
    try {
      const candidates = await window.workbench.projects.splitCandidates(version.id)
      setSplitCandidates(candidates)
      setSplitPointIds(new Set(candidates.flatMap((group) => group.points.map((point) => point.id))))
      const targets = versions.filter((item) => item.id !== version.id && item.businessUnitId === version.businessUnitId)
      setSplitTarget(targets[0]?.id || UNSCHEDULED_VERSION_ID)
    } catch (caught) {
      setVersionError(caught instanceof Error ? caught.message : '读取可拆分需求点失败')
      setSplitSourceId('')
    } finally {
      setSplitLoading(false)
    }
  }

  const toggleSplitPoint = (pointId: string): void => {
    setSplitPointIds((current) => {
      const next = new Set(current)
      if (next.has(pointId)) next.delete(pointId)
      else next.add(pointId)
      return next
    })
  }

  const setAllSplitPoints = (checked: boolean): void => {
    setSplitPointIds(new Set(checked ? splitCandidates.flatMap((group) => group.points.map((point) => point.id)) : []))
  }

  const confirmSplitVersion = async (): Promise<void> => {
    const source = versions.find((version) => version.id === splitSourceId)
    if (!source || splitBusy) return
    const pointIds = [...splitPointIds]
    if (!pointIds.length) {
      setSplitError('至少选择一个要拆出的需求点')
      return
    }
    if (splitTarget === '__new__' && !splitNewLabel.trim()) {
      setSplitError('填写新版本名称')
      return
    }
    setSplitBusy(true)
    setSplitError('')
    setVersionError('')
    try {
      const result = await window.workbench.projects.splitVersion({
        sourceVersionId: source.id,
        targetVersionId: splitTarget === '__new__' ? undefined : splitTarget,
        newVersionLabel: splitTarget === '__new__' ? splitNewLabel.trim() : undefined,
        pointIds
      })
      setSplitSourceId('')
      setSplitCandidates([])
      setSplitPointIds(new Set())
      setSplitNewLabel('')
      setVersionMessage(`已拆分 ${result.moved} 个需求点到「${result.toLabel}」`)
      await onRefresh()
      setSplitLogs(await window.workbench.projects.versionSplits())
    } catch (caught) {
      setSplitError(caught instanceof Error ? caught.message : '拆分版本失败')
    } finally {
      setSplitBusy(false)
    }
  }

  const setCurrentVersion = async (versionId: string): Promise<void> => {
    if (versionBusy) return
    setVersionBusy(true)
    setVersionError('')
    setVersionMessage('')
    try {
      await window.workbench.projects.setCurrentVersion(versionId)
      setVersionMessage('当前版本已切换')
      await onRefresh()
    } catch (caught) {
      setVersionError(caught instanceof Error ? caught.message : '切换版本失败')
    } finally {
      setVersionBusy(false)
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">PROJECTS</div>
          <h1>项目</h1>
          <p className="subtle">工作空间可以包含多个项目。每个项目包含业务单元、版本、需求、文档与 PRD。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" onClick={() => setProjectListOpen(true)}>
            <FolderKanban size={14} /> 项目列表 <span className="project-count-badge">{projects.length}</span>
          </button>
          <button className="btn" type="button" disabled={projectBusy || !project} onClick={() => void exportProject()}>
            <Download size={14} /> 导出项目
          </button>
          <button className="btn" type="button" disabled={projectBusy} onClick={() => void importProject()}>
            <Upload size={14} /> 导入项目
          </button>
          {project ? (
            <button className="btn" type="button" onClick={beginEditProject}>
              <Pencil size={14} /> 编辑当前项目
            </button>
          ) : null}
          <button className="btn primary" type="button" onClick={beginCreateProject}>
            <Plus size={15} /> 新建项目
          </button>
          <span className="tag navy">{projects.length} 个项目</span>
        </div>
      </div>

      <Modal
        open={Boolean(projectFormMode)}
        title={projectFormMode === 'edit' ? '编辑项目' : '新建项目'}
        eyebrow={projectFormMode === 'edit' ? 'EDIT PROJECT' : 'NEW PROJECT'}
        subtitle="维护项目基础信息、阶段与进度。项目数据会保存到当前工作空间。"
        size="lg"
        onClose={() => setProjectFormMode(null)}
      >
          <div className="project-create-grid">
            <label className="form-field">
              <span>项目名称</span>
              <input value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="例如：华东汽配 · 审计工作台" />
            </label>
            <label className="form-field">
              <span>项目简称</span>
              <input value={shortName} onChange={(event) => setShortName(event.target.value)} placeholder="例如：华东汽配" />
            </label>
            <label className="form-field">
              <span>当前阶段</span>
              <select value={projectStage} onChange={(event) => setProjectStage(event.target.value)}>
                <option>启动</option>
                <option>需求调研</option>
                <option>方案验证</option>
                <option>开发中</option>
                <option>验收中</option>
              </select>
            </label>
            <label className="form-field">
              <span>进度（%）</span>
              <input type="number" min={0} max={100} value={projectProgress} onChange={(event) => setProjectProgress(event.target.value)} />
            </label>
            <label className="form-field project-create-wide">
              <span>项目摘要</span>
              <input value={projectSummary} onChange={(event) => setProjectSummary(event.target.value)} placeholder="这个项目要解决什么问题" />
            </label>
            <div className="project-create-foot">
              <span>{projectFormMode === 'edit' ? '保存后会立即更新当前项目。' : '创建后自动生成：主业务单元 + 初始版本 v0.1'}</span>
              <button className="btn primary" type="button" disabled={projectBusy || !projectName.trim()} onClick={() => void saveProject()}>
                {projectBusy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {projectFormMode === 'edit' ? '保存项目' : '创建项目'}
              </button>
            </div>
          </div>
      </Modal>

      {projectMessage ? <div className="form-success"><Check size={15} /> {projectMessage}</div> : null}
      {projectError ? <div className="form-error" role="alert">{projectError}</div> : null}

      {projects.length === 0 ? (
        <section className="no-project panel">
          <div className="no-project-icon"><FolderPlus size={30} /></div>
          <div className="eyebrow">EMPTY WORKSPACE</div>
          <h2>还没有项目</h2>
          <p>当前工作空间是空的。点击「新建项目」开始，工作空间不会自动生成演示项目。</p>
          <button className="btn primary" type="button" onClick={beginCreateProject}>
            <Plus size={15} /> 新建第一个项目
          </button>
        </section>
      ) : (
        <>
          <Modal
            open={projectListOpen}
            title="项目列表"
            eyebrow="PROJECT LIST"
            subtitle={`当前工作空间共 ${projects.length} 个项目，可搜索并切换当前项目。`}
            size="lg"
            onClose={() => setProjectListOpen(false)}
          >
            {projectError ? <div className="form-error" role="alert">{projectError}</div> : null}
            <div className="project-list-toolbar project-list-modal-toolbar">
              <label className="project-search">
                <Search size={15} />
                <input
                  aria-label="搜索项目"
                  value={projectQuery}
                  placeholder="搜索项目名称、摘要或阶段"
                  onChange={(event) => setProjectQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setProjectQuery('')
                  }}
                />
                {projectQuery ? (
                  <button type="button" aria-label="清除项目搜索" onClick={() => setProjectQuery('')}>
                    <X size={14} />
                  </button>
                ) : null}
              </label>
              <span className="project-search-count">显示 {filteredProjects.length} / {projects.length}</span>
            </div>
            <div className="project-list project-list-modal">
              {filteredProjects.map((item) => (
                <div className={`project-list-row ${item.id === project?.id ? 'current' : ''}`} key={item.id}>
                  <span className="project-list-dot" style={{ background: item.color }} />
                  <div className="project-list-copy">
                    <strong>{item.name}</strong>
                    <small>{item.summary}</small>
                  </div>
                  <span className="tag gray">{item.stage}</span>
                  <div className="project-list-row-actions">
                    {item.id === project?.id ? (
                      <span className="tag green"><Check size={12} /> 当前</span>
                    ) : (
                      <button className="btn tiny" type="button" disabled={projectBusy} onClick={() => void setCurrentProject(item.id)}>设为当前</button>
                    )}
                    <button
                      className="icon-btn project-delete-btn"
                      type="button"
                      title={`删除项目「${item.name}」`}
                      aria-label={`删除项目「${item.name}」`}
                      disabled={projectBusy}
                      onClick={() => void deleteProject(item)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
              {filteredProjects.length === 0 ? (
                <div className="project-list-empty">
                  <strong>没有匹配「{projectQuery.trim()}」的项目</strong>
                  <span>换一个名称、摘要或阶段关键词试试。</span>
                  <button className="btn tiny" type="button" onClick={() => setProjectQuery('')}>清除搜索</button>
                </div>
              ) : null}
            </div>
          </Modal>

          <Modal
            open={unitMoreOpen}
            title="业务单元"
            eyebrow="ALL BUSINESS UNITS"
            subtitle={`共 ${businessUnits.length} 个业务单元。选择一个业务单元，查看并管理它名下的项目版本。`}
            size="lg"
            onClose={() => setUnitMoreOpen(false)}
          >
            <div className="unit-grid project-overflow-list">
              {orderedBusinessUnits.map((unit) => {
                const selected = unit.id === selectedUnit?.id
                return (
                  <div
                    className={`unit-card clickable ${selected ? 'selected' : ''}`}
                    key={unit.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={() => {
                      setSelectedUnitId(unit.id)
                      setUnitMoreOpen(false)
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      if (event.target !== event.currentTarget) return
                      setSelectedUnitId(unit.id)
                      setUnitMoreOpen(false)
                    }}
                  >
                    <div className="unit-card-top">
                      <span className="unit-icon"><Factory size={16} /></span>
                      <div className="unit-card-actions">
                        <span className="tag navy">{unit.status}</span>
                        {selected ? <span className="tag green"><Check size={11} /> 已选择</span> : null}
                      </div>
                    </div>
                    <strong>{unit.name}</strong>
                    <p>{unit.description}</p>
                    <div className="unit-meta">
                      <span>负责人：{unit.owner}</span>
                      <span>{unit.versionCount} 个版本</span>
                      <span className="jump-hint">{selected ? '当前业务单元' : '选择此业务单元'} <ChevronRight size={11} /></span>
                    </div>
                  </div>
                )
              })}
            </div>
          </Modal>

          <Modal
            open={versionMoreOpen}
            title={`项目版本 · ${selectedUnit?.name || '未选择业务单元'}`}
            eyebrow="ALL VERSIONS"
            subtitle={`共 ${orderedVersions.length} 个版本，只展示当前业务单元下的版本。`}
            size="lg"
            onClose={() => setVersionMoreOpen(false)}
          >
            <div className="unit-grid project-overflow-list">
              {orderedVersions.map((version) => (
                <div
                  className={`unit-card version-card clickable ${version.isCurrent ? 'current' : ''}`}
                  key={version.id}
                  role="button"
                  tabIndex={0}
                  title={`查看「${version.label}」下的需求`}
                  onClick={() => {
                    setVersionMoreOpen(false)
                    onOpenRequirements?.({ versionId: version.id })
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    if (event.target !== event.currentTarget) return
                    setVersionMoreOpen(false)
                    onOpenRequirements?.({ versionId: version.id })
                  }}
                >
                  <div className="unit-card-top">
                    <span className="unit-icon"><GitBranch size={16} /></span>
                    <div
                      className="unit-card-actions"
                      onClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => event.stopPropagation()}
                    >
                      <span className="tag navy">{version.releaseStatus}</span>
                      <button className="icon-btn" type="button" title="编辑版本" onClick={() => beginEditVersion(version)}><Pencil size={13} /></button>
                      <button className="icon-btn" type="button" title="删除版本" onClick={() => void deleteVersion(version)}><Trash2 size={13} /></button>
                    </div>
                  </div>
                  <strong>{version.label}</strong>
                  <p>{version.summary || '暂无版本摘要'}</p>
                  <div className="unit-meta version-card-meta">
                    <span>{version.date}</span>
                    <button
                      className="jump-hint unit-link-button"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        setVersionMoreOpen(false)
                        onOpenRequirements?.({ versionId: version.id })
                      }}
                      onKeyDown={(event) => event.stopPropagation()}
                    >
                      查看需求 <ArrowUpRight size={11} />
                    </button>
                    <div
                      className="version-card-actions"
                      onClick={(event) => event.stopPropagation()}
                      onKeyDown={(event) => event.stopPropagation()}
                    >
                      {!version.isCurrent ? (
                        <button className="btn tiny" type="button" disabled={versionBusy} onClick={() => void setCurrentVersion(version.id)}>设为当前</button>
                      ) : <span className="version-current-mark"><Check size={11} /> 当前版本</span>}
                      <button className="btn tiny" type="button" disabled={versionBusy || splitLoading} onClick={() => void beginSplitVersion(version)}>
                        <Scissors size={12} /> 拆分
                      </button>
                    </div>
                  </div>
                </div>
              ))}
              {orderedVersions.length === 0 ? <div className="empty-state">当前业务单元下还没有项目版本。</div> : null}
            </div>
          </Modal>

          {project ? (
            <>
              <section className="project-summary panel">
                <div className="project-summary-main">
                  <div className="eyebrow">CURRENT PROJECT</div>
                  <h2>{project.name}</h2>
                  <p>{project.summary}</p>
                </div>
                <div className="project-summary-meta">
                  <div><span>当前版本</span><strong>{currentVersion?.label || '未选择'}</strong></div>
                  <div><span>项目阶段</span><strong>{project.stage}</strong></div>
                  <div><span>项目进度</span><strong>{project.progress}%</strong></div>
                </div>
              </section>

              <div className="project-grid">
                <section className="panel project-section">
                  <div className="panel-heading compact">
                    <div>
                      <div className="eyebrow">BUSINESS UNITS</div>
                      <h3>业务单元</h3>
                      <p className="project-section-sub">选择业务单元，联动查看名下项目版本</p>
                    </div>
                    <div className="section-actions">
                      <span className="tag gray">{businessUnits.length} 个</span>
                      <button className="btn tiny" type="button" onClick={beginCreateUnit}><Plus size={12} /> 业务单元</button>
                    </div>
                  </div>
                  <div className="unit-grid project-pair-list">
                    {visibleBusinessUnits.map((unit) => (
                      <div
                        className={`unit-card clickable ${unit.id === selectedUnit?.id ? 'selected' : ''}`}
                        key={unit.id}
                        role="button"
                        tabIndex={0}
                        aria-pressed={unit.id === selectedUnit?.id}
                        title={`选择「${unit.name}」查看它名下的项目版本`}
                        onClick={() => setSelectedUnitId(unit.id)}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return
                          event.preventDefault()
                          if (event.target !== event.currentTarget) return
                          setSelectedUnitId(unit.id)
                        }}
                      >
                        <div className="unit-card-top">
                          <span className="unit-icon"><Factory size={16} /></span>
                          <div
                            className="unit-card-actions"
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            <span className="tag navy">{unit.status}</span>
                            <button className="icon-btn" type="button" title="编辑业务单元" onClick={() => beginEditUnit(unit)}><Pencil size={13} /></button>
                            <button className="icon-btn" type="button" title="删除业务单元" onClick={() => void deleteUnit(unit)}><Trash2 size={13} /></button>
                          </div>
                        </div>
                        <strong>{unit.name}</strong>
                        <p>{unit.description}</p>
                        <div className="unit-meta">
                          <span>负责人：{unit.owner}</span>
                          <span>{unit.versionCount} 个版本</span>
                          <button
                            className="jump-hint unit-link-button"
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              onOpenRequirements?.({ businessUnitId: unit.id })
                            }}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            查看需求 <ArrowUpRight size={11} />
                          </button>
                        </div>
                      </div>
                    ))}
                    {businessUnits.length === 0 ? <div className="empty-state">还没有业务单元</div> : null}
                  </div>
                  {businessUnits.length > 2 ? (
                    <button className="project-more-btn" type="button" onClick={() => setUnitMoreOpen(true)}>
                      <span>更多业务单元 <small>还有 {businessUnits.length - 2} 个</small></span>
                      <ChevronRight size={14} />
                    </button>
                  ) : null}
                  <Modal
                    open={Boolean(unitFormMode)}
                    title={unitFormMode === 'edit' ? '编辑业务单元' : '新建业务单元'}
                    eyebrow="BUSINESS UNIT"
                    subtitle="业务单元用于组织版本与需求的归属。"
                    onClose={() => setUnitFormMode(null)}
                  >
                      <div className="unit-form-grid">
                        <label className="form-field">
                          <span>名称</span>
                          <input value={unitName} onChange={(event) => setUnitName(event.target.value)} placeholder="业务单元名称" />
                        </label>
                        <label className="form-field">
                          <span>描述</span>
                          <input value={unitDescription} onChange={(event) => setUnitDescription(event.target.value)} placeholder="职责说明" />
                        </label>
                        <label className="form-field">
                          <span>负责人</span>
                          <input value={unitOwner} onChange={(event) => setUnitOwner(event.target.value)} />
                        </label>
                        <label className="form-field">
                          <span>状态</span>
                          <select value={unitStatus} onChange={(event) => setUnitStatus(event.target.value)}>
                            {UNIT_STATUSES.map((status) => <option key={status}>{status}</option>)}
                          </select>
                        </label>
                        <div className="sub-form-actions">
                          <button className="btn primary tiny" type="button" disabled={unitBusy || !unitName.trim()} onClick={() => void saveUnit()}>
                            {unitBusy ? <RefreshCw size={13} className="spin" /> : <Check size={13} />} 保存
                          </button>
                          <button className="btn tiny" type="button" onClick={() => setUnitFormMode(null)}>取消</button>
                        </div>
                      </div>
                  </Modal>
                </section>

                <section className="panel project-section project-version-panel">
                  <div className="panel-heading compact">
                    <div>
                      <div className="eyebrow">VERSIONS</div>
                      <h3>项目版本</h3>
                      <p className="project-section-sub">当前业务单元：{selectedUnit?.name || '未选择'}</p>
                    </div>
                    <div className="section-actions">
                      <span className="tag gray">{linkedVersions.length} 个</span>
                      <button className="btn tiny" type="button" disabled={!businessUnits.length} onClick={beginCreateVersion}><Plus size={12} /> 版本</button>
                    </div>
                  </div>
                  <div className="unit-grid project-pair-list version-card-list">
                    {visibleVersions.map((version) => (
                      <div
                        className={`unit-card version-card clickable ${version.isCurrent ? 'current' : ''}`}
                        key={version.id}
                        role="button"
                        tabIndex={0}
                        title={`查看「${version.label}」下的需求`}
                        onClick={() => onOpenRequirements?.({ versionId: version.id })}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return
                          event.preventDefault()
                          onOpenRequirements?.({ versionId: version.id })
                        }}
                      >
                        <div className="unit-card-top">
                          <span className="unit-icon"><GitBranch size={16} /></span>
                          <div
                            className="unit-card-actions"
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            <span className="tag navy">{version.releaseStatus}</span>
                            <button className="icon-btn" type="button" title="编辑版本" onClick={() => beginEditVersion(version)}><Pencil size={13} /></button>
                            <button className="icon-btn" type="button" title="删除版本" onClick={() => void deleteVersion(version)}><Trash2 size={13} /></button>
                          </div>
                        </div>
                        <strong>{version.label}</strong>
                        <p>{version.summary || '暂无版本摘要'}</p>
                        <div className="unit-meta version-card-meta">
                          <span>{version.date}</span>
                          <button
                            className="jump-hint unit-link-button"
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              onOpenRequirements?.({ versionId: version.id })
                            }}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            查看需求 <ArrowUpRight size={11} />
                          </button>
                          <div
                            className="version-card-actions"
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                          {!version.isCurrent ? (
                            <button className="btn tiny" type="button" disabled={versionBusy} onClick={() => void setCurrentVersion(version.id)}>设为当前</button>
                          ) : <span className="version-current-mark"><Check size={11} /> 当前版本</span>}
                          <button className="btn tiny" type="button" disabled={versionBusy || splitLoading} onClick={() => void beginSplitVersion(version)}>
                            <Scissors size={12} /> 拆分
                          </button>
                          </div>
                        </div>
                      </div>
                    ))}
                    {linkedVersions.length === 0 ? (
                      <div className="empty-state">
                        {selectedUnit ? `「${selectedUnit.name}」下还没有版本，点击右上角「版本」新建。` : '请先创建一个业务单元，再为它添加项目版本。'}
                      </div>
                    ) : null}
                  </div>
                  {linkedVersions.length > 2 ? (
                    <button className="project-more-btn" type="button" onClick={() => setVersionMoreOpen(true)}>
                      <span>更多版本 <small>还有 {linkedVersions.length - 2} 个</small></span>
                      <ChevronRight size={14} />
                    </button>
                  ) : null}
                  <Modal
                    open={Boolean(versionFormMode)}
                    title={versionFormMode === 'edit' ? '编辑版本' : '新建版本'}
                    eyebrow="PROJECT VERSION"
                    subtitle="版本用于隔离需求、PRD 与交付范围；发布状态用于识别未上线版本并做跨版本风险检测。"
                    onClose={() => setVersionFormMode(null)}
                  >
                      <div className="version-form-grid">
                        <label className="form-field">
                          <span>版本号</span>
                          <input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="v1.4" />
                        </label>
                        <label className="form-field">
                          <span>发布状态</span>
                          <select value={releaseStatus} onChange={(event) => setReleaseStatus(event.target.value)}>
                            {['未上线', '开发中', '已上线'].map((status) => <option key={status}>{status}</option>)}
                          </select>
                        </label>
                        <label className="form-field">
                          <span>业务单元</span>
                          <select value={unitId} onChange={(event) => setUnitId(event.target.value)}>
                            {businessUnits.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
                          </select>
                        </label>
                        <label className="form-field">
                          <span>版本摘要</span>
                          <input value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="这个版本要交付什么" />
                        </label>
                        <div className="sub-form-actions">
                          <button className="btn primary tiny" type="button" disabled={versionBusy || !label.trim() || !unitId} onClick={() => void saveVersion()}>
                            {versionBusy ? <RefreshCw size={13} className="spin" /> : <Check size={13} />} 保存
                          </button>
                          <button className="btn tiny" type="button" onClick={() => setVersionFormMode(null)}>取消</button>
                        </div>
                      </div>
                  </Modal>
                  <Modal
                    open={Boolean(splitSourceId)}
                    title="拆分版本"
                    eyebrow="VERSION SPLIT"
                    subtitle="拆分是移动而不是复制：只改变需求点的版本归属，需求自身版本保持不变。"
                    onClose={() => { if (!splitBusy) setSplitSourceId('') }}
                  >
                    <div className="version-split-form">
                      <div className="version-split-source">
                        <div>
                          <span>源版本</span>
                          <strong>{versions.find((version) => version.id === splitSourceId)?.label || '—'}</strong>
                        </div>
                        <small>只移动选中的需求点，不影响需求本身的版本。</small>
                      </div>
                      <div className="version-split-grid">
                        <label className="form-field">
                          <span>目标版本</span>
                          <select value={splitTarget} onChange={(event) => setSplitTarget(event.target.value)} disabled={splitBusy}>
                            {versions
                              .filter((version) => version.id !== splitSourceId && version.businessUnitId === versions.find((source) => source.id === splitSourceId)?.businessUnitId)
                              .map((version) => <option key={version.id} value={version.id}>{version.label}</option>)}
                            <option value={UNSCHEDULED_VERSION_ID}>未排期</option>
                            <option value="__new__">新建版本…</option>
                          </select>
                        </label>
                        {splitTarget === '__new__' ? (
                          <label className="form-field">
                            <span>新版本名称</span>
                            <input value={splitNewLabel} onChange={(event) => setSplitNewLabel(event.target.value)} placeholder="例如：v1.4" />
                          </label>
                        ) : (
                          <div className="version-split-target-hint">
                            {splitTarget === UNSCHEDULED_VERSION_ID
                              ? '拆到未排期后，需求点仍可在需求详情中继续编辑与分配。'
                              : '目标版本与源版本必须属于同一业务单元。'}
                          </div>
                        )}
                      </div>
                      <div className="version-split-list-head">
                        <div>
                          <strong>选择要拆出的需求点</strong>
                          <small>默认全选，可只移动部分需求点；移动后需求自身版本不变。</small>
                        </div>
                        <div className="version-split-select-actions">
                          <button className="btn tiny" type="button" onClick={() => setAllSplitPoints(true)} disabled={splitLoading || splitBusy}>全选</button>
                          <button className="btn tiny" type="button" onClick={() => setAllSplitPoints(false)} disabled={splitLoading || splitBusy}>全不选</button>
                        </div>
                      </div>
                      <div className="version-split-list">
                        {splitLoading ? <div className="empty-state"><RefreshCw size={15} className="spin" /> 正在读取需求点</div> : null}
                        {!splitLoading && splitCandidates.length === 0 ? (
                          <div className="empty-state">这个版本还没有可拆分的需求点。可以先为需求添加需求点，或从其他版本拆分进来。</div>
                        ) : null}
                        {!splitLoading && splitCandidates.map((group) => (
                          <div className="split-group" key={group.requirementId}>
                            <div className="split-group-title">
                              <strong>{group.requirementTitle}</strong>
                              <small>需求版本 {group.requirementVersionLabel}</small>
                            </div>
                            {group.points.map((point) => (
                              <label className="split-point-row" key={point.id}>
                                <input
                                  type="checkbox"
                                  checked={splitPointIds.has(point.id)}
                                  onChange={() => toggleSplitPoint(point.id)}
                                  disabled={splitBusy}
                                />
                                <span>
                                  <strong>{point.title}</strong>
                                  <small>{point.status} · 当前版本 {point.versionLabel}</small>
                                </span>
                              </label>
                            ))}
                          </div>
                        ))}
                      </div>
                      {splitError ? <div className="form-error" role="alert">{splitError}</div> : null}
                      <div className="modal-actions">
                        <button className="btn" type="button" disabled={splitBusy} onClick={() => setSplitSourceId('')}>取消</button>
                        <button className="btn primary" type="button" disabled={splitBusy || splitLoading || splitPointIds.size === 0} onClick={() => void confirmSplitVersion()}>
                          {splitBusy ? <RefreshCw size={14} className="spin" /> : <Scissors size={14} />}
                          {splitBusy ? '拆分中…' : `确认拆分（${splitPointIds.size}）`}
                        </button>
                      </div>
                    </div>
                  </Modal>
                </section>
              </div>

              <section className="panel project-section project-overview">
                <div className="panel-heading compact">
                  <div>
                    <div className="eyebrow">PROJECT CONTENT</div>
                    <h3>项目内容概览</h3>
                    <p>汇总当前项目已有的需求、文档、会话与 AI 协作资产，项目越充实这里越有参考价值。</p>
                  </div>
                  <span className="tag navy">{requirements.length + documents.length + sessions.length + flowCards.length} 项内容</span>
                </div>
                <div className="project-insight-grid">
                  <article className="project-insight-card">
                    <span>需求与交付</span>
                    <strong>{requirements.length}<small>条需求</small></strong>
                    <p>{requirementPoints} 个需求点 · 当前版本 {requirements.filter((item) => item.versionId === currentVersion?.id).length} 条</p>
                  </article>
                  <article className="project-insight-card">
                    <span>文档与 PRD</span>
                    <strong>{documents.length}<small>份文档</small></strong>
                    <p>启用 {enabledDocuments} 份 · PRD {prd ? `${prd.sections.length} 节` : '未生成'}</p>
                  </article>
                  <article className="project-insight-card">
                    <span>总控会话</span>
                    <strong>{sessions.length}<small>个会话</small></strong>
                    <p>累计 {totalMessages} 条消息 · 当前版本 {currentVersion?.label || '未选择'}</p>
                  </article>
                  <article className="project-insight-card">
                    <span>AI 能力</span>
                    <strong>{enabledSkills + enabledWorkflows + enabledMcpServers}<small>项已启用</small></strong>
                    <p>技能 {enabledSkills}/{skills.length} · 工作流 {enabledWorkflows}/{workflows.length} · MCP {enabledMcpServers}/{mcpServers.length}</p>
                  </article>
                  <article className="project-insight-card">
                    <span>流程卡片</span>
                    <strong>{flowCards.length}<small>张卡片</small></strong>
                    <p>与看板、需求和版本关联的流程协作内容</p>
                  </article>
                </div>
              </section>

              <section className="panel project-section project-recent-activity">
                <div className="panel-heading compact">
                  <div>
                    <div className="eyebrow">RECENT ACTIVITY</div>
                    <h3>最近更新</h3>
                    <p>来自项目文档、总控会话、技能与工作流的最近内容。</p>
                  </div>
                  <span className="tag gray">{recentActivity.length} 条</span>
                </div>
                {recentActivity.length ? (
                  <div className="project-activity-list">
                    {recentActivity.map((item) => (
                      <div className="project-activity-item" key={`${item.kind}-${item.title}-${item.at}`}>
                        <span className="tag gray">{item.kind}</span>
                        <strong>{item.title}</strong>
                        <small>{new Date(item.at).toLocaleString()}</small>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="empty-state">还没有可展示的更新，创建文档、发起总控会话或配置技能后，这里会自动汇总。</div>
                )}
              </section>

              {splitLogs.length > 0 ? (
                <section className="panel project-section version-split-log">
                  <div className="panel-heading compact">
                    <div>
                      <div className="eyebrow">VERSION SPLIT LOG</div>
                      <h3>最近拆分记录</h3>
                      <p>只移动需求点，不复制、不改变需求自身版本。</p>
                    </div>
                    <span className="tag purple">{splitLogs.length} 条</span>
                  </div>
                  <div className="split-log-list">
                    {splitLogs.slice(0, 6).map((log) => (
                      <div className="split-log-item" key={log.id}>
                        <Scissors size={13} />
                        <div>
                          <strong>{log.fromLabel} → {log.toLabel}</strong>
                          <small>{new Date(log.createdAt).toLocaleString()} · {log.points.length} 个需求点</small>
                        </div>
                        <span className="tag gray">{log.points.map((point) => point.pointTitle).slice(0, 2).join('、')}</span>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {versionMessage ? <div className="form-success"><Check size={15} /> {versionMessage}</div> : null}
              {versionError ? <div className="form-error" role="alert">{versionError}</div> : null}
            </>
          ) : null}
        </>
      )}
    </>
  )
}
