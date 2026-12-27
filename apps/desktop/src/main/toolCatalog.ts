import { createHash } from 'node:crypto'
import type { AgentToolCatalogSnapshot } from '../shared/types'
import type { ChatToolDefinition } from './aiClient'
import type { McpToolInfo } from '../shared/types'

/**
 * Bump only when the canonical wire representation of the tool catalog changes.
 * The version is metadata (for cache-miss attribution); prompt caching depends
 * on the serialized bytes, not on this number.
 */
export const TOOL_CATALOG_FORMAT_VERSION = 1

export interface McpCatalogTool extends McpToolInfo {
  modelName: string
}

export type AgentToolCatalog = AgentToolCatalogSnapshot & {
  definitions: ChatToolDefinition[]
}

/**
 * Deterministic JSON value: object keys sorted, undefined object fields omitted,
 * arrays keep their order. This is the only place that defines the canonical
 * shape hashed into a catalog identity.
 */
export function canonicalizeCatalogValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => item === undefined ? null : canonicalizeCatalogValue(item))
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const entry = source[key]
      if (entry === undefined) continue
      sorted[key] = canonicalizeCatalogValue(entry)
    }
    return sorted
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  return value
}

export function stableCatalogStringify(value: unknown): string {
  return JSON.stringify(canonicalizeCatalogValue(value))
}

export function mcpModelToolName(serverId: string, toolName: string): string {
  return `mcp__${serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}__${toolName.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Build the per-turn tool snapshot. Workbench tools keep their source order;
 * MCP tools are sorted by their stable model tool name so connection order,
 * reconnect order and upstream discovery order cannot change the catalog.
 */
export function buildAgentToolCatalog(
  workbenchDefinitions: ChatToolDefinition[],
  mcpTools: McpCatalogTool[]
): AgentToolCatalog {
  const sortedMcp = [...mcpTools].sort((a, b) => compareCodePoint(a.modelName, b.modelName))
  const definitions: ChatToolDefinition[] = [
    ...workbenchDefinitions,
    ...sortedMcp.map((tool) => ({
      name: tool.modelName,
      description: tool.description || '',
      parameters: canonicalizeCatalogValue(tool.inputSchema || { type: 'object', properties: {} }) as Record<string, unknown>
    }))
  ]
  const canonicalDefinitions = canonicalizeCatalogValue(definitions) as ChatToolDefinition[]
  const routes: AgentToolCatalogSnapshot['routes'] = {}
  for (const tool of sortedMcp) {
    routes[tool.modelName] = {
      serverId: tool.serverId,
      serverName: tool.serverName,
      toolName: tool.name,
      readOnly: tool.readOnly
    }
  }
  const hash = createHash('sha256').update(stableCatalogStringify(canonicalDefinitions), 'utf8').digest('hex')
  return {
    formatVersion: TOOL_CATALOG_FORMAT_VERSION,
    hash,
    definitions: canonicalDefinitions,
    routes
  }
}

export function cloneToolCatalog(catalog: AgentToolCatalog): AgentToolCatalog {
  // Structured clone keeps a turn's snapshot insulated from accidental
  // mutation (the definitions are treated as immutable after creation).
  return JSON.parse(JSON.stringify(catalog)) as AgentToolCatalog
}
