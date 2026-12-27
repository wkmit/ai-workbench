import {
  Activity,
  ArrowRight,
  Check,
  CircleAlert,
  ClipboardList,
  Database,
  FolderKanban,
  Gauge,
  MessageSquare,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentMode,
  BootstrapData,
  ChatMessage,
  ControlSession,
  ModelRequestUsage,
  SandboxItem,
  SessionUsageStats
} from '../../shared/types'
import { providerNeedsApiKey } from '../../shared/modelPresets'
import { resolveDefaultWorkspaceContext } from '../../shared/contextDefaults'
import MarkdownContent from './MarkdownContent'
import DropdownSelect, { type DropdownSelectOption } from './DropdownSelect'

function plainTextPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/^\s*\|?[\s:|-]+\|[\s|:-]*$/gm, ' ')
    .replace(/^\s*\|/gm, '')
    .replace(/\|/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

const MODE_META: Record<AgentMode, { label: string; description: string; placeholder: string; chips: string[] }> = {
  execute: {
    label: '执行',
    description: '执行模式：生成项目数据、PRD / 原型草稿',
    placeholder: '例如：根据当前需求生成原型 / 新建需求：导出操作日志字段',
    chips: ['新建需求', '生成版本 PRD', '生成原型']
  },
  plan: {
    label: '计划',
    description: '计划模式：拆解步骤、影响面与确认点，不写入数据',
    placeholder: '描述要完成的变更，例如：规划版本 PRD 的生成步骤',
    chips: ['规划当前需求', '规划 PRD 产出', '规划原型产出']
  },
  qa: {
    label: '问答',
    description: '问答模式：基于当前项目知识库回答并可回源',
    placeholder: '问关于当前项目的问题，例如：导出审批现在缺什么？',
    chips: ['导出审批缺什么', '当前风险', '下一步']
  }
}

interface Props {
  bootstrap: BootstrapData
  active: boolean
  onOpenSettings: () => void
  onRefresh: () => Promise<void>
  draftPrompt: { key: number; text: string } | null
}

function sandboxStatusLabel(status: SandboxItem['status']): string {
  switch (status) {
    case 'pending': return '待确认'
    case 'executing': return '执行中'
    case 'archived': return '已执行'
    case 'failed': return '执行失败'
    case 'unknown': return '结果未知'
    default: return '已舍弃'
  }
}

function sandboxStatusTone(status: SandboxItem['status']): string {
  if (status === 'pending' || status === 'executing') return 'orange'
  if (status === 'archived') return 'green'
  return 'gray'
}

export default function ControlPage({ bootstrap, active, onOpenSettings, onRefresh, draftPrompt }: Props): React.JSX.Element {
  const { requirements, flowCards, modelConfig } = bootstrap
  const project = bootstrap.project!
  const workspaceDefaults = resolveDefaultWorkspaceContext(project, bootstrap.versions, bootstrap.businessUnits, requirements)
  const initialSession = bootstrap.sessions.find((item) => item.mode === 'execute') || bootstrap.sessions[0]
  const [sessions, setSessions] = useState<ControlSession[]>(bootstrap.sessions)
  const [selectedSessionId, setSelectedSessionId] = useState(initialSession?.id || '')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [sandboxItems, setSandboxItems] = useState<SandboxItem[]>(bootstrap.sandboxItems)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [outputTab, setOutputTab] = useState<'overview' | 'sandbox'>('overview')
  const [contextProjectId, setContextProjectId] = useState(workspaceDefaults.projectId)
  const [contextVersionId, setContextVersionId] = useState(workspaceDefaults.versionId)
  const [contextRequirementId, setContextRequirementId] = useState('')
  const [contextSwitching, setContextSwitching] = useState(false)
  const [showGate, setShowGate] = useState(providerNeedsApiKey(modelConfig.provider) && !modelConfig.hasApiKey)
  const [selectedModelId, setSelectedModelId] = useState(modelConfig.selectedModelId || '')
  const [streamText, setStreamText] = useState('')
  const [streamStatus, setStreamStatus] = useState('')
  const [lastUsage, setLastUsage] = useState('')
  const [sessionStats, setSessionStats] = useState<SessionUsageStats | null>(null)
  const [requestLogs, setRequestLogs] = useState<ModelRequestUsage[]>([])
  const messagesRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const selectedSession = sessions.find((item) => item.id === selectedSessionId) || sessions[0]
  const mode = selectedSession?.mode || 'execute'
  const meta = MODE_META[mode]
  const flow = flowCards[0]
  const currentVersion = bootstrap.versions.find((version) => version.isCurrent)
  const selectedContextVersion = bootstrap.versions.find((version) => version.id === contextVersionId)
  const selectedContextRequirement = requirements.find((requirement) => requirement.id === contextRequirementId)
  const requirementContextVersion = selectedContextRequirement
    ? bootstrap.versions.find((version) => version.label === selectedContextRequirement.versionLabel)
    : undefined
  const effectiveContextVersionId = requirementContextVersion?.id || contextVersionId
  const scopedRequirements = selectedContextVersion
    ? requirements.filter((requirement) => requirement.versionLabel === selectedContextVersion.label)
    : requirements
  const versionLabel = selectedContextRequirement?.versionLabel || selectedContextVersion?.label || currentVersion?.label || '未选择版本'
  const currentRequirement = selectedContextRequirement
  const needsModelConfig = providerNeedsApiKey(modelConfig.provider) && !modelConfig.hasApiKey
  const modelChoices = modelConfig.models?.length
    ? modelConfig.models
    : [{ id: modelConfig.model, model: modelConfig.model, label: modelConfig.model }]
  const activeModelId = modelChoices.find((item) => item.id === selectedModelId)?.id
    || modelChoices.find((item) => item.id === modelConfig.selectedModelId)?.id
    || modelChoices.find((item) => item.model === modelConfig.model)?.id
    || modelChoices[0]?.id
    || ''
  const turnCount = Math.max(messages.filter((message) => message.role === 'user').length, sessionStats?.turns || 0)
  const stepCount = sessionStats?.steps || 0
  const tokensPerSecond = sessionStats?.tokensPerSecond || 0
  const cacheHitRate = sessionStats?.cacheHitRate || 0
  const hasCacheReport = (sessionStats?.cacheReportedRequests || 0) > 0
  const totalTokens = sessionStats?.totalTokens || 0
  const contextWindow = modelConfig.contextWindow || 128000
  const contextPercent = sessionStats && sessionStats.contextTokens > 0 && contextWindow > 0
    ? Math.min(100, Math.round((sessionStats.contextTokens / contextWindow) * 100))
    : 0
  const contextProjectOptions: DropdownSelectOption[] = bootstrap.projects.map((item) => ({
    value: item.id,
    label: item.name,
    meta: item.id === project.id ? '当前项目' : undefined
  }))
  const contextVersionOptions: DropdownSelectOption[] = [
    ...bootstrap.businessUnits.flatMap((unit) => bootstrap.versions
      .filter((version) => version.businessUnitId === unit.id)
      .map((version) => ({
        value: version.id,
        label: `${unit.name} - ${version.label}`,
        meta: version.isCurrent ? '当前版本' : version.releaseStatus || undefined
      }))),
    ...bootstrap.versions
      .filter((version) => !bootstrap.businessUnits.some((unit) => unit.id === version.businessUnitId))
      .map((version) => ({
        value: version.id,
        label: `未归属业务单元 - ${version.label}`,
        meta: version.isCurrent ? '当前版本' : version.releaseStatus || undefined
      })),
    { value: '', label: '全部业务单元 - 全部版本', meta: '项目范围' }
  ]
  const contextRequirementOptions: DropdownSelectOption[] = [
    { value: '', label: '不指定需求' },
    ...scopedRequirements.map((requirement) => ({
      value: requirement.id,
      label: `${requirement.requirementNo || requirement.id.toUpperCase()} · ${requirement.title}`,
      meta: requirement.priority
    }))
  ]

  useEffect(() => {
    setShowGate(needsModelConfig)
  }, [needsModelConfig])

  useEffect(() => {
    if (modelConfig.selectedModelId) setSelectedModelId(modelConfig.selectedModelId)
  }, [modelConfig.selectedModelId])

  useEffect(() => {
    setSandboxItems(bootstrap.sandboxItems)
  }, [bootstrap.sandboxItems])

  useEffect(() => {
    setContextProjectId(workspaceDefaults.projectId)
    setContextVersionId(workspaceDefaults.versionId)
    setContextRequirementId('')
  }, [project.id])

  useEffect(() => {
    if (!draftPrompt || !active) return
    setInput(draftPrompt.text)
    setError('')
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [draftPrompt?.key, active])

  useEffect(() => {
    if (contextVersionId && !bootstrap.versions.some((version) => version.id === contextVersionId)) {
      setContextVersionId('')
    }
    if (contextRequirementId && !requirements.some((requirement) => requirement.id === contextRequirementId)) {
      setContextRequirementId('')
    }
  }, [bootstrap.versions, requirements, contextVersionId, contextRequirementId])

  useEffect(() => {
    const off = window.workbench.control.onStream((event) => {
      if (event.sessionId !== selectedSessionId) return
      if (event.type === 'token') setStreamText((current) => current + (event.text || ''))
      else if (event.type === 'status') setStreamStatus(event.text || '')
      else if (event.type === 'tool') setStreamStatus(`工具 ${event.toolName || ''} · ${event.toolStatus || ''}`)
      else if (event.type === 'usage') setLastUsage(event.text || '')
      else if (event.type === 'error') setError(event.text || '模型调用失败')
    })
    return off
  }, [selectedSessionId])

  useEffect(() => {
    if (!selectedSessionId) {
      setMessages([])
      setSessionStats(null)
      return
    }
    let cancelled = false
    window.workbench.control.listMessages(selectedSessionId).then((next) => {
      if (!cancelled) setMessages(next)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : '加载消息失败')
    })
    return () => {
      cancelled = true
    }
  }, [selectedSessionId])

  useEffect(() => {
    if (!selectedSessionId) {
      setSessionStats(null)
      setRequestLogs([])
      return
    }
    let cancelled = false
    Promise.all([
      window.workbench.control.sessionStats(selectedSessionId),
      window.workbench.control.modelRequests(selectedSessionId, 60)
    ]).then(([stats, logs]) => {
      if (cancelled) return
      setSessionStats(stats)
      setRequestLogs(logs)
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [selectedSessionId])

  useLayoutEffect(() => {
    if (!active) return
    const box = messagesRef.current
    if (!box) return
    const jumpToLatest = (): void => {
      box.scrollTop = box.scrollHeight
    }
    jumpToLatest()
    // Markdown, images and streaming bubbles can grow after the React commit.
    // Run once more on the next frame and after a short settle delay so first
    // entry always lands on the newest message instead of the top.
    const frame = requestAnimationFrame(jumpToLatest)
    const settle = window.setTimeout(jumpToLatest, 80)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(settle)
    }
  }, [active, selectedSessionId, messages, sending, streamText])

  const refreshSessions = async (): Promise<ControlSession[]> => {
    const next = await window.workbench.control.listSessions()
    setSessions(next)
    return next
  }

  /** Reload the exact conversation state after a sandbox action resumes the paused turn. */
  const refreshConversation = async (sessionId: string): Promise<void> => {
    if (!sessionId) return
    const [nextMessages, nextStats, nextLogs, nextSessions] = await Promise.all([
      window.workbench.control.listMessages(sessionId),
      window.workbench.control.sessionStats(sessionId),
      window.workbench.control.modelRequests(sessionId, 60),
      window.workbench.control.listSessions()
    ])
    setMessages(nextMessages)
    setSessionStats(nextStats)
    setRequestLogs(nextLogs)
    setSessions(nextSessions)
  }

  const handleNewSession = async (): Promise<void> => {
    if (sending) return
    const created = await window.workbench.control.createSession(mode)
    await refreshSessions()
    setSelectedSessionId(created.id)
    setInput('')
    setError('')
    setOutputTab('overview')
    setStreamText('')
    setStreamStatus('')
  }

  const handleModeChange = async (nextMode: AgentMode): Promise<void> => {
    if (!selectedSession || sending) return
    const updated = await window.workbench.control.setMode(selectedSession.id, nextMode)
    setSessions((current) => current.map((item) => item.id === updated.id ? updated : item))
    setError('')
  }

  const switchContextProject = async (nextProjectId: string): Promise<void> => {
    if (sending || contextSwitching) return
    if (!nextProjectId) return
    if (nextProjectId === project.id) {
      setContextProjectId(project.id)
      return
    }
    setContextSwitching(true)
    setError('')
    try {
      await window.workbench.projects.setCurrent(nextProjectId)
      setContextProjectId(nextProjectId)
      const targetVersions = await window.workbench.projects.versions(nextProjectId)
      const targetVersion = targetVersions.find((item) => item.isCurrent) || targetVersions[0]
      setContextVersionId(targetVersion?.id || '')
      setContextRequirementId('')
      await onRefresh()
      const nextSessions = await window.workbench.control.listSessions()
      setSessions(nextSessions)
      setSelectedSessionId(nextSessions.find((item) => item.mode === 'execute')?.id || nextSessions[0]?.id || '')
      setOutputTab('overview')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '切换项目失败')
    } finally {
      setContextSwitching(false)
    }
  }

  const handleContextVersion = (nextVersionId: string): void => {
    setContextVersionId(nextVersionId)
    if (contextRequirementId) {
      const version = bootstrap.versions.find((item) => item.id === nextVersionId)
      if (!version || selectedContextRequirement?.versionLabel !== version.label) {
        setContextRequirementId('')
      }
    }
  }

  const handleContextRequirement = (nextRequirementId: string): void => {
    setContextRequirementId(nextRequirementId)
    if (nextRequirementId) {
      const requirement = requirements.find((item) => item.id === nextRequirementId)
      const version = bootstrap.versions.find((item) => item.label === requirement?.versionLabel)
      if (version) setContextVersionId(version.id)
    }
  }

  const sendText = async (rawText?: string): Promise<void> => {
    const text = (rawText ?? input).trim()
    if (!text || !selectedSession || sending) return
    if (needsModelConfig) {
      setShowGate(true)
      return
    }
    setSending(true)
    setError('')
    setStreamText('')
    setStreamStatus('正在连接模型…')
    const optimisticMessage: ChatMessage = {
      id: `local-user-${Date.now()}`,
      sessionId: selectedSession.id,
      role: 'user',
      text,
      mode: selectedSession.mode,
      citations: [],
      createdAt: new Date().toISOString(),
      requirementId: contextRequirementId || null,
      versionId: (contextRequirementId ? effectiveContextVersionId : contextVersionId) || null
    }
    setInput('')
    setMessages((current) => [...current, optimisticMessage])
    try {
      const result = await window.workbench.control.send(selectedSession.id, text, {
        projectId: contextProjectId || project.id,
        versionId: contextRequirementId ? effectiveContextVersionId : contextVersionId || undefined,
        requirementId: contextRequirementId || undefined
      })
      if (result.status === 'needsModelConfig') {
        setShowGate(true)
        setInput(text)
        setMessages((current) => current.filter((message) => message.id !== optimisticMessage.id))
        return
      }
      if (result.status === 'error') {
        setError(result.message || '执行失败')
      }
      if (result.usage) setLastUsage(`${result.usage.totalTokens} tokens · ¥${result.usage.estimatedCost.toFixed(4)}`)
      setMessages(await window.workbench.control.listMessages(selectedSession.id))
      await refreshSessions()
      setSessionStats(await window.workbench.control.sessionStats(selectedSession.id))
      setRequestLogs(await window.workbench.control.modelRequests(selectedSession.id, 60))
      if (result.sandboxItems?.length) {
        const newIds = new Set(result.sandboxItems.map((item) => item.id))
        setSandboxItems((current) => [...result.sandboxItems!, ...current.filter((item) => !newIds.has(item.id))])
      }
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '发送失败')
    } finally {
      setSending(false)
      setStreamText('')
      setStreamStatus('')
    }
  }

  const setSandboxStatus = async (id: string, status: 'archived' | 'discarded'): Promise<void> => {
    const sessionId = sandboxItems.find((item) => item.id === id)?.sessionId || selectedSessionId
    const items = await window.workbench.sandbox.setStatus(id, status)
    setSandboxItems(items)
    await refreshConversation(sessionId)
  }

  const confirmSandbox = async (id: string): Promise<void> => {
    setError('')
    try {
      const result = await window.workbench.sandbox.confirm(id)
      setSandboxItems(result.sandboxItems)
      setOutputTab('sandbox')
      await refreshConversation(result.item.sessionId || selectedSessionId)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '确认执行失败')
    }
  }

  const cancelGeneration = async (): Promise<void> => {
    if (!selectedSession) return
    await window.workbench.control.cancel(selectedSession.id)
  }

  const switchModel = async (modelId: string): Promise<void> => {
    if (sending || !modelId) return
    setError('')
    try {
      const next = await window.workbench.model.selectModel(modelId)
      setSelectedModelId(next.selectedModelId || modelId)
      await onRefresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '切换模型失败')
    }
  }

  return (
    <div className="control-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">CONTROL CENTER</div>
          <h1>总控</h1>
          <p className="subtle">总控已合并原 AI 会话：执行模式生成数据与草稿，计划模式先拆解步骤与确认点，问答模式基于当前项目知识库回答并可回源。</p>
        </div>
        <div className="head-actions">
          <span className="tag navy">Phase 2</span>
        </div>
      </div>

      <section className="ctrl-context panel">
        <div className="ctrl-context-item ctrl-context-select">
          <span>项目</span>
          <DropdownSelect
            value={contextProjectId}
            options={contextProjectOptions}
            onChange={(nextProjectId) => void switchContextProject(nextProjectId)}
            ariaLabel="切换总控项目"
            disabled={sending || contextSwitching}
            title="默认选中当前项目"
          />
        </div>
        <div className="ctrl-context-item ctrl-context-select">
          <span>业务单元 - 版本</span>
          <DropdownSelect
            value={effectiveContextVersionId}
            options={contextVersionOptions}
            onChange={handleContextVersion}
            ariaLabel="选择业务单元与版本"
            disabled={sending}
            title="每个选项为「业务单元 - 版本号」；默认当前版本，也可切到项目范围"
            wide
          />
        </div>
        <div className="ctrl-context-item ctrl-context-select ctrl-context-requirement">
          <span>当前需求</span>
          <DropdownSelect
            value={contextRequirementId}
            options={contextRequirementOptions}
            onChange={handleContextRequirement}
            ariaLabel="选择当前需求"
            disabled={sending}
            title="不指定时使用当前业务单元版本范围；选择后以需求为主"
            wide
          />
        </div>
        <div className="ctrl-context-spacer">
          <span className="tag orange">当前阶段 需求原型</span>
          <span className="tag gray">{sandboxItems.filter((item) => item.status === 'pending').length} 个 P0 待确认</span>
        </div>
      </section>

      <div className="control-layout">
        <aside className="session-panel panel">
          <div className="session-panel-head">
            <div>
              <div className="eyebrow">SESSION LIST</div>
              <h2>会话列表</h2>
            </div>
            <button className="btn primary small" type="button" onClick={() => void handleNewSession()} disabled={sending}>
              <Plus size={14} /> 新会话
            </button>
          </div>
          <div className="session-project">当前项目 · {project.short}</div>
          <div className="session-list">
            {sessions.map((session) => (
              <button
                key={session.id}
                type="button"
                className={`session-item ${session.id === selectedSessionId ? 'active' : ''}`}
                onClick={() => { setSelectedSessionId(session.id); setError('') }}
              >
                <span className="session-item-top">
                  <strong>{session.title}</strong>
                  <span className={`session-mode mode-${session.mode}`}>{MODE_META[session.mode].label}</span>
                </span>
                <span className="session-preview">{plainTextPreview(session.preview || '') || '暂无消息'}</span>
                <small>{session.messageCount} 条消息</small>
              </button>
            ))}
          </div>
          <div className="session-foot">
            会话按项目隔离；执行 / 计划 / 问答模式各自保留上下文。
          </div>
        </aside>

        <section className="chat-panel panel">
          <div className="chat-head">
            <div>
              <div className="eyebrow">AI WORKSPACE</div>
              <h2>会话</h2>
              <p>{selectedSession?.title || '新会话'} · {meta.description}</p>
            </div>
            <div className="chat-head-tools">
              <span className="tag gray">用量 {formatTokenCount(totalTokens)} tok</span>
              <span className="tag gray">{modelConfig.provider === 'demo' ? '演示模式' : modelConfig.model}</span>
              <div className="mode-switch" role="tablist" aria-label="切换会话模式">
                {(Object.keys(MODE_META) as AgentMode[]).map((item) => (
                  <button
                    key={item}
                    type="button"
                    role="tab"
                    aria-selected={mode === item}
                    className={mode === item ? 'active' : ''}
                    onClick={() => void handleModeChange(item)}
                  >
                    {MODE_META[item].label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="messages" ref={messagesRef}>
            {showGate ? (
              <div className="config-gate">
                <div className="config-gate-icon"><CircleAlert size={18} /></div>
                <div>
                  <strong>尚未配置模型 SK</strong>
                  <p>默认演示模式不消耗真实模型。使用真实 AI 前，请先配置 DeepSeek 或 Ollama。</p>
                </div>
                <button className="btn primary small" type="button" onClick={onOpenSettings}>去配置</button>
              </div>
            ) : null}

            {messages.map((message) => (
              <div className={`message ${message.role === 'user' ? 'user' : 'assistant'}`} key={message.id}>
                <div className="message-avatar">{message.role === 'user' ? '你' : '控'}</div>
                <div className="message-body">
                  {message.role === 'user'
                    ? <div className="message-bubble">{message.text}</div>
                    : <div className="message-bubble markdown-bubble"><MarkdownContent content={message.text} /></div>}
                  <div className="message-meta">
                    <span>{MODE_META[message.mode].label}模式</span>
                    {message.citations.length ? <span>来源：{message.citations.join(' / ')}</span> : null}
                  </div>
                </div>
              </div>
            ))}
            {sending ? (
              <div className="message assistant">
                <div className="message-avatar">控</div>
                <div className="message-body">
                  {streamText ? (
                    <div className="message-bubble markdown-bubble"><MarkdownContent content={streamText} /></div>
                  ) : (
                    <div className="message-bubble typing">正在思考与准备工具<span className="typing-dots"><i /><i /><i /></span></div>
                  )}
                  {streamStatus ? <div className="message-meta"><span>{streamStatus}</span></div> : null}
                </div>
              </div>
            ) : null}
            {!messages.length && !sending ? (
              <div className="chat-empty">
                <MessageSquare size={26} />
                <strong>开始一个新会话</strong>
                <span>选择模式，输入你的问题或操作。</span>
              </div>
            ) : null}
          </div>

          {error ? <div className="chat-error">{error}</div> : null}

          <form className="composer" onSubmit={(event) => { event.preventDefault(); void sendText() }}>
            <div className="quick-row">
              {meta.chips.map((chip) => (
                <button key={chip} type="button" className="quick-chip" onClick={() => setInput(chip)}>{chip}</button>
              ))}
            </div>
            <div className="composer-main">
              <input
                ref={inputRef}
                aria-label="会话输入"
                placeholder={meta.placeholder}
                value={input}
                onChange={(event) => setInput(event.target.value)}
                disabled={sending}
              />
              {sending ? (
                <button className="btn" type="button" onClick={() => void cancelGeneration()}>
                  <Square size={13} />
                  停止
                </button>
              ) : (
                <button className="btn primary" type="submit" disabled={!input.trim()}>
                  <Send size={15} />
                  发送
                </button>
              )}
            </div>
            <div className="composer-meta">
              <label className="composer-model-select" title={`模型提供商：${modelConfig.provider}`}>
                <Sparkles size={12} />
                <select value={activeModelId} onChange={(event) => { void switchModel(event.target.value) }} disabled={sending}>
                  {modelChoices.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}{item.label !== item.model ? ` · ${item.model}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <span>{mode === 'plan' ? '只输出计划，不生成数据' : mode === 'qa' ? '回答基于项目知识库，可回源' : '常规写入直接执行；仅 P0 操作进入沙箱'}</span>
              {lastUsage ? <span>{lastUsage}</span> : null}
            </div>
            <div className="composer-stats">
              <span className="composer-stat" title="本会话的提问轮次与模型/工具步骤">
                <Activity size={11} />
                {turnCount} 轮 {stepCount} 步 · {tokensPerSecond > 0 ? Math.round(tokensPerSecond) : '--'} tok/s
              </span>
              <span className="composer-stat" title={hasCacheReport ? `累计 token 使用与缓存命中率（${cacheHitRate.toFixed(1)}%，来自 ${sessionStats?.cacheReportedRequests || 0} 条上报记录）` : '累计 token 使用；当前服务商未上报缓存用量'}>
                <Database size={11} />
                用量 {formatTokenCount(totalTokens)} tok · 缓存命中 {hasCacheReport ? `${cacheHitRate.toFixed(1)}%` : '--'}
              </span>
              <span className="composer-stat" title={`上次请求 ${sessionStats?.contextTokens?.toLocaleString() || 0} / ${contextWindow.toLocaleString()} tokens`}>
                <Gauge size={11} />
                上下文 {contextPercent}%
              </span>
            </div>
            <details className="request-log-details">
              <summary>请求级缓存日志（最近 {requestLogs.length} 次模型调用）</summary>
              {requestLogs.length === 0 ? (
                <div className="request-log-empty">发起对话后，这里会按每次模型调用显示缓存命中、未缓存输入、模式与压缩情况。</div>
              ) : (
                <div className="request-log-list">
                  {requestLogs.map((log, index) => {
                    const older = requestLogs[index + 1]
                    const modeChanged = Boolean(log.mode && older?.mode && log.mode !== older.mode)
                    const cachePercent = log.cacheReported && log.promptTokens > 0
                      ? Math.min(100, (log.cachedPromptTokens / log.promptTokens) * 100)
                      : null
                    const missTokens = Math.max(0, log.promptTokens - log.cachedPromptTokens - log.cacheWriteTokens)
                    return (
                      <div className="request-log-row" key={log.id}>
                        <span className="request-log-time">{new Date(log.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                        <span className={`tag ${log.kind === 'compaction' ? 'orange' : 'gray'}`}>{log.kind === 'compaction' ? '摘要压缩' : `第 ${log.stepIndex} 步`}</span>
                        {log.mode ? <span className="tag navy">{{ execute: '执行', plan: '计划', qa: '问答' }[log.mode]}</span> : null}
                        {modeChanged ? <span className="tag purple">模式切换</span> : null}
                        {log.kind === 'conversation' && log.compacted ? <span className="tag orange">压缩后</span> : null}
                        <span className="request-log-numbers">
                          输入 {log.promptTokens.toLocaleString()}
                          {' · '}命中 {log.cacheReported ? `${log.cachedPromptTokens.toLocaleString()}${cachePercent === null ? '' : ` (${cachePercent.toFixed(1)}%)`}` : '未上报'}
                          {' · '}未缓存 {log.cacheReported ? missTokens.toLocaleString() : '—'}
                          {log.cacheWriteTokens > 0 ? ` · 缓存写入 ${log.cacheWriteTokens.toLocaleString()}` : ''}
                          {' · '}输出 {log.completionTokens.toLocaleString()}
                          {' · '}¥{log.estimatedCost.toFixed(4)}
                          {' · '}{(log.durationMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </details>
          </form>
        </section>

        <aside className="output-panel panel">
          <div className="output-head">
            <div>
              <div className="eyebrow">OUTPUT</div>
              <h2>产出</h2>
              <p>当前阶段产出物、沙箱与流程路径。</p>
            </div>
            <span className="tag gray">{project.short}</span>
          </div>
          <div className="output-tabs">
            <button type="button" className={outputTab === 'overview' ? 'active' : ''} onClick={() => setOutputTab('overview')}>概要</button>
            <button type="button" className={outputTab === 'sandbox' ? 'active' : ''} onClick={() => setOutputTab('sandbox')}>
              沙箱 <span>{sandboxItems.filter((item) => item.status === 'pending').length}</span>
            </button>
          </div>
          <div className="output-body">
            {outputTab === 'overview' ? (
              <>
                <div className="output-section">
                  <div className="output-section-head"><h3>项目概要</h3><span className="tag gray">{versionLabel}</span></div>
                  <div className="summary-card">
                    <div className="summary-card-top"><strong>{project.name}</strong><span className="tag orange">{project.stage}</span></div>
                    <p>{project.summary}</p>
                    <div className="summary-tags"><span className="tag navy">{versionLabel}</span><span className="tag gray">{requirements.length} 条需求</span><span className="tag gray">进度 {project.progress}%</span></div>
                  </div>
                </div>
                <div className="output-section">
                  <div className="output-section-head"><h3>当前需求</h3><span className="tag gray">{currentRequirement?.requirementNo || currentRequirement?.id.toUpperCase() || '暂无'}</span></div>
                  {currentRequirement ? (
                    <div className="summary-card">
                      <div className="summary-card-top"><strong>{currentRequirement.requirementNo || currentRequirement.id.toUpperCase()} · {currentRequirement.title}</strong><span className="tag green">{currentRequirement.deliveryStatus}</span></div>
                      <p>{currentRequirement.summary}</p>
                      <div className="summary-tags"><span className="tag gray">{currentRequirement.versionLabel}</span><span className="tag gray">{currentRequirement.priority}</span><span className="tag green">{currentRequirement.refineStatus}</span></div>
                    </div>
                  ) : <div className="empty-state">未指定需求，当前使用项目 / 版本范围。</div>}
                </div>
                <div className="output-section">
                  <div className="output-section-head"><h3>FlowRAG 路径</h3><span className="tag purple">最小检索</span></div>
                  {flow ? (
                    <div className="summary-card">
                      <div className="summary-card-top"><strong>{flow.title}</strong><span className="tag purple">{flow.steps.length} 步</span></div>
                      <p>{flow.summary}</p>
                      <div className="flow-line">{flow.steps.map((step) => step.label).join(' → ')}</div>
                    </div>
                  ) : <div className="empty-state">暂无流程卡片</div>}
                </div>
              </>
            ) : (
              <div className="sandbox-list">
                {sandboxItems.length === 0 ? (
                  <div className="empty-state">还没有 P0 待确认操作。常规创建、更新和生成会直接写入项目数据。</div>
                ) : sandboxItems.map((item) => (
                  <div className={`sandbox-card ${item.status}`} key={item.id}>
                    <div className="sandbox-card-top">
                      <span className="tag navy">{item.type === 'tool-action' ? 'P0 操作' : '执行草稿'}</span>
                      <span className={`tag ${sandboxStatusTone(item.status)}`}>
                        {sandboxStatusLabel(item.status)}
                      </span>
                    </div>
                    <strong>{item.title}</strong>
                    <p>{item.description}</p>
                    {item.status === 'pending' ? (
                      <div className="sandbox-actions">
                        <button className="btn primary tiny" type="button" onClick={() => void confirmSandbox(item.id)}>
                          <Check size={13} /> {item.type === 'tool-action' ? '确认并执行' : '确认归档'}
                        </button>
                        <button className="btn tiny" type="button" onClick={() => void setSandboxStatus(item.id, 'discarded')}>
                          <Trash2 size={13} /> 舍弃
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
