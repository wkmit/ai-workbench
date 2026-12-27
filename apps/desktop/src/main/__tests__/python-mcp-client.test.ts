import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceDatabase } from '../db'
import { pythonRequest, stopPythonSidecar } from '../pythonSidecar'

const tempDirs: string[] = []
const dbFile = (db: WorkspaceDatabase) => path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')

afterEach(async () => {
  stopPythonSidecar()
  await new Promise((resolve) => setTimeout(resolve, 160))
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* sidecar may still release handles */ }
  }
})

describe('Python stdio MCP manager', () => {
  it('connects to the real MCP SDK fixture, discovers/filter tools, calls tools and enforces permissions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-mcp-'))
    tempDirs.push(root)
    fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
    const db = new WorkspaceDatabase(root)
    try {
      const project = db.createProject({ name: 'Python MCP 项目' })
      const server = db.createMcpServer(project.id, {
        name: 'Python MCP fixture', transport: 'stdio', command: 'node',
        args: [path.resolve('src/main/__tests__/fixtures/testMcpServer.mjs')],
        env: { MCP_TEST_EXTENDED: '1' }, allowedTools: ['echo'], enabled: true
      })
      const connected = await pythonRequest<{ status?: { serverId: string; status: string; tools: Array<{ serverId: string; serverName: string; name: string; readOnly: boolean; description: string; inputSchema: Record<string, unknown> }> } }>(
        dbFile(db), 'mcp_connect', { projectId: project.id, serverId: server.id }, 60000
      )
      expect(connected?.status).toMatchObject({ serverId: server.id, status: 'connected' })
      expect(connected?.status?.tools.map((tool) => tool.name)).toEqual(['echo'])
      expect(connected?.status?.tools[0]).toMatchObject({ serverId: server.id, serverName: 'Python MCP fixture', readOnly: true, description: 'Echo text for tests' })
      expect(connected?.status?.tools[0].inputSchema).toMatchObject({ type: 'object', required: ['text'] })

      const statuses = await pythonRequest<{ statuses?: Array<{ serverId: string; status: string }> }>(dbFile(db), 'mcp_statuses', { projectId: project.id }, 15000)
      expect(statuses?.statuses?.find((item) => item.serverId === server.id)?.status).toBe('connected')
      const tools = await pythonRequest<{ tools?: Array<{ name: string; readOnly: boolean }> }>(dbFile(db), 'mcp_connected_tools', {}, 15000)
      expect(tools?.tools?.map((tool) => tool.name)).toEqual(['echo'])

      const echo = await pythonRequest<{ ok?: boolean; result?: string }>(dbFile(db), 'mcp_call_tool', {
        serverId: server.id, toolName: 'echo', args: { text: 'hello 世界' }
      }, 30000)
      expect(echo).toMatchObject({ ok: true, result: 'echo:hello 世界' })
      const denied = await pythonRequest<{ ok?: boolean; error?: string; errorCode?: string; retryScope?: string }>(dbFile(db), 'mcp_call_tool', {
        serverId: server.id, toolName: 'mutate', args: { text: 'x' }
      }, 15000)
      expect(denied).toMatchObject({ ok: false, errorCode: 'MCP_TOOL_NOT_ALLOWED', retryScope: 'next_turn' })

      const disconnected = await pythonRequest<{ statuses?: Array<{ serverId: string; status: string; tools: unknown[] }> }>(dbFile(db), 'mcp_disconnect', { projectId: project.id, serverId: server.id }, 30000)
      expect(disconnected?.statuses?.find((item) => item.serverId === server.id)).toMatchObject({ status: 'disconnected', tools: [] })
      const unavailable = await pythonRequest<{ ok?: boolean; errorCode?: string; retryScope?: string }>(dbFile(db), 'mcp_call_tool', {
        serverId: server.id, toolName: 'echo', args: { text: 'after-close' }
      }, 15000)
      expect(unavailable).toMatchObject({ ok: false, errorCode: 'MCP_SERVER_UNAVAILABLE', retryScope: 'next_turn' })
      expect(tools?.tools?.length).toBe(1)
    } finally {
      db.close()
    }
  }, 90000)
})
