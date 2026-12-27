import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgent } from '../legacy/agent'
import { WorkspaceDatabase } from '../db'
import { executeWorkbenchTool } from '../tools'
import { pythonRequest, stopPythonSidecar } from '../pythonSidecar'
import type { PendingAgentAction, PausedTurnState } from '../../shared/types'

const tempDirs: string[] = []
const servers: http.Server[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-resume-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

async function startMockModel(content: string, firstToolCall?: { name: string; args: Record<string, unknown> }): Promise<string> {
  let index = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (index === 0 && firstToolCall) {
        index += 1
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
          index: 0, id: 'call_p0', function: { name: firstToolCall.name, arguments: JSON.stringify(firstToolCall.args) }
        }] } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      index += 1
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return `http://127.0.0.1:${port}`
}

afterEach(async () => {
  stopPythonSidecar()
  for (const server of servers.splice(0)) server.close()
  await new Promise((resolve) => setTimeout(resolve, 200))
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* Windows sqlite handle */ }
  }
})

describe('Python paused state → TS runAgent resume compatibility', () => {
  it('resolves a Python-paused delete tool through TS runAgent', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '跨运行时恢复项目' })
      const session = db.createSession(project.id, 'execute')
      const document = db.createDocument(project.id, { title: '待删除文档', type: '文档', content: '正文' })
      const baseUrl = await startMockModel('已删除文档。', { name: 'workbench_delete_document', args: { id: document.id } })
      const modelConfig = { provider: 'deepseek' as const, baseUrl: `${baseUrl}/v1`, model: 'mock', hasApiKey: true }
      const dbPath = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
      const py = await pythonRequest<{
        pausedState?: PausedTurnState
        pendingActions?: PendingAgentAction[]
        result?: { stoppedReason?: string }
      }>(dbPath, 'agent_run_context', {
        config: modelConfig, apiKey: 'test-key', sessionId: session.id, turnId: 'turn-py-resume',
        allowWrite: true, flowCards: [],
        state: {
          mode: 'execute', input: '删除文档', projectId: project.id, projectName: project.name,
          projectSummary: project.summary, projectStage: project.stage,
          versionText: '', requirementText: '', flowText: ''
        },
        runtime: {
          skills: db.listSkills(project.id), knowledge: [],
          memoryLayers: { settings: '', project: '', version: '', session: '' },
          history: [], transcript: [], contextRequirementId: null, sessionSummary: ''
        }
      }, 20000)
      expect(py?.result?.stoppedReason).toBe('paused')
      expect(py?.pausedState?.turnId).toBe('turn-py-resume')
      const action = py!.pendingActions![0]
      expect(action.name).toBe('workbench_delete_document')
      expect(action.args).toEqual({ id: document.id })
      expect(db.listDocuments(project.id)).toHaveLength(1)

      const raw = await executeWorkbenchTool(db, action.name, action.args)
      const resumed = await runAgent({
        mode: 'execute', text: '', sessionId: session.id, project,
        requirements: db.listRequirements(project.id), modelConfig, apiKey: 'test-key', turnId: 'turn-py-resume',
        resume: {
          state: py!.pausedState!,
          resolvedResults: [{
            toolCallId: action.toolCallId!, name: action.name,
            content: JSON.stringify({ ok: true, status: 'done', result: raw })
          }]
        }
      }, [], [], {
        db, sessionId: session.id, turnId: 'turn-py-resume',
        transcript: db.getSessionTranscript(session.id) ?? [],
        onTranscript: (messages) => db.setSessionTranscript(session.id, messages as never)
      })
      expect(resumed.paused).toBeUndefined()
      expect(resumed.text).toBe('已删除文档。')
      expect(db.listDocuments(project.id)).toHaveLength(0)
    } finally {
      db.close()
    }
  })
})
