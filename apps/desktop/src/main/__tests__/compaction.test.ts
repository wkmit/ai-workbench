import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatCompletionMessage } from '../aiClient'
import {
  compactConversation,
  estimateMessagesTokens,
  isContextOverflowError,
  pruneToolMessages,
  resolveCompactionPolicy
} from '../compaction'
import { WorkspaceDatabase } from '../db'
import { runAgent } from '../legacy/agent'
import type { ModelConfig } from '../../shared/types'

const tempDirs: string[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-compaction-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function demoConfig(contextWindow = 4096): ModelConfig {
  return {
    provider: 'demo',
    baseUrl: 'http://localhost',
    model: 'demo',
    hasApiKey: false,
    contextWindow
  }
}

describe('context compaction', () => {
  it('resolves DSH-like thresholds from the configured context window', () => {
    const policy = resolveCompactionPolicy({ ...demoConfig(128000), provider: 'deepseek' })
    expect(policy.contextWindow).toBe(128000)
    expect(policy.thresholdTokens).toBe(54272)
    expect(policy.retainTokens).toBe(19169)
    expect(policy.summaryMaxTokens).toBeGreaterThan(0)
  })

  it('persists a checkpoint before a turn when session history exceeds the pressure budget', async () => {
    const requests: Array<{ stream?: boolean }> = []
    const server = http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const parsed = JSON.parse(body) as { stream?: boolean }
        requests.push(parsed)
        if (parsed.stream === false) {
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({
            choices: [{ message: { content: 'SESSION_SUMMARY' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
          }))
          return
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL_ANSWER' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`)
        response.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const db = createDb()
    try {
      const project = db.createProject({ name: '压缩集成项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      db.createRequirement(project.id, {
        title: '历史需求',
        summary: '用于产生历史消息',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      const session = db.createSession(project.id, 'execute')
      for (let index = 0; index < 10; index += 1) {
        db.addMessage(session.id, index % 2 === 0 ? 'user' : 'assistant', `历史消息 ${index + 1}：${'背景内容'.repeat(500)}`, 'execute')
      }
      const history = db.listSessionMessagesAfter(session.id, null)
      const config: ModelConfig = {
        provider: 'deepseek',
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'mock',
        hasApiKey: true,
        contextWindow: 16000
      }
      const result = await runAgent({
        mode: 'execute',
        text: '继续当前任务',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: config,
        apiKey: 'test-key'
      }, [], [], {
        db,
        history,
        sessionSummary: '',
        onSessionCompaction: (summary, throughMessageId) => db.setSessionCompaction(session.id, summary, throughMessageId)
      })
      expect(result.text).toBe('FINAL_ANSWER')
      const compaction = db.getSessionCompaction(session.id)
      expect(compaction.summary).toBe('SESSION_SUMMARY')
      expect(compaction.throughMessageId).toBeTruthy()
      expect(requests.some((request) => request.stream === false)).toBe(true)
      const after = db.listSessionMessagesAfter(session.id, compaction.throughMessageId)
      expect(after.length).toBeLessThan(history.length)
    } finally {
      db.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('assembles stable memory layers before session history for prefix-cache reuse', async () => {
    const requests: Array<{ stream?: boolean; messages?: Array<{ role: string; content: string }> }> = []
    const server = http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const parsed = JSON.parse(body) as { stream?: boolean; messages?: Array<{ role: string; content: string }> }
        requests.push(parsed)
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'LAYER_OK' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`)
        response.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const db = createDb()
    try {
      const project = db.createProject({ name: '分层缓存项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '分层需求',
        summary: '分层摘要',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '分层需求点', '分层说明')
      const session = db.createSession(project.id, 'execute')
      const history = [
        db.addMessage(session.id, 'user', '历史问题', 'execute'),
        db.addMessage(session.id, 'assistant', '历史回答', 'execute')
      ]
      const config: ModelConfig = {
        provider: 'deepseek',
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'mock',
        hasApiKey: true,
        contextWindow: 128000
      }
      const result = await runAgent({
        mode: 'execute',
        text: '当前请求',
        sessionId: session.id,
        project,
        requirements: db.listRequirements(project.id),
        context: { projectId: project.id, versionId: version.id, requirementId: requirement.id },
        modelConfig: config,
        apiKey: 'test-key'
      }, db.listRequirements(project.id), [], {
        db,
        history,
        memoryLayers: {
          settings: 'SETTINGS_LAYER',
          project: 'PROJECT_LAYER',
          version: 'VERSION_LAYER',
          session: 'SESSION_LAYER'
        },
        sessionSummary: 'SUMMARY_LAYER'
      })
      expect(result.text).toBe('LAYER_OK')
      const request = requests.find((item) => item.stream)
      const messages = request?.messages || []
      expect(messages[0]?.role).toBe('system')
      expect(messages[0]?.content).toContain('SETTINGS_LAYER')
      const projectIndex = messages.findIndex((message) => message.content.includes('PROJECT_LAYER'))
      const versionIndex = messages.findIndex((message) => message.content.includes('VERSION_LAYER'))
      const requirementIndex = messages.findIndex((message) => message.content.includes('分层需求点'))
      const historyIndex = messages.findIndex((message) => message.content === '历史问题')
      const sessionIndex = messages.findIndex((message) => message.content.includes('SESSION_LAYER'))
      const queryIndex = messages.findIndex((message) => message.content === '当前请求')
      expect(projectIndex).toBeGreaterThan(0)
      expect(versionIndex).toBeGreaterThan(projectIndex)
      expect(requirementIndex).toBeGreaterThan(versionIndex)
      expect(historyIndex).toBeGreaterThan(requirementIndex)
      expect(sessionIndex).toBeGreaterThan(historyIndex)
      expect(queryIndex).toBeGreaterThan(sessionIndex)
    } finally {
      db.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('compacts once and retries when the provider reports a context window overflow', async () => {
    let streamAttempts = 0
    let summaryCalls = 0
    const server = http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const parsed = JSON.parse(body) as { stream?: boolean }
        if (parsed.stream === false) {
          summaryCalls += 1
          response.writeHead(200, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({
            choices: [{ message: { content: 'OVERFLOW_SUMMARY' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
          }))
          return
        }
        streamAttempts += 1
        if (streamAttempts === 1) {
          response.writeHead(400, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: { message: "This model's maximum context length is 4096 tokens" } }))
          return
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'RECOVERED_ANSWER' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`)
        response.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const db = createDb()
    try {
      const project = db.createProject({ name: '溢出恢复项目' })
      const session = db.createSession(project.id, 'execute')
      db.addMessage(session.id, 'user', `历史问题：${'内容'.repeat(100)}`, 'execute')
      db.addMessage(session.id, 'assistant', `历史回答：${'结论'.repeat(100)}`, 'execute')
      const history = db.listSessionMessagesAfter(session.id, null)
      const config: ModelConfig = {
        provider: 'deepseek',
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'mock',
        hasApiKey: true,
        contextWindow: 128000
      }
      const result = await runAgent({
        mode: 'execute',
        text: '继续当前任务',
        sessionId: session.id,
        project,
        requirements: [],
        context: { projectId: project.id },
        modelConfig: config,
        apiKey: 'test-key'
      }, [], [], {
        db,
        history
      })
      expect(result.text).toBe('RECOVERED_ANSWER')
      expect(streamAttempts).toBe(2)
      expect(summaryCalls).toBe(1)
    } finally {
      db.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('compacts older messages into a summary while keeping a recent tail', async () => {
    const messages: ChatCompletionMessage[] = Array.from({ length: 14 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${index + 1} 条消息 ${'内容'.repeat(100)}`
    }))
    const config = demoConfig()
    const policy = resolveCompactionPolicy(config)
    expect(estimateMessagesTokens(messages)).toBeGreaterThan(policy.thresholdTokens)
    const result = await compactConversation({
      messages,
      policy,
      modelConfig: config
    })
    expect(result.changed).toBe(true)
    expect(result.compactedMessages.length).toBeGreaterThan(0)
    expect(result.keptMessages.length).toBeGreaterThan(0)
    expect(result.keptMessages.length).toBeLessThan(messages.length)
    expect(result.summary).toContain('历史对话已自动压缩')
    expect(estimateMessagesTokens(result.keptMessages)).toBeLessThanOrEqual(policy.retainTokens)
  })

  it('prunes oversized tool output and recognizes context overflow errors', () => {
    const pruned = pruneToolMessages([
      { role: 'tool', toolCallId: 'call-1', content: 'x'.repeat(7000) },
      { role: 'user', content: 'hello' }
    ])
    expect(pruned[0]?.content.length).toBeLessThan(7000)
    expect(pruned[0]?.content).toContain('工具输出过长')
    expect(pruned[1]?.content).toBe('hello')
    expect(isContextOverflowError(new Error('This model\'s maximum context length is 4096 tokens'))).toBe(true)
    expect(isContextOverflowError(new Error('network timeout'))).toBe(false)
  })

  it('persists session compaction state and returns only messages after the checkpoint', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '压缩会话项目' })
      const session = db.createSession(project.id, 'execute')
      const first = db.addMessage(session.id, 'user', '第一轮', 'execute')
      const second = db.addMessage(session.id, 'assistant', '第一轮回答', 'execute')
      const third = db.addMessage(session.id, 'user', '第二轮', 'execute')
      expect(first.id).toBeTruthy()
      expect(second.id).toBeTruthy()
      db.setSessionCompaction(session.id, '第一轮摘要', second.id)
      const state = db.getSessionCompaction(session.id)
      expect(state.summary).toBe('第一轮摘要')
      expect(state.throughMessageId).toBe(second.id)
      const after = db.listSessionMessagesAfter(session.id, second.id)
      expect(after.map((message) => message.id)).toEqual([third.id])
      const all = db.listMessages(session.id)
      expect(all.length).toBe(4)
    } finally {
      db.close()
    }
  })
})
