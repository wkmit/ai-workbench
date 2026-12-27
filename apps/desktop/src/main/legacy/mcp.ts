import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpServer, McpServerStatus, McpToolInfo } from '../../shared/types'
import { McpToolError, type McpErrorCode } from '../mcpError'
export { McpToolError, type McpErrorCode }

interface Connection {
  server: McpServer
  client?: Client
  status: McpServerStatus['status']
  tools: McpToolInfo[]
  error?: string
}

export class McpManager {
  private readonly connections = new Map<string, Connection>()

  async connect(server: McpServer): Promise<McpServerStatus> {
    await this.disconnect(server.id)
    const connection: Connection = {
      server,
      status: 'connecting',
      tools: []
    }
    this.connections.set(server.id, connection)
    try {
      const transport = this.createTransport(server)
      const client = new Client({ name: 'AI Workbench', version: '0.7.0' }, { capabilities: {} })
      await withTimeout(client.connect(transport), 60_000, 'MCP 连接超时')
      const listed = await withTimeout(client.listTools(), 30_000, 'MCP 工具发现超时')
      const allowed = server.allowedTools.length ? new Set(server.allowedTools) : null
      const tools: McpToolInfo[] = listed.tools
        .filter((tool) => !allowed || allowed.has(tool.name))
        .map((tool) => ({
          serverId: server.id,
          serverName: server.name,
          name: tool.name,
          description: tool.description || '',
          readOnly: Boolean((tool.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint),
          inputSchema: tool.inputSchema
        }))
      connection.client = client
      connection.status = 'connected'
      connection.tools = tools
      connection.error = undefined
      return this.statusOf(connection)
    } catch (error) {
      connection.status = 'error'
      connection.error = error instanceof Error ? error.message : 'MCP 连接失败'
      connection.tools = []
      return this.statusOf(connection)
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const connection = this.connections.get(serverId)
    if (!connection) return
    try {
      await connection.client?.close()
    } catch {
      // ignore close errors
    }
    connection.client = undefined
    connection.status = 'disconnected'
    connection.tools = []
    connection.error = undefined
  }

  async disconnectAll(): Promise<void> {
    await Promise.all(Array.from(this.connections.keys()).map((id) => this.disconnect(id)))
  }

  listStatuses(servers: McpServer[]): McpServerStatus[] {
    return servers.map((server) => {
      const connection = this.connections.get(server.id)
      if (!connection) {
        return { serverId: server.id, serverName: server.name, status: 'disconnected', tools: [] }
      }
      return this.statusOf(connection)
    })
  }

  listConnectedTools(): McpToolInfo[] {
    return Array.from(this.connections.values())
      .filter((connection) => connection.status === 'connected' && connection.server.enabled)
      .flatMap((connection) => connection.tools)
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<string> {
    const connection = this.connections.get(serverId)
    if (!connection || connection.status !== 'connected' || !connection.client || !connection.server.enabled) {
      throw new McpToolError('MCP_SERVER_UNAVAILABLE', 'MCP 服务本轮不可用（未连接或已停用），下一条消息可重试', 'next_turn')
    }
    const allowed = connection.server.allowedTools.length ? new Set(connection.server.allowedTools) : null
    if (allowed && !allowed.has(toolName)) {
      throw new McpToolError('MCP_TOOL_NOT_ALLOWED', 'MCP 工具不在当前允许清单中，下一条消息可重试', 'next_turn')
    }
    const tool = connection.tools.find((item) => item.name === toolName)
    if (!tool) {
      throw new McpToolError('MCP_TOOL_NOT_ALLOWED', 'MCP 工具不在当前允许清单中或已被移除，下一条消息可重试', 'next_turn')
    }
    try {
      const result = await withTimeout(connection.client.callTool({ name: toolName, arguments: args }), 90_000, 'MCP 工具调用超时')
      const content = Array.isArray((result as { content?: unknown }).content) ? (result as { content: Array<{ type?: string; text?: string }> }).content : []
      const text = content.map((item) => item.type === 'text' ? item.text || '' : `[${item.type || 'content'}]`).join('\n').trim()
      return text || JSON.stringify(result)
    } catch (error) {
      if (error instanceof McpToolError) throw error
      const message = error instanceof Error ? error.message : 'MCP 工具调用失败'
      if (message.includes('超时')) throw new McpToolError('MCP_TOOL_TIMEOUT', message, 'next_turn')
      throw new McpToolError('MCP_TOOL_CALL_FAILED', message)
    }
  }

  private createTransport(server: McpServer) {
    if (server.transport === 'stdio') {
      const env = { ...getDefaultEnvironment(), ...server.env }
      const command = process.platform === 'win32' && server.command === 'npx' ? 'npx.cmd' : server.command
      return new StdioClientTransport({
        command,
        args: server.args,
        env,
        stderr: 'ignore'
      })
    }
    const url = new URL(server.command)
    return server.transport === 'sse'
      ? new SSEClientTransport(url)
      : new StreamableHTTPClientTransport(url)
  }

  private statusOf(connection: Connection): McpServerStatus {
    return {
      serverId: connection.server.id,
      serverName: connection.server.name,
      status: connection.status,
      error: connection.error,
      tools: connection.tools
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
