import { Check, ClipboardList, Pencil, Plus, RefreshCw, Sparkles, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  BootstrapData,
  RequirementFocusTarget,
  RequirementDetail,
  RequirementPoint,
  RequirementPrototypePage,
  RequirementQaRecord,
  RequirementSummary,
  RiskItem
} from '../../shared/types'
import { UNSCHEDULED_VERSION_ID } from '../../shared/types'
import { resolveDefaultWorkspaceContext } from '../../shared/contextDefaults'
import Modal from './Modal'
import MarkdownContent from './MarkdownContent'
import PrototypePreview from './PrototypePreview'
import DropdownSelect from './DropdownSelect'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
  focusTarget?: RequirementFocusTarget | null
  onOpenControl?: () => void
  onOpenPrd?: () => void
}

const REFINE_STATUSES = ['待完善', '完善中', '已完善']
const DELIVERY_STATUSES = ['待设计', '设计中', '待评审', '已产出']
const DESIGN_STATUSES = ['待确认', '设计中', '已确认']

export default function RequirementsPage({ bootstrap, onRefresh, focusTarget, onOpenControl, onOpenPrd }: Props): React.JSX.Element {
  const { versions, businessUnits, documents, project } = bootstrap
  const workspaceDefaults = resolveDefaultWorkspaceContext(project, versions, businessUnits, bootstrap.requirements)
  const [requirements, setRequirements] = useState<RequirementSummary[]>(bootstrap.requirements)
  const [selectedId, setSelectedId] = useState(workspaceDefaults.requirementId || bootstrap.requirements[0]?.id || '')
  const [detail, setDetail] = useState<RequirementDetail | null>(null)
  const [detailError, setDetailError] = useState('')
  const [query, setQuery] = useState('')
  const [priorityFilter, setPriorityFilter] = useState('all')
  const [versionFilter, setVersionFilter] = useState(workspaceDefaults.versionLabel || 'all')
  const [unitFilter, setUnitFilter] = useState(workspaceDefaults.businessUnitId || 'all')
  const [activeTab, setActiveTab] = useState<'content' | 'points' | 'history' | 'design' | 'prototype' | 'qa' | 'risk' | 'artifacts'>('content')
  const [risks, setRisks] = useState<RiskItem[]>([])
  const [riskBusy, setRiskBusy] = useState(false)
  const [qaRecords, setQaRecords] = useState<RequirementQaRecord[]>([])
  const [qaRecordId, setQaRecordId] = useState('')

  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null)
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchText, setBatchText] = useState('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [title, setTitle] = useState('')
  const [summary, setSummary] = useState('')
  const [versionId, setVersionId] = useState(workspaceDefaults.versionId || versions[0]?.id || '')
  const [priority, setPriority] = useState('P1')
  const [refineStatus, setRefineStatus] = useState('待完善')
  const [deliveryStatus, setDeliveryStatus] = useState('待设计')
  const [designStatus, setDesignStatus] = useState('待确认')
  const [pointTitle, setPointTitle] = useState('')
  const [pointDetail, setPointDetail] = useState('')
  const [editingPointId, setEditingPointId] = useState('')
  const [pointEditTitle, setPointEditTitle] = useState('')
  const [pointEditDetail, setPointEditDetail] = useState('')
  const [pointEditStatus, setPointEditStatus] = useState('待确认')
  const [linkDocumentId, setLinkDocumentId] = useState('')
  const [designFlow, setDesignFlow] = useState('')
  const [designNote, setDesignNote] = useState('')
  const [designModalOpen, setDesignModalOpen] = useState(false)
  const [designLogicDraft, setDesignLogicDraft] = useState('')
  const [designImpactsDraft, setDesignImpactsDraft] = useState('')
  const [prototypeDraft, setPrototypeDraft] = useState('')
  const [prototypePages, setPrototypePages] = useState<RequirementPrototypePage[]>([])
  const [prototypeDevice, setPrototypeDevice] = useState<'pc' | 'mobile'>('pc')
  const [prototypeBusy, setPrototypeBusy] = useState(false)
  const [effortHours, setEffortHours] = useState('0')
  const [actualHours, setActualHours] = useState('0')
  const [dueDate, setDueDate] = useState('')
  const [deliveryNote, setDeliveryNote] = useState('')
  const [historyKind, setHistoryKind] = useState('澄清')
  const [historyContent, setHistoryContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const handledFocusRef = useRef(0)
  const prototypeUpgradeRef = useRef('')

  useEffect(() => {
    setRequirements(bootstrap.requirements)
  }, [bootstrap.requirements])

  useEffect(() => {
    setVersionFilter(workspaceDefaults.versionLabel || 'all')
    setUnitFilter(workspaceDefaults.businessUnitId || 'all')
    setVersionId(workspaceDefaults.versionId || versions[0]?.id || '')
    setSelectedId(workspaceDefaults.requirementId || bootstrap.requirements[0]?.id || '')
    setQuery('')
    setPriorityFilter('all')
  }, [project?.id])

  useEffect(() => {
    if (!focusTarget) {
      handledFocusRef.current = 0
      return
    }
    if (handledFocusRef.current === focusTarget.key) return
    if (focusTarget.requirementId && !requirements.some((item) => item.id === focusTarget.requirementId)) return
    if (focusTarget.versionId && !versions.some((version) => version.id === focusTarget.versionId)) return
    if (focusTarget.businessUnitId && !businessUnits.some((unit) => unit.id === focusTarget.businessUnitId)) return
    handledFocusRef.current = focusTarget.key
    setEditingPointId('')
    setActiveTab('content')
    setQuery('')
    setPriorityFilter('all')
    if (focusTarget.requirementId) {
      setVersionFilter('all')
      setUnitFilter('all')
      setSelectedId(focusTarget.requirementId)
      return
    }
    if (focusTarget.versionId) {
      const version = versions.find((item) => item.id === focusTarget.versionId)
      const versionLabel = version?.label || ''
      setVersionFilter(versionLabel)
      setUnitFilter('all')
      setSelectedId(requirements.find((item) => item.versionLabel === versionLabel)?.id || '')
      return
    }
    if (focusTarget.businessUnitId) {
      const unitId = focusTarget.businessUnitId
      setUnitFilter(unitId)
      setVersionFilter('all')
      const first = requirements.find((item) => (
        versions.find((version) => version.label === item.versionLabel)?.businessUnitId === unitId
      ))
      setSelectedId(first?.id || '')
    }
  }, [focusTarget, requirements, versions, businessUnits])

  useEffect(() => {
    if (!detail) {
      setRisks([])
      return
    }
    const version = versions.find((item) => item.label === detail.versionLabel)
    if (!version) {
      setRisks([])
      return
    }
    let cancelled = false
    window.workbench.memory.risks(version.id).then((list) => {
      if (!cancelled) setRisks(list)
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [detail, versions])

  useEffect(() => {
    if (!detail || activeTab !== 'qa') {
      if (!detail) {
        setQaRecords([])
        setQaRecordId('')
      }
      return
    }
    let cancelled = false
    window.workbench.requirements.qaRecords(detail.id).then((list) => {
      if (!cancelled) setQaRecords(list)
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [detail?.id, activeTab])

  useEffect(() => {
    if (!selectedId && bootstrap.requirements[0]) {
      setSelectedId(bootstrap.requirements[0].id)
    }
  }, [bootstrap.requirements, selectedId])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    let cancelled = false
    setDetailError('')
    window.workbench.requirements.get(selectedId).then((next) => {
      if (!cancelled) setDetail(next)
    }).catch((caught) => {
      if (!cancelled) setDetailError(caught instanceof Error ? caught.message : '加载需求失败')
    })
    return () => {
      cancelled = true
    }
  }, [selectedId, requirements])

  useEffect(() => {
    if (!detail) return
    setDesignFlow(detail.designFlows.length ? detail.designFlows.join('\n') : detail.designFlow)
    setDesignNote(detail.designNote)
    setDesignLogicDraft(detail.designLogic)
    setDesignImpactsDraft(detail.designImpacts.map((impact) => `${impact.dimension} | ${impact.detail} | ${impact.status}`).join('\n'))
    setPrototypeDraft(detail.prototypeDraft)
    setPrototypePages(detail.prototypePages)
    setEffortHours(String(detail.effortHours))
    setActualHours(String(detail.actualHours))
    setDueDate(detail.dueDate)
    setDeliveryNote(detail.deliveryNote)
  }, [detail])

  const beginCreate = (): void => {
    setFormMode('create')
    setTitle('')
    setSummary('')
    setVersionId(versions.find((version) => version.isCurrent)?.id || versions[0]?.id || '')
    setPriority('P1')
    setRefineStatus('待完善')
    setDeliveryStatus('待设计')
    setDesignStatus('待确认')
    setError('')
    setMessage('')
  }

  const beginEdit = (): void => {
    if (!detail) return
    setFormMode('edit')
    setTitle(detail.title)
    setSummary(detail.summary)
    const version = versions.find((item) => item.label === detail.versionLabel)
    setVersionId(version?.id || versions.find((item) => item.isCurrent)?.id || versions[0]?.id || '')
    setPriority(detail.priority)
    setRefineStatus(detail.refineStatus)
    setDeliveryStatus(detail.deliveryStatus)
    setDesignStatus(detail.designStatus)
    setError('')
    setMessage('')
  }

  const saveRequirement = async (): Promise<void> => {
    if (!title.trim() || !versionId || busy) return
    const version = versions.find((item) => item.id === versionId)
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if (formMode === 'edit' && selectedId) {
        const next = await window.workbench.requirements.update(selectedId, {
          title: title.trim(),
          summary: summary.trim(),
          versionId,
          businessUnitId: version?.businessUnitId || businessUnits[0]?.id || '',
          priority,
          refineStatus,
          deliveryStatus,
          designStatus
        })
        setDetail(next)
        setRequirements((current) => current.map((item) => item.id === next.id ? toSummary(next) : item))
        setMessage('需求已保存')
      } else {
        const created = await window.workbench.requirements.create({
          title: title.trim(),
          summary: summary.trim(),
          versionId,
          businessUnitId: version?.businessUnitId || businessUnits[0]?.id || '',
          priority
        })
        setRequirements((current) => [...current, toSummary(created)])
        setSelectedId(created.id)
        setDetail(created)
        setMessage('需求已创建')
      }
      setFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存需求失败')
    } finally {
      setBusy(false)
    }
  }

  const beginBatch = (): void => {
    setBatchOpen(true)
    setBatchText('')
    setBatchBusy(false)
    setError('')
    setMessage('')
    setVersionId(versions.find((version) => version.isCurrent)?.id || versions[0]?.id || '')
  }

  const runBatch = async (): Promise<void> => {
    if (!batchText.trim() || batchBusy) return
    setBatchBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.requirements.aiBatch({
        text: batchText.trim(),
        versionId,
        priority: 'P1'
      })
      const created = result.created
      if (created.length) {
        setRequirements((current) => [...current, ...created.map(toSummary)])
        setSelectedId(created[0].id)
        setDetail(created[0])
        setActiveTab('content')
        setMessage(`AI 批量录入完成：创建 ${created.length} 条需求`)
      }
      setBatchOpen(false)
      setBatchText('')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'AI 批量录入失败')
    } finally {
      setBatchBusy(false)
    }
  }

  const deleteRequirement = async (): Promise<void> => {
    if (!detail || busy) return
    if (!window.confirm(`确认删除需求「${detail.title}」？需求点与文档关联会一起删除。`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.workbench.requirements.remove(detail.id)
      const remaining = requirements.filter((item) => item.id !== detail.id)
      setRequirements(remaining)
      setSelectedId(remaining[0]?.id || '')
      setDetail(null)
      setFormMode(null)
      setMessage('需求已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除需求失败')
    } finally {
      setBusy(false)
    }
  }

  const addPoint = async (): Promise<void> => {
    if (!detail || !pointTitle.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.requirements.addPoint(detail.id, pointTitle.trim(), pointDetail.trim())
      setDetail(next)
      setPointTitle('')
      setPointDetail('')
      setMessage('需求点已添加')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '添加需求点失败')
    } finally {
      setBusy(false)
    }
  }

  const beginEditPoint = (point: RequirementPoint): void => {
    setEditingPointId(point.id)
    setPointEditTitle(point.title)
    setPointEditDetail(point.detail)
    setPointEditStatus(point.status)
  }

  const savePoint = async (): Promise<void> => {
    if (!editingPointId || !pointEditTitle.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.requirements.updatePoint(editingPointId, {
        title: pointEditTitle.trim(),
        detail: pointEditDetail.trim(),
        status: pointEditStatus
      })
      setDetail(next)
      setEditingPointId('')
      setMessage('需求点已保存')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存需求点失败')
    } finally {
      setBusy(false)
    }
  }

  const deletePoint = async (point: RequirementPoint): Promise<void> => {
    if (!detail || busy) return
    if (!window.confirm(`确认删除需求点「${point.title}」？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.requirements.removePoint(point.id)
      setDetail(next)
      setMessage('需求点已删除')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除需求点失败')
    } finally {
      setBusy(false)
    }
  }

  const linkDocument = async (): Promise<void> => {
    if (!detail || !linkDocumentId || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.requirements.setDocument(detail.id, linkDocumentId, true)
      setDetail(next)
      setLinkDocumentId('')
      setMessage('已关联文档')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '关联文档失败')
    } finally {
      setBusy(false)
    }
  }

  const unlinkDocument = async (documentId: string): Promise<void> => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const next = await window.workbench.requirements.setDocument(detail.id, documentId, false)
      setDetail(next)
      setMessage('已取消文档关联')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '取消关联失败')
    } finally {
      setBusy(false)
    }
  }

  const saveDesign = async (): Promise<void> => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const flows = designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean)
      const impacts = designImpactsDraft
        .split(/\r?\n/)
        .map((line) => line.split('|').map((item) => item.trim()))
        .filter((parts) => (parts[0] || '') && (parts[1] || ''))
        .map((parts) => ({ dimension: parts[0], detail: parts[1], status: parts[2] || '待确认' }))
      setDetail(await window.workbench.requirements.saveDesign(detail.id, {
        designFlow: flows.join(' → ') || designFlow,
        designFlows: flows,
        designNote,
        designLogic: designLogicDraft,
        designImpacts: impacts
      }))
      setDesignModalOpen(false)
      setMessage('需求设计已保存')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存设计说明失败')
    } finally {
      setBusy(false)
    }
  }

  const beginEditDesign = (): void => {
    if (!detail) return
    setDesignFlow(detail.designFlows.length ? detail.designFlows.join('\n') : detail.designFlow)
    setDesignNote(detail.designNote)
    setDesignLogicDraft(detail.designLogic)
    setDesignImpactsDraft(detail.designImpacts.map((impact) => `${impact.dimension} | ${impact.detail} | ${impact.status}`).join('\n'))
    setDesignModalOpen(true)
    setError('')
    setMessage('')
  }

  const analyzeDesign = async (): Promise<void> => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      setDetail(await window.workbench.requirements.analyzeDesign(detail.id))
      setMessage('已完成需求设计重新分析，设计状态为待确认')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '需求设计分析失败')
    } finally {
      setBusy(false)
    }
  }

  const confirmDesign = async (): Promise<void> => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      setDetail(await window.workbench.requirements.confirmDesign(detail.id))
      setMessage('需求设计已确认')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '确认需求设计失败')
    } finally {
      setBusy(false)
    }
  }

  const savePlan = async (): Promise<void> => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      setDetail(await window.workbench.requirements.savePlan(detail.id, {
        effortHours: Number(effortHours) || 0,
        actualHours: Number(actualHours) || 0,
        dueDate,
        deliveryNote
      }))
      setMessage('工时与交付信息已保存')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存交付信息失败')
    } finally {
      setBusy(false)
    }
  }

  const savePrototype = async (): Promise<void> => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      setDetail(await window.workbench.requirements.savePrototype(detail.id, { draft: prototypeDraft, pages: prototypePages }))
      setMessage('原型草稿与页面清单已保存')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存原型失败')
    } finally {
      setBusy(false)
    }
  }

  const generatePrototype = async (): Promise<void> => {
    if (!detail || prototypeBusy) return
    setPrototypeBusy(true)
    setError('')
    setMessage('')
    try {
      setDetail(await window.workbench.requirements.generatePrototype(detail.id))
      setMessage('已根据需求点、需求设计与关键流程自动生成原型，并同步到项目文档')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '生成需求原型失败')
    } finally {
      setPrototypeBusy(false)
    }
  }

  const regenerateRisks = async (): Promise<void> => {
    if (!detail || riskBusy) return
    const version = versions.find((item) => item.label === detail.versionLabel)
    if (!version) return
    setRiskBusy(true)
    setMessage('')
    setError('')
    try {
      setRisks(await window.workbench.memory.generateRisks(version.id))
      setMessage('已重新检测当前版本的跨版本风险')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '生成风险检查失败')
    } finally {
      setRiskBusy(false)
    }
  }

  const exportPrototypeHtml = async (): Promise<void> => {
    if (!detail) return
    try {
      const result = await window.workbench.prototypes.exportHtml(detail.id)
      if (!result.canceled) setMessage(`HTML 原型已导出：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出 HTML 原型失败')
    }
  }

  useEffect(() => {
    if (activeTab !== 'prototype' || !detail || prototypeBusy) return
    const stale = !detail.prototypeHtml
      || !detail.prototypeHtml.includes('interactive-prototype-v2')
      || !detail.prototypeVersionLevel
    if (!stale) return
    const token = `${detail.id}:${detail.prototypeHtml ? 'upgrade' : 'create'}`
    if (prototypeUpgradeRef.current === token) return
    prototypeUpgradeRef.current = token
    void generatePrototype()
  }, [activeTab, detail?.id, detail?.prototypeHtml, detail?.prototypeVersionLevel, prototypeBusy])

  const addHistory = async (): Promise<void> => {
    if (!detail || !historyContent.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      setDetail(await window.workbench.requirements.addHistory(detail.id, historyKind, historyContent.trim()))
      setHistoryContent('')
      setMessage('已添加需求记录')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '添加需求记录失败')
    } finally {
      setBusy(false)
    }
  }

  const selectedVersion = versions.find((version) => version.id === versionId)
  const currentUnit = businessUnits.find((unit) => unit.id === selectedVersion?.businessUnitId)
  const filtered = requirements.filter((requirement) => {
    const keyword = query.trim().toLowerCase()
    const matchKeyword = !keyword || [requirement.id, requirement.requirementNo || '', requirement.title, requirement.summary].some((value) => value.toLowerCase().includes(keyword))
    const matchPriority = priorityFilter === 'all' || requirement.priority === priorityFilter
    const filterVersionId = versionFilter === UNSCHEDULED_VERSION_ID
      ? UNSCHEDULED_VERSION_ID
      : versions.find((version) => version.label === versionFilter)?.id
    const matchVersion = versionFilter === 'all'
      || requirement.versionLabel === versionFilter
      || Boolean(filterVersionId && (
        requirement.versionId === filterVersionId
        || requirement.pointVersionIds?.includes(filterVersionId)
      ))
    const unitId = versions.find((version) => version.label === requirement.versionLabel)?.businessUnitId
    const matchUnit = unitFilter === 'all' || unitId === unitFilter
    return matchKeyword && matchPriority && matchVersion && matchUnit
  })
  const linkedDocuments = detail ? documents.filter((doc) => detail.documentIds.includes(doc.id)) : []
  const availableDocuments = detail ? documents.filter((doc) => !detail.documentIds.includes(doc.id)) : []
  const detailUnit = businessUnits.find((unit) => unit.id === detail?.businessUnitId)
  const requirementRisks = detail
    ? risks.filter((risk) => risk.requirementId === detail.id || risk.relatedRequirementId === detail.id)
    : []
  const activeQaRecord = qaRecords.find((record) => record.id === qaRecordId)
  const requirementTabs: Array<{ id: typeof activeTab; label: string; count?: number }> = [
    { id: 'content', label: '需求内容' },
    { id: 'points', label: '需求点', count: detail?.points.length || 0 },
    { id: 'history', label: '完善记录', count: detail?.history.length || 0 },
    { id: 'design', label: '需求设计' },
    { id: 'prototype', label: '原型' },
    { id: 'qa', label: '问答' },
    { id: 'risk', label: '风险', count: requirementRisks.length },
    { id: 'artifacts', label: '产物', count: linkedDocuments.length }
  ]
  const displayDesignFlows = detail
    ? (detail.designFlows.length
      ? detail.designFlows
      : (detail.designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean).length
        ? detail.designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean)
        : detail.points.map((point) => point.title).filter(Boolean).slice(0, 8)))
    : []
  const displayDesignImpacts = detail
    ? (detail.designImpacts.length
      ? detail.designImpacts
      : [
          { dimension: '页面', detail: `与“${detail.title}”相关的页面、字段和交互需要同步调整`, status: '待确认' },
          { dimension: '流程', detail: displayDesignFlows.join(' → ') || '关键流程待补充', status: '待确认' },
          { dimension: '权限 / 数据', detail: '确认角色、可见范围、数据字段与接口兼容性', status: '待确认' },
          { dimension: '测试 / 验收', detail: detail.points.length ? detail.points.map((point) => point.title).join('；') : '补充验收标准', status: '待确认' }
        ])
    : []
  const displayDesignLogic = detail
    ? (detail.designLogic || `围绕“${detail.title}”检查逻辑变更、权限边界与下游影响；当前版本 ${detail.versionLabel}，涉及 ${detail.points.length} 个需求点。`)
    : ''
  const priorityChoices = ['P0', 'P1', 'P2'].map((value) => ({ value, label: value }))
  const versionChoices = versions.map((version) => ({
    value: version.id,
    label: version.label,
    meta: version.isCurrent ? '当前版本' : version.releaseStatus
  }))
  const unitFilterChoices = [
    { value: 'all', label: '全部业务单元' },
    ...businessUnits.map((unit) => ({
      value: unit.id,
      label: unit.name,
      meta: `${versions.filter((version) => version.businessUnitId === unit.id).length} 个版本`
    }))
  ]
  const versionFilterChoices = [
    { value: 'all', label: '全部版本' },
    ...versions.map((version) => ({
      value: version.label,
      label: version.label,
      meta: businessUnits.find((unit) => unit.id === version.businessUnitId)?.name
    })),
    { value: UNSCHEDULED_VERSION_ID, label: '未排期' }
  ]
  const priorityFilterChoices = [{ value: 'all', label: '全部优先级' }, ...priorityChoices]
  const pointStatusChoices = ['待确认', '已确认', '已实现'].map((value) => ({ value, label: value }))
  const historyKindChoices = ['澄清', '完善', '变更', '风险'].map((value) => ({ value, label: value }))
  const documentChoices = [
    { value: '', label: '选择要关联的文档' },
    ...availableDocuments.map((doc) => ({ value: doc.id, label: doc.title, meta: doc.type }))
  ]

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">REQUIREMENTS</div>
          <h1>需求</h1>
          <p className="subtle">当前项目：{project?.name || '未选择项目'}。按业务单元与版本查看需求，围绕需求点进行完善、设计、问答与产出。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" onClick={beginBatch}>✦ AI 批量录入</button>
          <button className="btn primary" type="button" onClick={beginCreate}>
            <Plus size={15} />
            新建需求
          </button>
        </div>
      </div>

      <Modal
        open={Boolean(formMode)}
        title={formMode === 'edit' ? '编辑需求' : '新建需求'}
        eyebrow={formMode === 'edit' ? 'EDIT REQUIREMENT' : 'NEW REQUIREMENT'}
        subtitle="需求标题、版本、优先级与描述是后续澄清、设计、原型和交付跟踪的基础。"
        size="lg"
        onClose={() => setFormMode(null)}
      >
        <div className="req-create-grid">
          <label className="form-field">
            <span>需求标题</span>
            <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如：审计导出字段脱敏" />
          </label>
          <label className="form-field">
            <span>所属版本</span>
            <DropdownSelect value={versionId} options={versionChoices} onChange={setVersionId} ariaLabel="所属版本" />
          </label>
          <label className="form-field">
            <span>优先级</span>
            <DropdownSelect value={priority} options={priorityChoices} onChange={setPriority} ariaLabel="优先级" />
          </label>
          <label className="form-field req-create-wide">
            <span>需求描述</span>
            <input value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="需求背景、目标与边界" />
          </label>
          {formMode === 'edit' ? (
            <>
              <label className="form-field">
                <span>完善状态</span>
                <DropdownSelect value={refineStatus} options={REFINE_STATUSES.map((status) => ({ value: status, label: status }))} onChange={setRefineStatus} ariaLabel="完善状态" />
              </label>
              <label className="form-field">
                <span>交付状态</span>
                <DropdownSelect value={deliveryStatus} options={DELIVERY_STATUSES.map((status) => ({ value: status, label: status }))} onChange={setDeliveryStatus} ariaLabel="交付状态" />
              </label>
              <label className="form-field">
                <span>设计状态</span>
                <DropdownSelect value={designStatus} options={DESIGN_STATUSES.map((status) => ({ value: status, label: status }))} onChange={setDesignStatus} ariaLabel="设计状态" />
              </label>
            </>
          ) : null}
          <div className="req-create-foot">
            <span>业务单元：{currentUnit?.name || '未选择'}</span>
            <button className="btn primary" type="button" disabled={busy || !title.trim()} onClick={() => void saveRequirement()}>
              {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
              {formMode === 'edit' ? '保存需求' : '创建需求'}
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={batchOpen}
        title="AI 批量录入需求"
        eyebrow="AI REQUIREMENT INTAKE"
        subtitle="输入会议纪要、聊天记录、文档摘录或需求清单，AI 会拆成多条可独立跟踪的需求草稿。"
        size="lg"
        onClose={() => { if (!batchBusy) setBatchOpen(false) }}
        footer={(
          <>
            <button className="btn" type="button" disabled={batchBusy} onClick={() => setBatchOpen(false)}>取消</button>
            <button className="btn primary" type="button" disabled={batchBusy || !batchText.trim()} onClick={() => void runBatch()}>
              {batchBusy ? <RefreshCw size={15} className="spin" /> : <Plus size={15} />}
              {batchBusy ? 'AI 拆分中…' : 'AI 拆分并创建'}
            </button>
          </>
        )}
      >
        <div className="req-batch-form">
          <label className="form-field">
            <span>所属版本</span>
            <DropdownSelect value={versionId} options={versionChoices} onChange={setVersionId} ariaLabel="所属版本" />
          </label>
          <label className="form-field">
            <span>原始材料</span>
            <textarea
              value={batchText}
              onChange={(event) => setBatchText(event.target.value)}
              rows={9}
              placeholder={'粘贴会议纪要、聊天记录或需求清单。\n例如：\n审计记录检索 | 支持按账期和关键字检索\n导出审批与水印 | 导出前必须经过内控审批并添加水印'}
            />
          </label>
          <div className="settings-hint">
            使用当前模型配置进行拆分。新需求会进入当前项目和所选版本，默认优先级为 P1，可在创建后逐条修改。
          </div>
          {error ? <div className="form-error" role="alert">{error}</div> : null}
        </div>
      </Modal>

      <Modal
        open={designModalOpen}
        title="手动调整需求设计"
        eyebrow="EDIT REQUIREMENT DESIGN"
        subtitle="维护逻辑变更、影响范围、关键流程与设计说明；保存后设计仍可继续通过 AI 重新分析。"
        size="xl"
        onClose={() => setDesignModalOpen(false)}
        footer={(
          <>
            <button className="btn" type="button" disabled={busy} onClick={() => setDesignModalOpen(false)}>取消</button>
            <button className="btn primary" type="button" disabled={busy} onClick={() => void saveDesign()}>保存设计</button>
          </>
        )}
      >
        <div className="req-design-edit">
          <label className="form-field">
            <span>逻辑变更</span>
            <textarea value={designLogicDraft} onChange={(event) => setDesignLogicDraft(event.target.value)} rows={3} placeholder="描述本次需求带来的逻辑变化、权限边界和下游影响" />
          </label>
          <label className="form-field">
            <span>影响范围（每行：维度 | 说明 | 状态）</span>
            <textarea
              value={designImpactsDraft}
              onChange={(event) => setDesignImpactsDraft(event.target.value)}
              rows={5}
              placeholder={'页面 | 新增结算周期筛选和审批状态列 | 待确认\n流程 | 导出前增加内控审批节点 | 待确认\n测试 / 验收 | 无审批不能导出 | 待确认'}
            />
          </label>
          <label className="form-field">
            <span>关键流程（每行一步，或使用 → 分隔）</span>
            <textarea value={designFlow} onChange={(event) => setDesignFlow(event.target.value)} rows={4} placeholder={'选择结账周期\n检索记录\n提交导出申请\n内控审批\n下载水印文件'} />
          </label>
          <label className="form-field">
            <span>设计说明</span>
            <textarea value={designNote} onChange={(event) => setDesignNote(event.target.value)} rows={3} placeholder="设计约束、待确认点和验收提醒" />
          </label>
        </div>
      </Modal>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}
      {detailError ? <div className="form-error" role="alert">{detailError}</div> : null}

      <div className="panel req-filter-panel">
        <div className="req-filter-fields">
          <label>
            <span>业务单元</span>
            <DropdownSelect value={unitFilter} options={unitFilterChoices} onChange={setUnitFilter} ariaLabel="按业务单元筛选需求" />
          </label>
          <label>
            <span>版本</span>
            <DropdownSelect value={versionFilter} options={versionFilterChoices} onChange={setVersionFilter} ariaLabel="按版本筛选需求" />
          </label>
        </div>
        <div className="req-filter-summary">
          <span><strong>{filtered.length}</strong> 需求</span>
          <span><strong>{detail?.points.length || 0}</strong> 需求点</span>
          <span><strong>{detail?.history.length || 0}</strong> 完善记录</span>
          <small>需求点与需求按业务单元、版本筛选展示</small>
        </div>
      </div>

      <div className="req-workspace">
        <aside className="panel req-list-panel">
          <div className="panel-heading compact req-list-head">
            <div>
              <div className="eyebrow">REQUIREMENT LIST</div>
              <h3>需求列表</h3>
            </div>
            <span className="tag gray">{filtered.length}</span>
          </div>
          <div className="req-list-tools">
            <div className="req-search">
              <ClipboardList size={14} />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索需求编号、标题或描述" />
            </div>
            <DropdownSelect value={priorityFilter} options={priorityFilterChoices} onChange={setPriorityFilter} ariaLabel="按优先级筛选需求" />
          </div>
          <div className="req-list">
            {filtered.map((requirement) => (
              <button
                key={requirement.id}
                type="button"
                className={`req-list-item ${selectedId === requirement.id ? 'active' : ''}`}
                onClick={() => {
                  setSelectedId(requirement.id)
                  setEditingPointId('')
                  setActiveTab('content')
                }}
              >
                <span className="req-list-card-top">
                  <span className="req-list-id" title={requirement.requirementNo ? `需求号：${requirement.requirementNo}` : requirement.id.toUpperCase()}>{requirement.requirementNo || requirement.id.toUpperCase()}</span>
                  <span className={`req-priority priority-${requirement.priority}`}>{requirement.priority}</span>
                </span>
                <strong>{requirement.title}</strong>
                <span className="req-list-meta-line">
                  <span>{requirement.versionLabel}</span>
                  <span>{requirement.deliveryStatus}</span>
                </span>
                <span className="req-list-tags">
                  <span className="tag navy">{requirement.refineStatus}</span>
                  <span className="tag gray">{requirement.designStatus}</span>
                </span>
              </button>
            ))}
            {filtered.length === 0 ? <div className="empty-state">没有匹配的需求</div> : null}
          </div>
        </aside>

        <section className="panel req-detail-panel">
          {!detail ? (
            <div className="empty-state"><ClipboardList size={22} /> 选择一条需求查看详情</div>
          ) : (
            <>
              <div className="req-detail-head">
                <div className="req-detail-title-wrap">
                  <div className="eyebrow">REQUIREMENT · {detail.requirementNo || detail.id.toUpperCase()} · {detail.versionLabel}</div>
                  <h2>{detail.title}</h2>
                  <div className="req-detail-tags">
                    <span className={`req-priority priority-${detail.priority}`}>{detail.priority}</span>
                    <span className="tag green">{detail.deliveryStatus}</span>
                    <span className="tag navy">{detail.refineStatus}</span>
                    <span className="tag gray">{detail.designStatus}</span>
                    <span className="tag gray">{detail.versionLabel}</span>
                  </div>
                  <p className="req-detail-summary">{detail.summary || '暂无需求描述'}</p>
                  <div className="req-detail-meta-line">
                    <span><small>业务单元</small><strong>{detailUnit?.name || '未归属'}</strong></span>
                    <span><small>需求版本</small><strong>{detail.versionLabel}</strong></span>
                    <span><small>负责人</small><strong>{detailUnit?.owner || '我'}</strong></span>
                    <span><small>预计工时</small><strong>{detail.effortHours || 0} h</strong></span>
                  </div>
                </div>
                <div className="req-detail-actions">
                  {onOpenControl ? <button className="btn tiny" type="button" onClick={onOpenControl}>问 AI</button> : null}
                  {onOpenPrd ? <button className="btn tiny" type="button" onClick={onOpenPrd}>版本 PRD</button> : null}
                  <button className="btn tiny" type="button" onClick={beginEdit}><Pencil size={12} /> 手动编辑</button>
                  <button className="btn tiny danger" type="button" disabled={busy} onClick={() => void deleteRequirement()}><Trash2 size={12} /> 删除需求</button>
                </div>
              </div>

              <div className="req-tabs" role="tablist">
                {requirementTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.id}
                    className={`req-tab ${activeTab === tab.id ? 'active' : ''}`}
                    onClick={() => setActiveTab(tab.id)}
                  >
                    {tab.label}
                    {tab.count !== undefined ? <em>{tab.count}</em> : null}
                  </button>
                ))}
              </div>

              <div className={`req-detail-body ${activeTab === 'design' || activeTab === 'prototype' ? 'design-mode' : ''}`}>
                <div className="req-detail-main">
                  {activeTab === 'content' ? (
                    <section className="req-content-panel">
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">REQUIREMENT CONTENT</div>
                          <h3>需求内容</h3>
                        </div>
                        <span className="tag gray">Markdown</span>
                      </div>
                      <div className="req-content-markdown">
                        <h2>{detail.title}</h2>
                        <h3>背景</h3>
                        <p>{detail.summary || '暂无需求背景说明。'}</p>
                        <h3>设计流程</h3>
                        <p>{detail.designFlow || '暂无设计流程，可在“需求设计”中补充。'}</p>
                        <h3>设计说明</h3>
                        <p>{detail.designNote || '暂无设计说明，可在“需求设计”中补充。'}</p>
                      </div>
                    </section>
                  ) : null}

                  {activeTab === 'points' ? (
                    <>
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">REQUIREMENT POINTS</div>
                          <h3>需求点</h3>
                        </div>
                        <span className="tag gray">{detail.points.length} 条</span>
                      </div>
                      <div className="req-point-list">
                        {detail.points.map((point, index) => (
                          <div className="req-point" key={point.id}>
                            <span className="req-point-index">{index + 1}</span>
                            {editingPointId === point.id ? (
                              <div className="point-edit">
                                <input value={pointEditTitle} onChange={(event) => setPointEditTitle(event.target.value)} placeholder="需求点标题" />
                                <input value={pointEditDetail} onChange={(event) => setPointEditDetail(event.target.value)} placeholder="说明" />
                                <DropdownSelect value={pointEditStatus} options={pointStatusChoices} onChange={setPointEditStatus} ariaLabel="需求点状态" />
                                <div className="point-edit-actions">
                                  <button className="btn primary tiny" type="button" disabled={busy || !pointEditTitle.trim()} onClick={() => void savePoint()}>保存</button>
                                  <button className="btn tiny" type="button" onClick={() => setEditingPointId('')}>取消</button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="req-point-copy">
                                  <strong>{point.title}</strong>
                                  <p>{point.detail}</p>
                                  {point.versionId && point.versionLabel && point.versionLabel !== detail.versionLabel ? (
                                    <small className="req-point-version">当前归属：{point.versionLabel}</small>
                                  ) : null}
                                  {point.history?.length ? (
                                    <small className="req-point-history">
                                      拆分历史：{point.history.slice(0, 2).map((item) => `${item.fromLabel} → ${item.toLabel} · ${item.at ? new Date(item.at).toLocaleDateString() : '刚刚'}`).join('；')}
                                    </small>
                                  ) : null}
                                </div>
                                <span className="tag gray">{point.status}</span>
                                <div className="req-point-actions">
                                  <button className="icon-btn" type="button" title="编辑需求点" onClick={() => beginEditPoint(point)}><Pencil size={12} /></button>
                                  <button className="icon-btn" type="button" title="删除需求点" onClick={() => void deletePoint(point)}><Trash2 size={12} /></button>
                                </div>
                              </>
                            )}
                          </div>
                        ))}
                        {detail.points.length === 0 ? <div className="empty-state">还没有需求点，可以在下方添加。</div> : null}
                      </div>
                      <div className="req-point-add">
                        <label className="form-field">
                          <span>新增需求点</span>
                          <input value={pointTitle} onChange={(event) => setPointTitle(event.target.value)} placeholder="需求点标题" />
                        </label>
                        <label className="form-field">
                          <span>说明</span>
                          <input value={pointDetail} onChange={(event) => setPointDetail(event.target.value)} placeholder="验收口径或补充说明" />
                        </label>
                        <button className="btn primary" type="button" disabled={busy || !pointTitle.trim()} onClick={() => void addPoint()}>
                          {busy ? <RefreshCw size={15} className="spin" /> : <Plus size={15} />}
                          添加需求点
                        </button>
                      </div>
                    </>
                  ) : null}

                  {activeTab === 'history' ? (
                    <section className="req-subsection">
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">CHANGE HISTORY</div>
                          <h3>完善与澄清记录</h3>
                        </div>
                        <span className="tag gray">{detail.history.length} 条</span>
                      </div>
                      <div className="req-history-add">
                        <DropdownSelect value={historyKind} options={historyKindChoices} onChange={setHistoryKind} ariaLabel="记录类型" />
                        <input value={historyContent} onChange={(event) => setHistoryContent(event.target.value)} placeholder="记录一次澄清、变更或完善" />
                        <button className="btn tiny" type="button" disabled={busy || !historyContent.trim()} onClick={() => void addHistory()}><Plus size={12} /> 记录</button>
                      </div>
                      <div className="req-history-list">
                        {detail.history.slice(0, 30).map((item) => (
                          <div className="req-history-row" key={item.id}>
                            <span className="tag navy">{item.kind}</span>
                            <span>{item.content}</span>
                            <small>{new Date(item.createdAt).toLocaleString('zh-CN')}</small>
                          </div>
                        ))}
                        {detail.history.length === 0 ? <div className="empty-state">还没有变更或澄清记录</div> : null}
                      </div>
                    </section>
                  ) : null}

                  {activeTab === 'design' ? (
                    <div className="req-design">
                      <div className="req-design-topbar">
                        <div className="req-design-intro">
                          <div className="eyebrow">REQUIREMENT DESIGN</div>
                          <div className="req-design-title-line">
                            <h3>需求设计</h3>
                            <span className={`tag ${detail.designStatus === '已确认' ? 'green' : 'orange'}`}>{detail.designStatus || '待确认'}</span>
                          </div>
                          <p className="req-design-meta">Agent：需求设计 Skill · 知识库 / 需求点 / MCP 只读 · 可回放</p>
                        </div>
                        <div className="req-design-toolbar">
                          <button className="btn small" type="button" disabled={busy} onClick={beginEditDesign}>手动调整</button>
                          <button className="btn small" type="button" disabled={busy} onClick={() => void analyzeDesign()}>
                            {busy ? <RefreshCw size={13} className="spin" /> : null} AI 重新分析
                          </button>
                          <button className="btn small primary" type="button" disabled={busy || detail.designStatus === '已确认'} onClick={() => void confirmDesign()}>
                            {detail.designStatus === '已确认' ? '已确认设计' : '确认设计'}
                          </button>
                        </div>
                      </div>

                      <section className="req-design-block">
                        <div className="req-section-head">
                          <div>
                            <div className="eyebrow">LOGIC CHANGE</div>
                            <h3>逻辑变更</h3>
                          </div>
                        </div>
                        <p className="req-design-logic">{displayDesignLogic}</p>
                        {detail.designNote ? (
                          <div className="req-design-note">
                            <span>设计说明</span>
                            <p>{detail.designNote}</p>
                          </div>
                        ) : null}
                      </section>

                      <section className="req-design-block">
                        <div className="req-section-head">
                          <div>
                            <div className="eyebrow">IMPACT ANALYSIS</div>
                            <h3>影响范围</h3>
                          </div>
                          <span className="tag gray">{displayDesignImpacts.length} 项</span>
                        </div>
                        <div className="req-impact-list">
                          {displayDesignImpacts.map((impact, index) => (
                            <div className="req-impact-row" key={`${impact.dimension}-${index}`}>
                              <div className="req-impact-row-head">
                                <strong>{impact.dimension}</strong>
                                <span className={`tag ${impact.status === '已确认' ? 'green' : 'orange'}`}>{impact.status || '待确认'}</span>
                              </div>
                              <p>{impact.detail}</p>
                            </div>
                          ))}
                        </div>
                      </section>

                      <section className="req-design-block">
                        <div className="req-section-head">
                          <div>
                            <div className="eyebrow">KEY FLOW</div>
                            <h3>关键流程图</h3>
                            <p className="req-section-desc">按执行顺序自上而下阅读，共 {displayDesignFlows.length} 步。</p>
                          </div>
                          <span className="tag gray">{displayDesignFlows.length} 步</span>
                        </div>
                        {displayDesignFlows.length > 0 ? (
                          <div className="req-flow">
                            {displayDesignFlows.map((step, index) => {
                              const { title: stepTitle, detail: stepDetail } = splitFlowStep(step)
                              return (
                                <div className="req-flow-step" key={`${step}-${index}`}>
                                  <div className="req-flow-rail">
                                    <span className="req-flow-index">{index + 1}</span>
                                  </div>
                                  <div className="req-flow-body">
                                    <strong>{stepTitle}</strong>
                                    {stepDetail ? <p>{stepDetail}</p> : null}
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        ) : (
                          <div className="empty-state">还没有关键流程，可使用 AI 重新分析或在手动调整中补充。</div>
                        )}
                      </section>

                      <section className="req-design-block req-design-plan">
                        <div className="req-section-head">
                          <div>
                            <div className="eyebrow">EFFORT & DELIVERY</div>
                            <h3>工时与交付</h3>
                          </div>
                          <button className="btn tiny" type="button" disabled={busy} onClick={() => void savePlan()}>保存交付</button>
                        </div>
                        <div className="req-plan-grid">
                          <label className="form-field"><span>预计工时（h）</span><input type="number" min={0} step="0.5" value={effortHours} onChange={(event) => setEffortHours(event.target.value)} /></label>
                          <label className="form-field"><span>实际工时（h）</span><input type="number" min={0} step="0.5" value={actualHours} onChange={(event) => setActualHours(event.target.value)} /></label>
                          <label className="form-field"><span>交付日期</span><input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} /></label>
                        </div>
                        <label className="form-field req-plan-note">
                          <span>交付说明</span>
                          <input value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} placeholder="验收条件、剩余事项或交付备注" />
                        </label>
                        <p className="req-section-hint">需求设计确认后可查看所属版本 PRD 并生成需求原型；需求点变化会提示设计、PRD 与原型需要复核。</p>
                      </section>
                    </div>
                  ) : null}

                  {activeTab === 'prototype' ? (
                    <section className="req-prototype-panel">
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">PROTOTYPE</div>
                          <h3>版本原型</h3>
                          <p>原型按版本维度设计，当前展示的是本版本全部需求的设计范围；每个需求页签看到的是同一份版本原型。</p>
                        </div>
                        <div className="req-proto-actions">
                          <button className="btn tiny" type="button" disabled={prototypeBusy} onClick={() => void generatePrototype()}>
                            {prototypeBusy ? <RefreshCw size={12} className="spin" /> : null}
                            {detail.prototypeHtml ? '重新生成版本原型' : '生成版本原型'}
                          </button>
                          <button className="btn tiny" type="button" disabled={!detail.prototypeHtml} onClick={() => void exportPrototypeHtml()}>导出 HTML</button>
                        </div>
                      </div>
                      <div className="req-proto-toolbar">
                        <div className="req-proto-device">
                          <button type="button" className={prototypeDevice === 'pc' ? 'active' : ''} onClick={() => setPrototypeDevice('pc')}>PC 端</button>
                          <button type="button" className={prototypeDevice === 'mobile' ? 'active' : ''} onClick={() => setPrototypeDevice('mobile')}>移动端</button>
                        </div>
                        <span className="req-proto-generated">
                          {detail.prototypeGeneratedAt ? `生成于 ${new Date(detail.prototypeGeneratedAt).toLocaleString('zh-CN')}` : '尚未生成'}
                        </span>
                      </div>
                      {detail.prototypeDesign ? (
                        <div className="req-proto-design">
                          <div className="req-proto-design-head">
                            <span className="tag navy"><Sparkles size={11} /> 前端代码库风格自迭代</span>
                            <span className="tag green">自检 {detail.prototypeDesign.finalScore} 分</span>
                            <span className="tag gray">{detail.prototypeDesign.iterations.length} 轮</span>
                          </div>
                          <div className="req-proto-design-sources">
                            {detail.prototypeDesign.sourceRepositories.length ? detail.prototypeDesign.sourceRepositories.map((repo) => (
                              <span className="tag gray" key={repo.id}>{repo.name}{repo.module ? ` · ${repo.module}` : ''}{repo.uiLibrary ? ` · ${repo.uiLibrary}` : ''}</span>
                            )) : <span className="tag orange">未匹配到前端代码库设计基线，沿用默认风格</span>}
                          </div>
                          {detail.prototypeDesign.iterations.length ? (
                            <p className="req-proto-design-trace">
                              {detail.prototypeDesign.iterations.map((iteration) => `第 ${iteration.pass} 轮 ${iteration.score} 分：${iteration.optimizations.length ? iteration.optimizations.join('、') : '复核通过'}`).join(' → ')}
                            </p>
                          ) : null}
                          {detail.prototypeDesign.references.length ? (
                            <p className="req-proto-design-ref">
                              已有功能对照：{detail.prototypeDesign.references.map((ref) => `${ref.repositoryName}（${ref.labels.slice(0, 3).join('、') || '现有页面'}）`).join('；')}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      {detail.prototypeHtml ? (
                        <PrototypePreview html={detail.prototypeHtml} title={detail.title} device={prototypeDevice} />
                      ) : (
                        <div className="req-proto-empty">
                          <div className="placeholder-icon"><ClipboardList size={26} /></div>
                          <h3>正在根据需求生成交互原型</h3>
                          <p>请稍候，或在补充需求点、需求设计后点击“生成原型”。</p>
                        </div>
                      )}
                      <div className="req-proto-note">版本原型聚合当前版本全部需求；在总控中选择需求后，只会在已有版本原型的基础上新增当前需求的原型页面，不会覆盖其他需求页面。</div>
                    </section>
                  ) : null}

                  {activeTab === 'qa' ? (
                    <section className="req-qa-panel req-qa-thread-panel">
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">REQUIREMENT QA</div>
                          <h3>需求问答</h3>
                          <p className="req-section-desc">总控问答中，系统会自动筛选值得沉淀的回答归档到这里。点击问答记录查看完整回答。</p>
                        </div>
                        {onOpenControl ? <button className="btn tiny" type="button" onClick={onOpenControl}>去总控提问</button> : null}
                      </div>
                      {qaRecords.length ? (
                        <div className="req-qa-record-list">
                          {qaRecords.map((record) => (
                            <button
                              className="req-qa-record"
                              key={record.id}
                              type="button"
                              onClick={() => setQaRecordId(record.id)}
                            >
                              <span className="req-qa-record-icon">Q</span>
                              <span className="req-qa-record-copy">
                                <strong>{record.question}</strong>
                                <small>{new Date(record.createdAt).toLocaleString()} · 系统已归档</small>
                              </span>
                              <span className="tag gray">查看回答</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="req-qa-empty">
                          <div className="placeholder-icon"><ClipboardList size={26} /></div>
                          <h3>还没有归档的需求问答</h3>
                          <p>在总控中选择这个需求作为当前需求，切换到问答模式后提问；回答会基于项目知识库并尽量给出出处。</p>
                          {onOpenControl ? <button className="btn primary" type="button" onClick={onOpenControl}>到总控会话提问</button> : null}
                        </div>
                      )}
                      <Modal
                        open={Boolean(activeQaRecord)}
                        title="需求问答"
                        eyebrow="ARCHIVED QA"
                        subtitle={activeQaRecord ? `归档于 ${new Date(activeQaRecord.createdAt).toLocaleString()}` : ''}
                        size="lg"
                        onClose={() => setQaRecordId('')}
                      >
                        {activeQaRecord ? (
                          <div className="req-qa-detail">
                            <div className="req-qa-detail-question">
                              <span>问题</span>
                              <p>{activeQaRecord.question}</p>
                            </div>
                            <div className="req-qa-detail-answer">
                              <span>AI 回答</span>
                              <MarkdownContent content={activeQaRecord.answer} />
                            </div>
                            {activeQaRecord.citations.length ? (
                              <div className="req-qa-citations">来源：{activeQaRecord.citations.join(' / ')}</div>
                            ) : null}
                          </div>
                        ) : null}
                      </Modal>
                    </section>
                  ) : null}

                  {activeTab === 'risk' ? (
                    <section className="req-subsection">
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">CROSS-VERSION RISK</div>
                          <h3>需求预警与风险报告</h3>
                          <p className="req-section-desc">自动对比当前版本与其他未上线版本的需求、设计与流程，识别重复建设、规则冲突与跨版本依赖。</p>
                        </div>
                        <button className="btn tiny" type="button" disabled={riskBusy} onClick={() => void regenerateRisks()}>
                          {riskBusy ? <RefreshCw size={12} className="spin" /> : <RefreshCw size={12} />} 重新检测
                        </button>
                      </div>
                      <div className="risk-list">
                        {requirementRisks.map((risk) => (
                          <div className={`risk-card severity-${risk.severity === '高' ? 'high' : risk.severity === '中' ? 'mid' : 'low'}`} key={risk.id}>
                            <div className="risk-card-head">
                              <strong>[{risk.severity}] {risk.title}</strong>
                              <span className="tag gray">{risk.riskType}</span>
                            </div>
                            <p>{risk.detail}</p>
                            <small>
                              关联版本：{risk.relatedVersionLabel} · 关联需求：{risk.relatedRequirementTitle} · 建议：{risk.suggestion}
                            </small>
                          </div>
                        ))}
                        {requirementRisks.length === 0 ? (
                          <div className="empty-state">当前需求暂未发现跨版本风险。保存需求设计或点击“重新检测”可刷新风险结果。</div>
                        ) : null}
                      </div>
                    </section>
                  ) : null}

                  {activeTab === 'artifacts' ? (
                    <section className="req-artifacts-panel">
                      <div className="req-section-head">
                        <div>
                          <div className="eyebrow">ARTIFACTS</div>
                          <h3>产物与关联文档</h3>
                        </div>
                        <span className="tag gray">{linkedDocuments.length} 份</span>
                      </div>
                      <div className="req-side-docs">
                        {linkedDocuments.map((doc) => (
                          <div className="req-side-doc" key={doc.id}>
                            <span className="tag navy">{doc.type}</span>
                            <strong>{doc.title}</strong>
                            <button className="icon-btn" type="button" title="取消关联" onClick={() => void unlinkDocument(doc.id)}><X size={12} /></button>
                          </div>
                        ))}
                        {linkedDocuments.length === 0 ? <div className="empty-state">还没有关联文档</div> : null}
                      </div>
                    </section>
                  ) : null}
                </div>

                {activeTab !== 'design' && activeTab !== 'prototype' ? (
                <aside className="req-detail-side">
                  <section className="req-side-card">
                    <div className="req-side-head">
                      <h4>业务信息</h4>
                      <span className="tag gray">{detail.versionLabel}</span>
                    </div>
                    <div className="req-side-row"><span>业务单元</span><strong>{detailUnit?.name || '未归属'}</strong></div>
                    <div className="req-side-row"><span>需求版本</span><strong>{detail.versionLabel}</strong></div>
                    <div className="req-side-row"><span>负责人</span><strong>{detailUnit?.owner || '我'}</strong></div>
                    <div className="req-side-row"><span>优先级</span><strong>{detail.priority}</strong></div>
                    <div className="req-side-row"><span>完善状态</span><strong>{detail.refineStatus}</strong></div>
                    <div className="req-side-row"><span>设计状态</span><strong>{detail.designStatus}</strong></div>
                    <div className="req-side-row"><span>交付状态</span><strong>{detail.deliveryStatus}</strong></div>
                  </section>

                  <section className="req-side-card">
                    <div className="req-side-head">
                      <h4>相关文档</h4>
                      <span className="tag gray">{linkedDocuments.length}</span>
                    </div>
                    <div className="req-side-docs">
                      {linkedDocuments.map((doc) => (
                        <div className="req-side-doc" key={doc.id}>
                          <span className="tag navy">{doc.type}</span>
                          <strong>{doc.title}</strong>
                          <button className="icon-btn" type="button" title="取消关联" onClick={() => void unlinkDocument(doc.id)}><X size={12} /></button>
                        </div>
                      ))}
                      {linkedDocuments.length === 0 ? <div className="empty-state">暂无关联文档</div> : null}
                    </div>
                    <div className="req-doc-add">
                      <DropdownSelect value={linkDocumentId} options={documentChoices} onChange={setLinkDocumentId} ariaLabel="选择要关联的文档" />
                      <button className="btn small" type="button" disabled={busy || !linkDocumentId} onClick={() => void linkDocument()}>关联文档</button>
                    </div>
                  </section>

                  <section className="req-side-card">
                    <div className="req-side-head">
                      <h4>工时估算</h4>
                      <strong className="req-side-effort">{detail.effortHours || 0} h</strong>
                    </div>
                    <div className="req-side-row"><span>预计工时</span><strong>{detail.effortHours || 0} h</strong></div>
                    <div className="req-side-row"><span>实际工时</span><strong>{detail.actualHours || 0} h</strong></div>
                    <div className="req-side-row"><span>交付日期</span><strong>{detail.dueDate || '未设置'}</strong></div>
                    <p className="req-side-note">{detail.deliveryNote || '暂无交付说明'}</p>
                  </section>
                </aside>
                ) : null}
              </div>
            </>
          )}
        </section>
      </div>
    </>
  )
}

function splitFlowStep(step: string): { title: string; detail: string } {
  const match = step.trim().match(/^([^：:]{1,40})[：:]([\s\S]+)$/)
  if (match && match[2].trim()) return { title: match[1].trim(), detail: match[2].trim() }
  return { title: step.trim(), detail: '' }
}

function toSummary(detail: RequirementDetail): RequirementSummary {
  return {
    id: detail.id,
    projectId: detail.projectId,
    title: detail.title,
    summary: detail.summary,
    versionLabel: detail.versionLabel,
    priority: detail.priority,
    refineStatus: detail.refineStatus,
    deliveryStatus: detail.deliveryStatus,
    designStatus: detail.designStatus
  }
}
