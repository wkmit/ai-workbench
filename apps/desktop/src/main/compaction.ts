import {
  chatCompletion,
  estimateUsageCost,
  type ChatCompletionMessage,
  type ChatToolDefinition
} from './aiClient'
import type { AgentUsage, ModelConfig } from '../shared/types'

export const COMPACTION_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

export interface ContextMessage extends ChatCompletionMessage {
  sourceMessageId?: string
}

export interface CompactionPolicy {
  contextWindow: number
  maxOutputTokens: number
  thresholdTokens: number
  retainTokens: number
  summaryMaxTokens: number
  headroomTokens: number
}

export interface CompactionResult {
  changed: boolean
  summary: string
  keptMessages: ContextMessage[]
  compactedMessages: ContextMessage[]
  /** Usage of the auxiliary summary call, when one was made. */
  usage?: AgentUsage
  durationMs?: number
}

interface SummaryResult {
  summary: string
  usage?: AgentUsage
  durationMs?: number
}

/**
 * Exact leading messages and tool declarations of the routed conversation.
 * When supplied, the auxiliary summary call reuses that warm provider-cache
 * prefix and only appends the trailing compaction instruction.
 */
export interface CompactionSummaryPrefix {
  messages: ChatCompletionMessage[]
  tools: ChatToolDefinition[]
}

export interface ToolOutputSpillRecord {
  id: string
  chars: number
}

export function resolveCompactionPolicy(config: ModelConfig): CompactionPolicy {
  const contextWindow = Math.max(4096, Math.floor(config.contextWindow || 128000))
  const maxOutputTokens = Math.max(0, Math.min(8192, Math.floor(contextWindow * 0.1)))
  let headroomTokens = 65536
  if (contextWindow - maxOutputTokens - headroomTokens < contextWindow * 0.2) {
    headroomTokens = Math.max(0, Math.floor(contextWindow * 0.2))
  }
  const thresholdTokens = Math.max(
    1024,
    Math.floor(Math.min(contextWindow * 0.8, contextWindow - maxOutputTokens - headroomTokens))
  )
  const retainTokens = Math.max(256, Math.floor((contextWindow - maxOutputTokens) * 0.16))
  const summaryMaxTokens = Math.max(512, Math.min(4096, Math.floor(thresholdTokens * 0.2)))
  return { contextWindow, maxOutputTokens, thresholdTokens, retainTokens, summaryMaxTokens, headroomTokens }
}

export function estimateTextTokens(text: string): number {
  const value = text || ''
  const cjk = (value.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length
  return Math.ceil(cjk + (value.length - cjk) * 0.25)
}

export function estimateMessageTokens(message: ChatCompletionMessage): number {
  const toolCalls = message.toolCalls?.length ? JSON.stringify(message.toolCalls) : ''
  return 4 + estimateTextTokens(message.content || '') + estimateTextTokens(toolCalls)
}

export function estimateMessagesTokens(messages: ChatCompletionMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
}

export function pruneToolMessages(
  messages: ContextMessage[],
  maxChars = 6000,
  spill?: (content: string) => ToolOutputSpillRecord
): ContextMessage[] {
  return messages.map((message) => {
    const content = message.content || ''
    if (message.role !== 'tool' || content.length <= maxChars) return message
    // Never rewrite a placeholder that was already sent in an earlier request:
    // legacy sessions may hold the old 6000-char truncation notice (slightly
    // longer than the threshold), and newer sessions hold the spill preview.
    if (content.includes('…（工具输出过长，已截断 ') || content.startsWith('【工具输出已落盘，仅展示头尾摘要】')) return message
    if (!spill) {
      return { ...message, content: `${content.slice(0, maxChars)}\n…（工具输出过长，已截断 ${content.length - maxChars} 字符）` }
    }
    const record = spill(content)
    const headChars = 800
    const tailChars = 280
    const omitted = Math.max(0, content.length - headChars - tailChars)
    return {
      ...message,
      content: [
        `【工具输出已落盘，仅展示头尾摘要】原始 ${content.length} 字符。`,
        `outputId=${record.id}`,
        '需要完整内容或中间细节时，调用 workbench_read_tool_output（按 start / maxChars 分页读取）；不要编造未显示的内容。',
        '--- 头部 ---',
        content.slice(0, headChars),
        `…（中间省略 ${omitted} 字符）…`,
        '--- 尾部 ---',
        content.slice(-tailChars)
      ].join('\n')
    }
  })
}

export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /(context[ _-]?(length|window)|maximum context|too many tokens|token limit|max[ _-]?tokens|上下文.{0,8}(上限|超限|过长)|超出.{0,8}(上下文|长度))/i.test(message)
}

function selectTailCut(messages: ContextMessage[], retainTokens: number): number {
  if (messages.length <= 1) return 0
  let cut = messages.length - 1
  let tailTokens = estimateMessageTokens(messages[cut])
  for (let index = messages.length - 2; index >= 0; index -= 1) {
    const tokens = estimateMessageTokens(messages[index])
    if (tailTokens + tokens > retainTokens) break
    cut = index
    tailTokens += tokens
  }
  while (cut > 0 && messages[cut].role === 'tool') {
    cut -= 1
    tailTokens += estimateMessageTokens(messages[cut])
  }
  return cut
}

function fallbackSummary(previousSummary: string, messages: ContextMessage[]): string {
  const lines: string[] = []
  if (previousSummary.trim()) lines.push(previousSummary.trim())
  lines.push('（历史对话已自动压缩，以下为保留要点）')
  for (const message of messages) {
    if (message.role === 'user' && message.content.trim()) {
      lines.push(`- 用户：${message.content.trim().slice(0, 220)}`)
    }
  }
  const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant' && message.content.trim())
  if (lastAssistant) lines.push(`- 最近结论：${lastAssistant.content.trim().slice(0, 300)}`)
  return lines.join('\n').slice(0, 8000)
}

function formatTranscript(messages: ContextMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      parts.push(`[用户]\n${message.content}`)
    } else if (message.role === 'assistant') {
      const calls = message.toolCalls?.length
        ? `\n[工具调用]\n${message.toolCalls.map((call) => `${call.name} ${JSON.stringify(call.arguments)}`).join('\n')}`
        : ''
      parts.push(`[助手]\n${message.content}${calls}`)
    } else if (message.role === 'tool') {
      parts.push(`[工具结果${message.toolCallId ? ` ${message.toolCallId}` : ''}]\n${message.content}`)
    }
  }
  return parts.join('\n\n')
}

async function summarizeMessages(
  previousSummary: string,
  messages: ContextMessage[],
  modelConfig: ModelConfig,
  apiKey: string | undefined,
  policy: CompactionPolicy,
  signal?: AbortSignal,
  summaryPrefix?: CompactionSummaryPrefix
): Promise<SummaryResult> {
  if (!messages.length) return { summary: previousSummary }
  if (modelConfig.provider === 'demo') return { summary: fallbackSummary(previousSummary, messages) }
  if (summaryPrefix) {
    const instruction = [
      previousSummary.trim() ? `Existing checkpoint:\n${previousSummary.trim()}\n` : '',
      'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
      'Include the current progress and key decisions, confirmed constraints, pending work and next steps, and important evidence from tools or documents.',
      'Do not invent facts. Preserve still-true facts from an earlier <compacted-summary> if present. Output only the checkpoint text and do not call any tool.'
    ].filter(Boolean).join('\n')
    const startedAt = Date.now()
    try {
      const result = await chatCompletion(modelConfig, apiKey, [
        ...summaryPrefix.messages,
        ...messages,
        { role: 'user', content: instruction }
      ], summaryPrefix.tools, {
        signal,
        timeoutMs: 60000,
        maxTokens: policy.summaryMaxTokens
      })
      const usage: AgentUsage = {
        ...result.usage,
        estimatedCost: estimateUsageCost(result.usage, modelConfig)
      }
      const summary = result.content.trim()
      return {
        summary: summary || fallbackSummary(previousSummary, messages),
        usage,
        durationMs: Date.now() - startedAt
      }
    } catch (error) {
      if (signal?.aborted) throw error
      console.error('Warm-prefix context compaction failed, using fallback:', error)
    }
    return { summary: fallbackSummary(previousSummary, messages), durationMs: Date.now() - startedAt }
  }
  const transcript = formatTranscript(messages)
  const summaryMessages: ChatCompletionMessage[] = [
    {
      role: 'system',
      content: [
        'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
        'Include:',
        '- Current progress and key decisions made',
        '- Confirmed constraints, requirements, decisions and baseline artifacts',
        '- Open questions, pending tasks and next steps',
        '- Important evidence from tools or documents',
        'Do not invent facts. Keep it concise, structured and actionable.',
        'Reply with the summary text only.'
      ].join('\n')
    },
    {
      role: 'user',
      content: [
        previousSummary.trim() ? `Existing checkpoint:\n${previousSummary.trim()}\n` : '',
        'Conversation to compact:',
        transcript.slice(0, Math.max(12000, policy.thresholdTokens * 2)),
        '',
        'Write the updated handoff summary now.'
      ].filter(Boolean).join('\n')
    }
  ]
  const startedAt = Date.now()
  try {
    const result = await chatCompletion(modelConfig, apiKey, summaryMessages, [], {
      signal,
      timeoutMs: 60000,
      maxTokens: policy.summaryMaxTokens
    })
    const usage: AgentUsage = {
      ...result.usage,
      estimatedCost: estimateUsageCost(result.usage, modelConfig)
    }
    const summary = result.content.trim()
    return {
      summary: summary || fallbackSummary(previousSummary, messages),
      usage,
      durationMs: Date.now() - startedAt
    }
  } catch (error) {
    if (signal?.aborted) throw error
    console.error('Context compaction summarization failed, using fallback:', error)
  }
  return { summary: fallbackSummary(previousSummary, messages), durationMs: Date.now() - startedAt }
}

export async function compactConversation(input: {
  messages: ContextMessage[]
  previousSummary?: string
  overheadTokens?: number
  policy: CompactionPolicy
  modelConfig: ModelConfig
  apiKey?: string
  signal?: AbortSignal
  force?: boolean
  onStatus?: (text: string) => void
  summaryPrefix?: CompactionSummaryPrefix
}): Promise<CompactionResult> {
  const messages = input.messages
  const previousSummary = (input.previousSummary || '').trim()
  const totalTokens = estimateTextTokens(previousSummary) + estimateMessagesTokens(messages) + (input.overheadTokens || 0)
  if (!input.force && totalTokens <= input.policy.thresholdTokens) {
    return { changed: false, summary: previousSummary, keptMessages: messages, compactedMessages: [] }
  }
  let cut = selectTailCut(messages, input.policy.retainTokens)
  if (cut === 0 && messages.length > 1) cut = Math.max(1, messages.length - 1)
  while (cut > 0 && messages[cut].role === 'tool') cut -= 1
  if (cut <= 0) {
    return { changed: false, summary: previousSummary, keptMessages: messages, compactedMessages: [] }
  }
  const compactedMessages = messages.slice(0, cut)
  const keptMessages = messages.slice(cut)
  if (!compactedMessages.length) {
    return { changed: false, summary: previousSummary, keptMessages: messages, compactedMessages: [] }
  }
  input.onStatus?.('上下文接近上限，正在压缩较早历史…')
  const summarized = await summarizeMessages(
    previousSummary,
    compactedMessages,
    input.modelConfig,
    input.apiKey,
    input.policy,
    input.signal,
    input.summaryPrefix
  )
  const summary = summarized.summary.trim() || fallbackSummary(previousSummary, compactedMessages)
  return {
    changed: true,
    summary,
    keptMessages,
    compactedMessages,
    ...(summarized.usage ? { usage: summarized.usage } : {}),
    ...(summarized.durationMs !== undefined ? { durationMs: summarized.durationMs } : {})
  }
}
