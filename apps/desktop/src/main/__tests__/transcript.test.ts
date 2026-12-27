import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgent } from '../legacy/agent'
import type { ChatCompletionMessage } from '../aiClient'
import { WorkspaceDatabase } from '../db'
import { executeWorkbenchTool } from '../tools'
import type { ModelConfig, ModelRequestUsageInput, SkillDefinition } from '../../shared/types'

interface RecordedRequest {
  stream?: boolean
  messages?: Array<Record<string, unknown>>
  tools?: unknown[]
}

interface MockReply {
  content?: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  usage?: Record<string, unknown>
}

const tempDirs: string[] = []
const servers: http.Server[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-transcript-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function startMockModel(handler: (request: RecordedRequest, index: number) => MockReply) {
  const requests: RecordedRequest[] = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk.toString() })
    request.on('end', () => {
      const parsed = JSON.parse(body) as RecordedRequest
      const index = requests.length
      requests.push(parsed)
      const reply = handler(parsed, index)
      if (parsed.stream === false) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({
          choices: [{ message: { content: reply.content || '' }, finish_reason: 'stop' }],
          usage: reply.usage ?? { prompt_tokens: 80, completion_tokens: 6, total_tokens: 86 }
        }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (reply.toolName) {
        response.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call-${index + 1}`,
                function: { name: reply.toolName, arguments: JSON.stringify(reply.toolArgs || {}) }
              }]
            }
          }]
        })}\n\n`)
        response.write(`data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: reply.usage ?? { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
        })}\n\n`)
      } else {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.content || '' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: reply.usage ?? { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 }
        })}\n\n`)
      }
      response.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { baseUrl: `http://127.0.0.1:${port}`, requests }
}

function modelConfig(baseUrl: string): ModelConfig {
  return {
    provider: 'deepseek',
    baseUrl,
    model: 'mock',
    hasApiKey: true,
    contextWindow: 128000
  }
}

describe('append-only model transcript', () => {
  it('round-trips the exact transcript through session storage', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '转录存储项目' })
      const session = db.createSession(project.id, 'execute')
      expect(db.getSessionTranscript(session.id)).toBeNull()
      const transcript: ChatCompletionMessage[] = [
        { role: 'system', content: 'STABLE' },
        { role: 'user', content: '运行时快照', transcriptLayer: 'mode' },
        { role: 'assistant', content: '调用工具', toolCalls: [{ id: 'call-1', name: 'read', arguments: { id: 'a' } }] },
        { role: 'tool', toolCallId: 'call-1', content: '{"ok":true}' },
        { role: 'assistant', content: '完成' }
      ]
      db.setSessionTranscript(session.id, transcript)
      expect(db.getSessionTranscript(session.id)).toEqual(transcript)
    } finally {
      db.close()
    }
  })

  it('keeps the previous request as an exact prefix across turns, mode switches, and context updates', async () => {
    const mock = await startMockModel((_request, index) => ({ content: `ANSWER_${index + 1}` }))
    const db = createDb()
    try {
      const project = db.createProject({
        name: '缓存前缀项目',
        summary: '初始摘要',
        stage: '开发中'
      })
      const session = db.createSession(project.id, 'execute')
      const transcriptSeats: ChatCompletionMessage[][] = []
      const runtimeFor = (
        memoryLayers: { settings: string; project: string; version: string; session: string },
        skills: SkillDefinition[]
      ) => ({
        db,
        history: db.listSessionMessagesAfter(session.id, null),
        transcript: db.getSessionTranscript(session.id) ?? [],
        onTranscript: (messages: ChatCompletionMessage[]) => {
          transcriptSeats.push(messages)
          db.setSessionTranscript(session.id, messages)
        },
        memoryLayers,
        skills
      })
      const skill = (name: string, instructions: string): SkillDefinition => ({
        id: `skill-${name}`,
        projectId: project.id,
        name,
        description: '',
        instructions,
        enabled: true,
        updatedAt: ''
      })

      const first = await runAgent({
        mode: 'execute',
        text: '第一问',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], runtimeFor({
        settings: 'SETTINGS_V1',
        project: 'PROJECT_MEMORY_V1',
        version: '',
        session: 'SESSION_V1'
      }, [skill('SKILL_V1', 'skill instructions')]))
      expect(first.text).toBe('ANSWER_1')
      const firstTranscript = db.getSessionTranscript(session.id)
      expect(firstTranscript?.some((message) => message.transcriptLayer === 'settings')).toBe(true)
      expect(firstTranscript?.[0]).toEqual({ role: 'system', content: expect.stringContaining('工作台工具规则') })
      expect(firstTranscript?.[0]?.content).not.toContain('SETTINGS_V1')
      expect(transcriptSeats.length).toBeGreaterThan(0)

      db.addMessage(session.id, 'user', '第一问', 'execute')
      db.addMessage(session.id, 'assistant', first.text, 'execute')
      const changedProject = db.updateProject(project.id, {
        name: '缓存前缀项目 · 改名',
        summary: '更新后的摘要',
        stage: '已上线'
      })
      const second = await runAgent({
        mode: 'plan',
        text: '第二问',
        sessionId: session.id,
        project: changedProject,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], runtimeFor({
        settings: 'SETTINGS_V2',
        project: 'PROJECT_MEMORY_V2',
        version: '',
        session: 'SESSION_V2'
      }, [
        skill('SKILL_V1', 'skill instructions'),
        skill('SKILL_V2', 'new skill instructions')
      ]))
      expect(second.text).toBe('ANSWER_2')
      expect(mock.requests).toHaveLength(2)
      const firstRequest = mock.requests[0]
      const secondRequest = mock.requests[1]
      const firstMessages = firstRequest.messages || []
      const secondMessages = secondRequest.messages || []
      // The complete previous request, including the dynamic layers that were
      // current at the time, is still the byte-identical prefix of turn two.
      expect(secondMessages.slice(0, firstMessages.length)).toEqual(firstMessages)
      expect(secondRequest.tools).toEqual(firstRequest.tools)
      // Plan mode keeps the same tool catalog as execute mode; the appended
      // mode snapshot is what informs the model about the new restrictions.
      expect((firstRequest.tools || []).some((tool) => JSON.stringify(tool).includes('workbench_create_document'))).toBe(true)
      const appendedText = secondMessages.slice(firstMessages.length)
        .map((message) => String(message.content || ''))
        .join('\n')
      expect(appendedText).toContain('当前模式：plan')
      expect(appendedText).toContain('更新后的摘要')
      expect(appendedText).toContain('SETTINGS_V2')
      expect(appendedText).toContain('SKILL_V2')
      expect(appendedText).toContain('SESSION_V2')
      expect(appendedText).toContain('第二问')
      // Only changed layers plus the new user turn are appended; unchanged
      // layers such as settings are not duplicated.
      const appendedContents = secondMessages.slice(firstMessages.length).map((message) => String(message.content || ''))
      expect(appendedContents.filter((content) => content.includes('SETTINGS_V2'))).toHaveLength(1)
      const secondTranscript = db.getSessionTranscript(session.id) || []
      expect(secondTranscript.slice(0, (firstTranscript || []).length)).toEqual(firstTranscript)
    } finally {
      db.close()
    }
  })

  it('persists assistant tool calls and tool results so the next turn resumes the exact prompt', async () => {
    const mock = await startMockModel((_request, index) => {
      if (index === 0) return { toolName: 'workbench_list_requirements', toolArgs: {} }
      if (index === 1) return { content: '已读取当前需求。' }
      return { content: '第二轮回答。' }
    })
    const db = createDb()
    try {
      const project = db.createProject({ name: '工具转录项目' })
      const session = db.createSession(project.id, 'execute')
      const memoryLayers = { settings: '', project: '', version: '', session: '' }
      const commonRuntime = {
        db,
        memoryLayers,
        transcript: db.getSessionTranscript(session.id) ?? [],
        onTranscript: (messages: ChatCompletionMessage[]) => db.setSessionTranscript(session.id, messages),
        history: db.listSessionMessagesAfter(session.id, null)
      }
      const first = await runAgent({
        mode: 'execute',
        text: '列出当前需求',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], commonRuntime)
      expect(first.text).toBe('已读取当前需求。')
      expect(mock.requests).toHaveLength(2)

      const transientTranscript = db.getSessionTranscript(session.id) || []
      const toolCall = transientTranscript.find((message) => message.role === 'assistant' && message.toolCalls?.length)
      const toolResult = transientTranscript.find((message) => message.role === 'tool')
      expect(toolCall?.toolCalls?.[0]?.name).toBe('workbench_list_requirements')
      expect(toolResult?.toolCallId).toBe(toolCall?.toolCalls?.[0]?.id)
      expect(transientTranscript.at(-1)).toMatchObject({ role: 'assistant', content: '已读取当前需求。' })
      expect(transientTranscript.indexOf(toolCall!)).toBeLessThan(transientTranscript.indexOf(toolResult!))
      expect(transientTranscript.indexOf(toolResult!)).toBeLessThan(transientTranscript.length - 1)

      db.addMessage(session.id, 'user', '列出当前需求', 'execute')
      db.addMessage(session.id, 'assistant', first.text, 'execute')
      const second = await runAgent({
        mode: 'execute',
        text: '继续',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], {
        ...commonRuntime,
        transcript: db.getSessionTranscript(session.id) ?? [],
        history: db.listSessionMessagesAfter(session.id, null)
      })
      expect(second.text).toBe('第二轮回答。')
      expect(mock.requests).toHaveLength(3)
      const firstTurnSecondRequest = mock.requests[1].messages || []
      const secondTurnRequest = mock.requests[2].messages || []
      // The previous turn's tool-calling exchange remains verbatim; the next
      // turn appends after it instead of rebuilding from final text only.
      expect(secondTurnRequest.slice(0, firstTurnSecondRequest.length)).toEqual(firstTurnSecondRequest)
      expect(secondTurnRequest.some((message) => message.role === 'tool' && message.tool_call_id === toolResult?.toolCallId)).toBe(true)
      expect(secondTurnRequest.filter((message) => message.role === 'assistant').length).toBeGreaterThanOrEqual(3)
    } finally {
      db.close()
    }
  })

  it('records request-level cache buckets, cost, step and mode for each conversation call', async () => {
    const firstUsage = {
      prompt_tokens: 1000,
      completion_tokens: 10,
      total_tokens: 1010,
      prompt_cache_hit_tokens: 800,
      prompt_cache_miss_tokens: 200
    }
    const secondUsage = {
      prompt_tokens: 1200,
      completion_tokens: 8,
      total_tokens: 1208,
      prompt_cache_hit_tokens: 1000,
      prompt_cache_miss_tokens: 200
    }
    const mock = await startMockModel((_request, index) => index === 0
      ? { toolName: 'workbench_list_requirements', toolArgs: {}, usage: firstUsage }
      : { content: '已完成。', usage: secondUsage })
    const db = createDb()
    try {
      const project = db.createProject({ name: '请求级缓存账本项目' })
      const session = db.createSession(project.id, 'execute')
      const recorded: ModelRequestUsageInput[] = []
      const result = await runAgent({
        mode: 'execute',
        text: '列出当前需求',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: {
          ...modelConfig(mock.baseUrl),
          inputPricePer1M: 4,
          outputPricePer1M: 16,
          cacheHitInputPricePer1M: 1
        },
        apiKey: 'test-key'
      }, [], [], {
        db,
        transcript: [],
        history: db.listSessionMessagesAfter(session.id, null),
        memoryLayers: { settings: '', project: '', version: '', session: '' },
        onTranscript: (messages) => db.setSessionTranscript(session.id, messages),
        onModelRequest: (record) => {
          recorded.push(record)
          db.recordModelRequestUsage(project.id, session.id, record)
        }
      })
      expect(result.text).toBe('已完成。')
      expect(recorded).toHaveLength(2)
      expect(recorded.map((record) => record.kind)).toEqual(['conversation', 'conversation'])
      expect(recorded.map((record) => record.stepIndex)).toEqual([1, 2])
      expect(recorded.map((record) => record.cachedPromptTokens)).toEqual([800, 1000])
      expect(recorded.every((record) => record.cacheReported && record.mode === 'execute' && !record.compacted)).toBe(true)
      expect(recorded[0].estimatedCost).toBeCloseTo(0.00176, 6)
      expect(recorded[1].estimatedCost).toBeCloseTo(0.001928, 6)
      expect(result.usage).toMatchObject({
        promptTokens: 2200,
        completionTokens: 18,
        totalTokens: 2218,
        cachedPromptTokens: 1800,
        cacheReported: true
      })
      expect(result.usage?.estimatedCost).toBeCloseTo(0.003688, 6)

      const stored = db.getModelRequestUsage(session.id)
      expect(stored.map((log) => log.stepIndex)).toEqual([2, 1])
      expect(stored[0]).toMatchObject({
        provider: 'deepseek',
        model: 'mock',
        kind: 'conversation',
        mode: 'execute',
        promptTokens: 1200,
        cachedPromptTokens: 1000,
        cacheReported: true,
        compacted: false
      })
      expect(stored[1].promptTokens - stored[1].cachedPromptTokens).toBe(200)
      expect(db.getModelRequestUsage(session.id, 1)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('drops duplicated recent-exchange text from the session snapshot so it stays append-once', async () => {
    const mock = await startMockModel((_request, index) => ({ content: `ANSWER_${index + 1}` }))
    const db = createDb()
    try {
      const project = db.createProject({ name: '会话层去重项目' })
      const session = db.createSession(project.id, 'execute')
      const sessionMemory = (reply: string) => [
        '当前任务：持续跟踪发布计划',
        '会话标题：持续跟踪发布计划',
        `最近用户输入：请继续处理`,
        '最近回复结论：',
        reply.repeat(40)
      ].join('\n')
      const runtime = (reply: string) => ({
        db,
        transcript: db.getSessionTranscript(session.id) ?? [],
        onTranscript: (messages: ChatCompletionMessage[]) => db.setSessionTranscript(session.id, messages),
        memoryLayers: { settings: '', project: '', version: '', session: sessionMemory(reply) }
      })
      const first = await runAgent({
        mode: 'execute',
        text: '第一问',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], runtime('第一轮回复'))
      expect(first.text).toBe('ANSWER_1')
      const firstTranscript = db.getSessionTranscript(session.id) || []
      const firstSessionSnapshots = firstTranscript.filter((message) => message.transcriptLayer === 'session')
      expect(firstSessionSnapshots).toHaveLength(1)
      expect(firstSessionSnapshots[0].content).toContain('当前任务：持续跟踪发布计划')
      expect(firstSessionSnapshots[0].content).not.toContain('最近用户输入')
      expect(firstSessionSnapshots[0].content).not.toContain('第一轮回复')

      db.addMessage(session.id, 'user', '第一问', 'execute')
      db.addMessage(session.id, 'assistant', first.text, 'execute')
      const second = await runAgent({
        mode: 'execute',
        text: '第二问',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], runtime('第二轮回复'))
      expect(second.text).toBe('ANSWER_2')
      const secondTranscript = db.getSessionTranscript(session.id) || []
      // The only changing part of the DB session memory was the duplicated
      // recent exchange. Stripping it from the prompt keeps the snapshot
      // identical, so no new session-layer tokens are appended.
      expect(secondTranscript.filter((message) => message.transcriptLayer === 'session')).toHaveLength(1)
      expect(secondTranscript.slice(0, firstTranscript.length)).toEqual(firstTranscript)
      const secondRequestMessages = mock.requests[1].messages || []
      const firstRequestMessages = mock.requests[0].messages || []
      expect(secondRequestMessages.slice(0, firstRequestMessages.length)).toEqual(firstRequestMessages)
      expect(secondRequestMessages.slice(firstRequestMessages.length).some((message) => String(message.content).includes('最近回复结论'))).toBe(false)
      expect(JSON.stringify(secondRequestMessages)).not.toContain('第一轮回复')
    } finally {
      db.close()
    }
  })

  it('caps and deduplicates knowledge snippets in the query-context snapshot', async () => {
    const mock = await startMockModel(() => ({ content: 'QA_ANSWER' }))
    const db = createDb()
    try {
      const project = db.createProject({ name: '查询上下文裁剪项目' })
      const session = db.createSession(project.id, 'qa')
      const hit = (index: number, content: string) => ({
        documentId: `doc-${index}`,
        documentTitle: `DOC_${index}`,
        chunkIndex: index,
        content,
        score: 0.9 - index * 0.01
      })
      const result = await runAgent({
        mode: 'qa',
        text: '查一下相关资料',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], {
        db,
        transcript: [],
        history: db.listSessionMessagesAfter(session.id, null),
        onTranscript: (messages) => db.setSessionTranscript(session.id, messages),
        memoryLayers: { settings: '', project: '', version: '', session: '' },
        knowledge: [
          hit(1, `知识一 ${'甲'.repeat(900)}`),
          hit(2, `知识一 ${'甲'.repeat(900)}`),
          hit(3, `知识三 ${'乙'.repeat(900)}`),
          hit(4, `知识四 ${'丙'.repeat(900)}`),
          hit(5, `知识五 ${'丁'.repeat(900)}`)
        ]
      })
      expect(result.text).toBe('QA_ANSWER')
      const transcript = db.getSessionTranscript(session.id) || []
      const query = transcript.find((message) => message.transcriptLayer === 'query')
      expect(query).toBeTruthy()
      expect(query!.content).toContain('DOC_1')
      // DOC_2 was a duplicate of DOC_1, so DOC_3 takes the second slot; only
      // three unique hits are included and the fourth/fifth are dropped.
      expect(query!.content).toContain('DOC_3')
      expect(query!.content).toContain('DOC_4')
      expect(query!.content).not.toContain('DOC_5')
      expect(query!.content).toContain('…')
      expect(query!.content.length).toBeLessThan(1800)
    } finally {
      db.close()
    }
  })

  it('spills an oversized real tool result and lets the model read it back by paged outputId', async () => {
    const mock = await startMockModel((_request, index) => index === 0
      ? { toolName: 'workbench_list_requirements', toolArgs: {} }
      : { content: '已读取并摘要。' })
    const db = createDb()
    try {
      const project = db.createProject({ name: '工具落盘项目' })
      const session = db.createSession(project.id, 'execute')
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      db.createRequirement(project.id, {
        title: '大需求',
        summary: `需求细节 ${'超长背景材料'.repeat(2500)}`,
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      const result = await runAgent({
        mode: 'execute',
        text: '列出当前需求',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key'
      }, [], [], {
        db,
        transcript: [],
        history: db.listSessionMessagesAfter(session.id, null),
        memoryLayers: { settings: '', project: '', version: '', session: '' },
        onTranscript: (messages) => db.setSessionTranscript(session.id, messages)
      })
      expect(result.text).toBe('已读取并摘要。')
      expect(mock.requests).toHaveLength(2)
      const transcript = db.getSessionTranscript(session.id) || []
      const toolMessage = transcript.find((message) => message.role === 'tool')
      expect(toolMessage?.content).toContain('【工具输出已落盘')
      expect(toolMessage!.content.length).toBeLessThan(2200)
      const outputId = toolMessage!.content.match(/outputId=([a-f0-9]{24})/)?.[1]
      expect(outputId).toBeTruthy()
      const wireToolMessage = mock.requests[1].messages?.find((message) => message.role === 'tool')
      expect(String(wireToolMessage?.content).length).toBeLessThan(2200)
      expect(String(wireToolMessage?.content)).toContain(`outputId=${outputId}`)

      const page = await executeWorkbenchTool(db, 'workbench_read_tool_output', { outputId, start: 0, maxChars: 2400 }) as {
        totalChars: number
        nextStart: number | null
        content: string
      }
      expect(page.totalChars).toBeGreaterThan(10000)
      expect(page.nextStart).toBe(2400)
      expect(page.content).toContain('大需求')
      let cursor: number | null = 0
      let reconstructed = ''
      while (cursor !== null) {
        const chunk = db.readToolOutput(outputId!, cursor, 2400)
        reconstructed += chunk.content
        cursor = chunk.nextStart
      }
      expect(reconstructed).toHaveLength(page.totalChars)
      expect(reconstructed).toContain('超长背景材料')
      expect(reconstructed).toContain('大需求')
    } finally {
      db.close()
    }
  })

  it('rebuilds the runtime layers after a compaction reset and keeps growing append-only', async () => {
    const mock = await startMockModel((request) => request.stream === false
      ? {
          content: 'COMPACT_SUMMARY',
          usage: {
            prompt_tokens: 500,
            completion_tokens: 20,
            total_tokens: 520,
            prompt_cache_hit_tokens: 400,
            prompt_cache_miss_tokens: 100
          }
        }
      : {
          content: 'AFTER_COMPACTION',
          usage: {
            prompt_tokens: 300,
            completion_tokens: 10,
            total_tokens: 310,
            prompt_cache_hit_tokens: 50,
            prompt_cache_miss_tokens: 250
          }
        })
    const db = createDb()
    try {
      const project = db.createProject({ name: '压缩后缓存项目' })
      const session = db.createSession(project.id, 'execute')
      const longHistory = `历史背景 ${'背景资料。'.repeat(400)}`
      const seeded: ChatCompletionMessage[] = [
        { role: 'system', content: 'STABLE_SYSTEM' },
        { role: 'user', content: `旧历史一 ${longHistory}` },
        { role: 'assistant', content: `旧历史二 ${longHistory}` },
        { role: 'user', content: `旧历史三 ${longHistory}` },
        { role: 'assistant', content: `旧历史四 ${longHistory}` }
      ]
      const snapshots: ChatCompletionMessage[][] = []
      const archivedBeforeReset: string[][] = []
      const recordedRequests: ModelRequestUsageInput[] = []
      const result = await runAgent({
        mode: 'execute',
        text: '继续',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: {
          ...modelConfig(mock.baseUrl),
          contextWindow: 4096,
          inputPricePer1M: 4,
          outputPricePer1M: 16,
          cacheHitInputPricePer1M: 1
        },
        apiKey: 'test-key'
      }, [], [], {
        db,
        transcript: seeded,
        onModelRequest: (record) => {
          recordedRequests.push(record)
          db.recordModelRequestUsage(project.id, session.id, record)
        },
        onTranscript: (messages) => {
          snapshots.push(messages)
          db.setSessionTranscript(session.id, messages)
        },
        onTranscriptArchive: (input) => {
          archivedBeforeReset.push(input.messages.map((message) => message.content))
        },
        memoryLayers: {
          settings: '',
          project: `PROJECT_AFTER_COMPACTION ${'长记忆。'.repeat(250)}`,
          version: '',
          session: ''
        }
      })
      expect(result.text).toBe('AFTER_COMPACTION')
      // The auxiliary summary call's usage is included in the turn total and
      // priced separately from uncached input.
      expect(result.usage).toMatchObject({
        promptTokens: 800,
        completionTokens: 30,
        totalTokens: 830,
        cachedPromptTokens: 450,
        cacheReported: true
      })
      expect(result.usage?.estimatedCost).toBeCloseTo(0.00233, 6)
      expect(recordedRequests.map((record) => record.kind)).toEqual(['compaction', 'conversation'])
      expect(recordedRequests[0]).toMatchObject({
        kind: 'compaction',
        mode: 'execute',
        promptTokens: 500,
        cachedPromptTokens: 400,
        cacheReported: true,
        compacted: true
      })
      expect(recordedRequests[1]).toMatchObject({
        kind: 'conversation',
        mode: 'execute',
        promptTokens: 300,
        cachedPromptTokens: 50,
        cacheReported: true,
        compacted: true
      })
      const storedLogs = db.getModelRequestUsage(session.id)
      expect(storedLogs.map((log) => log.kind)).toEqual(['conversation', 'compaction'])
      expect(storedLogs.every((log) => log.cacheReported && log.compacted)).toBe(true)
      expect(mock.requests.some((request) => request.stream === false)).toBe(true)
      const summaryRequest = mock.requests.find((request) => request.stream === false)
      const warmMessages = summaryRequest?.messages || []
      const firstStreamRequest = mock.requests.find((request) => request.stream === true)
      // The summarizer reuses the exact system head and tool catalog of the
      // routed conversation instead of sending a separate system prompt.
      expect(summaryRequest?.tools).toEqual(firstStreamRequest?.tools)
      expect((summaryRequest?.tools || []).length).toBeGreaterThan(0)
      expect(warmMessages[0]).toEqual(firstStreamRequest?.messages?.[0])
      expect(String(warmMessages[1]?.content)).toContain('旧历史一')
      expect(warmMessages.at(-1)?.role).toBe('user')
      expect(String(warmMessages.at(-1)?.content)).toContain('CONTEXT CHECKPOINT COMPACTION')
      const persisted = db.getSessionTranscript(session.id) || []
      expect(persisted[0]).toEqual(seeded[0])
      const summaryIndex = persisted.findIndex((message) => message.content.includes('<compacted-summary>'))
      expect(summaryIndex).toBeGreaterThan(0)
      expect(persisted[summaryIndex].content).toContain('COMPACT_SUMMARY')
      const projectIndex = persisted.findIndex((message) => message.transcriptLayer === 'project')
      expect(projectIndex).toBeGreaterThan(summaryIndex)
      expect(persisted[projectIndex].content).toContain('PROJECT_AFTER_COMPACTION')
      expect(persisted.some((message) => message.content.includes('旧历史一'))).toBe(false)
      expect(archivedBeforeReset.length).toBeGreaterThan(0)
      expect(archivedBeforeReset[0].some((content) => content.includes('旧历史一'))).toBe(true)
      expect(persisted.at(-1)).toMatchObject({ role: 'assistant', content: 'AFTER_COMPACTION' })
      expect(snapshots.length).toBeGreaterThan(1)
      const lastRequest = mock.requests.at(-1)?.messages || []
      expect(lastRequest).toHaveLength(persisted.length - 1)
      expect(lastRequest.at(-1)).toMatchObject({ role: 'user' })
    } finally {
      db.close()
    }
  })
})
