import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgent } from '../legacy/agent'
import { WorkspaceDatabase } from '../db'
import { executeWorkbenchTool } from '../tools'
import { buildAgentToolCatalog } from '../toolCatalog'
import { McpToolError, type McpManager } from '../legacy/mcp'
import type { McpToolInfo, ModelConfig, PendingAgentAction } from '../../shared/types'

const tempDirs: string[] = []
const servers: http.Server[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-pause-'))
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

interface MockReply {
  content?: string
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>
}

async function startMockModel(handler: (requestBody: Record<string, unknown>, index: number) => MockReply) {
  let index = 0
  const requests: Array<Record<string, unknown>> = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk.toString() })
    req.on('end', () => {
      const parsed = JSON.parse(body) as Record<string, unknown>
      requests.push(parsed)
      const next = handler(parsed, index)
      const currentIndex = index
      index += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (next.toolCalls?.length) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: next.toolCalls.map((call, callIndex) => ({
                index: callIndex,
                id: `call-${currentIndex}-${callIndex}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) }
              }))
            }
          }]
        })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: next.content || '' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 18, completion_tokens: 6, total_tokens: 24 } })}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { baseUrl: `http://127.0.0.1:${port}`, requests }
}

function modelConfig(baseUrl: string, extra: Partial<ModelConfig> = {}): ModelConfig {
  return { provider: 'deepseek', baseUrl, model: 'mock', hasApiKey: true, ...extra }
}

function resultFor(action: PendingAgentAction, raw: unknown): string {
  return action.kind === 'workbench'
    ? JSON.stringify({ ok: true, status: 'done', result: raw })
    : JSON.stringify({ ok: true, result: raw ?? '' })
}

describe('sandbox explicit pause and resume', () => {
  it('pauses at a P0 tool call, keeps the assistant tool_call out of the live transcript, and resumes from that boundary', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '暂停续跑项目' })
      const session = db.createSession(project.id, 'execute')
      const document = db.createDocument(project.id, { title: '待删除文档', type: '文档', content: '正文' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolCalls: [{ name: 'workbench_delete_document', args: { id: document.id } }] }
        : { content: '已删除文档。' })
      const runtimeBase = {
        db,
        sessionId: session.id,
        turnId: 'turn-pause-1',
        transcript: [] as Array<Record<string, unknown>>,
        onTranscript: (messages: unknown) => db.setSessionTranscript(session.id, messages as never),
        onModelRequest: (record: unknown) => db.recordModelRequestUsage(project.id, session.id, record as never)
      }
      const first = await runAgent({
        mode: 'execute',
        text: '删除文档',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key',
        turnId: 'turn-pause-1'
      }, [], [], { ...runtimeBase, transcript: db.getSessionTranscript(session.id) ?? [] })

      expect(first.pendingActions).toHaveLength(1)
      expect(first.paused?.turnId).toBe('turn-pause-1')
      expect(mock.requests).toHaveLength(1)
      expect(db.listDocuments(project.id)).toHaveLength(1)
      const storedAfterPause = db.getSessionTranscript(session.id) ?? []
      expect(storedAfterPause.at(-1)?.role).toBe('user')
      expect(storedAfterPause.some((message) => message.toolCalls?.length)).toBe(false)
      expect(first.paused?.iterations).toBe(1)
      expect(first.paused?.catalog?.hash).toBeTruthy()
      expect(db.getModelRequestUsage(session.id)[0]?.catalogHash).toBe(first.paused?.catalog?.hash)

      const action = first.pendingActions![0]
      const raw = await executeWorkbenchTool(db, action.name, action.args)
      const resumed = await runAgent({
        mode: 'execute',
        text: '',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key',
        turnId: 'turn-pause-1',
        resume: {
          state: first.paused!,
          resolvedResults: [{ toolCallId: action.toolCallId!, name: action.name, content: resultFor(action, raw) }]
        }
      }, [], [], { ...runtimeBase, transcript: db.getSessionTranscript(session.id) ?? [] })

      expect(resumed.paused).toBeUndefined()
      expect(resumed.text).toBe('已删除文档。')
      expect(mock.requests).toHaveLength(2)
      expect(db.listDocuments(project.id)).toHaveLength(0)
      const finalTranscript = db.getSessionTranscript(session.id) ?? []
      const assistantIndex = finalTranscript.findIndex((message) => message.role === 'assistant' && message.toolCalls?.length)
      expect(assistantIndex).toBeGreaterThan(0)
      expect(finalTranscript[assistantIndex + 1]).toMatchObject({ role: 'tool', toolCallId: action.toolCallId })
      expect(finalTranscript.at(-1)).toMatchObject({ role: 'assistant', content: '已删除文档。' })
      const secondRequest = mock.requests[1]
      const wireMessages = (secondRequest.messages || []) as Array<{ role?: string; tool_call_id?: string }>
      expect(wireMessages.some((message) => message.role === 'tool' && message.tool_call_id === action.toolCallId)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('keeps normal tool results from a mixed batch in the paused checkpoint until the P0 call is resolved', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '混合批次项目' })
      const session = db.createSession(project.id, 'execute')
      const document = db.createDocument(project.id, { title: '待删除文档', type: '文档', content: '正文' })
      const mock = await startMockModel((_body, index) => index === 0
        ? {
            toolCalls: [
              { name: 'workbench_create_document', args: { title: '普通写入', type: '文档', content: '新正文' } },
              { name: 'workbench_delete_document', args: { id: document.id } }
            ]
          }
        : { content: '混合批次已完成。' })
      const runtimeBase = {
        db,
        sessionId: session.id,
        turnId: 'turn-pause-2',
        onTranscript: (messages: unknown) => db.setSessionTranscript(session.id, messages as never)
      }
      const first = await runAgent({
        mode: 'execute',
        text: '创建新文档并删除旧文档',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key',
        turnId: 'turn-pause-2'
      }, [], [], { ...runtimeBase, transcript: db.getSessionTranscript(session.id) ?? [] })

      expect(first.paused?.toolOrder).toHaveLength(2)
      expect(first.pendingActions).toHaveLength(1)
      expect(first.paused?.completedResults).toHaveLength(1)
      expect(db.listDocuments(project.id).map((item) => item.title).sort()).toEqual(['普通写入', '待删除文档'].sort())
      const storedAfterPause = db.getSessionTranscript(session.id) ?? []
      expect(storedAfterPause.some((message) => message.toolCalls?.length)).toBe(false)
      expect(storedAfterPause.at(-1)?.role).toBe('user')

      const action = first.pendingActions![0]
      const raw = await executeWorkbenchTool(db, action.name, action.args)
      const resumed = await runAgent({
        mode: 'execute',
        text: '',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: modelConfig(mock.baseUrl),
        apiKey: 'test-key',
        turnId: 'turn-pause-2',
        resume: {
          state: first.paused!,
          resolvedResults: [{ toolCallId: action.toolCallId!, name: action.name, content: resultFor(action, raw) }]
        }
      }, [], [], { ...runtimeBase, transcript: db.getSessionTranscript(session.id) ?? [] })

      expect(resumed.paused).toBeUndefined()
      expect(resumed.text).toBe('混合批次已完成。')
      expect(db.listDocuments(project.id).map((item) => item.title)).toEqual(['普通写入'])
      const finalTranscript = db.getSessionTranscript(session.id) ?? []
      const assistantIndex = finalTranscript.findIndex((message) => message.role === 'assistant' && message.toolCalls?.length)
      const order = (finalTranscript[assistantIndex].toolCalls || []).map((call) => call.id)
      expect(finalTranscript.slice(assistantIndex + 1, assistantIndex + 3).map((message) => message.toolCallId)).toEqual(order)
      expect(finalTranscript[assistantIndex + 1]?.content).toContain('普通写入')
      expect(finalTranscript[assistantIndex + 2]?.toolCallId).toBe(action.toolCallId)
      expect(db.listDocuments(project.id)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('carries the per-turn iteration budget across a pause instead of resetting it', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '步数累计项目' })
      const session = db.createSession(project.id, 'execute')
      const document = db.createDocument(project.id, { title: '待删除文档', type: '文档', content: '正文' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolCalls: [{ name: 'workbench_delete_document', args: { id: document.id } }] }
        : { content: '不应发生的继续调用' })
      const runtime = {
        db,
        sessionId: session.id,
        turnId: 'turn-pause-3',
        onTranscript: (messages: unknown) => db.setSessionTranscript(session.id, messages as never)
      }
      const first = await runAgent({
        mode: 'execute',
        text: '删除文档',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: modelConfig(mock.baseUrl, { maxToolIterations: 1 }),
        apiKey: 'test-key',
        turnId: 'turn-pause-3'
      }, [], [], { ...runtime, transcript: db.getSessionTranscript(session.id) ?? [] })
      expect(first.paused?.iterations).toBe(1)
      const action = first.pendingActions![0]
      const raw = await executeWorkbenchTool(db, action.name, action.args)
      const resumed = await runAgent({
        mode: 'execute',
        text: '',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: modelConfig(mock.baseUrl, { maxToolIterations: 1 }),
        apiKey: 'test-key',
        turnId: 'turn-pause-3',
        resume: {
          state: first.paused!,
          resolvedResults: [{ toolCallId: action.toolCallId!, name: action.name, content: resultFor(action, raw) }]
        }
      }, [], [], { ...runtime, transcript: db.getSessionTranscript(session.id) ?? [] })
      expect(resumed.text).toContain('单轮安全上限')
      expect(mock.requests).toHaveLength(1)
    } finally {
      db.close()
    }
  })
})

function mcpTool(name: string, readOnly = true): McpToolInfo {
  return {
    serverId: 'srv',
    serverName: 'Fake MCP',
    name,
    description: `${name} tool`,
    readOnly,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
  }
}

describe('MCP tool catalog freeze and failure handling', () => {
  it('builds the same catalog bytes and hash regardless of connection/tool discovery order', () => {
    const a = mcpTool('alpha')
    const b = mcpTool('beta')
    const configA = buildAgentToolCatalog([], [
      { ...a, modelName: 'mcp__srv__alpha' },
      { ...b, modelName: 'mcp__srv__beta' }
    ])
    const configB = buildAgentToolCatalog([], [
      { ...b, modelName: 'mcp__srv__beta' },
      { ...a, modelName: 'mcp__srv__alpha' }
    ])
    expect(JSON.stringify(configA.definitions)).toBe(JSON.stringify(configB.definitions))
    expect(configA.hash).toBe(configB.hash)
    const changed = buildAgentToolCatalog([], [
      { ...a, description: 'changed', modelName: 'mcp__srv__alpha' },
      { ...b, modelName: 'mcp__srv__beta' }
    ])
    expect(changed.hash).not.toBe(configA.hash)
  })

  it('freezes MCP tool definitions and routes for the whole turn, applying connection changes only on the next turn', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'MCP 冻结项目' })
      const session = db.createSession(project.id, 'execute')
      const connected: McpToolInfo[] = [mcpTool('read')]
      let callCount = 0
      const fakeMcp = {
        listConnectedTools: () => connected.map((tool) => ({ ...tool })),
        callTool: async () => {
          callCount += 1
          connected.push(mcpTool('late'))
          return 'read-ok'
        }
      } as unknown as McpManager
      const mock = await startMockModel((_body, index) => {
        if (index === 0) return { toolCalls: [{ name: 'mcp__srv__read', args: { text: 'x' } }] }
        if (index === 1) return { content: '第一轮完成。' }
        return { content: '第二轮完成。' }
      })
      const common = {
        db,
        mcp: fakeMcp,
        sessionId: session.id,
        turnId: 'turn-mcp-1',
        onTranscript: (messages: unknown) => db.setSessionTranscript(session.id, messages as never),
        onModelRequest: (record: unknown) => db.recordModelRequestUsage(project.id, session.id, record as never)
      }
      const first = await runAgent({
        mode: 'execute', text: '读一下', sessionId: session.id, project, requirements: [],
        modelConfig: modelConfig(mock.baseUrl), apiKey: 'test-key', turnId: 'turn-mcp-1'
      }, [], [], { ...common, transcript: db.getSessionTranscript(session.id) ?? [] })
      expect(first.text).toBe('第一轮完成。')
      expect(callCount).toBe(1)
      expect(mock.requests).toHaveLength(2)
      const firstTools = mock.requests[0].tools as Array<{ function?: { name?: string } }>
      const secondTools = mock.requests[1].tools as Array<{ function?: { name?: string } }>
      expect(JSON.stringify(secondTools)).toBe(JSON.stringify(firstTools))
      expect(firstTools.some((tool) => tool.function?.name === 'mcp__srv__read')).toBe(true)
      expect(firstTools.some((tool) => tool.function?.name === 'mcp__srv__late')).toBe(false)

      const second = await runAgent({
        mode: 'execute', text: '再来一轮', sessionId: session.id, project, requirements: [],
        modelConfig: modelConfig(mock.baseUrl), apiKey: 'test-key', turnId: 'turn-mcp-2'
      }, [], [], { ...common, turnId: 'turn-mcp-2', transcript: db.getSessionTranscript(session.id) ?? [] })
      expect(second.text).toBe('第二轮完成。')
      const thirdTools = mock.requests[2].tools as Array<{ function?: { name?: string } }>
      expect(thirdTools.some((tool) => tool.function?.name === 'mcp__srv__late')).toBe(true)
      const logs = db.getModelRequestUsage(session.id)
      expect(logs).toHaveLength(3)
      expect(logs.every((log) => log.catalogHash)).toBe(true)
      // Newest first: turn-two request has the new catalog, the two turn-one requests share the old one.
      expect(logs[0].catalogHash).not.toBe(logs[1].catalogHash)
      expect(logs[1].catalogHash).toBe(logs[2].catalogHash)
    } finally {
      db.close()
    }
  })

  it('marks an unavailable MCP server for the rest of the turn, retries next turn, and audits failed and blocked calls', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'MCP 失败项目' })
      const session = db.createSession(project.id, 'execute')
      let attempts = 0
      const fakeMcp = {
        listConnectedTools: () => [mcpTool('read')],
        callTool: async () => {
          attempts += 1
          throw new McpToolError('MCP_SERVER_UNAVAILABLE', 'MCP 服务本轮不可用，下一条消息可重试', 'next_turn')
        }
      } as unknown as McpManager
      const mock = await startMockModel((_body, index) => {
        if (index < 2) return { toolCalls: [{ name: 'mcp__srv__read', args: { text: 'x' } }] }
        return { content: '服务暂时不可用。' }
      })
      const result = await runAgent({
        mode: 'execute', text: '读一下', sessionId: session.id, project, requirements: [],
        modelConfig: modelConfig(mock.baseUrl), apiKey: 'test-key', turnId: 'turn-mcp-fail'
      }, [], [], {
        db,
        mcp: fakeMcp,
        sessionId: session.id,
        turnId: 'turn-mcp-fail',
        transcript: db.getSessionTranscript(session.id) ?? [],
        onTranscript: (messages: unknown) => db.setSessionTranscript(session.id, messages as never)
      })
      expect(result.text).toBe('服务暂时不可用。')
      expect(attempts).toBe(1)
      expect(mock.requests).toHaveLength(3)
      const audits = db.listMcpAudit(project.id)
      expect(audits.map((entry) => entry.status).sort()).toEqual(['blocked', 'error'])
      expect(audits.every((entry) => entry.errorCode === 'MCP_SERVER_UNAVAILABLE')).toBe(true)
      expect(audits.every((entry) => entry.turnId === 'turn-mcp-fail' && entry.sessionId === session.id)).toBe(true)
      expect(audits.map((entry) => entry.step).sort()).toEqual([1, 2])
      expect(audits.every((entry) => Boolean(entry.toolCallId))).toBe(true)
      const lastToolMessage = (() => {
        const transcript = db.getSessionTranscript(session.id) ?? []
        return transcript.filter((message) => message.role === 'tool').at(-1)
      })()
      expect(lastToolMessage?.content).toContain('MCP_SERVER_UNAVAILABLE')
      expect(lastToolMessage?.content).toContain('下一条消息可重试')
    } finally {
      db.close()
    }
  })
})

describe('transcript volume protection', () => {
  it('archives the pre-compaction transcript as content-addressed gzip without duplicating the same content', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '归档项目' })
      const session = db.createSession(project.id, 'execute')
      const messages = [
        { role: 'system', content: 'SYSTEM' },
        { role: 'user', content: `旧历史 ${'材料'.repeat(1000)}` },
        { role: 'assistant', content: '旧回答' }
      ]
      const first = db.archiveTranscript(session.id, { messages, model: 'mock', reason: 'compaction-threshold' })
      expect(first).toBeTruthy()
      expect(first!.bytes).toBeGreaterThan(1000)
      expect(fs.existsSync(first!.path)).toBe(true)
      const restored = JSON.parse(gunzipSync(fs.readFileSync(first!.path)).toString('utf8')) as unknown[]
      expect(restored).toHaveLength(3)
      const second = db.archiveTranscript(session.id, { messages, model: 'mock', reason: 'compaction-threshold' })
      expect(second!.id).toBe(first!.id)
      expect(db.listTranscriptArchives(session.id)).toHaveLength(1)
      expect(db.listTranscriptArchives(session.id)[0]?.filePath).toContain('.workbench/sessions/')
    } finally {
      db.close()
    }
  })

  it('removes only spilled tool outputs that are no longer referenced by a transcript', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '清理项目' })
      const session = db.createSession(project.id, 'execute')
      const referenced = db.spillToolOutput(`引用内容 ${'甲'.repeat(200)}`)
      const orphan = db.spillToolOutput(`孤儿内容 ${'乙'.repeat(200)}`)
      db.setSessionTranscript(session.id, [{
        role: 'tool',
        toolCallId: 'call-1',
        content: `【工具输出已落盘】outputId=${referenced.id}`
      }])
      const first = db.cleanupUnreferencedToolOutputs()
      expect(first).toEqual({ removed: 1, kept: 1 })
      expect(fs.existsSync(referenced.path)).toBe(true)
      expect(fs.existsSync(orphan.path)).toBe(false)
      // An archive reference also pins a file.
      const archivedOnly = db.spillToolOutput(`归档引用 ${'丙'.repeat(200)}`)
      db.archiveTranscript(session.id, {
        messages: [{ role: 'tool', content: `outputId=${archivedOnly.id}` }],
        reason: 'test'
      })
      expect(db.cleanupUnreferencedToolOutputs()).toEqual({ removed: 0, kept: 2 })
    } finally {
      db.close()
    }
  })
})
