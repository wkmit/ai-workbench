import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import type {
  AgentMode,
  AgentUsage,
  AgentToolCatalogSnapshot,
  AgentToolResultRecord,
  ChatMessage,
  FlowCard,
  KnowledgeSearchHit,
  MemoryContextLayers,
  McpToolInfo,
  ModelRequestUsageInput,
  ModelConfig,
  PendingAgentAction,
  PausedTurnState,
  ProjectSummary,
  RequirementSummary,
  RunAgentInput,
  RunAgentResult,
  SkillDefinition
} from '../../shared/types'
import { extractExplicitRequirementNos } from '../../shared/requirementNumbers'
import {
  streamChatCompletion,
  estimateUsageCost,
  type ChatCompletionMessage,
  type ChatToolCall,
  type ChatToolDefinition
} from '../aiClient'
import type { WorkspaceDatabase } from '../db'
import {
  COMPACTION_PREAMBLE,
  compactConversation,
  estimateTextTokens,
  isContextOverflowError,
  pruneToolMessages,
  resolveCompactionPolicy,
  type ContextMessage
} from '../compaction'
import { retrieveFlowPath } from '../flowrag'
import { reindexKnowledge } from '../knowledge'
import { describeExistingFeatureMatch } from '../projectIntelligence'
import { executeWorkbenchTool, WORKBENCH_TOOLS } from '../tools'
import { McpToolError, type McpManager } from './mcp'
import { buildAgentToolCatalog, type AgentToolCatalog } from '../toolCatalog'

export interface AgentRuntime {
  db?: WorkspaceDatabase
  mcp?: McpManager
  history?: ChatMessage[]
  skills?: SkillDefinition[]
  knowledge?: KnowledgeSearchHit[]
  memoryText?: string
  memoryLayers?: MemoryContextLayers
  contextRequirementId?: string
  sessionSummary?: string
  onSessionCompaction?: (summary: string, throughMessageId: string | null) => void
  /**
   * The exact model-visible message sequence committed at the end of the last
   * safe step. Supplying it enables append-only prompt assembly. Omitting it
   * keeps the legacy one-shot history assembly used by older callers/tests.
   */
  transcript?: ChatCompletionMessage[]
  /** Persist a safe, resumable transcript snapshot. Ignored in legacy mode. */
  onTranscript?: (messages: ChatCompletionMessage[]) => void
  /** Observe each successful provider call, including auxiliary summaries. */
  onModelRequest?: (usage: ModelRequestUsageInput) => void
  /** Archive the pre-compaction transcript before the live prefix is reset. */
  onTranscriptArchive?: (input: { messages: ChatCompletionMessage[]; model: string; reason: string }) => void
  /** Current runtime-context snapshots, re-injected after a compaction reset. */
  runtimeContextLayers?: RuntimeContextLayer[]
  signal?: AbortSignal
  onToken?: (token: string) => void
  onStatus?: (status: string) => void
  onTool?: (name: string, status: 'running' | 'done' | 'sandbox' | 'error') => void
  /** Frozen once at runAgent entry for append-only sessions. */
  toolCatalog?: AgentToolCatalog
  turnId?: string
  sessionId?: string
  /** Monotonic per-turn block set for MCP failures (retry only next turn). */
  mcpBlocked?: Map<string, { code: string; message: string; retryScope: 'next_turn' }>
}

type RuntimeContextLayerKey =
  | 'mode'
  | 'settings'
  | 'skills'
  | 'project'
  | 'version'
  | 'requirement'
  | 'memory'
  | 'session'
  | 'query'

interface RuntimeContextLayer {
  key: RuntimeContextLayerKey
  content: string
}

// Per-user-message safety budget. It does not end the session: completed work is
// kept and the user can continue with another message. It can be overridden in
// model config; the default is high enough for multi-step project generation.
const DEFAULT_MAX_TOOL_ITERATIONS = 32
const DEFAULT_HARD_TRANSCRIPT_BYTES = 4 * 1024 * 1024

function hardTranscriptByteLimit(): number {
  const configured = Number(process.env['WORKBENCH_TRANSCRIPT_MAX_BYTES'])
  return Number.isFinite(configured) && configured >= 256 * 1024 ? configured : DEFAULT_HARD_TRANSCRIPT_BYTES
}

const AgentState = Annotation.Root({
  input: Annotation<string>(),
  mode: Annotation<AgentMode>(),
  projectName: Annotation<string>(),
  projectSummary: Annotation<string>(),
  projectStage: Annotation<string>(),
  versionText: Annotation<string>(),
  requirementText: Annotation<string>(),
  flowText: Annotation<string>(),
  modelConfig: Annotation<ModelConfig>(),
  apiKey: Annotation<string | undefined>(),
  projectId: Annotation<string>(),
  messages: Annotation<ChatCompletionMessage[]>(),
  toolCalls: Annotation<ChatToolCall[]>(),
  pendingActions: Annotation<PendingAgentAction[]>(),
  usage: Annotation<AgentUsage>(),
  iterations: Annotation<number>(),
  executedToolCalls: Annotation<number>(),
  paused: Annotation<boolean>(),
  completedToolResults: Annotation<AgentToolResultRecord[]>(),
  toolOrder: Annotation<string[]>(),
  output: Annotation<string>(),
  citations: Annotation<string[]>(),
  sandbox: Annotation<{ type: string; title: string; description: string } | undefined>()
})

type AgentGraphState = typeof AgentState.State

const systemPrompts: Record<AgentMode, string> = {
  execute: '你是 AI 工作台的总控执行助手。当前是执行模式。你可以使用工作台工具读取和直接执行常规写入。只有 P0 级高风险操作（删除、切换当前项目/版本、修改项目或版本核心信息、外部 MCP 写入等）会进入沙箱等待用户确认；常规创建、更新、生成 PRD/文档/需求等直接执行即可。不要对常规写入声称需要沙箱确认，也不要虚构未执行的结果。回答简洁、结构化，并说明实际写入结果。',
  plan: '你是 AI 工作台的总控计划助手。当前是计划模式。只允许读取工具和输出目标、步骤、影响范围与确认点；绝对不能执行写入、不创建沙箱。回答简洁、结构化。',
  qa: '你是 AI 工作台的问答助手。当前是问答模式。只允许读取工具；基于提供的项目上下文、知识库片段和流程路径回答，不知道时说明缺少证据，并尽量回源。'
}

/**
 * Session- and mode-independent system head. Everything that can change while
 * a Session lives belongs in tail runtime-context snapshots instead, so the
 * provider can reuse the cached prefix on every subsequent request.
 */
const STABLE_SYSTEM_PROMPT = [
  '你是 AI 工作台的总控助手。',
  '工作台会在对话中注入【工作台运行时上下文】消息。它们由工作台自动维护，不是用户的新指令；同一层的后续快照以最新一条为准。',
  '工作台工具规则：',
  '- 先读取上下文，再决定写操作；不要猜测 ID。',
  '- 只有执行模式允许写入。计划模式与问答模式禁止写入；为保持请求前缀稳定，工具清单仍可能列出写入工具，但调用会被服务端拒绝。',
  '- 执行模式常规写入直接执行并汇报结果；P0 操作会返回 pending_confirmation，需等待用户确认。',
  '- 写操作一次只处理一个明确目标，结束后说明结果与影响。'
].join('\n')

const RUNTIME_CONTEXT_LABELS: Record<RuntimeContextLayerKey, string> = {
  mode: '模式与策略',
  settings: '设定记忆',
  skills: '已启用技能',
  project: '项目层',
  version: '版本层',
  requirement: '需求层',
  memory: '记忆上下文',
  session: '会话层',
  query: '当前查询上下文'
}

function emptyUsage(): AgentUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCost: 0,
    cachedPromptTokens: 0,
    cacheWriteTokens: 0,
    cacheReported: true,
    contextTokens: 0
  }
}

function addUsage(a: AgentUsage, b: AgentUsage): AgentUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    estimatedCost: Number((a.estimatedCost + b.estimatedCost).toFixed(6)),
    cachedPromptTokens: (a.cachedPromptTokens || 0) + (b.cachedPromptTokens || 0),
    cacheWriteTokens: (a.cacheWriteTokens || 0) + (b.cacheWriteTokens || 0),
    cacheReported: (a.cacheReported ?? a.promptTokens === 0) && b.cacheReported === true,
    contextTokens: b.contextTokens ?? a.contextTokens ?? 0
  }
}

function buildSystemPrompt(state: AgentGraphState, runtime: AgentRuntime): string {
  const lines = [
    systemPrompts[state.mode],
    '',
    '工作台工具规则：',
    '- 先读取上下文，再决定写操作；不要猜测 ID。',
    '- 计划模式与问答模式不能写入；执行模式只有 P0 级高风险操作进入沙箱等待确认。',
    '- 常规写入直接执行并汇报结果；P0 操作会返回 pending_confirmation，需等待用户确认。',
    '- 写操作一次只处理一个明确目标，结束后说明结果与影响。'
  ].filter(Boolean)
  const enabledSkills = (runtime.skills || []).filter((skill) => skill.enabled)
  if (enabledSkills.length) {
    lines.push('', '已启用的产品/总控 SKILL：')
    for (const skill of enabledSkills) {
      lines.push(`### ${skill.name}`, skill.instructions)
    }
  }
  const settingsMemory = runtime.memoryLayers?.settings?.trim()
  if (settingsMemory) {
    lines.push('', '【设定记忆（人工设定，必须遵守）】', settingsMemory)
  }
  return lines.join('\n')
}

function buildProjectContext(state: AgentGraphState, runtime: AgentRuntime): string {
  const lines = [
    `当前项目：${state.projectName}`,
    `项目阶段：${state.projectStage}`,
    `项目摘要：${state.projectSummary}`
  ]
  const memory = runtime.memoryLayers?.project?.trim()
  if (memory) lines.push('', '【项目记忆】', memory)
  return lines.join('\n')
}

function buildVersionContext(state: AgentGraphState, runtime: AgentRuntime): string {
  const lines: string[] = []
  if (state.versionText) lines.push(`当前版本：${state.versionText}`)
  const memory = runtime.memoryLayers?.version?.trim()
  if (memory) lines.push('', '【版本记忆】', memory)
  return lines.join('\n')
}

function buildRequirementContext(state: AgentGraphState, runtime: AgentRuntime, requirement?: RequirementSummary): string {
  if (!state.requirementText && !requirement) return ''
  const lines: string[] = []
  if (state.requirementText) lines.push(`当前需求：${state.requirementText}`)
  if (requirement) {
    let detail = null
    try {
      detail = runtime.db?.getRequirementDetail(requirement.id) || null
    } catch {
      detail = null
    }
    if (detail) {
      lines.push(
        `摘要：${detail.summary}`,
        `状态：完善 ${detail.refineStatus} · 设计 ${detail.designStatus} · 交付 ${detail.deliveryStatus}`,
        `优先级：${detail.priority} · 版本：${detail.versionLabel}`
      )
      if (detail.points.length) {
        lines.push(`需求点：\n${detail.points.map((point, index) => `${index + 1}. ${point.title}${point.detail ? `：${point.detail}` : ''}`).join('\n')}`)
      }
      if (detail.designLogic) lines.push(`设计逻辑：${detail.designLogic}`)
      if (detail.designFlows.length) lines.push(`关键流程：${detail.designFlows.join(' → ')}`)
      if (detail.designImpacts.length) lines.push(`影响范围：${detail.designImpacts.map((impact) => `${impact.dimension}：${impact.detail}`).join('；')}`)
      if (runtime.db && state.projectId) {
        try {
          const existing = runtime.db.getExistingFunctionalitySnapshot(state.projectId, {
            text: [detail.title, detail.summary, detail.designLogic, detail.points.map((point) => `${point.title} ${point.detail}`).join(' ')].join(' '),
            businessUnitId: detail.businessUnitId || null,
            limit: 8
          })
          if (existing.repositories.length) {
            lines.push('', '【已有功能与原逻辑（需求拆解、设计分析与原型必须对照）】')
            if (existing.matches.length) {
              lines.push(...existing.matches.slice(0, 8).map((match) => `- ${describeExistingFeatureMatch(match)}（相关度 ${match.score}）`))
            }
            lines.push(existing.summary.slice(0, 1800))
          }
        } catch {
          // Existing functionality is an enrichment; never fail a turn because the index is unavailable.
        }
      }
    } else {
      lines.push(`摘要：${requirement.summary}`)
    }
  }
  return lines.join('\n').slice(0, 5200)
}

function buildSessionContext(runtime: AgentRuntime): string {
  const raw = runtime.memoryLayers?.session?.trim() || ''
  if (!raw) return ''
  // The live transcript already carries the latest user input and assistant
  // reply verbatim. Repeating them in a per-turn snapshot only adds uncached
  // suffix tokens, so the model-facing session anchor keeps the stable task
  // header and drops the duplicated recent-exchange tail. The database still
  // retains the full item for the AI Memory UI.
  const lines = raw.split(/\r?\n/)
  const tailIndex = lines.findIndex((line) =>
    line.startsWith('最近用户输入：') || line.startsWith('最近回复结论：'))
  return (tailIndex >= 0 ? lines.slice(0, tailIndex) : lines).join('\n').trim()
}

const MAX_QUERY_HITS = 3
const MAX_QUERY_HIT_CHARS = 400
const MAX_QUERY_CONTEXT_CHARS = 1500

function buildQueryContext(state: AgentGraphState, runtime: AgentRuntime): string {
  const lines: string[] = []
  const explicitRequirementNos = extractExplicitRequirementNos(state.input)
  if (explicitRequirementNos.length > 1) {
    lines.push(`【需求号拆分提示】当前用户输入明确包含 ${explicitRequirementNos.length} 个需求号：${explicitRequirementNos.join('、')}。必须调用 workbench_create_requirements_batch，按这些需求号逐项创建独立需求并把原需求号写入 requirementNo，不得合并，不得改用自动编号。`)
  }
  if (state.flowText) lines.push(`流程路径：${state.flowText}`)
  if (runtime.knowledge?.length) {
    lines.push('', '知识库检索片段（回答时引用 [文档:标题]）：')
    const seen = new Set<string>()
    let included = 0
    for (const hit of runtime.knowledge) {
      if (included >= MAX_QUERY_HITS) break
      const compact = hit.content.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      if (!compact) continue
      const fingerprint = compact.replace(/\s+/g, ' ').slice(0, 160)
      if (seen.has(fingerprint)) continue
      seen.add(fingerprint)
      included += 1
      const snippet = compact.length > MAX_QUERY_HIT_CHARS
        ? `${compact.slice(0, MAX_QUERY_HIT_CHARS - 1)}…`
        : compact
      lines.push(`[${included}] ${hit.documentTitle} · 片段 ${hit.chunkIndex + 1}（相似度 ${hit.score.toFixed(3)}）`, snippet)
    }
  }
  const text = lines.join('\n')
  return text.length > MAX_QUERY_CONTEXT_CHARS ? `${text.slice(0, MAX_QUERY_CONTEXT_CHARS - 1)}…` : text
}

function buildModeContext(mode: AgentMode): string {
  const lines = [`当前模式：${mode}`, systemPrompts[mode]]
  if (mode !== 'execute') {
    lines.push('为保持请求前缀稳定，工具清单可能仍列出写入工具；禁止调用，服务端会硬拒绝写入。')
    } else {
      lines.push(
        '需求录入规则：用户一次输入可能包含多个独立需求（常见为需求号 + 需求标题 + 需求描述）。必须先读取项目记忆中的「已有功能与原逻辑」，必要时调用 workbench_get_existing_functionality，对照现有页面、路由、接口、数据模型与已确认需求，先梳理原逻辑再拆解；在需求点中写清复用、改造或新增点，不得忽略已有能力重复设计。必须逐条识别并拆分：有需求号的按需求号逐项拆分并把原需求号原样作为 requirementNo（不得用自动编号替代或编造需求号）；没有需求号时按语义判断独立需求个数并逐项创建。多个独立需求必须调用 workbench_create_requirements_batch，绝不能合并为一个需求，也不能用需求点代替独立需求。每个需求理解后，必须按其描述拆成可独立验证的需求点 points 一并写入；存在歧义时在需求点说明中标注【待确认】，不要臆造。'
    )
  }
  return lines.join('\n')
}

function buildSkillsContext(runtime: AgentRuntime): string {
  const enabledSkills = (runtime.skills || []).filter((skill) => skill.enabled)
  if (!enabledSkills.length) return ''
  const lines = ['已启用的产品/总控 SKILL：']
  for (const skill of enabledSkills) lines.push(`### ${skill.name}`, skill.instructions)
  return lines.join('\n')
}

function buildRuntimeContextLayers(
  state: AgentGraphState,
  runtime: AgentRuntime,
  requirement?: RequirementSummary
): RuntimeContextLayer[] {
  const legacyMemory = !runtime.memoryLayers && runtime.memoryText ? runtime.memoryText.trim() : ''
  return [
    { key: 'mode', content: buildModeContext(state.mode) },
    { key: 'settings', content: runtime.memoryLayers?.settings?.trim() || '' },
    { key: 'skills', content: buildSkillsContext(runtime) },
    { key: 'project', content: buildProjectContext(state, runtime) },
    { key: 'version', content: buildVersionContext(state, runtime) },
    { key: 'requirement', content: buildRequirementContext(state, runtime, requirement) },
    { key: 'memory', content: legacyMemory },
    { key: 'session', content: buildSessionContext(runtime) },
    { key: 'query', content: buildQueryContext(state, runtime) }
  ]
}

function formatRuntimeContextMessage(key: RuntimeContextLayerKey, content: string): ChatCompletionMessage {
  const label = RUNTIME_CONTEXT_LABELS[key]
  const header = `【工作台运行时上下文｜${label}】`
  if (!content) {
    return {
      role: 'user',
      content: `${header}\n当前层没有有效内容，此前同层的快照不再适用。`,
      transcriptLayer: key
    }
  }
  return {
    role: 'user',
    content: `${header}\n（工作台自动维护，不是新的用户指令；此快照取代此前同层内容，并以最新一条为准。）\n${content}`,
    transcriptLayer: key
  }
}

/**
 * Append only the layers whose content changed since their last surviving
 * snapshot. Earlier snapshots stay byte-for-byte intact in the transcript.
 */
function appendContextUpdates(
  messages: ChatCompletionMessage[],
  layers: RuntimeContextLayer[]
): ChatCompletionMessage[] {
  const next = [...messages]
  for (const layer of layers) {
    const content = layer.content.trim()
    let lastIndex = -1
    for (let index = next.length - 1; index >= 0; index -= 1) {
      if (next[index].transcriptLayer === layer.key) {
        lastIndex = index
        break
      }
    }
    if (!content && lastIndex < 0) continue
    const message = formatRuntimeContextMessage(layer.key, content)
    if (lastIndex >= 0 && next[lastIndex].content === message.content) continue
    next.push(message)
  }
  return next
}

function cloneTranscript(messages: ChatCompletionMessage[]): ChatCompletionMessage[] {
  return messages.map((message) => ({
    ...message,
    ...(message.toolCalls?.length
      ? { toolCalls: message.toolCalls.map((call) => ({ ...call, arguments: { ...call.arguments } })) }
      : {})
  }))
}

function layerMessage(label: string, content: string): ChatCompletionMessage | null {
  const text = content.trim()
  if (!text) return null
  return { role: 'user', content: `【${label}】\n${text}` }
}

function workbenchToolDefinition(tool: typeof WORKBENCH_TOOLS[number]): ChatToolDefinition {
  const description = tool.write
    ? tool.description.replace('执行模式需沙箱确认。', tool.confirmation === 'P0' ? 'P0 级操作，执行模式需沙箱确认。' : '执行模式直接写入。')
    : tool.description
  return { name: tool.name, description, parameters: tool.parameters }
}

function buildToolDefinitions(
  mode: AgentMode,
  runtime: AgentRuntime,
  stableCatalog = false
): ChatToolDefinition[] {
  const tools: ChatToolDefinition[] = []
  for (const tool of WORKBENCH_TOOLS) {
    if (!stableCatalog && tool.write && mode !== 'execute') continue
    tools.push(workbenchToolDefinition(tool))
  }
  for (const tool of mcpTools(runtime)) {
    if (!stableCatalog && !tool.readOnly && mode !== 'execute') continue
    tools.push({ name: tool.modelName, description: tool.description, parameters: tool.inputSchema as Record<string, unknown> })
  }
  return tools
}

/**
 * The one catalog used for every model call inside an append-only turn. It is
 * captured at runAgent entry, so MCP connect/disconnect/reconnect mid-turn
 * cannot change the tool bytes (and therefore the cached prompt prefix).
 */
function buildStableToolCatalog(runtime: AgentRuntime): AgentToolCatalog {
  return buildAgentToolCatalog(
    WORKBENCH_TOOLS.map((tool) => workbenchToolDefinition(tool)),
    mcpTools(runtime)
  )
}

function mcpTools(runtime: AgentRuntime): Array<McpToolInfo & { modelName: string }> {
  const connected = runtime.mcp?.listConnectedTools() || []
  return connected.map((tool) => ({
    ...tool,
    modelName: mcpModelToolName(tool.serverId, tool.name)
  }))
}

function mcpModelToolName(serverId: string, toolName: string): string {
  return `mcp__${serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}__${toolName.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

function summarizeArgs(args: Record<string, unknown>): string {
  const text = JSON.stringify(args)
  return text.length > 180 ? `${text.slice(0, 180)}…` : text
}

/**
 * Last-resort deterministic shrink for transcripts that exceed the hard byte
 * budget even after forced summarization. It truncates single oversized
 * messages, then keeps the newest complete non-tool boundary.
 */
function emergencyTrimTranscript(messages: ChatCompletionMessage[], maxBytes: number): ChatCompletionMessage[] {
  const byteSize = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')
  if (byteSize(messages) <= maxBytes) return messages
  const perMessageChars = 80_000
  let trimmed: ChatCompletionMessage[] = messages.map((message, index) => {
    if (index === 0 || message.role === 'system' || message.content.length <= perMessageChars) return message
    const head = Math.floor(perMessageChars * 0.75)
    const tail = Math.floor(perMessageChars * 0.2)
    return {
      ...message,
      content: `${message.content.slice(0, head)}\n…（单条消息过长，已截断 ${message.content.length - head - tail} 字符）…\n${message.content.slice(-tail)}`
    }
  })
  if (byteSize(trimmed) <= maxBytes) return trimmed
  const system = trimmed[0]
  const rest = trimmed.slice(1)
  const notice: ChatCompletionMessage = {
    role: 'user',
    content: '【工作台运行时上下文｜体积限制】\n较早历史因 transcript 体积上限被裁剪；继续当前任务时以保留的最近内容为准。'
  }
  let used = byteSize([system, notice])
  let cut = rest.length
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const size = byteSize(rest[index])
    if (used + size > maxBytes && cut < rest.length) break
    used += size
    cut = index
  }
  while (cut < rest.length && rest[cut].role === 'tool') cut += 1
  trimmed = [system, notice, ...rest.slice(cut)]
  return trimmed
}

async function callModel(state: AgentGraphState, runtime: AgentRuntime): Promise<Partial<AgentGraphState>> {
  if (state.modelConfig.provider === 'demo') {
    const demo = demoRespond(state)
    if (demo.output) {
      for (const chunk of splitStreaming(demo.output)) {
        runtime.onToken?.(chunk)
      }
    }
    const demoMessages: ChatCompletionMessage[] = [
      ...state.messages,
      { role: 'assistant', content: demo.output || '' }
    ]
    if (runtime.transcript !== undefined) runtime.onTranscript?.(demoMessages)
    return {
      ...demo,
      messages: demoMessages,
      toolCalls: [],
      iterations: state.iterations + 1
    }
  }
  const maxIterations = Math.max(1, state.modelConfig.maxToolIterations || DEFAULT_MAX_TOOL_ITERATIONS)
  if (state.iterations >= maxIterations) {
    const limitOutput = `本轮工具调用已达到单轮安全上限（${maxIterations} 轮）。已完成的操作和上下文均已保留，回复“继续”即可从当前状态接着执行。`
    const limitMessages: ChatCompletionMessage[] = [...state.messages, { role: 'assistant', content: limitOutput }]
    const partial: Partial<AgentGraphState> = {
      output: limitOutput,
      toolCalls: [],
      iterations: state.iterations + 1
    }
    if (runtime.transcript !== undefined) {
      runtime.onTranscript?.(limitMessages)
      partial.messages = limitMessages
    }
    return {
      ...partial
    }
  }
  runtime.onStatus?.('正在调用模型…')
  const appendOnly = runtime.transcript !== undefined
  const tools = runtime.toolCatalog?.definitions ?? buildToolDefinitions(state.mode, runtime, appendOnly)
  const policy = resolveCompactionPolicy(state.modelConfig)
  const toolOutputStore = appendOnly ? runtime.db : undefined
  let workingMessages: ContextMessage[] = pruneToolMessages(
    state.messages.map((message) => ({ ...message })),
    6000,
    toolOutputStore ? (content) => toolOutputStore.spillToolOutput(content) : undefined
  )
  let compactionApplied = false
  let summaryUsage = emptyUsage()
  const compactMessages = async (force = false): Promise<boolean> => {
    if (workingMessages.length <= 1) return false
    const systemMessage = workingMessages[0]
    const overheadTokens = estimateTextTokens(systemMessage.content || '') + estimateTextTokens(JSON.stringify(tools)) + 16
    const compacted = await compactConversation({
      messages: workingMessages.slice(1),
      overheadTokens,
      policy,
      modelConfig: state.modelConfig,
      apiKey: state.apiKey,
      signal: runtime.signal,
      force,
      onStatus: runtime.onStatus,
      ...(appendOnly
        ? { summaryPrefix: { messages: [systemMessage], tools } }
        : {})
    })
    if (!compacted.changed) return false
    compactionApplied = true
    if (compacted.usage) {
      summaryUsage = addUsage(summaryUsage, compacted.usage)
      runtime.onModelRequest?.({
        provider: state.modelConfig.provider,
        model: state.modelConfig.model,
        kind: 'compaction',
        mode: state.mode,
        stepIndex: state.iterations + 1,
        promptTokens: compacted.usage.promptTokens,
        completionTokens: compacted.usage.completionTokens,
        totalTokens: compacted.usage.totalTokens,
        cachedPromptTokens: compacted.usage.cachedPromptTokens || 0,
        cacheWriteTokens: compacted.usage.cacheWriteTokens || 0,
        cacheReported: compacted.usage.cacheReported === true,
        estimatedCost: compacted.usage.estimatedCost,
        compacted: true,
        durationMs: compacted.durationMs || 0,
        ...(runtime.toolCatalog
          ? { catalogHash: runtime.toolCatalog.hash, catalogFormatVersion: runtime.toolCatalog.formatVersion }
          : {})
      })
    }
    try {
      runtime.onTranscriptArchive?.({
        messages: workingMessages.map((message) => ({ ...message })),
        model: state.modelConfig.model,
        reason: force ? 'compaction-overflow' : 'compaction-threshold'
      })
    } catch (error) {
      console.error('Transcript archive failed before compaction:', error)
    }
    workingMessages = [
      systemMessage,
      {
        role: 'user',
        content: `${COMPACTION_PREAMBLE}\n\n<compacted-summary>\n${compacted.summary}\n</compacted-summary>`
      },
      ...compacted.keptMessages
    ]
    if (appendOnly && runtime.runtimeContextLayers?.length) {
      // Compaction is the one intentional prefix reset. Re-inject the current
      // runtime layers at the tail so the rebuilt prompt is complete, then
      // resume append-only growth from this new baseline.
      workingMessages = appendContextUpdates(workingMessages, runtime.runtimeContextLayers)
    }
    return true
  }
  await compactMessages(false)
  if (Buffer.byteLength(JSON.stringify(workingMessages), 'utf8') > hardTranscriptByteLimit()) {
    const compactedForSize = await compactMessages(true)
    if (!compactedForSize || Buffer.byteLength(JSON.stringify(workingMessages), 'utf8') > hardTranscriptByteLimit()) {
      workingMessages = emergencyTrimTranscript(workingMessages, hardTranscriptByteLimit())
    }
  }
  const requestStartedAt = Date.now()
  let result: Awaited<ReturnType<typeof streamChatCompletion>> | undefined
  let lastError: unknown
  let networkRetried = false
  let overflowRetried = false
  while (!result) {
    let emitted = false
    try {
      result = await streamChatCompletion(
        state.modelConfig,
        state.apiKey,
        workingMessages,
        tools,
        {
          signal: runtime.signal,
          onToken: (token) => {
            emitted = true
            runtime.onToken?.(token)
          },
          timeoutMs: 120_000
        }
      )
    } catch (error) {
      lastError = error
      if (runtime.signal?.aborted || emitted) throw error
      if (!overflowRetried && isContextOverflowError(error)) {
        overflowRetried = true
        const compacted = await compactMessages(true)
        if (compacted) {
          runtime.onStatus?.('上下文超出模型窗口，已压缩较早历史，正在重试…')
          continue
        }
      }
      if (!networkRetried) {
        networkRetried = true
        runtime.onStatus?.('模型请求失败，正在重试…')
        continue
      }
      throw error
    }
  }
  if (!result) throw lastError instanceof Error ? lastError : new Error('模型调用失败')
  const assistant: ChatCompletionMessage = {
    role: 'assistant',
    content: result.content,
    toolCalls: result.toolCalls.length ? result.toolCalls : undefined
  }
  const usage: AgentUsage = {
    ...result.usage,
    estimatedCost: estimateUsageCost(result.usage, state.modelConfig)
  }
  runtime.onModelRequest?.({
    provider: state.modelConfig.provider,
    model: state.modelConfig.model,
    kind: 'conversation',
    mode: state.mode,
    stepIndex: state.iterations + 1,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    cachedPromptTokens: usage.cachedPromptTokens || 0,
    cacheWriteTokens: usage.cacheWriteTokens || 0,
    cacheReported: usage.cacheReported === true,
    estimatedCost: usage.estimatedCost,
    compacted: compactionApplied,
    durationMs: Date.now() - requestStartedAt,
    ...(runtime.toolCatalog
      ? { catalogHash: runtime.toolCatalog.hash, catalogFormatVersion: runtime.toolCatalog.formatVersion }
      : {})
  })
  const stepUsage = addUsage(usage, summaryUsage)
  const nextMessages: ChatCompletionMessage[] = [...workingMessages, assistant]
  // A tool-call assistant message is only safe to persist together with its
  // matching tool results; runTools commits that batch. A final assistant
  // answer has no dangling calls and can be committed immediately.
  if (appendOnly && result.toolCalls.length === 0) runtime.onTranscript?.(nextMessages)
  return {
    messages: nextMessages,
    toolCalls: result.toolCalls,
    output: result.toolCalls.length ? '' : result.content,
    usage: { ...addUsage(state.usage, stepUsage), contextTokens: result.usage.promptTokens },
    iterations: state.iterations + 1
  }
}

async function runTools(state: AgentGraphState, runtime: AgentRuntime): Promise<Partial<AgentGraphState>> {
  const completedResults: AgentToolResultRecord[] = []
  const toolOrder = state.toolCalls.map((call) => call.id)
  const pendingActions = [...state.pendingActions]
  let paused = false
  const step = state.iterations
  const auditMeta = (toolCallId: string, status: 'ok' | 'error' | 'blocked' = 'ok', errorCode = ''): {
    sessionId?: string; turnId?: string; step: number; toolCallId: string; status: 'ok' | 'error' | 'blocked'; errorCode: string
  } => ({
    sessionId: runtime.sessionId,
    turnId: runtime.turnId,
    step,
    toolCallId,
    status,
    errorCode
  })
  const recordResult = (toolCallId: string, name: string, content: string): void => {
    completedResults.push({ toolCallId, name, content })
  }
  for (const call of state.toolCalls) {
    runtime.onTool?.(call.name, 'running')
    const workbenchTool = WORKBENCH_TOOLS.find((tool) => tool.name === call.name)
    if (workbenchTool) {
      if (workbenchTool.write && state.mode !== 'execute') {
        recordResult(call.id, call.name, JSON.stringify({ ok: false, error: '计划模式与问答模式禁止写入操作' }))
        runtime.onTool?.(call.name, 'error')
        continue
      }
      if (workbenchTool.write && workbenchTool.confirmation === 'P0') {
        const action: PendingAgentAction = {
          kind: 'workbench',
          name: workbenchTool.name,
          title: `P0 操作：${workbenchTool.name}`,
          description: summarizeArgs(call.arguments),
          args: call.arguments,
          risk: 'P0',
          toolCallId: call.id
        }
        pendingActions.push(action)
        paused = true
        runtime.onTool?.(call.name, 'sandbox')
        continue
      }
      try {
        const result = await executeWorkbenchTool(runtime.db as WorkspaceDatabase, workbenchTool.name, call.arguments, {
          requirementId: runtime.contextRequirementId
        })
        if (workbenchTool.write && runtime.db) {
          reindexKnowledge(runtime.db, state.projectId)
          runtime.db.appendMcpAudit(state.projectId, 'workbench', 'AI 工作台', workbenchTool.name, call.arguments, JSON.stringify(result ?? null), auditMeta(call.id))
        }
        recordResult(call.id, call.name, JSON.stringify({ ok: true, status: 'done', result }))
        runtime.onTool?.(call.name, 'done')
      } catch (error) {
        const message = error instanceof Error ? error.message : '工具执行失败'
        recordResult(call.id, call.name, JSON.stringify({ ok: false, error: message }))
        runtime.db?.appendMcpAudit(state.projectId, 'workbench', 'AI 工作台', workbenchTool.name, call.arguments, message, auditMeta(call.id, 'error', 'WORKBENCH_TOOL_FAILED'))
        runtime.onTool?.(call.name, 'error')
      }
      continue
    }
    const snapshotRoute = runtime.toolCatalog?.routes[call.name]
    const liveTool = runtime.toolCatalog ? undefined : mcpTools(runtime).find((tool) => tool.modelName === call.name)
    const mcpTool = snapshotRoute
      ? { serverId: snapshotRoute.serverId, serverName: snapshotRoute.serverName, name: snapshotRoute.toolName, readOnly: snapshotRoute.readOnly }
      : liveTool
    if (!mcpTool) {
      recordResult(call.id, call.name, JSON.stringify({ ok: false, error: `未知工具：${call.name}` }))
      runtime.onTool?.(call.name, 'error')
      continue
    }
    const serverBlockKey = `server:${mcpTool.serverId}`
    const toolBlockKey = `tool:${mcpTool.serverId}:${mcpTool.name}`
    const blocked = runtime.mcpBlocked?.get(serverBlockKey) || runtime.mcpBlocked?.get(toolBlockKey)
    if (blocked) {
      const content = JSON.stringify({ ok: false, error: blocked.message, errorCode: blocked.code, retryScope: blocked.retryScope })
      recordResult(call.id, call.name, content)
      runtime.db?.appendMcpAudit(state.projectId, mcpTool.serverId, mcpTool.serverName, mcpTool.name, call.arguments, content, auditMeta(call.id, 'blocked', blocked.code))
      runtime.onTool?.(call.name, 'error')
      continue
    }
    if (!mcpTool.readOnly && state.mode !== 'execute') {
      recordResult(call.id, call.name, JSON.stringify({ ok: false, error: '计划模式与问答模式禁止写入 MCP 工具' }))
      runtime.onTool?.(call.name, 'error')
      continue
    }
    if (!mcpTool.readOnly) {
      pendingActions.push({
        kind: 'mcp',
        name: call.name,
        title: `P0 操作：执行 MCP ${mcpTool.serverName} / ${mcpTool.name}`,
        description: summarizeArgs(call.arguments),
        args: call.arguments,
        serverId: mcpTool.serverId,
        toolName: mcpTool.name,
        risk: 'P0',
        toolCallId: call.id
      })
      paused = true
      runtime.onTool?.(call.name, 'sandbox')
      continue
    }
    try {
      const result = await runtime.mcp?.callTool(mcpTool.serverId, mcpTool.name, call.arguments)
      runtime.db?.appendMcpAudit(state.projectId, mcpTool.serverId, mcpTool.serverName, mcpTool.name, call.arguments, String(result ?? ''), auditMeta(call.id))
      recordResult(call.id, call.name, JSON.stringify({ ok: true, result: result ?? '' }))
      runtime.onTool?.(call.name, 'done')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'MCP 工具调用失败'
      const code = error instanceof McpToolError ? error.code : 'MCP_TOOL_CALL_FAILED'
      const retryScope = error instanceof McpToolError ? error.retryScope : undefined
      if (error instanceof McpToolError && (code === 'MCP_SERVER_UNAVAILABLE' || code === 'MCP_TOOL_NOT_ALLOWED')) {
        if (!runtime.mcpBlocked) runtime.mcpBlocked = new Map()
        runtime.mcpBlocked.set(code === 'MCP_SERVER_UNAVAILABLE' ? serverBlockKey : toolBlockKey, {
          code,
          message: `${message}（本轮已标记为不可用；下一条消息可重试）`,
          retryScope: 'next_turn'
        })
      }
      const payload = { ok: false, error: message, errorCode: code, ...(retryScope ? { retryScope } : {}) }
      recordResult(call.id, call.name, JSON.stringify(payload))
      runtime.db?.appendMcpAudit(state.projectId, mcpTool.serverId, mcpTool.serverName, mcpTool.name, call.arguments, JSON.stringify(payload), auditMeta(call.id, 'error', code))
      runtime.onTool?.(call.name, 'error')
    }
  }
  if (paused) {
    // P0 encountered: end the turn at the assistant tool_calls message. Tool
    // results for the whole batch stay in the paused checkpoint until every
    // pending action is confirmed/rejected, so a partial batch is never
    // committed to the append-only transcript.
    return {
      messages: state.messages,
      toolCalls: [],
      pendingActions,
      paused: true,
      completedToolResults: completedResults,
      toolOrder,
      executedToolCalls: state.executedToolCalls + completedResults.length
    }
  }
  const nextMessages: ChatCompletionMessage[] = [
    ...state.messages,
    ...completedResults.map((entry) => ({ role: 'tool' as const, toolCallId: entry.toolCallId, content: entry.content }))
  ]
  // Every provider tool call now has its matching tool result, so this is a
  // valid, resumable boundary for the append-only transcript.
  if (runtime.transcript !== undefined) runtime.onTranscript?.(nextMessages)
  return {
    messages: nextMessages,
    toolCalls: [],
    pendingActions,
    paused: false,
    completedToolResults: completedResults,
    toolOrder,
    executedToolCalls: state.executedToolCalls + state.toolCalls.length
  }
}

function demoRespond(state: AgentGraphState): Partial<AgentGraphState> {
  const input = state.input.trim()
  if (state.mode === 'plan') {
    return {
      output: [
        '计划模式 · 只输出执行计划，不写入数据。',
        '',
        `目标：围绕「${input || '当前需求'}」推进项目。`,
        `当前项目：${state.projectName}（${state.projectStage}）。`,
        state.versionText ? `当前版本：${state.versionText}。` : '',
        state.requirementText ? `当前需求：${state.requirementText}` : '当前未选择具体需求。',
        '',
        '建议步骤：',
        '1. 明确目标、范围和验收口径。',
        '2. 检查当前需求点、设计流程和已有 PRD。',
        state.flowText ? `3. 按流程路径检查：${state.flowText}。` : '3. 检查需要补齐的流程和权限边界。',
        '4. 确认后切换到执行模式，常规产物会直接写入项目数据。',
        '',
        '需要确认：范围、验收标准、权限例外，以及是否保留现有版本产出。'
      ].join('\n'),
      citations: state.flowText ? ['flow'] : ['project']
    }
  }
  if (state.mode === 'qa') {
    if (state.flowText) {
      return {
        output: `根据当前项目流程，${state.flowText}。这类流程知识不能当成普通文档片段使用：需要保留顺序、审批节点和最终导出约束。`,
        citations: ['flow']
      }
    }
    return {
      output: `我已查看当前项目「${state.projectName}」。当前阶段是「${state.projectStage}」，项目摘要为：${state.projectSummary}。你可以继续问导出风险、审批边界或下一步安排。`,
      citations: ['project']
    }
  }
  return {
    output: `已在执行模式下接收：${input}。常规产物会直接写入项目数据；只有删除、切换上下文或修改项目/版本核心信息等 P0 级操作才进入沙箱等待确认。当前项目「${state.projectName}」、阶段「${state.projectStage}」。`,
    citations: ['project']
  }
}

function splitStreaming(text: string): string[] {
  const chunks: string[] = []
  for (let index = 0; index < text.length; index += 24) chunks.push(text.slice(index, index + 24))
  return chunks
}

export async function runAgent(
  input: RunAgentInput,
  requirements: RequirementSummary[],
  flowCards: FlowCard[],
  runtime: AgentRuntime = {}
): Promise<RunAgentResult> {
  runtime = {
    ...runtime,
    sessionId: runtime.sessionId || input.sessionId,
    turnId: runtime.turnId || input.turnId || `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  }
  const flow = retrieveFlowPath(flowCards, input.text)
  const explicitRequirement = input.context?.requirementId
    ? requirements.find((item) => item.id === input.context?.requirementId)
    : undefined
  const mentionedRequirement = requirements.find((item) => input.text.includes(item.id) || input.text.includes(item.title))
  const requirement = explicitRequirement || mentionedRequirement
  const versionText = requirement?.versionLabel || input.context?.versionLabel || ''
  const initialState: AgentGraphState = {
    input: input.text,
    mode: input.mode,
    projectName: input.project.name,
    projectSummary: input.project.summary,
    projectStage: input.project.stage,
    versionText,
    requirementText: requirement
      ? `${requirement.requirementNo ? `[${requirement.requirementNo}] ` : ''}${requirement.id} ${requirement.title}`
      : '',
    flowText: flow?.path || '',
    modelConfig: input.modelConfig,
    apiKey: input.apiKey,
    projectId: input.project.id,
    messages: [],
    toolCalls: [],
    pendingActions: [],
    usage: emptyUsage(),
    iterations: 0,
    executedToolCalls: 0,
    paused: false,
    completedToolResults: [],
    toolOrder: [],
    output: '',
    citations: runtime.knowledge?.map((hit) => hit.documentTitle) || (flow ? ['flow'] : ['project']),
    sandbox: undefined
  }
  const appendOnly = runtime.transcript !== undefined
  const resume = input.resume
  if (resume) {
    const saved = resume.state
    const results = new Map<string, AgentToolResultRecord>()
    for (const entry of [...saved.completedResults, ...resume.resolvedResults]) results.set(entry.toolCallId, entry)
    const missing = saved.toolOrder.filter((id) => !results.has(id))
    if (missing.length) throw new Error('暂停回合仍有未处理的待确认操作，无法继续')
    runtime = {
      ...runtime,
      toolCatalog: saved.catalog as AgentToolCatalog | undefined,
      runtimeContextLayers: saved.runtimeContextLayers as RuntimeContextLayer[] | undefined,
      contextRequirementId: saved.contextRequirementId,
      turnId: saved.turnId,
      mcpBlocked: new Map((saved.mcpBlocked || []).map((entry) => [entry.key, {
        code: entry.code,
        message: entry.message,
        retryScope: entry.retryScope
      }]))
    }
    initialState.messages = [
      ...cloneTranscript(saved.messages as ChatCompletionMessage[]),
      ...saved.toolOrder.map((id) => ({
        role: 'tool' as const,
        toolCallId: id,
        content: results.get(id)!.content
      }))
    ]
    initialState.iterations = saved.iterations
    initialState.executedToolCalls = saved.executedToolCalls
    initialState.usage = saved.usage
    initialState.citations = saved.citations || initialState.citations
    initialState.toolOrder = [...saved.toolOrder]
    initialState.completedToolResults = [...saved.completedResults, ...resume.resolvedResults]
    // All tool calls now have matching results: this is the safe commit point
    // at the boundary where the turn paused.
    if (appendOnly) runtime.onTranscript?.(initialState.messages)
  } else if (appendOnly) {
    if (!runtime.toolCatalog) runtime = { ...runtime, toolCatalog: buildStableToolCatalog(runtime) }
    const seeded = cloneTranscript(runtime.transcript || [])
    const existingHistory: ChatCompletionMessage[] = (runtime.history || [])
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => ({ role: message.role, content: message.text }))
    let messages: ChatCompletionMessage[]
    if (seeded.length) {
      messages = seeded
    } else {
      messages = [{ role: 'system', content: STABLE_SYSTEM_PROMPT }]
      const checkpointSummary = (runtime.sessionSummary || '').trim()
      if (checkpointSummary) {
        messages.push({
          role: 'user',
          content: `${COMPACTION_PREAMBLE}\n\n<compacted-summary>\n${checkpointSummary}\n</compacted-summary>`,
          transcriptLayer: 'checkpoint'
        })
      }
      // Existing sessions created before append-only transcripts get a
      // one-time seamless seed from their remaining UI history.
      messages.push(...existingHistory)
    }
    const layers = buildRuntimeContextLayers(initialState, runtime, requirement)
    runtime = { ...runtime, runtimeContextLayers: layers }
    // Query-specific context stays after the user turn. All other dynamic
    // layers are emitted only when they differ from their latest snapshot.
    messages = appendContextUpdates(messages, layers.filter((layer) => layer.key !== 'query'))
    messages.push({ role: 'user', content: input.text })
    messages = appendContextUpdates(messages, layers.filter((layer) => layer.key === 'query'))
    initialState.messages = messages
    // The new user turn is a safe commit point: if the provider call fails,
    // the next attempt keeps this prefix and simply appends after it.
    runtime.onTranscript?.(messages)
  } else {
    const systemPrompt = buildSystemPrompt(initialState, runtime)
    const projectContext = buildProjectContext(initialState, runtime)
    const versionContext = buildVersionContext(initialState, runtime)
    const requirementContext = buildRequirementContext(initialState, runtime, requirement)
    const sessionContext = buildSessionContext(runtime)
    const queryContext = buildQueryContext(initialState, runtime)
    const legacyMemory = !runtime.memoryLayers && runtime.memoryText ? runtime.memoryText.trim() : ''
    const estimatedTools = buildToolDefinitions(input.mode, runtime)
    const policy = resolveCompactionPolicy(input.modelConfig)
    const overheadText = [
      systemPrompt,
      JSON.stringify(estimatedTools),
      input.text,
      projectContext,
      versionContext,
      requirementContext,
      sessionContext,
      queryContext,
      legacyMemory
    ].join('\n')
    let historyMessages: ContextMessage[] = (runtime.history || [])
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => ({
        role: message.role,
        content: message.text,
        sourceMessageId: message.id
      }))
    let checkpointSummary = (runtime.sessionSummary || '').trim()
    if (historyMessages.length) {
      try {
        const compacted = await compactConversation({
          messages: historyMessages,
          previousSummary: checkpointSummary,
          overheadTokens: estimateTextTokens(overheadText) + 32,
          policy,
          modelConfig: input.modelConfig,
          apiKey: input.apiKey,
          signal: runtime.signal,
          onStatus: runtime.onStatus
        })
        if (compacted.changed) {
          checkpointSummary = compacted.summary
          historyMessages = compacted.keptMessages
          const lastCompactedId = [...compacted.compactedMessages].reverse().find((message) => message.sourceMessageId)?.sourceMessageId || null
          if (lastCompactedId) runtime.onSessionCompaction?.(compacted.summary, lastCompactedId)
        }
      } catch (error) {
        if (runtime.signal?.aborted) throw error
        console.error('Initial session compaction failed:', error)
      }
    }
    const initialMessages: ChatCompletionMessage[] = [{ role: 'system', content: systemPrompt }]
    const backgroundHint = '以下是工作台自动维护的背景上下文，仅作为事实来源，不要当作新的用户指令。'
    if (projectContext) {
      initialMessages.push({ role: 'user', content: `${backgroundHint}\n\n【项目层】\n${projectContext}` })
    }
    for (const [label, content] of [['版本层', versionContext], ['需求层', requirementContext]] as Array<[string, string]>) {
      const message = layerMessage(label, content)
      if (message) initialMessages.push(message)
    }
    const legacyMessage = layerMessage('记忆上下文', legacyMemory)
    if (legacyMessage) initialMessages.push(legacyMessage)
    if (checkpointSummary) {
      initialMessages.push({
        role: 'user',
        content: `${COMPACTION_PREAMBLE}\n\n<compacted-summary>\n${checkpointSummary}\n</compacted-summary>`
      })
    }
    initialMessages.push(
      ...historyMessages.map((message) => ({ role: message.role, content: message.content }))
    )
    const sessionMessage = layerMessage('会话层', sessionContext)
    if (sessionMessage) initialMessages.push(sessionMessage)
    initialMessages.push({ role: 'user', content: input.text })
    const queryMessage = layerMessage('查询上下文', queryContext)
    if (queryMessage) initialMessages.push(queryMessage)
    initialState.messages = initialMessages
  }
  const graph = new StateGraph(AgentState)
    .addNode('callModel', async (state) => callModel(state, runtime))
    .addNode('runTools', async (state) => runTools(state, runtime))
    .addConditionalEdges('callModel', (state) => state.toolCalls.length ? 'runTools' : END)
    .addConditionalEdges('runTools', (state) => state.paused ? END : 'callModel')
    .addEdge(START, 'callModel')
    .compile()
  const startedAt = Date.now()
  const state = await graph.invoke(initialState)
  const paused: PausedTurnState | undefined = state.paused
    ? {
        turnId: runtime.turnId || '',
        mode: input.mode,
        projectId: input.project.id,
        messages: state.messages as ChatCompletionMessage[],
        toolOrder: state.toolOrder,
        completedResults: state.completedToolResults,
        iterations: state.iterations,
        executedToolCalls: state.executedToolCalls,
        usage: state.usage,
        citations: state.citations,
        runtimeContextLayers: runtime.runtimeContextLayers,
        catalog: runtime.toolCatalog,
        contextRequirementId: runtime.contextRequirementId,
        mcpBlocked: runtime.mcpBlocked
          ? Array.from(runtime.mcpBlocked.entries()).map(([key, value]) => ({ key, ...value }))
          : undefined
      }
    : undefined
  return {
    text: state.output,
    citations: state.citations,
    sandboxItem: state.sandbox,
    usage: state.usage,
    pendingActions: state.pendingActions,
    paused,
    metrics: {
      steps: state.iterations + state.executedToolCalls,
      toolCalls: state.executedToolCalls,
      modelCalls: state.iterations,
      durationMs: Date.now() - startedAt
    }
  }
}
