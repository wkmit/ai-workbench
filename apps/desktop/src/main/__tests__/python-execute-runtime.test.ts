import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceDatabase } from '../db'
import { onPythonSidecarEvent, pythonRequest, sendPythonHostResponse, stopPythonSidecar } from '../pythonSidecar'
import type { PendingAgentAction, PausedTurnRecord, PausedTurnState } from '../../shared/types'

const tempDirs: string[] = []
const servers: http.Server[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-execute-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

interface MockRequest {
  stream?: boolean
  messages?: Array<{ role?: string; content?: string; tool_call_id?: string; tool_calls?: unknown[] }>
  [key: string]: unknown
}
interface MockReply {
  content?: string
  toolCalls?: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_cache_hit_tokens?: number }
}

async function startModel(handler: (body: MockRequest, index: number) => MockReply) {
  const requests: MockRequest[] = []
  let index = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk.toString() })
    req.on('end', () => {
      const parsed = JSON.parse(body) as MockRequest
      requests.push(parsed)
      const reply = handler(parsed, index)
      index += 1
      if (parsed.stream === false) {
        const data = JSON.stringify({
          choices: [{ message: { content: reply.content || '' }, finish_reason: 'stop' }],
          usage: reply.usage || { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(data)
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (reply.toolCalls?.length) {
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: reply.toolCalls.map((call, callIndex) => ({
            index: callIndex, id: call.id || `call-${index}-${callIndex}`, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) }
          })) }, finish_reason: 'tool_calls' }],
          usage: reply.usage || { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        })}\n\n`)
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.content || '' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: reply.usage || { prompt_tokens: 18, completion_tokens: 6, total_tokens: 24 }
        })}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests }
}

function executePayload(db: WorkspaceDatabase, project: ReturnType<WorkspaceDatabase['createProject']>, sessionId: string, input: string, overrides: Record<string, unknown> = {}) {
  return {
    config: {
      provider: 'deepseek', baseUrl: overrides.baseUrl, model: 'mock-stream', contextWindow: overrides.contextWindow || 128000,
      maxToolIterations: 8, inputPricePer1M: 2, outputPricePer1M: 4, hasApiKey: true
    },
    apiKey: 'test-key', sessionId, turnId: overrides.turnId || `turn-${Date.now()}`,
    allowWrite: true, flowCards: [],
    state: {
      mode: 'execute', input, projectId: project.id, projectName: project.name,
      projectSummary: project.summary, projectStage: project.stage,
      versionText: '', requirementText: '', flowText: ''
    },
    runtime: {
      skills: db.listSkills(project.id), knowledge: [],
      memoryLayers: { settings: '', project: '', version: '', session: '' },
      history: [], transcript: db.getSessionTranscript(sessionId) ?? [],
      contextRequirementId: undefined, sessionSummary: ''
    }
  }
}

function dbPath(db: WorkspaceDatabase): string {
  return path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
}

afterEach(async () => {
  stopPythonSidecar()
  for (const server of servers.splice(0)) server.close()
  await new Promise((resolve) => setTimeout(resolve, 150))
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* Windows sqlite handle */ }
  }
})

describe('Python execute main runtime', () => {
  it('executes a regular write in the Python loop, refreshes knowledge and writes the audit trail', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'Python 常规写入项目' })
      const session = db.createSession(project.id, 'execute')
      const model = await startModel((body) => {
        if ((body.messages || []).some((message) => message.role === 'tool')) {
          return { content: '已创建会议文档。', usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 } }
        }
        return {
          toolCalls: [{ id: 'call_write', name: 'workbench_create_document', arguments: { title: '常规写入文档', type: '会议', content: '写入正文' } }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }
        }
      })
      const response = await pythonRequest<{
        result?: { text: string; stoppedReason: string; messages: Array<Record<string, unknown>>; usage: { totalTokens: number } }
        pausedState?: unknown
      }>(dbPath(db), 'agent_run_context', executePayload(db, project, session.id, '创建一份会议文档', { baseUrl: model.baseUrl, turnId: 'turn-write' }), 30000)
      expect(response?.pausedState).toBeUndefined()
      expect(response?.result?.stoppedReason).toBe('final')
      expect(response?.result?.text).toBe('已创建会议文档。')
      expect(response?.result?.usage.totalTokens).toBe(63)
      const created = db.listDocuments(project.id).find((doc) => doc.title === '常规写入文档')
      expect(created).toMatchObject({ type: '会议', content: '写入正文' })
      expect(created?.folderId).toBeTruthy()
      const audits = db.listMcpAudit(project.id)
      expect(audits[0]).toMatchObject({
        serverId: 'workbench', toolName: 'workbench_create_document', sessionId: session.id,
        turnId: 'turn-write', step: 1, status: 'ok'
      })
      expect(audits[0].result).toContain('常规写入文档')
      const transcript = db.getSessionTranscript(session.id) || []
      expect(transcript.at(-2)).toMatchObject({ role: 'tool', toolCallId: 'call_write' })
      expect(transcript.at(-1)).toMatchObject({ role: 'assistant', content: '已创建会议文档。' })
      expect(db.getModelRequestUsage(session.id)).toHaveLength(2)
      db.addMessage(session.id, 'user', '创建一份会议文档', 'execute')
      db.addMessage(session.id, 'assistant', '已创建会议文档。', 'execute')
      const refreshed = await pythonRequest<{ memory?: { id: string; layer: string; kind: string; sourceId: string; content: string; versionId: string | null } }>(
        dbPath(db), 'refresh_session_memory', {
          projectId: project.id, sessionId: session.id, versionId: project.currentVersionId,
          businessUnitId: db.listVersions(project.id)[0]?.businessUnitId
        }, 10000
      )
      expect(refreshed?.memory).toMatchObject({
        layer: 'session', kind: 'session_context', sourceId: session.id, versionId: project.currentVersionId
      })
      expect(refreshed?.memory?.content).toContain('当前任务：创建一份会议文档')
      expect(refreshed?.memory?.content).toContain('最近回复结论：\n\n已创建会议文档。')
      expect(db.listMemoryItems(project.id, { layer: 'session' }).some((item) => item.id === refreshed?.memory?.id)).toBe(true)
    } finally {
      db.close()
    }
  }, 60000)

  it('appends a new user turn to the stored transcript and records every provider request', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '运行时用量项目' })
      const session = db.createSession(project.id, 'execute')
      const model = await startModel((_body, index) => ({
        content: index === 0 ? '回答一' : '回答二',
        usage: { prompt_tokens: 100 + index * 10, completion_tokens: 20 + index, total_tokens: 120 + index * 11, prompt_cache_hit_tokens: index === 0 ? 40 : 0 }
      }))
      const first = await pythonRequest<{
        result?: { text: string; messages: Array<{ role: string; content: string }>; usage: { totalTokens: number } }
        catalog?: { hash: string; formatVersion: number }
      }>(dbPath(db), 'agent_run_context', executePayload(db, project, session.id, '你好', { baseUrl: model.baseUrl, turnId: 'turn-a' }), 20000)
      expect(first?.result?.text).toBe('回答一')
      expect(first?.result?.usage.totalTokens).toBe(120)
      expect(db.getSessionTranscript(session.id)?.at(-1)).toMatchObject({ role: 'assistant', content: '回答一' })
      const firstRequests = db.getModelRequestUsage(session.id)
      expect(firstRequests).toHaveLength(1)
      expect(firstRequests[0]).toMatchObject({
        provider: 'deepseek', model: 'mock-stream', kind: 'conversation', mode: 'execute', stepIndex: 1,
        promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedPromptTokens: 40, cacheReported: true,
        compacted: false, catalogHash: first?.catalog?.hash, catalogFormatVersion: 1
      })
      expect(firstRequests[0].estimatedCost).toBeCloseTo((60 * 2 + 40 * 2 + 20 * 4) / 1_000_000, 6)

      const second = await pythonRequest<{
        result?: { text: string; messages: Array<{ role: string; content: string }>; usage: { totalTokens: number } }
        catalog?: { hash: string }
      }>(dbPath(db), 'agent_run_context', executePayload(db, project, session.id, '第二问', { baseUrl: model.baseUrl, turnId: 'turn-b' }), 20000)
      expect(second?.result?.text).toBe('回答二')
      const secondWire = model.requests[1].messages || []
      expect(secondWire.some((message) => message.role === 'user' && message.content === '你好')).toBe(true)
      expect(secondWire.some((message) => message.role === 'assistant' && message.content === '回答一')).toBe(true)
      expect(secondWire.at(-1)).toMatchObject({ role: 'user', content: '第二问' })
      const finalTranscript = db.getSessionTranscript(session.id) || []
      expect(finalTranscript.some((message) => message.role === 'user' && message.content === '第二问')).toBe(true)
      expect(finalTranscript.at(-1)).toMatchObject({ role: 'assistant', content: '回答二' })
      const requests = db.getModelRequestUsage(session.id)
      expect(requests).toHaveLength(2)
      expect(requests[0]).toMatchObject({ kind: 'conversation', stepIndex: 1, promptTokens: 110, completionTokens: 21 })
      expect(requests[0].compacted).toBe(false)
      expect(requests[0].catalogHash).toBe(second?.catalog?.hash)
      expect(requests[1].catalogHash).toBe(first?.catalog?.hash)
    } finally {
      db.close()
    }
  }, 60000)

  it('compacts oversized history, re-injects runtime layers and persists per-request compaction usage/archive', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '压缩项目', summary: '压缩验证摘要' })
      const session = db.createSession(project.id, 'execute')
      const oldMessages: Array<Record<string, unknown>> = [{ role: 'system', content: 'stable-system-prefix' }]
      for (let index = 0; index < 30; index += 1) {
        oldMessages.push({
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: `历史消息 ${index} ${'很长的历史内容'.repeat(60)}`
        })
      }
      db.setSessionTranscript(session.id, oldMessages as never)
      const model = await startModel((body) => {
        if (body.stream === false) return { content: '压缩摘要：保留关键结论与待办', usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } }
        return { content: '压缩后回答', usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }
      })
      const payload = executePayload(db, project, session.id, '继续处理最新问题', { baseUrl: model.baseUrl, contextWindow: 4096, turnId: 'turn-compact' })
      payload.state.versionText = 'v1.0'
      payload.state.requirementText = 'REQ-1 演示需求'
      payload.runtime.memoryLayers = { settings: '设定', project: '项目记忆', version: '版本记忆', session: '会话任务' }
      ;(payload.runtime as Record<string, unknown>).knowledge = [{ documentTitle: '规范', chunkIndex: 0, score: 0.9, content: '关于继续处理最新问题的证据' }]
      const response = await pythonRequest<{
        result?: { text: string; messages: Array<Record<string, unknown>>; usage: { totalTokens: number; promptTokens: number } }
        catalog?: { hash: string }
      }>(dbPath(db), 'agent_run_context', payload, 20000)
      expect(response?.result?.text).toBe('压缩后回答')
      expect(model.requests.some((request) => request.stream === false)).toBe(true)
      const conversationRequests = model.requests.filter((request) => request.stream !== false)
      expect(conversationRequests).toHaveLength(1)
      const wire = conversationRequests[0].messages || []
      expect(wire[1].content).toContain('<compacted-summary>')
      expect(wire[1].content).toContain('压缩摘要：保留关键结论与待办')
      expect(wire.some((message) => message.role === 'user' && message.content === '继续处理最新问题')).toBe(true)

      const requests = db.getModelRequestUsage(session.id)
      expect(requests).toHaveLength(2)
      expect(requests[0]).toMatchObject({
        kind: 'conversation', mode: 'execute', promptTokens: 30, completionTokens: 10, totalTokens: 40,
        compacted: true, catalogHash: response?.catalog?.hash
      })
      expect(requests[1]).toMatchObject({
        kind: 'compaction', mode: 'execute', promptTokens: 1000, completionTokens: 50, totalTokens: 1050,
        compacted: true, catalogHash: response?.catalog?.hash
      })
      expect(requests[0].estimatedCost).toBeCloseTo((30 * 2 + 10 * 4) / 1_000_000, 6)
      expect(requests[1].estimatedCost).toBeCloseTo((1000 * 2 + 50 * 4) / 1_000_000, 6)
      expect(response?.result?.usage.totalTokens).toBe(1090)

      const transcript = db.getSessionTranscript(session.id) || []
      expect((transcript[1].content as string)).toContain('压缩摘要：保留关键结论与待办')
      expect(transcript.at(-1)).toMatchObject({ role: 'assistant', content: '压缩后回答' })
      const layerKeys = transcript.map((message) => message.transcriptLayer).filter(Boolean)
      for (const required of ['mode', 'settings', 'skills', 'project', 'version', 'requirement', 'session', 'query']) {
        expect(layerKeys).toContain(required)
      }
      const archives = db.listTranscriptArchives(session.id)
      expect(archives.length).toBeGreaterThan(0)
      expect(archives[0].reason).toBe('compaction-threshold')
      const archiveFile = path.join(db.getWorkspacePath(), archives[0].filePath)
      const archivedMessages = JSON.parse(gunzipSync(fs.readFileSync(archiveFile)).toString('utf8')) as Array<Record<string, unknown>>
      expect(archivedMessages.length).toBeGreaterThan(30)
      expect(archivedMessages[0].content).toBe('stable-system-prefix')
    } finally {
      db.close()
    }
  }, 60000)

  for (const decision of ['confirm', 'reject'] as const) {
    it(`pauses a P0 delete and resumes the exact boundary after sandbox ${decision}`, async () => {
      const db = createDb()
      try {
        const project = db.createProject({ name: `暂停-${decision}` })
        const session = db.createSession(project.id, 'execute')
        const document = db.createDocument(project.id, { title: '待删除文档', type: '文档', content: '正文' })
        const model = await startModel((body) => {
          const hasToolResult = (body.messages || []).some((message) => message.role === 'tool')
          if (!hasToolResult) {
            return { toolCalls: [{ id: 'call_p0_delete', name: 'workbench_delete_document', arguments: { id: document.id } }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }
          }
          return { content: decision === 'confirm' ? '已删除文档。' : '已取消删除。', usage: { prompt_tokens: 18, completion_tokens: 6, total_tokens: 24 } }
        })
        const first = await pythonRequest<{
          result?: { stoppedReason: string; messages: Array<Record<string, unknown>> }
          pausedState?: PausedTurnState & { runtime?: string }
          pendingActions?: PendingAgentAction[]
          catalog?: { hash: string }
        }>(dbPath(db), 'agent_run_context', executePayload(db, project, session.id, '删除文档', { baseUrl: model.baseUrl, turnId: `turn-${decision}` }), 20000)
        expect(first?.result?.stoppedReason).toBe('paused')
        expect(first?.pausedState?.runtime).toBe('python')
        expect(first?.pendingActions?.[0]).toMatchObject({
          kind: 'workbench', name: 'workbench_delete_document', risk: 'P0', toolCallId: 'call_p0_delete', args: { id: document.id }
        })
        expect(db.listDocuments(project.id)).toHaveLength(1)
        const storedAfterPause = db.getSessionTranscript(session.id) || []
        expect(storedAfterPause.at(-1)?.role).toBe('user')
        expect(storedAfterPause.some((message) => Array.isArray(message.toolCalls))).toBe(false)

        const paused: PausedTurnRecord = {
          state: first!.pausedState!, resolvedResults: [], pendingActions: first!.pendingActions!,
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        }
        db.setPausedTurn(session.id, paused)
        let resolvedContent = ''
        if (decision === 'confirm') {
          const raw = await pythonRequest<{ result: unknown }>(dbPath(db), 'agent_tool_execute', {
            name: 'workbench_delete_document', args: { id: document.id }
          }, 20000)
          expect(raw?.result).toMatchObject({ deleted: true, id: document.id })
          resolvedContent = JSON.stringify({ ok: true, status: 'done', result: raw?.result })
        } else {
          resolvedContent = JSON.stringify({ ok: false, error: '用户拒绝执行该 P0 操作', errorCode: 'USER_REJECTED' })
        }
        const resolved = [{ toolCallId: 'call_p0_delete', name: 'workbench_delete_document', content: resolvedContent }]
        db.setPausedTurn(session.id, { ...paused, resolvedResults: resolved, updatedAt: new Date().toISOString() })

        const resumed = await pythonRequest<{
          result?: { text: string; messages: Array<Record<string, unknown>>; stoppedReason: string }
          pausedState?: unknown
        }>(dbPath(db), 'agent_resume_context', payloadForResume(db, project, session.id, first!.pausedState!, resolved, model.baseUrl), 20000)
        expect(resumed?.pausedState).toBeUndefined()
        expect(resumed?.result?.stoppedReason).toBe('final')
        expect(resumed?.result?.text).toBe(decision === 'confirm' ? '已删除文档。' : '已取消删除。')
        expect(db.listDocuments(project.id)).toHaveLength(decision === 'confirm' ? 0 : 1)
        const finalTranscript = db.getSessionTranscript(session.id) || []
        const assistantIndex = finalTranscript.findIndex((message) => Array.isArray(message.toolCalls))
        expect(assistantIndex).toBeGreaterThan(0)
        expect(finalTranscript[assistantIndex + 1]).toMatchObject({ role: 'tool', toolCallId: 'call_p0_delete' })
        if (decision === 'reject') expect(finalTranscript[assistantIndex + 1].content).toContain('USER_REJECTED')
        else expect(finalTranscript[assistantIndex + 1].content).toContain('"deleted":true')
        expect(finalTranscript.at(-1)).toMatchObject({ role: 'assistant', content: decision === 'confirm' ? '已删除文档。' : '已取消删除。' })
        const secondWire = model.requests[1].messages || []
        expect(secondWire.some((message) => message.role === 'assistant' && Array.isArray(message.tool_calls))).toBe(true)
        expect(secondWire.some((message) => message.role === 'tool' && message.tool_call_id === 'call_p0_delete')).toBe(true)
        const usage = db.getModelRequestUsage(session.id)
        expect(usage).toHaveLength(2)
        expect(usage[0]).toMatchObject({ kind: 'conversation', stepIndex: 2, promptTokens: 18, completionTokens: 6 })
        expect(usage[1]).toMatchObject({ kind: 'conversation', stepIndex: 1, promptTokens: 12, completionTokens: 4, catalogHash: first?.catalog?.hash })
        db.clearPausedTurn(session.id)
      } finally {
        db.close()
      }
    }, 60000)
  }

  it('freezes connected MCP tools in the Python catalog, bridges read-only calls to the Electron host and audits results', async () => {
    const db = createDb()
    const unsubscribe: Array<() => void> = []
    try {
      const project = db.createProject({ name: 'Python MCP 读取项目' })
      const session = db.createSession(project.id, 'execute')
      const model = await startModel((body, index) => {
        if (index === 0) {
          return {
            toolCalls: [{ id: 'call_mcp_read', name: 'mcp__srv__read', arguments: { text: 'x' } }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
          }
        }
        return {
          content: index === 1 ? '第一轮完成。' : '第二轮完成。',
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }
        }
      })
      const hostCalls: Array<Record<string, unknown>> = []
      unsubscribe.push(onPythonSidecarEvent(({ event, payload }) => {
        if (event !== 'agent:mcp_call') return
        const call = payload as Record<string, unknown>
        hostCalls.push(call)
        sendPythonHostResponse(String(call.requestId), { ok: true, result: 'read-ok' })
      }))
      const payload = executePayload(db, project, session.id, '读一下 MCP', { baseUrl: model.baseUrl, turnId: 'turn-mcp-read' })
      ;(payload as Record<string, unknown>).mcpTools = [mcpTool('read', true), mcpTool('write', false)]
      const response = await pythonRequest<{
        result?: { text: string; stoppedReason: string }
        pausedState?: unknown
        catalog?: { hash: string; routes: Record<string, { serverId: string; toolName: string; readOnly: boolean }> }
      }>(dbPath(db), 'agent_run_context', payload, 30000)
      expect(response?.pausedState).toBeUndefined()
      expect(response?.result).toMatchObject({ text: '第一轮完成。', stoppedReason: 'final' })
      expect(response?.catalog?.routes['mcp__srv__read']).toMatchObject({ serverId: 'srv', toolName: 'read', readOnly: true })
      expect(hostCalls).toHaveLength(1)
      expect(hostCalls[0]).toMatchObject({ serverId: 'srv', toolName: 'read', args: { text: 'x' }, turnId: 'turn-mcp-read' })
      const toolNames = (request: MockRequest) => ((request.tools || []) as Array<{ function?: { name?: string } }>)
        .map((tool) => tool.function?.name)
      expect(toolNames(model.requests[0])).toContain('mcp__srv__read')
      expect(toolNames(model.requests[0])).toContain('mcp__srv__write')
      expect(toolNames(model.requests[1])).toEqual(toolNames(model.requests[0]))
      const transcript = db.getSessionTranscript(session.id) || []
      const toolMessage = transcript.find((message) => message.role === 'tool' && message.toolCallId === 'call_mcp_read')
      expect(JSON.parse(String(toolMessage?.content))).toEqual({ ok: true, result: 'read-ok' })
      expect(db.listMcpAudit(project.id)[0]).toMatchObject({
        serverId: 'srv', serverName: 'Fake MCP', toolName: 'read', status: 'ok', sessionId: session.id,
        turnId: 'turn-mcp-read', step: 1, toolCallId: 'call_mcp_read', result: 'read-ok'
      })
      const firstTurnRequests = db.getModelRequestUsage(session.id)
      expect(firstTurnRequests).toHaveLength(2)
      expect(firstTurnRequests.every((log) => log.catalogHash === response?.catalog?.hash)).toBe(true)

      const secondPayload = executePayload(db, project, session.id, '第二轮 MCP', { baseUrl: model.baseUrl, turnId: 'turn-mcp-next' })
      ;(secondPayload as Record<string, unknown>).mcpTools = [mcpTool('read', true), mcpTool('write', false), mcpTool('late', true)]
      const second = await pythonRequest<{ result?: { text: string }; catalog?: { hash: string } }>(
        dbPath(db), 'agent_run_context', secondPayload, 30000
      )
      expect(second?.result?.text).toBe('第二轮完成。')
      expect(toolNames(model.requests[2])).toContain('mcp__srv__late')
      const allLogs = db.getModelRequestUsage(session.id)
      expect(allLogs).toHaveLength(3)
      expect(allLogs[0].catalogHash).toBe(second?.catalog?.hash)
      expect(allLogs[0].catalogHash).not.toBe(response?.catalog?.hash)
    } finally {
      for (const off of unsubscribe) off()
      db.close()
    }
  }, 60000)

  it('pauses an MCP write in Python and resumes from the original tool call after sandbox resolution', async () => {
    const db = createDb()
    const unsubscribe: Array<() => void> = []
    try {
      const project = db.createProject({ name: 'Python MCP 写入项目' })
      const session = db.createSession(project.id, 'execute')
      const model = await startModel((body) => {
        const hasResult = (body.messages || []).some((message) => message.role === 'tool' && message.tool_call_id === 'call_mcp_write')
        if (hasResult) return { content: 'MCP 写入完成。', usage: { prompt_tokens: 18, completion_tokens: 6, total_tokens: 24 } }
        return {
          toolCalls: [{ id: 'call_mcp_write', name: 'mcp__srv__mutate', arguments: { value: 1 } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
        }
      })
      const hostCalls: Array<Record<string, unknown>> = []
      unsubscribe.push(onPythonSidecarEvent(({ event, payload }) => {
        if (event === 'agent:mcp_call') hostCalls.push(payload as Record<string, unknown>)
      }))
      const payload = executePayload(db, project, session.id, '写一下 MCP', { baseUrl: model.baseUrl, turnId: 'turn-mcp-write' })
      ;(payload as Record<string, unknown>).mcpTools = [mcpTool('mutate', false)]
      const first = await pythonRequest<{
        result?: { stoppedReason: string; messages: Array<Record<string, unknown>> }
        pausedState?: PausedTurnState
        pendingActions?: PendingAgentAction[]
        catalog?: { hash: string }
      }>(dbPath(db), 'agent_run_context', payload, 30000)
      expect(first?.result?.stoppedReason).toBe('paused')
      expect(first?.pendingActions?.[0]).toMatchObject({
        kind: 'mcp', name: 'mcp__srv__mutate', serverId: 'srv', toolName: 'mutate', risk: 'P0',
        toolCallId: 'call_mcp_write', args: { value: 1 }
      })
      expect(String(first?.pendingActions?.[0].title)).toContain('执行 MCP Fake MCP / mutate')
      expect(hostCalls).toHaveLength(0)
      expect(first?.pausedState?.catalog?.hash).toBe(first?.catalog?.hash)
      const storedAtPause = db.getSessionTranscript(session.id) || []
      expect(storedAtPause.at(-1)?.role).toBe('user')
      expect(storedAtPause.some((message) => Array.isArray(message.toolCalls))).toBe(false)

      const resolved = [{
        toolCallId: 'call_mcp_write', name: 'mcp__srv__mutate',
        content: JSON.stringify({ ok: true, result: 'write-ok' })
      }]
      const resumed = await pythonRequest<{
        result?: { text: string; stoppedReason: string }
        pausedState?: unknown
      }>(dbPath(db), 'agent_resume_context', payloadForResume(db, project, session.id, first!.pausedState!, resolved, model.baseUrl), 30000)
      expect(resumed?.pausedState).toBeUndefined()
      expect(resumed?.result).toMatchObject({ text: 'MCP 写入完成。', stoppedReason: 'final' })
      expect(hostCalls).toHaveLength(0)
      const finalTranscript = db.getSessionTranscript(session.id) || []
      const assistantIndex = finalTranscript.findIndex((message) => Array.isArray(message.toolCalls))
      expect(finalTranscript[assistantIndex + 1]).toMatchObject({
        role: 'tool', toolCallId: 'call_mcp_write', content: JSON.stringify({ ok: true, result: 'write-ok' })
      })
      expect(finalTranscript.at(-1)).toMatchObject({ role: 'assistant', content: 'MCP 写入完成。' })
      const requests = db.getModelRequestUsage(session.id)
      expect(requests).toHaveLength(2)
      expect(requests[0].catalogHash).toBe(first?.catalog?.hash)
      expect(requests[1].catalogHash).toBe(first?.catalog?.hash)
    } finally {
      for (const off of unsubscribe) off()
      db.close()
    }
  }, 60000)

  it('blocks an unavailable MCP server for the rest of the Python turn and audits failed and blocked calls', async () => {
    const db = createDb()
    const unsubscribe: Array<() => void> = []
    try {
      const project = db.createProject({ name: 'Python MCP 失败项目' })
      const session = db.createSession(project.id, 'execute')
      const model = await startModel((_body, index) => {
        if (index < 2) {
          return {
            toolCalls: [{ id: `call_mcp_fail_${index + 1}`, name: 'mcp__srv__read', arguments: { text: 'x' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
          }
        }
        return { content: '服务暂时不可用。', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
      })
      let hostCalls = 0
      unsubscribe.push(onPythonSidecarEvent(({ event, payload }) => {
        if (event !== 'agent:mcp_call') return
        hostCalls += 1
        sendPythonHostResponse(String((payload as Record<string, unknown>).requestId), {
          ok: false, error: 'MCP 服务本轮不可用，下一条消息可重试', errorCode: 'MCP_SERVER_UNAVAILABLE', retryScope: 'next_turn'
        })
      }))
      const payload = executePayload(db, project, session.id, '连续读取两次', { baseUrl: model.baseUrl, turnId: 'turn-mcp-fail' })
      ;(payload as Record<string, unknown>).mcpTools = [mcpTool('read', true)]
      const response = await pythonRequest<{ result?: { text: string; stoppedReason: string } }>(
        dbPath(db), 'agent_run_context', payload, 30000
      )
      expect(response?.result).toMatchObject({ text: '服务暂时不可用。', stoppedReason: 'final' })
      expect(hostCalls).toBe(1)
      expect(model.requests).toHaveLength(3)
      const audits = db.listMcpAudit(project.id)
      expect(audits.map((entry) => entry.status).sort()).toEqual(['blocked', 'error'])
      expect(audits.every((entry) => entry.errorCode === 'MCP_SERVER_UNAVAILABLE')).toBe(true)
      expect(audits.every((entry) => entry.turnId === 'turn-mcp-fail' && entry.sessionId === session.id)).toBe(true)
      expect(audits.map((entry) => entry.step).sort()).toEqual([1, 2])
      expect(audits.every((entry) => Boolean(entry.toolCallId))).toBe(true)
      const transcript = db.getSessionTranscript(session.id) || []
      const toolMessages = transcript.filter((message) => message.role === 'tool')
      expect(toolMessages).toHaveLength(2)
      expect(String(toolMessages[0].content)).toContain('MCP_SERVER_UNAVAILABLE')
      expect(String(toolMessages[1].content)).toContain('本轮已标记为不可用')
      expect(String(toolMessages[1].content)).toContain('下一条消息可重试')
    } finally {
      for (const off of unsubscribe) off()
      db.close()
    }
  }, 60000)

  it('runs a multi-step workflow in Python, persists run logs and aggregates model usage', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'Python 工作流项目' })
      const workflow = db.createWorkflow(project.id, {
        name: '双步写作', description: '先整理要点再生成初稿', steps: ['整理要点', '生成初稿'],
        enabled: true, triggerType: 'manual', triggerTime: ''
      })
      const model = await startModel((_body, index) => ({
        content: `输出${index + 1}`,
        usage: {
          prompt_tokens: 10 + index, completion_tokens: 2 + index, total_tokens: 12 + index * 2,
          prompt_cache_hit_tokens: index === 0 ? 4 : 0
        }
      }))
      const config = {
        provider: 'ollama', model: 'workflow-mock', baseUrl: model.baseUrl,
        inputPricePer1M: 2, outputPricePer1M: 4
      }
      const response = await pythonRequest<{
        result?: {
          run: { id: string; workflowId: string; workflowName: string; input: string; output: string; steps: Array<{ step: string; output: string }>; status: string; createdAt: string }
          usage: { promptTokens: number; completionTokens: number; totalTokens: number; estimatedCost: number; cachedPromptTokens: number; cacheReported: boolean }
        }
        handled?: boolean; error?: string
      }>(dbPath(db), 'run_workflow', {
        projectId: project.id, workflowId: workflow.id, input: '编写产品说明', config, apiKey: 'k'
      }, 30000)
      expect(response?.handled).toBeUndefined()
      expect(response?.result?.run).toMatchObject({
        workflowId: workflow.id, workflowName: '双步写作', input: '编写产品说明', output: '输出2', status: 'completed',
        steps: [{ step: '整理要点', output: '输出1' }, { step: '生成初稿', output: '输出2' }]
      })
      expect(response?.result?.usage).toMatchObject({
        promptTokens: 21, completionTokens: 5, totalTokens: 26, cachedPromptTokens: 4, cacheReported: true
      })
      expect(response?.result?.usage.estimatedCost).toBeCloseTo(0.000062, 6)
      expect(model.requests).toHaveLength(2)
      expect(model.requests.every((request) => request.stream === false)).toBe(true)
      const firstMessages = model.requests[0].messages || []
      expect(firstMessages[0].content).toContain('工作流：双步写作')
      expect(firstMessages[1].content).toContain('当前步骤：整理要点')
      expect(firstMessages[1].content).toContain('上一步输出：无')
      const secondMessages = model.requests[1].messages || []
      expect(secondMessages[1].content).toContain('当前步骤：生成初稿')
      expect(secondMessages[1].content).toContain('上一步输出：输出1')
      const stored = db.listWorkflowRuns(project.id, workflow.id)
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatchObject({ id: response?.result?.run.id, output: '输出2', status: 'completed' })
      expect(stored[0].steps).toEqual([{ step: '整理要点', output: '输出1' }, { step: '生成初稿', output: '输出2' }])
      const stats = db.getUsageStats(project.id)
      expect(stats).toMatchObject({ requests: 1, promptTokens: 21, completionTokens: 5, totalTokens: 26, cachedPromptTokens: 4 })
      expect(stats.estimatedCost).toBeCloseTo(0.000062, 6)
      const listed = await pythonRequest<{ runs?: Array<{ id: string }> }>(
        dbPath(db), 'workflow_runs_list', { projectId: project.id, workflowId: workflow.id }, 15000
      )
      expect(listed?.runs?.map((run) => run.id)).toEqual([response?.result?.run.id])

      db.updateWorkflow(workflow.id, { enabled: false })
      const disabled = await pythonRequest<{ handled?: boolean; error?: string; result?: unknown }>(
        dbPath(db), 'run_workflow', { projectId: project.id, workflowId: workflow.id, input: '再次运行', config, apiKey: 'k' }, 15000
      )
      expect(disabled?.result).toBeUndefined()
      expect(disabled).toMatchObject({ handled: true, error: '工作流已停用' })
      expect(model.requests).toHaveLength(2)
    } finally {
      db.close()
    }
  }, 60000)

  it('runs due daily workflows once per day through the Python scheduler tick', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'Python 工作流调度项目' })
      const workflow = db.createWorkflow(project.id, {
        name: '每日晨报', description: '汇总项目进展', steps: ['生成晨报'], enabled: true,
        triggerType: 'daily', triggerTime: '00:00'
      })
      const model = await startModel(() => ({ content: '晨报内容', usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } }))
      const config = { provider: 'ollama', model: 'workflow-mock', baseUrl: model.baseUrl }
      const first = await pythonRequest<{ ok?: boolean; ran?: string[] }>(
        dbPath(db), 'workflow_scheduler_tick', { config, apiKey: 'k' }, 30000
      )
      expect(first).toMatchObject({ ok: true, ran: [workflow.id] })
      expect(model.requests).toHaveLength(1)
      const runs = db.listWorkflowRuns(project.id, workflow.id)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ input: '定时运行：汇总项目进展', output: '晨报内容', status: 'completed' })
      expect(db.listWorkflows(project.id)[0].lastRunAt).toBeTruthy()
      const second = await pythonRequest<{ ok?: boolean; ran?: string[] }>(
        dbPath(db), 'workflow_scheduler_tick', { config, apiKey: 'k' }, 30000
      )
      expect(second).toMatchObject({ ok: true, ran: [] })
      expect(model.requests).toHaveLength(1)
      expect(db.listWorkflowRuns(project.id, workflow.id)).toHaveLength(1)
    } finally {
      db.close()
    }
  }, 60000)
})

function mcpTool(name: string, readOnly = true) {
  return {
    serverId: 'srv', serverName: 'Fake MCP', name, description: `${name} tool`, readOnly,
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, value: { type: 'number' } } }
  }
}

function payloadForResume(
  db: WorkspaceDatabase,
  project: ReturnType<WorkspaceDatabase['createProject']>,
  sessionId: string,
  pausedState: PausedTurnState,
  resolvedResults: Array<{ toolCallId: string; name: string; content: string }>,
  baseUrl: string
) {
  return {
    config: { provider: 'deepseek', baseUrl, model: 'mock-stream', contextWindow: 128000, maxToolIterations: 8, inputPricePer1M: 2, outputPricePer1M: 4, hasApiKey: true },
    apiKey: 'test-key', sessionId, turnId: pausedState.turnId, maxIterations: 8, allowWrite: true,
    state: { mode: 'execute', projectId: project.id, projectName: project.name, projectSummary: project.summary, projectStage: project.stage, input: '', flowText: '' },
    runtime: { skills: db.listSkills(project.id), knowledge: [], memoryLayers: {}, history: [] },
    resume: { state: pausedState, resolvedResults }
  }
}
