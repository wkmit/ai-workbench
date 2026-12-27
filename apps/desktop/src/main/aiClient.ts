import type { AgentUsage, ModelConfig } from '../shared/types'

export interface ChatToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ChatToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: ChatToolCall[]
  toolCallId?: string
  /**
   * Internal marker for an append-only runtime-context snapshot. It is stored
   * with the transcript but never serialized to the provider.
   */
  transcriptLayer?: string
}

export interface ChatCompletionResult {
  content: string
  toolCalls: ChatToolCall[]
  usage: AgentUsage
  finishReason?: string
}

interface RawCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null
      tool_calls?: Array<{
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string
  }>
  usage?: RawUsage
}

interface RawUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
}

interface StreamChoiceDelta {
  content?: string | null
  tool_calls?: Array<{
    index?: number
    id?: string
    function?: { name?: string; arguments?: string }
  }>
}

export async function chatCompletion(
  config: ModelConfig,
  apiKey: string | undefined,
  messages: ChatCompletionMessage[],
  tools: ChatToolDefinition[],
  options: { signal?: AbortSignal; timeoutMs?: number; maxTokens?: number } = {}
): Promise<ChatCompletionResult> {
  const endpoint = chatEndpoint(config.baseUrl)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const response = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    body: JSON.stringify({
      model: config.model,
      temperature: 0.2,
      stream: false,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      messages: toOpenAiMessages(messages),
      ...(tools.length ? { tools: toOpenAiTools(tools), tool_choice: 'auto' } : {})
    })
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`模型请求失败（${response.status}）：${text.slice(0, 180)}`)
  const data = JSON.parse(text) as RawCompletionResponse
  const message = data.choices?.[0]?.message
  const content = message?.content?.trim() || ''
  const toolCalls = (message?.tool_calls || []).map((call, index) => ({
    id: call.id || `tool-${Date.now()}-${index}`,
    name: call.function?.name || '',
    arguments: parseArguments(call.function?.arguments)
  })).filter((call) => call.name)
  const usage = normalizeUsage(data.usage, JSON.stringify(messages), content)
  return { content, toolCalls, usage, finishReason: data.choices?.[0]?.finish_reason }
}

export async function streamChatCompletion(
  config: ModelConfig,
  apiKey: string | undefined,
  messages: ChatCompletionMessage[],
  tools: ChatToolDefinition[],
  options: { signal?: AbortSignal; timeoutMs?: number; onToken?: (token: string) => void } = {}
): Promise<ChatCompletionResult> {
  const endpoint = chatEndpoint(config.baseUrl)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const response = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    body: JSON.stringify({
      model: config.model,
      temperature: 0.2,
      stream: true,
      ...(config.provider !== 'demo' && config.provider !== 'ollama' ? { stream_options: { include_usage: true } } : {}),
      messages: toOpenAiMessages(messages),
      ...(tools.length ? { tools: toOpenAiTools(tools), tool_choice: 'auto' } : {})
    })
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`模型请求失败（${response.status}）：${body.slice(0, 180)}`)
  }
  if (!response.body) throw new Error('模型没有返回流式响应')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let finishReason: string | undefined
  let usage: RawUsage | undefined
  const toolAccumulator = new Map<number, { id: string; name: string; arguments: string }>()

  const handleData = (payload: string): void => {
    if (!payload || payload === '[DONE]') return
    let data: {
      choices?: Array<{ delta?: StreamChoiceDelta; finish_reason?: string }>
      usage?: RawUsage
    }
    try {
      data = JSON.parse(payload) as typeof data
    } catch {
      return
    }
    if (data.usage) usage = data.usage
    const choice = data.choices?.[0]
    if (choice?.finish_reason) finishReason = choice.finish_reason
    const delta = choice?.delta
    if (delta?.content) {
      content += delta.content
      options.onToken?.(delta.content)
    }
    for (const toolDelta of delta?.tool_calls || []) {
      const index = toolDelta.index ?? toolAccumulator.size
      const current = toolAccumulator.get(index) || { id: `tool-${Date.now()}-${index}`, name: '', arguments: '' }
      if (toolDelta.id) current.id = toolDelta.id
      if (toolDelta.function?.name) current.name += toolDelta.function.name
      if (toolDelta.function?.arguments) current.arguments += toolDelta.function.arguments
      toolAccumulator.set(index, current)
    }
  }

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      handleData(trimmed.slice(5).trim())
    }
  }
  if (buffer.trim().startsWith('data:')) handleData(buffer.trim().slice(5).trim())

  const toolCalls = Array.from(toolAccumulator.values())
    .map((call) => ({
      id: call.id,
      name: call.name,
      arguments: parseArguments(call.arguments)
    }))
    .filter((call) => call.name)
  const normalizedUsage = normalizeUsage(usage, JSON.stringify(messages), content)
  return { content: content.trim(), toolCalls, usage: normalizedUsage, finishReason }
}

export async function testModelConnection(
  config: ModelConfig,
  apiKey: string | undefined
): Promise<{ ok: boolean; models: string[]; latencyMs: number; error?: string }> {
  if (config.provider === 'demo') return { ok: true, models: ['demo'], latencyMs: 0 }
  const start = Date.now()
  try {
    const models = await listModels(config, apiKey)
    return { ok: true, models, latencyMs: Date.now() - start }
  } catch (error) {
    return {
      ok: false,
      models: [],
      latencyMs: Date.now() - start,
      error: error instanceof Error ? error.message : '连接检测失败'
    }
  }
}

export async function listModels(config: ModelConfig, apiKey: string | undefined): Promise<string[]> {
  if (config.provider === 'demo') return ['demo']
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const base = config.baseUrl.replace(/\/$/, '')
  const candidates = config.provider === 'ollama'
    ? [`${base}/api/tags`, `${base}/models`]
    : [`${base}/models`, `${base}/v1/models`]
  let lastError = ''
  for (const endpoint of candidates) {
    try {
      const response = await fetchWithTimeout(endpoint, { method: 'GET', headers, timeoutMs: 15_000 })
      if (!response.ok) {
        lastError = `HTTP ${response.status}`
        continue
      }
      const data = await response.json() as {
        data?: Array<{ id?: string }>
        models?: Array<{ name?: string; model?: string }>
      }
      const models = (data.data || data.models || [])
        .map((item) => ('id' in item ? item.id : 'name' in item ? item.name : 'model' in item ? item.model : ''))
        .filter((name): name is string => Boolean(name))
      if (models.length) return models
    } catch (error) {
      lastError = error instanceof Error ? error.message : '请求失败'
    }
  }
  throw new Error(lastError || '没有获取到模型列表')
}

export function estimateUsageCost(
  usage: {
    promptTokens: number
    completionTokens: number
    cachedPromptTokens?: number
    cacheWriteTokens?: number
  },
  config: ModelConfig
): number {
  const inputRate = config.inputPricePer1M || 0
  const cacheHitRate = config.cacheHitInputPricePer1M ?? inputRate
  const cacheWriteRate = config.cacheWriteInputPricePer1M ?? inputRate
  const outputRate = config.outputPricePer1M || 0
  const promptTokens = Math.max(0, usage.promptTokens)
  const cacheRead = Math.min(promptTokens, Math.max(0, usage.cachedPromptTokens || 0))
  const cacheWrite = Math.min(promptTokens - cacheRead, Math.max(0, usage.cacheWriteTokens || 0))
  const uncachedInput = promptTokens - cacheRead - cacheWrite
  return Number(((
    uncachedInput * inputRate
    + cacheRead * cacheHitRate
    + cacheWrite * cacheWriteRate
    + Math.max(0, usage.completionTokens) * outputRate
  ) / 1_000_000).toFixed(6))
}

function chatEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, '')}/chat/completions`
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number }
): Promise<Response> {
  const timeoutMs = init.timeoutMs ?? 120_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs)
  const outerSignal = init.signal
  const onAbort = (): void => controller.abort(outerSignal?.reason)
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort(outerSignal.reason)
    else outerSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason
      if (reason instanceof Error && reason.message === '请求超时') throw reason
      throw new Error('已取消请求')
    }
    throw error
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onAbort)
  }
}

function toOpenAiMessages(messages: ChatCompletionMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: message.content
      }
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) }
        }))
      }
    }
    return { role: message.role, content: message.content }
  })
}

function toOpenAiTools(tools: ChatToolDefinition[]): unknown[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }
  }))
}

function parseArguments(value: string | undefined): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

export function normalizeUsage(
  raw: RawUsage | undefined,
  input: unknown,
  output: string
): AgentUsage {
  const promptTokens = raw?.prompt_tokens ?? roughTokens(typeof input === 'string' ? input : JSON.stringify(input))
  const completionTokens = raw?.completion_tokens ?? roughTokens(output)
  let cachedPromptTokens = 0
  let cacheReported = false
  if (typeof raw?.prompt_cache_hit_tokens === 'number') {
    cachedPromptTokens = Math.max(0, raw.prompt_cache_hit_tokens)
    cacheReported = true
  } else if (typeof raw?.prompt_tokens_details?.cached_tokens === 'number') {
    cachedPromptTokens = Math.max(0, raw.prompt_tokens_details.cached_tokens)
    cacheReported = true
  } else if (typeof raw?.prompt_cache_miss_tokens === 'number' && typeof raw?.prompt_tokens === 'number') {
    cachedPromptTokens = Math.max(0, promptTokens - raw.prompt_cache_miss_tokens)
    cacheReported = true
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens: raw?.total_tokens ?? promptTokens + completionTokens,
    estimatedCost: 0,
    cachedPromptTokens: cacheReported ? Math.min(promptTokens, cachedPromptTokens) : 0,
    cacheWriteTokens: 0,
    cacheReported
  }
}

function roughTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}
