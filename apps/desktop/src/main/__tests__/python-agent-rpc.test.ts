import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { onPythonSidecarEvent, pythonRequest, stopPythonSidecar } from '../pythonSidecar'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-agent-rpc-'))
const dbPath = path.join(tempDir, '.workbench', 'workbench.db')
fs.mkdirSync(path.dirname(dbPath), { recursive: true })

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const requestBody = JSON.parse(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (JSON.stringify(requestBody.messages || []).includes('PAUSE_P0')) {
      const p0 = {
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_p0',
          function: { name: 'workbench_delete_requirement', arguments: '{"id":"r1"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }
      }
      res.write(`data: ${JSON.stringify(p0)}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    const chunks = [
      { choices: [{ delta: { content: 'hello ' } }] },
      { choices: [{ delta: { content: 'from python' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
    ]
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end('data: [DONE]\n\n')
  })
})
let listening: Promise<void> | null = null
function ensureServer(): Promise<void> {
  if (!listening) {
    listening = new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  }
  return listening
}

afterAll(async () => {
  stopPythonSidecar()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 200))
  try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* Windows handle */ }
})

test('agent_run_context runs in a worker thread and streams sidecar events', async () => {
  await ensureServer()
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no server address')
  const events: Array<{ event: string; payload: unknown }> = []
  const unsubscribe = onPythonSidecarEvent((event) => events.push(event))
  try {
    const response = await pythonRequest<{
      result?: { text: string; messages: unknown[]; usage: { totalTokens: number } }
    }>(dbPath, 'agent_run_context', {
      config: { provider: 'openai', model: 'test', baseUrl: `http://127.0.0.1:${address.port}/v1` },
      apiKey: 'k', sessionId: 's1', turnId: 't1',
      state: { mode: 'qa', input: 'hello', projectName: 'P', projectStage: 'S', projectSummary: 'Sum' },
      runtime: { skills: [], memoryLayers: {}, knowledge: [] }
    }, 15000)
    expect(response?.result?.text).toBe('hello from python')
    expect(response?.result?.usage.totalTokens).toBe(5)
    expect(events.some((event) => event.event === 'agent:token')).toBe(true)
    const tokenEvents = events.filter((event) => event.event === 'agent:token')
    expect(tokenEvents.length).toBeGreaterThan(0)
  } finally {
    unsubscribe()
  }
})

test('execute pause returns top-level pausedState and pendingActions', async () => {
  await ensureServer()
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no server address')
  const response = await pythonRequest<{
    pausedState?: { turnId: string; toolOrder: string[]; catalog: { definitions: unknown[] } }
    pendingActions?: Array<{ name: string; risk: string; toolCallId: string }>
  }>(dbPath, 'agent_run_context', {
    config: { provider: 'openai', model: 'test', baseUrl: `http://127.0.0.1:${address.port}/v1` },
    apiKey: 'k', sessionId: 's-pause', turnId: 't-pause', allowWrite: true,
    state: { mode: 'execute', input: 'PAUSE_P0', projectId: 'p1', projectName: 'P', projectStage: 'S', projectSummary: 'Sum' },
    runtime: { skills: [], memoryLayers: {}, knowledge: [] }
  }, 15000)
  expect(response?.pausedState?.turnId).toBe('t-pause')
  expect(response?.pausedState?.toolOrder).toEqual(['call_p0'])
  expect(response?.pendingActions?.[0]).toMatchObject({ name: 'workbench_delete_requirement', risk: 'P0', toolCallId: 'call_p0' })
  expect(response?.pausedState?.catalog.definitions.length).toBeGreaterThan(30)
})
