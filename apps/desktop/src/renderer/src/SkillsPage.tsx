import { Bot, Check, Download, Eye, History, Pencil, Plus, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BootstrapData, CapabilityVersion, SkillDefinition } from '../../shared/types'
import Modal from './Modal'
import MarkdownContent from './MarkdownContent'

interface Props {
  bootstrap: BootstrapData
  onRefresh: () => Promise<void>
}

function isBuiltinSkill(skill: Pick<SkillDefinition, 'id'>): boolean {
  return skill.id.startsWith('builtin:skill:')
}

export default function SkillsPage({ bootstrap, onRefresh }: Props): React.JSX.Element {
  const [skills, setSkills] = useState<SkillDefinition[]>(bootstrap.skills)
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null)
  const [editingId, setEditingId] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [instructions, setInstructions] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [historySkillId, setHistorySkillId] = useState('')
  const [versions, setVersions] = useState<CapabilityVersion[]>([])
  const [detailSkillId, setDetailSkillId] = useState('')

  const detailSkill = skills.find((skill) => skill.id === detailSkillId) || null
  const historySkill = skills.find((skill) => skill.id === historySkillId) || null
  const historyIsBuiltin = Boolean(historySkill && isBuiltinSkill(historySkill))

  const openHistory = async (skill: SkillDefinition): Promise<void> => {
    setHistorySkillId(skill.id)
    setVersions(await window.workbench.skills.versions(skill.id))
  }

  const restoreVersion = async (version: CapabilityVersion): Promise<void> => {
    if (!window.confirm(`确认回滚技能到第 ${version.versionNo} 版？`)) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await window.workbench.capabilities.restoreVersion(version.id)
      setVersions(await window.workbench.skills.versions(version.entityId))
      await onRefresh()
      setMessage(`已回滚到第 ${version.versionNo} 版`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '回滚技能失败')
    } finally {
      setBusy(false)
    }
  }

  const uploadSkill = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.capabilities.uploadSkill()
      if (result.canceled || !result.entity) return
      const uploaded = result.entity
      setSkills((current) => [...current.filter((item) => item.id !== uploaded.id), uploaded])
      setMessage(`已上传并启用自定义技能「${uploaded.name}」`)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '上传技能失败')
    } finally {
      setBusy(false)
    }
  }

  const exportTemplate = async (skill: SkillDefinition): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.capabilities.exportTemplate('skill', skill.id)
      if (!result.canceled) setMessage(`模板已导出：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出技能模板失败')
    }
  }

  const importTemplate = async (): Promise<void> => {
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.capabilities.importTemplate('skill')
      if (!result.canceled) {
        setMessage('技能模板已导入')
        await onRefresh()
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导入技能模板失败')
    }
  }

  useEffect(() => {
    setSkills(bootstrap.skills)
  }, [bootstrap.skills])

  const beginCreate = (): void => {
    setFormMode('create')
    setEditingId('')
    setName('')
    setDescription('')
    setInstructions('')
    setEnabled(true)
    setError('')
    setMessage('')
  }

  const beginEdit = (skill: SkillDefinition): void => {
    if (isBuiltinSkill(skill)) return
    setFormMode('edit')
    setEditingId(skill.id)
    setName(skill.name)
    setDescription(skill.description)
    setInstructions(skill.instructions)
    setEnabled(skill.enabled)
    setError('')
    setMessage('')
  }

  const save = async (): Promise<void> => {
    if (!name.trim() || busy) return
    if (formMode === 'edit' && editingId && isBuiltinSkill({ id: editingId })) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      if (formMode === 'edit' && editingId) {
        const next = await window.workbench.skills.update(editingId, {
          name: name.trim(),
          description: description.trim(),
          instructions,
          enabled
        })
        setSkills((current) => current.map((item) => item.id === next.id ? next : item))
        setMessage('技能已保存')
      } else {
        const created = await window.workbench.skills.create({
          name: name.trim(),
          description: description.trim(),
          instructions,
          enabled
        })
        setSkills((current) => [...current, created])
        setMessage('技能已创建')
      }
      setFormMode(null)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存技能失败')
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (skill: SkillDefinition): Promise<void> => {
    setError('')
    try {
      const next = await window.workbench.skills.update(skill.id, { enabled: !skill.enabled })
      setSkills((current) => current.map((item) => item.id === next.id ? next : item))
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '切换技能状态失败')
    }
  }

  const remove = async (skill: SkillDefinition): Promise<void> => {
    if (isBuiltinSkill(skill)) return
    if (!window.confirm(`确认删除技能「${skill.name}」？`)) return
    setError('')
    setMessage('')
    try {
      await window.workbench.skills.remove(skill.id)
      setSkills((current) => current.filter((item) => item.id !== skill.id))
      setMessage('技能已删除')
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '删除技能失败')
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">AGENT SKILLS</div>
          <h1>技能</h1>
          <p className="subtle">内置技能不可手动编辑，只随项目证据通过自我迭代优化；可上传自定义 Skill、新建、启用或停用（启用后注入总控会话）。</p>
        </div>
        <div className="head-actions">
          <button className="btn" type="button" onClick={() => void importTemplate()}><Upload size={14} /> 导入模板</button>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void uploadSkill()}>
            {busy ? <RefreshCw size={14} className="spin" /> : <Upload size={14} />}
            上传 Skill
          </button>
          <button className="btn" type="button" onClick={beginCreate}>
            <Plus size={15} />
            新建技能
          </button>
          <span className="tag navy">{skills.length} 个技能</span>
        </div>
      </div>

      <Modal
        open={Boolean(formMode)}
        title={formMode === 'edit' ? '编辑技能' : '新建技能'}
        eyebrow={formMode === 'edit' ? 'EDIT SKILL' : 'NEW SKILL'}
        subtitle="技能说明会在总控会话中作为可复用指令注入。"
        size="lg"
        onClose={() => setFormMode(null)}
      >
          <div className="ai-form-grid">
            <label className="form-field">
              <span>技能名称</span>
              <input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：需求评审助手" />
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
              <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="这个技能适合做什么" />
            </label>
            <label className="form-field ai-form-wide">
              <span>技能说明 / 指令</span>
              <textarea value={instructions} onChange={(event) => setInstructions(event.target.value)} rows={5} placeholder="写给未来的 AI 执行说明；当前仅保存文本，不执行。" />
            </label>
            <div className="ai-form-foot">
              <span>保存后在总控会话中注入启用技能。</span>
              <button className="btn primary" type="button" disabled={busy || !name.trim()} onClick={() => void save()}>
                {busy ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}
                {formMode === 'edit' ? '保存技能' : '创建技能'}
              </button>
            </div>
          </div>
      </Modal>

      {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
      {error ? <div className="form-error" role="alert">{error}</div> : null}

      {skills.length === 0 ? (
        <section className="no-project panel">
          <div className="no-project-icon"><Bot size={30} /></div>
          <div className="eyebrow">NO SKILLS</div>
          <h2>还没有技能</h2>
          <p>技能用于保存可复用的项目执行说明。先创建第一个本地技能配置。</p>
          <button className="btn primary" type="button" onClick={beginCreate}><Plus size={15} /> 新建技能</button>
        </section>
      ) : (
        <section className="panel skill-list-panel">
          <div className="panel-heading compact">
            <div>
              <div className="eyebrow">SKILL LIBRARY</div>
              <h3>技能列表</h3>
              <p>列表展示技能名称、简介、启用状态与更新时间；点击「详情」查看完整技能说明与指令。</p>
            </div>
            <span className="tag gray">{skills.length} 个技能</span>
          </div>
          <div className="skill-list-table">
            <div className="skill-list-head">
              <span>技能名称</span>
              <span>简介</span>
              <span>状态</span>
              <span>更新时间</span>
              <span>操作</span>
            </div>
            {skills.map((skill) => (
              <div className="skill-list-row" key={skill.id}>
                <div className="skill-list-copy">
                  <span className="skill-list-icon"><Bot size={15} /></span>
                  <div>
                    <strong>{skill.name}</strong>
                    <small>{isBuiltinSkill(skill) ? '内置技能 · 自动迭代优化' : '自定义技能'}</small>
                  </div>
                </div>
                <span className="skill-list-desc" title={skill.description || '暂无简介'}>{skill.description || '暂无简介'}</span>
                <span className={`tag ${skill.enabled ? 'green' : 'gray'}`}>{skill.enabled ? '启用' : '停用'}</span>
                <span className="skill-list-time">{new Date(skill.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                <div className="skill-list-actions">
                  <button className="btn tiny" type="button" onClick={() => setDetailSkillId(skill.id)}><Eye size={12} /> 详情</button>
                  <button className="btn tiny" type="button" onClick={() => void toggle(skill)}>{skill.enabled ? '停用' : '启用'}</button>
                  {!isBuiltinSkill(skill) ? (
                    <button className="btn tiny danger" type="button" onClick={() => void remove(skill)}><Trash2 size={12} /> 删除</button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      <Modal
        open={Boolean(detailSkill)}
        title={detailSkill?.name || '技能详情'}
        eyebrow="SKILL DETAIL"
        subtitle="查看当前技能的定义、状态与完整指令。"
        size="xl"
        onClose={() => setDetailSkillId('')}
        footer={detailSkill ? (
          <>
            <button className="btn" type="button" onClick={() => void exportTemplate(detailSkill)}><Download size={13} /> 导出模板</button>
            <button className="btn" type="button" onClick={() => { const skill = detailSkill; setDetailSkillId(''); void openHistory(skill) }}><History size={13} /> 历史版本</button>
            {!isBuiltinSkill(detailSkill) ? (
              <button className="btn" type="button" onClick={() => { const skill = detailSkill; setDetailSkillId(''); beginEdit(skill) }}><Pencil size={13} /> 编辑技能</button>
            ) : null}
            <button className="btn primary" type="button" onClick={() => setDetailSkillId('')}>关闭</button>
          </>
        ) : null}
      >
        {detailSkill ? (
          <div className="skill-detail-view">
            <div className="skill-detail-meta">
              <span className={`tag ${detailSkill.enabled ? 'green' : 'gray'}`}>{detailSkill.enabled ? '启用' : '停用'}</span>
              <span className={`tag ${isBuiltinSkill(detailSkill) ? 'purple' : 'gray'}`}>{isBuiltinSkill(detailSkill) ? '内置技能 · 自动迭代优化' : '自定义技能'}</span>
              <span className="skill-detail-updated">更新于 {new Date(detailSkill.updatedAt).toLocaleString('zh-CN')}</span>
            </div>
            {isBuiltinSkill(detailSkill) ? (
              <p className="skill-detail-readonly">内置技能不可手动编辑、删除或回滚，只会在代码库、需求等证据变化时通过自我迭代自动优化；可在「历史版本」查看每次自动迭代记录。</p>
            ) : null}
            <div className="skill-detail-description">
              <span>简介</span>
              <p>{detailSkill.description || '暂无简介'}</p>
            </div>
            <div className="skill-detail-instructions">
              <div className="skill-detail-section-head">
                <strong>技能说明 / 指令</strong>
                <span>启用后注入总控会话</span>
              </div>
              <div className="skill-detail-markdown">
                <MarkdownContent content={detailSkill.instructions || '暂无说明'} />
              </div>
            </div>
          </div>
        ) : null}
      </Modal>
      <Modal
        open={Boolean(historySkillId)}
        title="技能历史版本"
        eyebrow="SKILL VERSIONS"
        subtitle={historyIsBuiltin
          ? '内置技能的历史版本由自我迭代自动记录，仅可查看；不可手动回滚。'
          : '查看该技能的保存历史，并可回滚到任一历史版本。'}
        size="lg"
        onClose={() => setHistorySkillId('')}
      >
          <div className="capability-history-list">
            {versions.map((version) => (
              <div className="capability-history-row" key={version.id}>
                <span className="tag navy">v{version.versionNo}</span>
                <div><strong>{String(version.payload.name || '')}</strong><small>{new Date(version.createdAt).toLocaleString('zh-CN')} · {version.source}</small></div>
                {!historyIsBuiltin ? (
                  <button className="btn tiny" type="button" onClick={() => void restoreVersion(version)}><RotateCcw size={12} /> 回滚</button>
                ) : (
                  <span className="tag purple">自动迭代</span>
                )}
              </div>
            ))}
          </div>
      </Modal>
    </>
  )
}
