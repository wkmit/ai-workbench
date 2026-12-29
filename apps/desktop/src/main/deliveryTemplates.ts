import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import mammoth from 'mammoth'
import type {
  DeliveryTemplate,
  DeliveryTemplateImportInput,
  DeliveryTemplateKind,
  DeliveryTemplateLibrary,
  DeliveryTemplateOptimization,
  DeliveryTemplateSection
} from '../shared/types'
import { extractMarkdownHeadings } from '../shared/markdownOutline'
import type { WorkspaceDatabase } from './db'

export const DEFAULT_DELIVERY_TEMPLATE_ID = 'builtin:delivery-template'

interface RawTemplateStructure {
  sections: DeliveryTemplateSection[]
  tableHeaders: string[][]
  terminology: string[]
}

/**
 * The single system-initialized BRP/PRD template (structure and format only).
 * Mirrors `python_backend/delivery_default_template.py`; keep both in sync.
 */
export function buildDefaultDeliveryTemplate(): DeliveryTemplate {
  const now = '2026-12-29T00:00:00.000Z'
  return {
    id: DEFAULT_DELIVERY_TEMPLATE_ID,
    projectId: '',
    kind: 'prd',
    name: '系统初始化模板',
    version: 1,
    status: 'active',
    sourceFileName: '系统初始化模板',
    sourceFormat: 'builtin',
    sections: [
      { title: '适用范围', normalized: '适用范围', level: 2, required: true },
      { title: '业务背景', normalized: '业务背景', level: 2, required: true },
      { title: '限制条件', normalized: '限制条件', level: 2, required: true },
      { title: '需求实现', normalized: '需求实现', level: 2, required: true }
    ],
    tableHeaders: [
      ['功能点', '优先级', '说明'],
      ['查询条件', '控件', '匹配方式', '说明'],
      ['列表字段', '说明'],
      ['操作按钮', '位置', '可用条件 / 说明'],
      ['配置项', '取值', '说明'],
      ['字段', '口径'],
      ['校验项', '规则', '不通过时'],
      ['状态', '可执行操作', '流转'],
      ['规则', '说明'],
      ['指标', '口径'],
      ['接口', '说明']
    ],
    terminology: [],
    styleRefPath: '',
    createdAt: now,
    updatedAt: now,
    optimization: null,
    outline: [
      { level: 3, title: '1. 整体流程图', required: true, label: '整体流程图' },
      { level: 4, title: '1.1 功能说明', required: true },
      { level: 4, title: '1.2 业务流程图', required: true },
      { level: 4, title: '1.3 各类型流程说明', required: true },
      { level: 3, title: '2. 功能性需求', required: true, label: '功能性需求' },
      { level: 4, title: '2.1 <功能模块>', required: true },
      { level: 5, title: '2.1.1 功能流程图', required: true, label: '功能流程图' },
      { level: 5, title: '2.1.2 功能需求描述', required: true, label: '功能需求描述' },
      { level: 5, title: '2.1.3 优先级', required: true, label: '优先级' },
      { level: 5, title: '2.1.4 功能属性说明', required: true, label: '功能属性说明' },
      { level: 3, title: '3. 非功能性需求（可选）', required: false },
      { level: 4, title: '3.1 可靠性', required: false },
      { level: 4, title: '3.2 性能要求', required: false },
      { level: 4, title: '3.3 易用性', required: false },
      { level: 3, title: '4. 安全需求（可选）', required: false },
      { level: 3, title: '5. 标准规范需求（可选）', required: false },
      { level: 3, title: '6. 接口需求', required: true, label: '接口需求' },
      { level: 4, title: '6.1 硬件接口', required: true },
      { level: 4, title: '6.2 软件接口', required: true },
      { level: 3, title: '7. 其他要求（可选）', required: false }
    ]
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
}

function stripTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

export function normalizeTemplateHeading(value: string): string {
  return stripTags(value)
    .replace(/^[\s\u3000]*(?:[0-9]+(?:\.[0-9]+)*|[一二三四五六七八九十百]+)[、.．)）:：\s\u3000]*/, '')
    .replace(/[\s\u3000:：、，,。.;；!！?？()（）【】\[\]《》<>_\-—/\\|·]/g, '')
    .toLowerCase()
}

/** Common skeleton sections that may be empty or irrelevant for a small version change. */
export function isOptionalTemplateHeading(title: string): boolean {
  return /背景|问题|现状|目标|收益|价值|范围|边界|不做|排除|角色|干系人|场景|权限|流程|旅程|非功能|性能|可用性|安全|审计|兼容|数据|接口|集成|依赖|风险|发布|上线|追溯|矩阵|术语|附录|修订|版本记录|目录|截图|原型图|界面预览|原型附录/.test(stripTags(title))
}

export function isScreenshotTemplateSection(title: string): boolean {
  return /截图|原型预览|界面预览|原型附录|screen\s*shot|screenshot/i.test(stripTags(title))
}

function pickPrimarySections(headings: Array<{ title: string; level: number }>): DeliveryTemplateSection[] {
  if (!headings.length) return []
  const usable = headings.filter((heading) => heading.level >= 1 && heading.level <= 3)
  if (!usable.length) return []
  const levelTwo = usable.filter((heading) => heading.level === 2)
  const levelOne = usable.filter((heading) => heading.level === 1)
  let primary: Array<{ title: string; level: number }>
  if (levelTwo.length >= 2) primary = levelTwo
  else if (levelOne.length >= 2) primary = levelOne
  else {
    const minLevel = Math.min(...usable.map((heading) => heading.level))
    primary = usable.filter((heading) => heading.level === minLevel)
  }
  if (primary.length < 2) {
    // Documents with a single H1 title and H2 sections use the H2 section headings.
    if (levelTwo.length > 0) primary = levelTwo
    else if (levelOne.length === 1) primary = usable.slice(1)
  }
  const seen = new Set<string>()
  const result: DeliveryTemplateSection[] = []
  for (const heading of primary) {
    const title = stripTags(heading.title).replace(/^#+\s*/, '').trim()
    const normalized = normalizeTemplateHeading(title)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push({ title, normalized, level: heading.level, required: !isOptionalTemplateHeading(title) })
  }
  return result
}

export function extractTableHeadersFromMarkdown(text: string): string[][] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const headers: string[][] = []
  for (let index = 0; index < lines.length - 1; index += 1) {
    const line = lines[index].trim()
    const next = lines[index + 1].trim()
    if (!line.includes('|') || !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(next)) continue
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => stripTags(cell).trim()).filter(Boolean)
    if (cells.length > 1) headers.push(cells)
  }
  return headers.slice(0, 24)
}

function extractTerminology(text: string): string[] {
  const terms = new Set<string>()
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9_]{2,}(?:-[A-Z0-9]+)*\b/g)) terms.add(match[0])
  for (const match of text.matchAll(/(?:^|\n)\s{0,3}\|?\s*([A-Za-z][A-Za-z0-9+.# /-]{2,30})\s*\|/g)) {
    const term = match[1].trim()
    if (term && !/^(?:field|name|type|value|null|true|false)$/i.test(term)) terms.add(term)
  }
  return Array.from(terms).slice(0, 24)
}

export function parseMarkdownTemplateStructure(markdown: string): RawTemplateStructure {
  const headings = extractMarkdownHeadings(markdown, '', 3)
  return {
    sections: pickPrimarySections(headings.map((heading) => ({ title: heading.text, level: heading.level }))),
    tableHeaders: extractTableHeadersFromMarkdown(markdown),
    terminology: extractTerminology(markdown)
  }
}

export function parseHtmlTemplateStructure(html: string): RawTemplateStructure {
  const headings: Array<{ title: string; level: number }> = []
  for (const match of html.matchAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    headings.push({ title: stripTags(match[2]), level: Number(match[1]) })
  }
  const tableHeaders: string[][] = []
  for (const table of html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)) {
    const firstRow = table[1].match(/<tr[^>]*>([\s\S]*?)<\/tr>/i)
    if (!firstRow) continue
    const cells = Array.from(firstRow[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)).map((cell) => stripTags(cell[1]))
    if (cells.length > 1) tableHeaders.push(cells)
  }
  return {
    sections: pickPrimarySections(headings),
    tableHeaders: tableHeaders.slice(0, 24),
    terminology: extractTerminology(html.replace(/<[^>]+>/g, ' '))
  }
}

function libraryKey(projectId: string): string {
  return `delivery_templates:${projectId}`
}

function saveTemplates(db: WorkspaceDatabase, projectId: string, templates: DeliveryTemplate[]): void {
  db.setSetting(libraryKey(projectId), JSON.stringify(templates))
}

export function listDeliveryTemplates(db: WorkspaceDatabase, projectId: string): DeliveryTemplate[] {
  let templates: DeliveryTemplate[] = []
  try {
    const raw = db.getSetting(libraryKey(projectId))
    const parsed = raw ? JSON.parse(raw) : []
    if (Array.isArray(parsed)) {
      templates = (parsed as DeliveryTemplate[]).map((template) => ({
        ...template,
        sections: (template.sections || []).map((section) => ({
          ...section,
          required: section.required === undefined ? !isOptionalTemplateHeading(section.title) : section.required
        }))
      }))
    }
  } catch {
    templates = []
  }
  const hasDefault = templates.some((template) => template.id === DEFAULT_DELIVERY_TEMPLATE_ID)
  const hasActivePrd = templates.some((template) => template.kind === 'prd' && template.status === 'active')
  if (!hasDefault && !hasActivePrd) templates.push(buildDefaultDeliveryTemplate())
  return templates
}

export function listDeliveryTemplateLibrary(db: WorkspaceDatabase, projectId: string): DeliveryTemplateLibrary {
  const all = listDeliveryTemplates(db, projectId)
  const order = (templates: DeliveryTemplate[]): DeliveryTemplate[] => [...templates].sort((a, b) => {
    const statusWeight = (item: DeliveryTemplate) => item.status === 'active' ? 0 : item.status === 'candidate' ? 1 : 2
    return statusWeight(a) - statusWeight(b) || b.version - a.version || b.updatedAt.localeCompare(a.updatedAt)
  })
  return { brp: order(all.filter((item) => item.kind === 'brp')), prd: order(all.filter((item) => item.kind === 'prd')) }
}

export function getActiveDeliveryTemplate(db: WorkspaceDatabase, projectId: string, kind: DeliveryTemplateKind): DeliveryTemplate | null {
  return listDeliveryTemplates(db, projectId).find((template) => template.kind === kind && template.status === 'active') || null
}

/**
 * BRP and PRD share the same personal format. With no BRP template uploaded, reuse the active PRD
 * template while excluding screenshot-specific sections (BRP is text-only).
 */
export function getEffectiveBrpTemplate(db: WorkspaceDatabase, projectId: string): DeliveryTemplate | null {
  const direct = getActiveDeliveryTemplate(db, projectId, 'brp')
  const base = direct || getActiveDeliveryTemplate(db, projectId, 'prd')
  if (!base) return null
  const sections = base.sections.filter((section) => !isScreenshotTemplateSection(section.title))
  if (!sections.length) return null
  if (direct && sections.length === direct.sections.length) return direct
  return {
    ...base,
    id: direct ? direct.id : `${base.id}:as-brp`,
    kind: 'brp',
    name: direct ? direct.name : `沿用 PRD 格式 · ${base.name}`,
    sections
  }
}

function safeTemplateFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_').trim() || 'template'
}

export async function importDeliveryTemplate(
  db: WorkspaceDatabase,
  workspacePath: string,
  projectId: string,
  input: DeliveryTemplateImportInput
): Promise<DeliveryTemplate> {
  if (input.kind !== 'brp' && input.kind !== 'prd') throw new Error('仅支持导入 BRP 或 PRD 模板')
  if (!listDeliveryTemplates(db, projectId)) {
    // reading through the public accessor validates nothing; project existence is checked below.
  }
  if (!db.listProjects().some((project) => project.id === projectId)) throw new Error('项目不存在')
  const fileName = path.basename(input.fileName || 'template.md')
  const ext = path.extname(fileName).toLowerCase()
  if (!['.docx', '.md', '.markdown', '.txt'].includes(ext)) throw new Error('仅支持 .docx、.md / .markdown 格式的模板文档')
  const buffer = Buffer.from(input.base64, 'base64')
  if (!buffer.length) throw new Error('模板文档为空')
  if (buffer.length > 15 * 1024 * 1024) throw new Error('模板文档过大（上限 15 MB）')
  const format: 'docx' | 'md' = ext === '.docx' ? 'docx' : 'md'
  let structure: RawTemplateStructure
  if (format === 'docx') {
    const result = await mammoth.convertToHtml({ buffer })
    structure = parseHtmlTemplateStructure(result.value || '')
  } else {
    structure = parseMarkdownTemplateStructure(buffer.toString('utf8'))
  }
  if (structure.sections.length < 2) throw new Error('未识别到至少两个章节标题。请使用带标题样式（标题 1 / 标题 2）的 Word 文档，或使用 # / ## Markdown 标题。')
  const id = `doctpl_${randomUUID()}`
  const now = new Date().toISOString()
  const templateDir = path.join(workspacePath, '.workbench', 'delivery-templates')
  await fs.mkdir(templateDir, { recursive: true })
  const styleFileName = `${id}${ext === '.docx' ? '.docx' : '.md'}`
  await fs.writeFile(path.join(templateDir, styleFileName), buffer)
  const baseName = fileName.replace(/\.[^.]+$/, '').trim()
  const template: DeliveryTemplate = {
    id, projectId, kind: input.kind,
    name: baseName || `${input.kind.toUpperCase()} 模板`,
    version: 1, status: 'candidate', sourceFileName: fileName, sourceFormat: format,
    sections: structure.sections, tableHeaders: structure.tableHeaders, terminology: structure.terminology,
    styleRefPath: path.relative(workspacePath, path.join(templateDir, styleFileName)).replace(/\\/g, '/'),
    createdAt: now, updatedAt: now, optimization: null
  }
  const all = listDeliveryTemplates(db, projectId)
  all.push(template)
  saveTemplates(db, projectId, all)
  return template
}

export function activateDeliveryTemplate(db: WorkspaceDatabase, projectId: string, templateId: string): DeliveryTemplate {
  const all = listDeliveryTemplates(db, projectId)
  const target = all.find((template) => template.id === templateId)
  if (!target) throw new Error('模板不存在')
  if (target.status === 'archived' && target.optimization) target.optimization = null
  for (const template of all) {
    if (template.kind === target.kind && template.id !== target.id && template.status === 'active') template.status = 'archived'
  }
  target.status = 'active'
  target.updatedAt = new Date().toISOString()
  saveTemplates(db, projectId, all)
  return target
}

function sectionsFromArtifact(db: WorkspaceDatabase, projectId: string, kind: DeliveryTemplateKind): { sections: DeliveryTemplateSection[]; versionLabel: string } | null {
  const project = db.getProject()
  const versions = db.listVersions(projectId)
  const currentId = project.currentVersionId || versions.find((version) => version.isCurrent)?.id || versions[0]?.id
  const version = versions.find((item) => item.id === currentId) || versions[0]
  if (!version) return null
  if (kind === 'brp') {
    const brp = db.getBrp(projectId, version.id)
    if (!brp) return null
    const structure = parseMarkdownTemplateStructure(brp.content)
    return { sections: structure.sections, versionLabel: version.label }
  }
  const prd = db.getPrd(projectId, version.id)
  if (!prd) return null
  const seen = new Set<string>()
  const sections: DeliveryTemplateSection[] = []
  for (const section of prd.sections) {
    const normalized = normalizeTemplateHeading(section.title)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    sections.push({ title: section.title, normalized, level: 2, required: !isOptionalTemplateHeading(section.title) })
  }
  return { sections, versionLabel: version.label }
}

export function proposeTemplateOptimization(db: WorkspaceDatabase, projectId: string, templateId: string): DeliveryTemplate {
  const all = listDeliveryTemplates(db, projectId)
  const target = all.find((template) => template.id === templateId)
  if (!target) throw new Error('模板不存在')
  if (target.status !== 'active') throw new Error('只能对当前启用的项目模板提出优化建议')
  const latest = sectionsFromArtifact(db, projectId, target.kind)
  if (!latest) throw new Error(`当前项目还没有${target.kind.toUpperCase()}产物，暂时没有可供学习的修改样本`)
  const existing = new Set(target.sections.map((section) => section.normalized))
  const extras = latest.sections.filter((section) => !existing.has(section.normalized))
  const now = new Date().toISOString()
  let optimization: DeliveryTemplateOptimization | null = null
  if (extras.length) {
    optimization = {
      id: `opt_${randomUUID()}`,
      summary: `从当前版本 ${latest.versionLabel} 的 ${target.kind.toUpperCase()} 中学习到 ${extras.length} 个模板尚未包含的章节，建议加入模板。`,
      basis: `来源：当前版本 ${latest.versionLabel} 的${target.kind.toUpperCase()}实际保存内容；仅学习章节结构，不复制业务内容。`,
      proposedSections: [...target.sections, ...extras.map((section) => ({ ...section, level: 2 }))],
      addedSections: extras.map((section) => section.title),
      createdAt: now
    }
  }
  target.optimization = optimization
  target.updatedAt = now
  saveTemplates(db, projectId, all)
  return target
}

export function acceptTemplateOptimization(db: WorkspaceDatabase, projectId: string, templateId: string): DeliveryTemplate {
  const all = listDeliveryTemplates(db, projectId)
  const target = all.find((template) => template.id === templateId)
  if (!target) throw new Error('模板不存在')
  const optimization = target.optimization
  if (!optimization || !optimization.addedSections.length) throw new Error('没有待确认的模板优化建议')
  const now = new Date().toISOString()
  for (const template of all) {
    if (template.kind === target.kind && template.id !== target.id && template.status === 'active') template.status = 'archived'
  }
  target.status = 'archived'
  target.optimization = null
  target.updatedAt = now
  const next: DeliveryTemplate = {
    ...target,
    id: `doctpl_${randomUUID()}`,
    version: target.version + 1,
    status: 'active',
    sections: optimization.proposedSections,
    createdAt: now,
    updatedAt: now,
    optimization: null
  }
  all.push(next)
  saveTemplates(db, projectId, all)
  return next
}

export function dismissTemplateOptimization(db: WorkspaceDatabase, projectId: string, templateId: string): DeliveryTemplate {
  const all = listDeliveryTemplates(db, projectId)
  const target = all.find((template) => template.id === templateId)
  if (!target) throw new Error('模板不存在')
  target.optimization = null
  target.updatedAt = new Date().toISOString()
  saveTemplates(db, projectId, all)
  return target
}

export function templateSectionsText(template: DeliveryTemplate): string {
  return template.sections.map((section, index) => `${index + 1}. ${section.title}`).join('\n')
}

export async function readTemplateSourceText(workspacePath: string, template: DeliveryTemplate): Promise<string> {
  const absolute = path.resolve(workspacePath, template.styleRefPath)
  if (!absolute.startsWith(`${path.resolve(workspacePath)}${path.sep}`)) return ''
  try {
    const buffer = await fs.readFile(absolute)
    if (template.sourceFormat === 'docx') return (await mammoth.extractRawText({ buffer })).value || ''
    return buffer.toString('utf8')
  } catch {
    return ''
  }
}
