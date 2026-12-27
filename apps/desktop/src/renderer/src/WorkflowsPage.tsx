import { Check, Download, History, Pencil, Plus, RefreshCw, RotateCcw, Trash2, Upload, Workflow } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BootstrapData, CapabilityVersion, WorkflowDefinition, WorkflowRun } from '../../shared/types'
import Modal from './Modal'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

export default function WorkflowsPage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>(bootstrap.workflows)
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingId, setEditingId] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [steps, setSteps] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [triggerType, setTriggerType] = useState<'manual' | 'daily'>('manual')
  const [triggerTime, setTriggerTime] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [runWorkflowId, setRunWorkflowId] = useState('')
  const [runInput, setRunInput] = useState('')
  const [running, setRunning] = useState(false)
  const [runResult, setRunResult] = useState<WorkflowRun | null>(null)
  const [runError, setRunError] = useState('')
  const [runs, setRuns] = useState<WorkflowRun[]>([])
  const [historyWorkflowId, setHistoryWorkflowId] = useState('')
  const [versions, setVersions] = useState<CapabilityVersion[]>([])

  useEffect(() => {
    setWorkflows(bootstrap.workflows)
  }, [bootstrap.workflows])

  useEffect(() => {
    window.workbench.workflows.listRuns().then(setRuns).catch(() => undefined)
  }, [])

  const beginCreate = (): void => {
    setFormMode('create')
    setEditingId('')
    setName('')
    setDescription('')
    setSteps('')
    setEnabled(true)
    setTriggerType('manual')
    setTriggerTime('')
    setError('')
    setMessage('')
  }

  const beginEdit = (workflow: WorkflowDefinition): void => {
    setFormMode('edit')
    setEditingId(workflow.id)
    setName(workflow.name)
    setDescription(workflow.description)
    setSteps(workflow.steps.join('\n'))
    setEnabled(workflow.enabled)
    setTriggerType(workflow.triggerType || 'manual')
    setTriggerTime(workflow.triggerTime || '')
    setError('')
    setMessage('')
  }

  const save = async (): Promise<void> => {
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    const stepList = steps.split('\n').map((item) => item.trim()).filter(Boolean)
    try {
      if (formMode === 'edit' && editingId) {
        const next = await window.workbench.workflows.update(editingId, {
          name: name.trim(),
          description: description.trim(),
          steps: stepList,
          enabled,
          triggerType,
          triggerTime: triggerType === 'daily' ? triggerTime : ''
        })
        setWorkflows((current) => current.map((item) => item.id === next.id ? next : item))
        setMessage('工作流已保存')
      } else {
        const created = await window.workbench.workflows.create({
          name: name.trim(),
          description: description.trim(),
          steps: stepList,
          enabled,
          triggerType,
          triggerTime: triggerType === 'daily' ? triggerTime : ''
        })
        setWorkflows((current) => [...current, created])
        setMessage('工作流已创建')
      }
      setFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存工作流失败')
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (workflow: WorkflowDefinition): Promise<void> => {
    setError('')
    try {
      const next = await window.workbench.workflows.update(workflow.id, { enabled: !workflow.enabled })
      setWorkflows((current) => current.map((item) => item.id === next.id ? next : item))
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '切换工作流状态失败')
    }
  }

  const remove = async (workflow: WorkflowDefinition): Promise<void> => {
    if (!window.confirm(`确认删除工作流「${workflow.name}」？`)) return
    setError('')
    setMessage('')
    try {
      await window.workbench.workflows.remove(workflow.id)
      setWorkflows((current) => current.filter((item) => item.id !== workflow.id))
      setMessage('工作流已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除工作流失败')
    }
  }

  const run = async (): Promise<void> => {
    if (!runWorkflowId || !runInput.trim() || running) return
    setRunning(true)
    setRunError('')
    setRunResult(null)
    try {
      const result = await window.workbench.workflows.run(runWorkflowId, runInput.trim())
      setRunResult(result.run)
      setRuns((current) => [result.run, ...current])
      await onRefresh()
    } catch (caught) {
      setRunError(caught instanceof Error ? caught.message : '工作流运行失败')
    } finally {
      setRunning(false)
    }
  }

  const runTarget = workflows.find((item) => item.id === runWorkflowId)

  const openHistory = async (workflow: WorkflowDefinition): Promise<void> => {
    setHistoryWorkflowId(workflow.id)
    setVersions(await window.workbench.workflows.versions(workflow.id))
  }

  const restoreVersion = async (version: CapabilityVersion): Promise<void> => {
    if (!window.confirm(`确认回滚工作流到第 ${version.versionNo} 版？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.workbench.capabilities.restoreVersion(version.id)
      setVersions(await window.workbench.workflows.versions(version.entityId))
      await onRefresh()
      setMessage(`已回滚到第 ${version.versionNo} 版`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '回滚工作流失败')
    } finally {
      setBusy(false)
    }
  }

  const exportTemplate = async (workflow: WorkflowDefinition): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.capabilities.exportTemplate('workflow', workflow.id)
      if (!result.canceled) setMessage(`模板已导出：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出工作流模板失败')
    }
  }

  const importTemplate = async (): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.capabilities.importTemplate('workflow')
      if (!result.canceled) {
        setMessage('工作流模板已导入')
        await onRefresh()
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导入工作流模板失败')
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">WORKFLOWS</div>
          <h1>工作流</h1>
          <p className="subtle">管理本地工作流定义、步骤、运行与历史版本；支持导入导出模板。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" onClick={() => void importTemplate()}><Upload size={14} /> 导入模板</button>
          <button className="btn primary" type="button" onClick={beginCreate}>
            <Plus size={15} />
            新建工作流
          </button>
          <span className="tag navy">{workflows.length} 个工作流</span>
        </div>
      </div>

      <Modal
        open={Boolean(formMode)}
        title={formMode === 'edit' ? '编辑工作流' : '新建工作流'}
        eyebrow={formMode === 'edit' ? 'EDIT WORKFLOW' : 'NEW WORKFLOW'}
        subtitle="工作流按步骤顺序执行，可配置手动或每天定时触发。"
        size="lg"
        onClose={() => setFormMode(null)}
      >
          <div className="ai-form-grid">
            <label className="form-field">
              <span>工作流名称</span>
              <input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：需求到原型交付流程" />
            </label>
            <label className="form-field">
              <span>启用状态</span>
              <select value={enabled ? 'enabled' : 'disabled'} onChange={(event) => setEnabled(event.target.value === 'enabled')}>
                <option value="enabled">启用</option>
                <option value="disabled">停用</option>
              </select>
            </label>
            <label className="form-field ai-form-wide">
              <span>简介</span>
              <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="这个工作流解决什么问题" />
            </label>
            <label className="form-field ai-form-wide">
              <span>步骤（每行一步）</span>
              <textarea value={steps} onChange={(event) => setSteps(event.target.value)} rows={6} placeholder={'读取需求\n生成 PRD\n生成原型'} />
            </label>
            <label className="form-field">
              <span>触发器</span>
              <select value={triggerType} onChange={(event) => setTriggerType(event.target.value === 'daily' ? 'daily' : 'manual')}>
                <option value="manual">手动运行</option>
                <option value="daily">每天定时运行</option>
              </select>
            </label>
            <label className="form-field">
              <span>每天运行时间</span>
              <input type="time" value={triggerTime} disabled={triggerType !== 'daily'} onChange={(event) => setTriggerTime(event.target.value)} />
            </label>
            <div className="ai-form-foot">
              <span>每天定时运行在应用打开且工作空间已打开时执行；错过当天时间后会在打开时补跑一次。</span>
              <button className="btn primary" type="button" disabled={busy || !name.trim()} onClick={() => void save()}>
                {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {formMode === 'edit' ? '保存工作流' : '创建工作流'}
              </button>
            </div>
          </div>
      </Modal>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      <Modal
        open={Boolean(runWorkflowId)}
        title={`运行：${runTarget?.name || '工作流'}`}
        eyebrow="RUN WORKFLOW"
        subtitle="输入本次运行目标，工作流会按步骤顺序执行并记录运行结果。"
        size="lg"
        onClose={() => { setRunWorkflowId(''); setRunResult(null); setRunError('') }}
      >
          <div className="workflow-run-form">
            <label className="form-field">
              <span>输入</span>
              <textarea value={runInput} onChange={(event) => setRunInput(event.target.value)} rows={3} placeholder="输入本次运行的目标或材料；当前按步骤顺序执行。" />
            </label>
            <button className="btn primary" type="button" disabled={running || !runInput.trim()} onClick={() => void run()}>
              {running ? <RefreshCw size={15} className="spin" /> : <Workflow size={15} />}
              运行工作流
            </button>
          </div>
          {runError ? <div className="form-error" role="alert">{runError}</div> : null}
          {runResult ? (
            <div className="workflow-result">
              <div className="form-success"><Check size={15} /> 运行完成 · {runResult.steps.length} 步</div>
              {runResult.steps.map((step, index) => (
                <div className="workflow-result-step" key={`${runResult.id}-${index}`}>
                  <strong>{index + 1}. {step.step}</strong>
                  <p>{step.output}</p>
                </div>
              ))}
            </div>
          ) : null}
      </Modal>

      {workflows.length === 0 ? (
        <section className="no-project panel">
          <div className="no-project-icon"><Workflow size={30} /></div>
          <div className="eyebrow">NO WORKFLOWS</div>
          <h2>还没有工作流</h2>
          <p>工作流可以把多个步骤组织成可复用流程。先创建一个本地工作流定义。</p>
          <button className="btn primary" type="button" onClick={beginCreate}><Plus size={15} /> 新建工作流</button>
        </section>
      ) : (
        <div className="ai-card-grid">
          {workflows.map((workflow) => (
            <section className={`panel ai-card ${workflow.enabled ? 'enabled' : 'disabled'}`} key={workflow.id}>
              <div className="ai-card-head">
                <span className="ai-card-icon"><Workflow size={16} /></span>
                <span className={`tag ${workflow.enabled ? 'green' : 'gray'}`}>{workflow.enabled ? '启用' : '停用'}</span>
              </div>
              <h3>{workflow.name}</h3>
              <p>{workflow.description || '暂无简介'}</p>
              <div className="workflow-trigger-line">
                {workflow.triggerType === 'daily' ? `每天 ${workflow.triggerTime || '未设置时间'}` : '手动运行'}
                {workflow.lastRunAt ? ` · 上次运行 ${new Date(workflow.lastRunAt).toLocaleString('zh-CN')}` : ''}
              </div>
              <ol className="workflow-steps">
                {workflow.steps.map((step, index) => <li key={`${workflow.id}-${index}`}>{step}</li>)}
                {workflow.steps.length === 0 ? <li>暂无步骤</li> : null}
              </ol>
              <div className="ai-card-actions">
                <button className="btn tiny" type="button" onClick={() => void toggle(workflow)}>{workflow.enabled ? '停用' : '启用'}</button>
                <button className="btn tiny primary" type="button" onClick={() => { setRunWorkflowId(workflow.id); setRunInput(''); setRunResult(null); setRunError('') }}>运行</button>
                <button className="btn tiny" type="button" onClick={() => void openHistory(workflow)}><History size={12} /> 历史</button>
                <button className="btn tiny" type="button" onClick={() => void exportTemplate(workflow)}><Download size={12} /> 模板</button>
                <button className="btn tiny" type="button" onClick={() => beginEdit(workflow)}><Pencil size={12} /> 编辑</button>
                <button className="btn tiny danger" type="button" onClick={() => void remove(workflow)}><Trash2 size={12} /> 删除</button>
              </div>
            </section>
          ))}
        </div>
      )}
      {runs.length ? (
        <section className="panel workflow-runs-panel">
          <div className="panel-heading compact">
            <div>
              <div className="eyebrow">RUN HISTORY</div>
              <h3>运行记录</h3>
            </div>
            <span className="tag gray">{runs.length} 次</span>
          </div>
          <div className="workflow-runs-list">
            {runs.slice(0, 12).map((item) => (
              <div className="workflow-run-row" key={item.id}>
                <span className="tag gray">{item.workflowName}</span>
                <span className="workflow-run-output">{item.output || '无输出'}</span>
                <small>{item.status === 'completed' ? '完成' : '失败'} · {item.createdAt}</small>
              </div>
            ))}
          </div>
        </section>
      ) : null}
      <Modal
        open={Boolean(historyWorkflowId)}
        title="工作流历史版本"
        eyebrow="WORKFLOW VERSIONS"
        subtitle="查看该工作流的保存历史，并可回滚到任一历史版本。"
        size="lg"
        onClose={() => setHistoryWorkflowId('')}
      >
          <div className="capability-history-list">
            {versions.map((version) => (
              <div className="capability-history-row" key={version.id}>
                <span className="tag navy">v{version.versionNo}</span>
                <div><strong>{String(version.payload.name || '')}</strong><small>{new Date(version.createdAt).toLocaleString('zh-CN')} · {version.source}</small></div>
                <button className="btn tiny" type="button" onClick={() => void restoreVersion(version)}><RotateCcw size={12} /> 回滚</button>
              </div>
            ))}
          </div>
      </Modal>
    </>
  )
}
