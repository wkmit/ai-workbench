import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgent } from '../legacy/agent'
import { WorkspaceDatabase } from '../db'
import { reindexKnowledge, searchKnowledge } from '../knowledge'
import { McpManager } from '../legacy/mcp'
import { executeWorkbenchTool, WORKBENCH_TOOLS } from '../tools'
import { runWorkflow } from '../legacy/workflowRunner'
import type { ModelConfig } from '../../shared/types'

const tempDirs: string[] = []
const servers: http.Server[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-p0-'))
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

async function startMockModel(handler: (requestBody: unknown, index: number) => { content?: string; toolName?: string; toolArgs?: Record<string, unknown> }) {
  let index = 0
  const requests: unknown[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk.toString() })
    req.on('end', () => {
      const parsed = JSON.parse(body) as unknown
      requests.push(parsed)
      const next = handler(parsed, index)
      index += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (next.toolName) {
        const toolCall = {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call-${index}`,
                function: { name: next.toolName, arguments: JSON.stringify(next.toolArgs || {}) }
              }]
            }
          }]
        }
        res.write(`data: ${JSON.stringify(toolCall)}\n\n`)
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

describe('P0 AI runtime', () => {
  it('runs a read tool loop with streaming usage', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'P0 项目' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolName: 'workbench_list_requirements', toolArgs: {} }
        : { content: '已读取当前项目需求。' })
      const modelConfig: ModelConfig = { provider: 'deepseek', baseUrl: mock.baseUrl, model: 'mock', hasApiKey: true }
      const tokens: string[] = []
      const result = await runAgent(
        {
          mode: 'execute',
          text: '列出当前需求',
          sessionId: 's',
          project,
          requirements: [],
          modelConfig,
          apiKey: 'test-key'
        },
        [],
        [],
        { db, onToken: (token) => tokens.push(token) }
      )
      expect(result.text).toBe('已读取当前项目需求。')
      expect(result.pendingActions).toEqual([])
      expect(result.usage?.totalTokens).toBe(40)
      expect(mock.requests).toHaveLength(2)
      expect(tokens.join('')).toContain('已读取')
    } finally {
      db.close()
    }
  })

  it('executes normal execute-mode writes directly without sandbox confirmation', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'P0 写入项目' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolName: 'workbench_create_document', toolArgs: { title: 'AI 文档', type: '文档', content: '正文' } }
        : { content: '已创建文档。' })
      const result = await runAgent(
        {
          mode: 'execute',
          text: '创建一份文档',
          sessionId: 's',
          project,
          requirements: [],
          modelConfig: { provider: 'deepseek', baseUrl: mock.baseUrl, model: 'mock', hasApiKey: true },
          apiKey: 'test-key'
        },
        [],
        [],
        { db }
      )
      expect(result.pendingActions).toHaveLength(0)
      expect(db.listDocuments(project.id)[0]?.title).toBe('AI 文档')
    } finally {
      db.close()
    }
  })

  it('queues P0 destructive execute-mode writes into sandbox actions', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'P0 删除项目' })
      const document = db.createDocument(project.id, { title: '待删除文档', type: '文档', content: '正文' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolName: 'workbench_delete_document', toolArgs: { id: document.id } }
        : { content: '已提交删除确认。' })
      const result = await runAgent(
        {
          mode: 'execute',
          text: '删除文档',
          sessionId: 's',
          project,
          requirements: [],
          modelConfig: { provider: 'deepseek', baseUrl: mock.baseUrl, model: 'mock', hasApiKey: true },
          apiKey: 'test-key'
        },
        [],
        [],
        { db }
      )
      expect(result.pendingActions).toHaveLength(1)
      expect(result.pendingActions?.[0]?.risk).toBe('P0')
      expect(db.listDocuments(project.id)).toHaveLength(1)
      await executeWorkbenchTool(db, result.pendingActions![0].name, result.pendingActions![0].args)
      expect(db.listDocuments(project.id)).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('hard-blocks write tools in plan mode', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'P0 计划项目' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolName: 'workbench_create_document', toolArgs: { title: '不应写入', type: '文档', content: '正文' } }
        : { content: '计划模式已拒绝写入。' })
      const result = await runAgent(
        {
          mode: 'plan',
          text: '直接创建文档',
          sessionId: 's',
          project,
          requirements: [],
          modelConfig: { provider: 'deepseek', baseUrl: mock.baseUrl, model: 'mock', hasApiKey: true },
          apiKey: 'test-key'
        },
        [],
        [],
        { db }
      )
      expect(result.pendingActions).toHaveLength(0)
      expect(db.listDocuments(project.id)).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('limits workbench P0 tools to deletions of workbench content', () => {
    const p0 = WORKBENCH_TOOLS.filter((tool) => tool.confirmation === 'P0').map((tool) => tool.name).sort()
    expect(p0).toEqual([
      'workbench_delete_document',
      'workbench_delete_requirement',
      'workbench_delete_requirement_point'
    ])
  })

  it('executes project metadata updates directly in execute mode without sandbox confirmation', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '普通更新项目' })
      const mock = await startMockModel((_body, index) => index === 0
        ? { toolName: 'workbench_update_project', toolArgs: { name: '更新后的项目' } }
        : { content: '项目信息已更新。' })
      const result = await runAgent(
        {
          mode: 'execute',
          text: '更新项目名称',
          sessionId: 's',
          project,
          requirements: [],
          modelConfig: { provider: 'deepseek', baseUrl: mock.baseUrl, model: 'mock', hasApiKey: true },
          apiKey: 'test-key'
        },
        [],
        [],
        { db }
      )
      expect(result.pendingActions).toHaveLength(0)
      expect(result.text).toBe('项目信息已更新。')
      expect(db.getProject().name).toBe('更新后的项目')
      expect(mock.requests).toHaveLength(2)
    } finally {
      db.close()
    }
  })

  it('builds knowledge chunks, reindexes and retrieves with citations', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '知识库项目' })
      db.createDocument(project.id, {
        title: '审计访谈',
        type: '会议',
        content: '## 访谈\n\n审计导出需要内控审批和水印。\n\n导出字段需要与客户模板一致。',
        enabled: true
      })
      const status = reindexKnowledge(db, project.id)
      expect(status.documentCount).toBe(1)
      expect(status.chunkCount).toBeGreaterThan(0)
      const hits = searchKnowledge(db, project.id, '审计导出审批水印')
      expect(hits[0]?.documentTitle).toBe('审计访谈')
      expect(hits[0]?.score).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  })

  it('runs a workflow in demo mode and stores run history', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '工作流项目' })
      const workflow = db.createWorkflow(project.id, {
        name: '需求到 PRD',
        description: '两步流程',
        steps: ['整理需求', '生成 PRD 草稿']
      })
      const result = await runWorkflow(db, workflow, '整理当前需求', {
        provider: 'demo',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        hasApiKey: false
      }, undefined)
      expect(result.run.steps).toHaveLength(2)
      expect(db.listWorkflowRuns(project.id)).toHaveLength(1)
      expect(db.listWorkflowRuns(project.id)[0]?.workflowName).toBe('需求到 PRD')
    } finally {
      db.close()
    }
  })

  it('records model usage stats', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '用量项目' })
      db.recordModelUsage(project.id, null, 'deepseek', 'deepseek-flash', 100, 40, 0.012)
      db.recordModelUsage(project.id, null, 'deepseek', 'deepseek-flash', 50, 20, 0.004)
      const stats = db.getUsageStats(project.id)
      expect(stats.requests).toBe(2)
      expect(stats.promptTokens).toBe(150)
      expect(stats.completionTokens).toBe(60)
      expect(stats.totalTokens).toBe(210)
      expect(stats.estimatedCost).toBeCloseTo(0.016)
    } finally {
      db.close()
    }
  })

  it('connects to a stdio MCP server, discovers whitelisted tools, and calls a tool', async () => {
    const manager = new McpManager()
    try {
      const status = await manager.connect({
        id: 'test-mcp',
        projectId: 'p',
        name: 'Test MCP',
        transport: 'stdio',
        command: process.execPath,
        args: [path.resolve('src/main/__tests__/fixtures/testMcpServer.mjs')],
        env: {},
        allowedTools: ['echo'],
        enabled: true,
        updatedAt: ''
      })
      expect(status.status).toBe('connected')
      expect(status.tools.map((tool) => tool.name)).toEqual(['echo'])
      expect(status.tools[0]?.readOnly).toBe(true)
      expect(await manager.callTool('test-mcp', 'echo', { text: 'hello' })).toBe('echo:hello')
    } finally {
      await manager.disconnectAll()
    }
  })
})
