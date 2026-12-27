export interface ParsedSkillUpload {
  name: string
  description: string
  instructions: string
  enabled: boolean
}

function cleanFileName(fileName: string): string {
  return fileName.replace(/^.*[\\/]/, '').replace(/\.(?:md|markdown|txt|json)$/i, '').trim()
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * Accept either the workbench skill template JSON or a Markdown/text skill file
 * with optional front matter. Uploaded skills always become custom project
 * skills (never built-in) so they can be edited, enabled or removed freely.
 */
export function parseSkillUpload(fileName: string, raw: string): ParsedSkillUpload {
  const text = raw.replace(/^\uFEFF/, '')
  if (!text.trim()) throw new Error('技能文件为空')
  const fallbackName = cleanFileName(fileName) || '上传技能'
  if (text.trimStart().startsWith('{')) {
    let data: Record<string, unknown>
    try {
      const parsed = JSON.parse(text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not-object')
      data = parsed as Record<string, unknown>
    } catch {
      throw new Error('技能文件不是有效的 JSON')
    }
    if (data.entityType !== undefined && data.entityType !== 'skill') throw new Error('不是技能文件：entityType 必须为 skill')
    if (data.schemaVersion !== undefined && Number(data.schemaVersion) !== 1) throw new Error('不支持的技能文件版本')
    const name = String(data.name || fallbackName).trim().slice(0, 160)
    const instructions = String(data.instructions || data.instruction || data.content || '').trim()
    if (!name) throw new Error('技能名称不能为空')
    if (!instructions) throw new Error('技能文件缺少 instructions 指令内容')
    return {
      name,
      description: String(data.description || data.desc || '').trim().slice(0, 500),
      instructions,
      enabled: data.enabled !== false
    }
  }
  const frontMatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  const meta: Record<string, string> = {}
  let body = text
  if (frontMatter) {
    body = text.slice(frontMatter[0].length)
    for (const line of frontMatter[1].split(/\r?\n/)) {
      const match = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)\s*$/)
      if (match) meta[match[1].toLowerCase()] = unquote(match[2])
    }
  }
  const instructions = body.trim()
  if (!instructions) throw new Error('技能文件缺少指令内容')
  const heading = instructions.match(/^#\s+(.+)$/m)?.[1]?.trim()
  const name = (meta.name || heading || fallbackName).trim().slice(0, 160)
  if (!name) throw new Error('技能名称不能为空')
  const firstParagraph = instructions.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('#')) || ''
  return {
    name,
    description: (meta.description || firstParagraph).trim().slice(0, 500),
    instructions,
    enabled: meta.enabled === undefined ? true : meta.enabled.toLowerCase() !== 'false'
  }
}
