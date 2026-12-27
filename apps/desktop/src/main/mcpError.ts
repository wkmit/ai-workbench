export type McpErrorCode =
  | 'MCP_SERVER_UNAVAILABLE'
  | 'MCP_TOOL_NOT_ALLOWED'
  | 'MCP_TOOL_CALL_FAILED'
  | 'MCP_TOOL_TIMEOUT'

export class McpToolError extends Error {
  readonly code: McpErrorCode
  readonly retryScope?: 'next_turn'

  constructor(code: McpErrorCode, message: string, retryScope?: 'next_turn') {
    super(message)
    this.name = 'McpToolError'
    this.code = code
    this.retryScope = retryScope
  }
}
