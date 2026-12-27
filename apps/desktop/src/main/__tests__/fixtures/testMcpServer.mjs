import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new Server(
  { name: 'workbench-test-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } }
)

const tools = [
  {
    name: 'echo',
    description: 'Echo text for tests',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text']
    },
    annotations: { readOnlyHint: true }
  }
]
if (process.env.MCP_TEST_EXTENDED === '1') {
  tools.push({
    name: 'mutate',
    description: 'Mutate a value for write-confirmation tests',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text']
    },
    annotations: { readOnlyHint: false }
  })
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const value = String(request.params.arguments?.text || '')
  const prefix = request.params.name === 'mutate' ? 'mutated' : 'echo'
  return { content: [{ type: 'text', text: `${prefix}:${value}` }] }
})

await server.connect(new StdioServerTransport())
