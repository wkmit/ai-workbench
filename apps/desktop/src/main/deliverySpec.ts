import { createHash } from 'node:crypto'
import { extractMarkdownHeadings, stripMarkdownInline } from '../shared/markdownOutline'
import type {
  DeliveryArtifactState,
  DeliveryConfirmationEvidence,
  DeliveryContextSource,
  DeliveryIssue,
  DeliveryOverview,
  DeliveryReviewState,
  DeliveryTemplate,
  ModelConfig,
  PrdSection,
  ProjectSummary,
  RequirementDetail,
  RequirementSummary,
  VersionSummary
} from '../shared/types'
import type { WorkspaceDatabase } from './db'
import { describeExistingFeatureMatch } from './projectIntelligence'
import { getActiveDeliveryTemplate, getEffectiveBrpTemplate, isScreenshotTemplateSection, normalizeTemplateHeading } from './deliveryTemplates'
import { readSemanticReview } from './deliveryReview'

export interface DeliveryModelSummary {
  provider: string
  model: string
  name: string
  configured: boolean
}

export interface GenerationRequirement {
  id: string
  requirementNo: string
  title: string
  summary: string
  priority: string
  refineStatus: string
  deliveryStatus: string
  designStatus: string
  points: Array<{ id: string; title: string; detail: string; status: string; versionLabel?: string }>
  designLogic: string
  designFlow: string
  designFlows: string[]
  designImpacts: Array<{ dimension: string; detail: string; status: string }>
  documentIds: string[]
}

export interface DeliveryGenerationContext {
  project: ProjectSummary
  unitName: string
  version: VersionSummary
  requirements: GenerationRequirement[]
  documents: Array<{ id: string; title: string; type: string; content: string }>
  existingFunctionality: { summary: string; matches: string[]; indexedRepositories: number }
  brpExcerpt: string
  prototype: { exists: boolean; screens: string[]; generatedAt: string }
}

const DEFAULT_REQUIRED_SECTIONS: Array<{ key: string; label: string; pattern: RegExp }> = [
  { key: 'scope', label: '适用范围', pattern: /适用范围/ },
  { key: 'background', label: '业务背景', pattern: /业务背景|背景/ },
  { key: 'constraints', label: '限制条件', pattern: /限制条件|约束|边界|不做|限制/ },
  { key: 'implementation', label: '需求实现', pattern: /需求实现|功能需求|需求说明/ }
]

const REQUIRED_BRP_SECTIONS: Array<{ key: string; label: string; pattern: RegExp }> = DEFAULT_REQUIRED_SECTIONS.map((section) => ({ ...section }))

const REQUIRED_PRD_SECTIONS: Array<{ key: string; label: string; pattern: RegExp }> = DEFAULT_REQUIRED_SECTIONS.map((section) => ({ ...section }))

export function requirementsForVersion(db: WorkspaceDatabase, projectId: string, version: VersionSummary): RequirementSummary[] {
  return db.listRequirements(projectId).filter((requirement) => (
    requirement.versionId
      ? requirement.versionId === version.id
      : requirement.versionLabel === version.label
  ))
}

function headingTexts(markdown: string): string[] {
  return extractMarkdownHeadings(markdown, '', 4).map((heading) => heading.text)
}

function missingSections(titles: string[], groups: Array<{ key: string; label: string; pattern: RegExp }>): Array<{ key: string; label: string }> {
  return groups.filter((group) => !titles.some((title) => group.pattern.test(title))).map((group) => ({ key: group.key, label: group.label }))
}

function countTodoMarkdown(markdown: string): number {
  const matches = markdown.match(/\[TODO[^\]]*\]|【待确认】|\[待确认\]/g)
  return matches ? matches.length : 0
}

export function structuredFieldsFromMarkdown(markdown: string): { sourceRefs: string[]; requirementPointIds: string[]; openQuestions: string[] } {
  const sourceRefs = Array.from(markdown.matchAll(/\[来源\s*[:：]\s*([A-Za-z]+)\s*[:：]\s*([^\]]+)\]/g)).map((match) => `${match[1].toUpperCase()}:${match[2].trim()}`)
  const openQuestions = markdown.split(/\r?\n/).map((line) => line.trim()).filter((line) => /TODO|待确认/.test(line)).slice(0, 20)
  return { sourceRefs: Array.from(new Set(sourceRefs)), requirementPointIds: [], openQuestions }
}

/** Derived structured view for BRP; the stored source of truth remains the editable Markdown baseline. */
export function parseBrpStructuredSections(markdown: string): Array<{ id: string; title: string; body: string; sourceRefs: string[]; requirementPointIds: string[]; openQuestions: string[] }> {
  const sections: Array<{ id: string; title: string; body: string; sourceRefs: string[]; requirementPointIds: string[]; openQuestions: string[] }> = []
  let current: { id: string; title: string; lines: string[] } | null = null
  let fenced = false
  const commit = (): void => {
    if (!current) return
    const body = current.lines.join('\n').trim()
    const fields = structuredFieldsFromMarkdown(body)
    sections.push({ id: current.id, title: current.title, body, ...fields })
  }
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (/^```/.test(line.trim())) fenced = !fenced
    const match = !fenced ? line.match(/^##\s+(.+?)\s*$/) : null
    if (match) {
      commit()
      current = { id: `brp-s${sections.length + 1}`, title: match[1], lines: [] }
    } else if (current) current.lines.push(line)
  }
  commit()
  return sections
}

function includesRequirement(markdown: string, requirement: RequirementSummary): boolean {
  return markdown.includes(requirement.title)
    || markdown.includes(requirement.id)
    || Boolean(requirement.requirementNo && markdown.includes(requirement.requirementNo))
}

function issue(id: string, severity: DeliveryIssue['severity'], message: string): DeliveryIssue {
  return { id, severity, message }
}

function displayTime(value: string): string {
  if (!value) return '未知时间'
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('zh-CN', { hour12: false }) : value
}

function documentForVersion(db: WorkspaceDatabase, projectId: string, version: VersionSummary): RequirementDetail[] {
  return requirementsForVersion(db, projectId, version).map((requirement) => db.getRequirementDetail(requirement.id))
}

function selectedDocuments(db: WorkspaceDatabase, projectId: string, version: VersionSummary, details: RequirementDetail[]): DeliveryGenerationContext['documents'] {
  const linkedIds = new Set(details.flatMap((detail) => detail.documentIds))
  return db.listDocuments(projectId)
    .filter((document) => document.enabled && !['BRP', 'PRD', '原型'].includes(document.type))
    .filter((document) => document.versionId === version.id || document.businessUnitId === version.businessUnitId || linkedIds.has(document.id))
    .sort((a, b) => Number(linkedIds.has(b.id)) - Number(linkedIds.has(a.id)))
    .slice(0, 8)
    .map((document) => ({
      id: document.id,
      title: document.title,
      type: document.type,
      content: document.content.replace(/\s+/g, ' ').trim().slice(0, 1600)
    }))
}

function templateMissingSections(titles: string[], template: DeliveryTemplate): string[] {
  const normalizedTitles = titles.map(normalizeTemplateHeading).filter(Boolean)
  return template.sections
    .filter((section) => section.required !== false)
    .filter((section) => !normalizedTitles.some((title) => title === section.normalized || title.includes(section.normalized) || section.normalized.includes(title)))
    .map((section) => section.title)
}

function templateMissingOutline(text: string, template: DeliveryTemplate | null | undefined): string[] {
  if (!template) return []
  const plain = (text || '').replace(/^#{1,6}\s*/gm, '')
  const haystack = normalizeTemplateHeading(plain)
  const missing: string[] = []
  for (const item of template.outline || []) {
    const label = String(item.label || '').trim()
    if (!label) continue
    const normalized = normalizeTemplateHeading(label)
    if (normalized && !haystack.includes(normalized)) missing.push(label)
  }
  return missing
}

/** Verify structured source tokens point at real objects in the current project/version. */
export function validateSourceReferences(db: WorkspaceDatabase, projectId: string, version: VersionSummary, markdown: string): DeliveryIssue[] {
  const matches = Array.from(markdown.matchAll(/\[来源\s*[:：]\s*([A-Za-z]+)\s*[:：]\s*([^\]]+)\]/g))
  const issues: DeliveryIssue[] = []
  const seen = new Set<string>()
  const reqs = requirementsForVersion(db, projectId, version)
  const docs = db.listDocuments(projectId)
  const existing = db.getExistingFunctionalitySnapshot(projectId, {
    businessUnitId: version.businessUnitId,
    text: reqs.map((requirement) => `${requirement.title} ${requirement.summary}`).join(' ')
  })
  const codeCorpus = `${existing.summary}\n${existing.matches.map(describeExistingFeatureMatch).join('\n')}\n${existing.repositories.map((repository) => `${repository.name} ${repository.routes.join(' ')} ${repository.components.join(' ')}`).join('\n')}`.toLowerCase()
  const brp = db.getBrp(projectId, version.id)
  const brpTitles = brp ? headingTexts(brp.content).map(normalizeTemplateHeading) : []
  for (const match of matches) {
    const kind = match[1].toUpperCase()
    const value = match[2].trim()
    const key = `${kind}:${value}`
    if (seen.has(key)) continue
    seen.add(key)
    if (kind === 'REQ') {
      const requirement = reqs.find((item) => item.id === value || item.requirementNo === value || item.title === value || item.title.includes(value) || value.includes(item.title))
      if (!requirement) issues.push(issue(`source-req-${value}`, 'block', `来源引用无效：${match[0]} 不属于当前版本需求。`))
    } else if (kind === 'DOC') {
      const found = docs.some((document) => document.enabled && (document.title === value || document.title.includes(value) || value.includes(document.title)))
      if (!found) issues.push(issue(`source-doc-${value}`, 'block', `来源引用无效：未找到文档「${value}」。`))
    } else if (kind === 'CODE') {
      const needle = value.toLowerCase()
      if (!needle || !codeCorpus.includes(needle)) issues.push(issue(`source-code-${value}`, 'warn', `代码来源「${value}」未在当前已索引代码 / 已有功能快照中匹配到，请核对。`))
    } else if (kind === 'BRP') {
      const normalized = normalizeTemplateHeading(value)
      const found = Boolean(brp) && (value.includes(version.label) || brpTitles.some((title) => title.includes(normalized) || normalized.includes(title)))
      if (!found) issues.push(issue(`source-brp-${value}`, 'warn', `BRP 来源「${value}」未匹配当前版本章节，请核对。`))
    } else {
      issues.push(issue(`source-unknown-${kind}-${value}`, 'warn', `未识别的来源类型「${kind}」：${match[0]}`))
    }
  }
  return issues
}

export function validateBrp(db: WorkspaceDatabase, projectId: string, version: VersionSummary, reqs: RequirementSummary[], details?: RequirementDetail[], template?: DeliveryTemplate | null): DeliveryIssue[] {
  const doc = db.getBrp(projectId, version.id)
  if (!doc) return [issue('brp-missing', 'block', '尚未生成 BRP 草稿。')]
  const issues: DeliveryIssue[] = []
  const markdown = doc.content
  const headings = headingTexts(markdown)
  if (!headings.length) issues.push(issue('brp-no-headings', 'block', 'BRP 没有可识别的一级 / 二级章节标题。'))
  if (template) {
    for (const [index, title] of templateMissingSections(headings, template).entries()) issues.push(issue(`brp-template-${index}`, 'block', `不符合项目模板「${template.name} v${template.version}」：缺少章节「${title}」`))
    for (const [index, title] of templateMissingOutline(markdown, template).entries()) issues.push(issue(`brp-template-format-${index}`, 'warn', `模板格式提示：未找到「${title}」相关子结构，建议按启用模板补全。`))
  } else {
    const missing = missingSections(headings, REQUIRED_BRP_SECTIONS)
    for (const section of missing) issues.push(issue(`brp-missing-${section.key}`, 'block', `缺少必需章节：${section.label}`))
  }
  if (markdown.replace(/\s/g, '').length < 80) issues.push(issue('brp-too-short', 'block', 'BRP 正文过短，无法说明当前版本变更。'))
  for (const requirement of reqs) {
    if (!includesRequirement(markdown, requirement)) issues.push(issue(`brp-req-${requirement.id}`, 'block', `未覆盖当前版本需求：${requirement.title}`))
  }
  const detailList = details || documentForVersion(db, projectId, version)
  for (const detail of detailList) {
    for (const point of detail.points) {
      if (!markdown.includes(point.title)) issues.push(issue(`brp-point-${point.id}`, 'warn', `建议在 BRP 中承接需求点：${detail.title} / ${point.title}`))
    }
  }
  const todoCount = countTodoMarkdown(markdown)
  if (todoCount > 0) issues.push(issue('brp-todo', 'warn', `保留了 ${todoCount} 处待确认信息，确认基线前需人工补齐或明确接受。`))
  issues.push(...validateSourceReferences(db, projectId, version, markdown))
  if (/市场规模|市场份额|竞品分析|TAM|SAM|SOM/.test(markdown)) issues.push(issue('brp-market', 'block', '内部交付 BRP 不得混入商业化市场分析、市场份额或 TAM/SAM/SOM 预测。'))
  if (!/\[来源[:：]|来源[:：]|\[来源: REQ:|REQ[-_A-Z0-9]|\[来源: CODE:/.test(markdown)) issues.push(issue('brp-no-sources', 'warn', '未识别到来源标注；正文中的业务事实应能回链到需求、文档或代码。'))
  return issues
}

function screenshotCoverage(db: WorkspaceDatabase, projectId: string, version: VersionSummary, reqs: RequirementSummary[]): { count: number; covered: Set<string> } {
  const prd = db.getPrd(projectId, version.id)
  const screenshots = prd?.screenshots || []
  const covered = new Set<string>()
  for (const shot of screenshots) {
    if (reqs.some((requirement) => requirement.id === shot.requirementId)) covered.add(shot.requirementId)
  }
  return { count: screenshots.length, covered }
}

export function validatePrd(db: WorkspaceDatabase, projectId: string, version: VersionSummary, reqs: RequirementSummary[], details?: RequirementDetail[], template?: DeliveryTemplate | null): DeliveryIssue[] {
  const prd = db.getPrd(projectId, version.id)
  if (!prd) return [issue('prd-missing', 'block', '尚未生成 PRD 草稿。')]
  const issues: DeliveryIssue[] = []
  if (!db.getBrp(projectId, version.id)) issues.push(issue('prd-missing-brp', 'block', 'PRD 必须承接当前版本 BRP；请先生成 BRP 业务基线。'))
  const fullMarkdown = prd.sections.map((section) => `## ${section.title}\n\n${section.body}`).join('\n\n')
  const titles = prd.sections.map((section) => section.title)
  if (template) {
    for (const [index, title] of templateMissingSections(titles, template).entries()) issues.push(issue(`prd-template-${index}`, 'block', `不符合项目模板「${template.name} v${template.version}」：缺少章节「${title}」`))
    for (const [index, title] of templateMissingOutline(fullMarkdown, template).entries()) issues.push(issue(`prd-template-format-${index}`, 'warn', `模板格式提示：未找到「${title}」相关子结构，建议按启用模板补全。`))
  } else {
    const missing = missingSections(titles, REQUIRED_PRD_SECTIONS)
    for (const section of missing) issues.push(issue(`prd-missing-${section.key}`, 'block', `缺少必需章节：${section.label}`))
  }
  if (fullMarkdown.replace(/\s/g, '').length < 120) issues.push(issue('prd-too-short', 'block', 'PRD 正文过短，无法说明当前版本变更。'))
  for (const requirement of reqs) {
    if (!includesRequirement(fullMarkdown, requirement)) issues.push(issue(`prd-req-${requirement.id}`, 'block', `PRD 未覆盖当前版本需求：${requirement.title}`))
  }
  const detailList = details || documentForVersion(db, projectId, version)
  for (const detail of detailList) {
    for (const point of detail.points) {
      if (!fullMarkdown.includes(point.title)) issues.push(issue(`prd-point-${point.id}`, 'block', `PRD 未覆盖需求点：${detail.title} / ${point.title}`))
    }
  }
  const shotInfo = screenshotCoverage(db, projectId, version, reqs)
  if (reqs.length && shotInfo.count === 0) issues.push(issue('prd-no-screenshots', 'block', '当前版本 PRD 尚无原型页面截图，不能形成“每个需求对应截图”的完整产出。'))
  else {
    for (const requirement of reqs) {
      if (!shotInfo.covered.has(requirement.id)) issues.push(issue(`prd-shot-${requirement.id}`, 'warn', `需求「${requirement.title}」尚无对应页面截图；若为非界面需求请显式标注，否则重新抓取截图。`))
      const detail = detailList.find((item) => item.id === requirement.id)
      const uiRelated = detail ? detail.points.length > 0 || /页面|界面|表单|列表|弹窗|工作台|看板/.test(`${requirement.title} ${requirement.summary}`) : false
      if (uiRelated && !shotInfo.covered.has(requirement.id)) {
        const already = issues.some((item) => item.id === `prd-shot-${requirement.id}` && item.severity === 'warn')
        if (!already) issues.push(issue(`prd-shot-${requirement.id}`, 'warn', `需求「${requirement.title}」尚无对应页面截图。`))
      }
    }
  }
  const todoCount = countTodoMarkdown(fullMarkdown)
  if (todoCount > 0) issues.push(issue('prd-todo', 'warn', `PRD 仍有 ${todoCount} 处待确认信息，确认前需补齐或明确接受。`))
  issues.push(...validateSourceReferences(db, projectId, version, fullMarkdown))
  if (!/\[来源[:：]|来源[:：]|REQ[-_A-Z0-9]|\[来源: CODE:/.test(fullMarkdown)) issues.push(issue('prd-no-sources', 'warn', '未识别到来源标注；规则、数据与验收应可回链到来源。'))
  return issues
}

export function validatePrototype(db: WorkspaceDatabase, version: VersionSummary, reqs: RequirementSummary[]): DeliveryIssue[] {
  const prototype = db.getVersionPrototype(version.id)
  if (!prototype?.html || !prototype.html.includes('interactive-prototype-v2')) return [issue('prototype-missing', 'block', '当前版本还没有可交互的版本级原型。')]
  const issues: DeliveryIssue[] = []
  if (!prototype.screens.length) issues.push(issue('prototype-no-screens', 'block', '版本原型没有可识别的页面清单。'))
  if (reqs.length) {
    const covered = new Set(prototype.screenModels.map((screen) => screen.requirementId).filter(Boolean) as string[])
    for (const requirement of reqs) {
      if (!covered.has(requirement.id)) issues.push(issue(`prototype-req-${requirement.id}`, 'warn', `版本原型未标明覆盖需求：${requirement.title}`))
    }
    for (const detail of reqs.map((requirement) => db.getRequirementDetail(requirement.id))) {
      for (const point of detail.points) {
        const coveredPoint = prototype.screenModels.some((screen) => screen.requirementId === detail.id && (screen.requirementPointIds || []).includes(point.id))
        if (!coveredPoint) issues.push(issue(`prototype-point-${point.id}`, 'warn', `版本原型未标明覆盖需求点：${point.title}`))
      }
    }
  }
  if (!/<button|<a\s|<input|<select|<textarea/i.test(prototype.html)) issues.push(issue('prototype-not-interactive', 'block', '原型 HTML 未发现可交互控件。'))
  return issues
}

export interface StoredConfirmation {
  digest: string
  confirmedAt: string
  acceptedWarnings?: string[]
  acceptedDeterministicWarnings?: Array<{ id: string; message: string }>
  acceptedReviewWarnings?: DeliveryReviewState['issues']
  reviewModel?: string
  reviewDigest?: string
  reviewReviewedAt?: string
  localUserLabel?: string
}

function confirmationKey(projectId: string, versionId: string, kind: DeliveryArtifactState['kind']): string {
  return `delivery_confirmation:${projectId}:${versionId}:${kind}`
}

function readConfirmation(db: WorkspaceDatabase, projectId: string, versionId: string, kind: DeliveryArtifactState['kind']): StoredConfirmation | null {
  try {
    const raw = db.getSetting(confirmationKey(projectId, versionId, kind))
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredConfirmation
    return parsed.digest ? parsed : null
  } catch {
    return null
  }
}

function artifactDigest(db: WorkspaceDatabase, projectId: string, version: VersionSummary, kind: DeliveryArtifactState['kind']): string {
  let payload = ''
  if (kind === 'brp') payload = db.getBrp(projectId, version.id)?.content || ''
  else if (kind === 'prd') {
    const prd = db.getPrd(projectId, version.id)
    payload = prd ? JSON.stringify({ title: prd.title, version: prd.version, sections: prd.sections, screenshots: prd.screenshots.map((shot) => `${shot.id}:${shot.screenTitle}:${shot.filePath}`) }) : ''
  } else payload = db.getVersionPrototype(version.id)?.html || ''
  return createHash('sha256').update(payload).digest('hex')
}

export function deliveryArtifactDigest(db: WorkspaceDatabase, projectId: string, versionId: string, kind: DeliveryArtifactState['kind']): string {
  const version = db.listVersions(projectId).find((item) => item.id === versionId)
  if (!version) throw new Error('版本不存在')
  return artifactDigest(db, projectId, version, kind)
}

function artifactState(kind: DeliveryArtifactState['kind'], label: string, exists: boolean, summary: string, updatedAt: string, issues: DeliveryIssue[], digest: string, stored: StoredConfirmation | null, projectId: string, versionId: string, db: WorkspaceDatabase): DeliveryArtifactState {
  const confirmed = Boolean(stored && stored.digest === digest && exists)
  return {
    kind, label, exists, ready: exists && !issues.some((item) => item.severity === 'block'), confirmed,
    confirmedAt: confirmed ? stored?.confirmedAt || '' : '', stale: Boolean(stored && stored.digest !== digest),
    review: readSemanticReview(db, projectId, versionId, kind, digest),
    summary, updatedAt, issues,
    ...(confirmed && stored ? { confirmation: confirmationEvidence(stored) } : {})
  }
}

function confirmationEvidence(stored: StoredConfirmation): DeliveryConfirmationEvidence {
  return {
    digest: stored.digest,
    confirmedAt: stored.confirmedAt,
    localUserLabel: stored.localUserLabel || '',
    acceptedDeterministicWarnings: stored.acceptedDeterministicWarnings || [],
    acceptedReviewWarnings: stored.acceptedReviewWarnings || [],
    reviewModel: stored.reviewModel || '',
    reviewDigest: stored.reviewDigest || '',
    reviewReviewedAt: stored.reviewReviewedAt || ''
  }
}

/** Evidence recorded for the current content digest, or null when the confirmation is stale/missing. */
export function getDeliveryConfirmationEvidence(
  db: WorkspaceDatabase,
  projectId: string,
  versionId: string,
  kind: DeliveryArtifactState['kind']
): DeliveryConfirmationEvidence | null {
  const stored = readConfirmation(db, projectId, versionId, kind)
  if (!stored) return null
  const version = db.listVersions(projectId).find((item) => item.id === versionId)
  if (!version || stored.digest !== artifactDigest(db, projectId, version, kind)) return null
  return confirmationEvidence(stored)
}

export function buildGenerationContext(db: WorkspaceDatabase, projectId: string, versionId: string): DeliveryGenerationContext {
  const project = db.getProject()
  if (project.id !== projectId) throw new Error('项目上下文不一致')
  const version = db.listVersions(projectId).find((item) => item.id === versionId)
  if (!version) throw new Error('版本不存在')
  const unitName = db.listBusinessUnits(projectId).find((item) => item.id === version.businessUnitId)?.name || '未归属业务单元'
  const reqs = requirementsForVersion(db, projectId, version)
  const details = reqs.map((requirement) => db.getRequirementDetail(requirement.id))
  const requirements: GenerationRequirement[] = reqs.map((requirement, index) => {
    const detail = details[index]
    return {
      id: requirement.id,
      requirementNo: requirement.requirementNo || '',
      title: requirement.title,
      summary: requirement.summary,
      priority: requirement.priority,
      refineStatus: requirement.refineStatus,
      deliveryStatus: requirement.deliveryStatus,
      designStatus: requirement.designStatus || '待确认',
      points: detail.points.map((point) => ({ id: point.id, title: point.title, detail: point.detail, status: point.status, versionLabel: point.versionLabel })),
      designLogic: detail.designLogic,
      designFlow: detail.designFlow,
      designFlows: detail.designFlows,
      designImpacts: detail.designImpacts.map((impact) => ({ dimension: impact.dimension, detail: impact.detail, status: impact.status })),
      documentIds: detail.documentIds
    }
  })
  const existing = db.getExistingFunctionalitySnapshot(projectId, {
    businessUnitId: version.businessUnitId,
    text: reqs.map((requirement) => `${requirement.title} ${requirement.summary} ${requirements.find((item) => item.id === requirement.id)?.designLogic || ''}`).join(' ')
  })
  const brp = db.getBrp(projectId, version.id)
  const prototype = db.getVersionPrototype(version.id)
  return {
    project,
    unitName,
    version,
    requirements,
    documents: selectedDocuments(db, projectId, version, details),
    existingFunctionality: {
      summary: existing.summary.slice(0, 3000),
      matches: existing.matches.slice(0, 8).map(describeExistingFeatureMatch),
      indexedRepositories: existing.repositories.filter((repository) => repository.indexed).length
    },
    brpExcerpt: brp?.content.replace(/^#\s+[^\n]*\n+/, '').slice(0, 4500) || '',
    prototype: {
      exists: Boolean(prototype?.html),
      screens: prototype?.screens.slice(0, 60) || [],
      generatedAt: prototype?.generatedAt || ''
    }
  }
}

export function getDeliveryOverview(db: WorkspaceDatabase, projectId: string, versionId: string, model: DeliveryModelSummary): DeliveryOverview {
  const project = db.getProject()
  if (project.id !== projectId) throw new Error('项目上下文不一致')
  const versions = db.listVersions(projectId)
  const version = versions.find((item) => item.id === versionId) || versions.find((item) => item.isCurrent) || versions[0]
  if (!version) throw new Error('当前项目还没有版本')
  const unitName = db.listBusinessUnits(projectId).find((item) => item.id === version.businessUnitId)?.name || '未归属业务单元'
  const reqs = requirementsForVersion(db, projectId, version)
  const details = reqs.map((requirement) => db.getRequirementDetail(requirement.id))
  const pointCount = details.reduce((sum, detail) => sum + detail.points.length, 0)
  const confirmedDesignCount = reqs.filter((requirement) => requirement.designStatus === '已确认').length
  const docs = selectedDocuments(db, projectId, version, details)
  const repoCount = db.listCodeRepositoryViews(projectId, version.businessUnitId).filter((repository) => repository.enabled && repository.index).length
  const brp = db.getBrp(projectId, version.id)
  const prd = db.getPrd(projectId, version.id)
  const prototype = db.getVersionPrototype(version.id)
  const brpTemplate = getEffectiveBrpTemplate(db, projectId)
  const prdTemplate = getActiveDeliveryTemplate(db, projectId, 'prd')

  const sources: DeliveryContextSource[] = [
    {
      key: 'version-goal', label: '版本目标', count: version.summary.trim() ? 1 : 0,
      detail: version.summary.trim() || '尚未填写版本目标与范围说明',
      state: version.summary.trim() ? 'ready' : 'missing'
    },
    {
      key: 'requirements', label: '版本需求', count: reqs.length,
      detail: reqs.length ? reqs.map((item) => `${item.priority} · ${item.title}`).slice(0, 4).join('；') + (reqs.length > 4 ? ` 等 ${reqs.length} 条` : '') : '尚未录入当前版本需求',
      state: reqs.length ? 'ready' : 'missing'
    },
    {
      key: 'points', label: '需求点', count: pointCount,
      detail: pointCount ? `覆盖 ${reqs.filter((requirement) => (requirement.pointCount || 0) > 0).length} / ${reqs.length} 条需求` : '尚未拆解需求点，PRD 无法按点追踪与验收',
      state: pointCount ? 'ready' : 'missing'
    },
    {
      key: 'designs', label: '已确认需求设计', count: confirmedDesignCount,
      detail: reqs.length ? `${confirmedDesignCount} / ${reqs.length} 条需求的设计已确认` : '尚无需求设计',
      state: reqs.length > 0 && confirmedDesignCount === reqs.length ? 'ready' : confirmedDesignCount > 0 ? 'partial' : 'missing'
    },
    {
      key: 'documents', label: '关联 / 版本文档', count: docs.length,
      detail: docs.length ? docs.slice(0, 4).map((document) => document.title).join('；') : '未找到当前版本关联的参考资料',
      state: docs.length ? 'ready' : 'missing'
    },
    {
      key: 'code', label: '已索引代码库', count: repoCount,
      detail: repoCount ? `${repoCount} 个代码库已索引，可对照现有功能与设计基线` : '尚未加载当前业务单元的代码库记忆',
      state: repoCount ? 'ready' : 'missing'
    },
    {
      key: 'brp', label: 'BRP 业务基线', count: brp ? 1 : 0,
      detail: brp ? `${brp.title} · 更新于 ${displayTime(brp.updatedAt)}` : '尚未生成 BRP',
      state: brp ? 'ready' : 'missing'
    },
    {
      key: 'prototype', label: '版本级原型', count: prototype?.screens.length || 0,
      detail: prototype?.html ? `${prototype.screens.length} 个页面 · 生成于 ${displayTime(prototype.generatedAt)}` : '尚未生成版本级可交互原型',
      state: prototype?.html ? 'ready' : 'missing'
    }
  ]

  const brpIssues = validateBrp(db, projectId, version, reqs, details, brpTemplate)
  const prototypeIssues = validatePrototype(db, version, reqs)
  const prdIssues = validatePrd(db, projectId, version, reqs, details, prdTemplate)
  const artifacts: DeliveryArtifactState[] = [
    artifactState('brp', 'BRP', Boolean(brp), brp ? '版本级业务需求基线' : '未生成', brp?.updatedAt || '', brpIssues, artifactDigest(db, projectId, version, 'brp'), readConfirmation(db, projectId, version.id, 'brp'), projectId, version.id, db),
    artifactState('prototype', '可交互原型', Boolean(prototype?.html), prototype?.html ? `版本级整体原型 · ${prototype.screens.length} 个页面` : '未生成', prototype?.generatedAt || '', prototypeIssues, artifactDigest(db, projectId, version, 'prototype'), readConfirmation(db, projectId, version.id, 'prototype'), projectId, version.id, db),
    artifactState('prd', 'PRD', Boolean(prd), prd ? `文档 ${prd.version} · ${prd.sections.length} 个章节 · ${prd.screenshots.length} 张截图` : '未生成', prd?.updatedAt || '', prdIssues, artifactDigest(db, projectId, version, 'prd'), readConfirmation(db, projectId, version.id, 'prd'), projectId, version.id, db)
  ]
  return {
    projectId: project.id, projectName: project.name, unitName, versionId: version.id, versionLabel: version.label,
    versionGoal: version.summary, generatedAt: new Date().toISOString(), sources, artifacts, model,
    prototypeAnnotationsEnabled: db.getSetting(`prototype_annotations:${projectId}`) === '1'
  }
}

/** Confirm the current content as a human baseline. Any later content change makes the confirmation visibly stale. */
export function confirmDeliveryArtifact(
  db: WorkspaceDatabase,
  projectId: string,
  versionId: string,
  kind: DeliveryArtifactState['kind'],
  acceptedWarningIds: string[] = [],
  options: { review?: DeliveryReviewState; localUserLabel?: string } = {}
): void {
  const versions = db.listVersions(projectId)
  const version = versions.find((item) => item.id === versionId)
  if (!version) throw new Error('版本不存在')
  const reqs = requirementsForVersion(db, projectId, version)
  const details = reqs.map((requirement) => db.getRequirementDetail(requirement.id))
  const issues = kind === 'brp'
    ? validateBrp(db, projectId, version, reqs, details, getEffectiveBrpTemplate(db, projectId))
    : kind === 'prototype' ? validatePrototype(db, version, reqs) : validatePrd(db, projectId, version, reqs, details, getActiveDeliveryTemplate(db, projectId, 'prd'))
  const exists = kind === 'brp' ? Boolean(db.getBrp(projectId, version.id)) : kind === 'prototype' ? Boolean(db.getVersionPrototype(version.id)?.html) : Boolean(db.getPrd(projectId, version.id))
  if (!exists) throw new Error('尚未生成该产物，不能确认基线')
  const blockers = issues.filter((item) => item.severity === 'block')
  if (blockers.length) throw new Error(`仍有阻断项，不能确认基线：${blockers.slice(0, 3).map((item) => item.message).join('；')}`)
  const warnings = issues.filter((item) => item.severity === 'warn')
  const unaccepted = warnings.filter((item) => !acceptedWarningIds.includes(item.id))
  if (unaccepted.length) throw new Error(`仍有 ${unaccepted.length} 项提示需人工确认接受后方可确认基线：${unaccepted.slice(0, 3).map((item) => item.message).join('；')}`)
  const acceptedSet = new Set(acceptedWarningIds)
  const review = options.review
  const acceptedReviewWarnings = (review?.issues || []).filter((item) => item.severity === 'warn' && acceptedSet.has(item.id))
  const confirmed: StoredConfirmation = {
    digest: artifactDigest(db, projectId, version, kind),
    confirmedAt: new Date().toISOString(),
    acceptedWarnings: warnings.map((item) => item.id),
    acceptedDeterministicWarnings: warnings.filter((item) => acceptedSet.has(item.id)).map((item) => ({ id: item.id, message: item.message })),
    acceptedReviewWarnings,
    reviewModel: review?.model || '',
    reviewDigest: review?.digest || '',
    reviewReviewedAt: review?.reviewedAt || '',
    localUserLabel: options.localUserLabel || ''
  }
  db.setSetting(confirmationKey(projectId, version.id, kind), JSON.stringify(confirmed))
}

const BRP_SYSTEM_PROMPT = `你是个人产品工作台的版本变更业务说明负责人。输出的是当前版本（以输入版本范围为准）的业务需求基线（BRP），不是全产品手册。
规则：
1. 只依据输入中的版本目标、当前版本需求与需求点、关联文档、需求设计、已有功能摘要。事实必须回链：[来源: REQ:需求ID]、[来源: DOC:文档标题]、[来源: CODE:库名或模块名]。缺关键依据写 [TODO: 待确认：缺什么]，禁止编造角色、场景、权限、数字、流程或承诺。
2. BRP 与 PRD 使用同一套章节与格式，但 BRP 必须是纯文字业务说明：不得写页面布局、控件细节、接口实现、市场规模或商业预测，不得包含原型截图、图片或界面引用。
3. 必须逐条覆盖当前版本需求和需求点，并说明本版本变更；保留来源之间的约束与冲突，不抹平。
4. 格式服从项目模板：项目启用自定义模板时严格按模板的章节标题与顺序输出；未启用自定义模板时使用系统初始化模板（见下）。系统初始化模板：一级章节依次为「一、适用范围」「二、业务背景」「三、限制条件」「四、需求实现」；「四、需求实现」下依次组织「1. 整体流程图」「2. 功能性需求」（按功能模块 2.1、2.2… 展开，每个模块包含 2.x.1 功能流程图、2.x.2 功能需求描述、2.x.3 优先级、2.x.4 功能属性说明）、「3. 非功能性需求」「4. 安全需求」「5. 标准规范需求」「6. 接口需求」「7. 其他要求」；标注可选的章节本期不涉及时可省略或写“本期不涉及”。
5. 适用范围写适用用户群与业务场景；业务背景写现状（As-Is，含现有功能与原逻辑）、问题与目标；限制条件写本期不做、约束、假设与依赖；需求实现写清业务流程（纯文字步骤或表格）、功能规则、字段口径、状态流转、边界与异常、角色与权限、优先级与接口需求。不要为了填满可选章节而编造。
6. 流程图、状态流转用编号步骤或表格文字描述；规则、字段口径、计算方式、校验与优先级用清单或表格写清，保证可验证。纯文字不等于可以省略结构化的口径与规则。
7. 只输出 Markdown 文档，不要解释或代码围栏。以 \`# {项目名} · 版本 {版本号} BRP\` 作为一级标题；按模板或默认章节使用二级标题（如 \`## 一、适用范围\`）。
8. 缺依据的仅限与本次变更核心规则直接相关的缺口写 [TODO: 待确认：...]；不相关的可选栏目直接省略，不制造 TODO。`

const PRD_SYSTEM_PROMPT = `你是个人产品工作台的版本变更交付规格负责人。输出的是当前版本（以输入版本范围为准）的 PRD，不是全量产品手册。只承接与当前版本变化直接相关的业务基线、需求设计、文档与版本原型。
规则：
1. 只能依据输入中的 BRP、当前版本需求与需求点、需求设计、关联文档、已有功能摘要。事实、规则、数据、权限必须回链：[来源: REQ:需求ID]、[来源: BRP:章节]、[来源: DOC:文档标题]、[来源: CODE:库名]。缺关键资料标 [TODO: 待确认：...]，禁止编造字段、接口、权限、指标、性能阈值或上线结论。
2. 每条输入需求及其每个需求点必须出现在 PRD 中并可追踪，不得遗漏或合并不见。需求点有版本归属时优先尊重。
3. 以当前版本为边界组织内容，不重写全产品存量。文档按项目模板的章节与顺序组织；未启用自定义模板时使用系统初始化模板：一级章节依次为「一、适用范围」「二、业务背景」「三、限制条件」「四、需求实现」；「四、需求实现」下依次组织「1. 整体流程图」「2. 功能性需求」「3. 非功能性需求（可选）」「4. 安全需求（可选）」「5. 标准规范需求（可选）」「6. 接口需求」「7. 其他要求（可选）」。
4. 「四、需求实现」的具体格式：
   - 整体流程图：1.1 功能说明、1.2 业务流程图、1.3 各类型流程说明；流程用编号步骤或表格文字描述。
   - 功能性需求：按功能模块 2.1、2.2… 展开，每个模块包含 2.x.1 功能流程图、2.x.2 功能需求描述、2.x.3 优先级、2.x.4 功能属性说明。功能需求描述按需覆盖：主页面查询条件（表：查询条件 | 控件 | 匹配方式 | 说明）、列表字段（表：列表字段 | 说明）、操作按钮（表：操作按钮 | 位置 | 可用条件 / 说明）、子页面与字段口径（表：字段 | 口径）、校验规则（表：校验项 | 规则 | 不通过时）、状态与流转（表：状态 | 可执行操作 | 流转）。
   - 优先级：表（功能点 | 优先级 | 说明）；功能属性说明：写清规则、口径、流程、权限、数据来源与例外。
   - 非功能性需求（可选）：可靠性、性能要求、易用性等；安全需求（可选）、标准规范需求（可选）、其他要求（可选）本期不涉及时可省略或写“本期不涉及”。
   - 接口需求：硬件接口、软件接口（表：接口 | 说明）；本期不涉及写“本期不涉及”，不编造接口。
5. 截图以当前版本原型为准，界面需求在正文用 [原型截图：{screenTitle}] 标注，由工作台后续绑定；无界面或本期不涉及可不用截图，不编造 UI 或后端能力。
6. 只输出合法 JSON 对象，不要 Markdown 代码围栏或解释：
{"title":"版本号 + PRD 标题","version":"v1.0","sections":[{"id":"s1","title":"...","body":"Markdown 正文，可为空","sourceRefs":["REQ:需求ID"],"requirementPointIds":["需求点ID"],"openQuestions":["待确认问题"]}]}
7. 有项目模板时按项目模板的标题与顺序输出；无模板时系统初始化模板的 sections 为四个一级章节（适用范围、业务背景、限制条件、需求实现），每个一级章节的正文用 Markdown 子标题与表格承载上述子结构；至少要有需求实现（功能性需求、规则、异常与验收）。
8. 在适用的功能需求章节按需求逐条写清：需求点、规则、边界与异常、来源；模板涉及的表格按模块给出，不涉及的项写“本期不涉及”，不要编造；若模板提供追溯矩阵，用表格列出 需求ID | 需求点 | 页面/截图 | 验收项 | 来源。`

function templateInstruction(kind: 'BRP' | 'PRD', template: DeliveryTemplate | null | undefined): string {
  if (!template) return ''
  const sections = template.sections.filter((section) => kind !== 'BRP' || !isScreenshotTemplateSection(section.title))
  const titles = sections.map((section, index) => `${kind === 'BRP' ? '##' : `${index + 1}.`} ${section.title}${section.required === false ? '（可选，可留空或省略）' : ''}`).join('\n')
  const inherited = kind === 'BRP' && template.name.startsWith('沿用 PRD 格式') ? '（BRP 未单独上传模板，沿用 PRD 格式并排除截图章节）' : ''
  const directive = kind === 'BRP'
    ? 'BRP 请按这些章节标题输出（保持纯文字，不包含截图或图片；截图相关章节已排除）；标为可选的章节可留空或省略，不要编造。'
    : 'PRD 的 sections 请按以上标题与顺序输出，正文按下方模板子结构组织；标为可选的章节可留空或省略，不要编造。'
  const outlineLines = (template.outline || []).map((item) => {
    const level = Number(item.level || 2)
    const indent = '  '.repeat(Math.max(0, Math.min(level - 2, 3)))
    const suffix = item.required === false ? '（可选，可留空或省略）' : ''
    return `${indent}- ${item.title}${suffix}`
  })
  const outlineBlock = outlineLines.length ? `\n模板正文子结构（按此层级组织；标注可选的子章节可留空或省略，本期不涉及可写“本期不涉及”）：\n${outlineLines.join('\n')}` : ''
  const tableRows = (template.tableHeaders || []).filter((row) => row.length > 1).slice(0, 12).map((row) => `- ${row.join(' | ')}`)
  const tableBlock = tableRows.length ? `\n模板表格列参考（仅沿用列结构与格式，不代表业务事实或数据）：\n${tableRows.join('\n')}` : ''
  const termLine = template.terminology.length ? `\n模板术语参考（仅术语，不是事实）：${template.terminology.join('、')}` : ''
  return `\n\n【本项目专用格式，优先于上文默认章节建议】项目启用格式「${template.name} v${template.version}」${inherited}：\n${titles}\n${directive}${outlineBlock}${tableBlock}必须逐条覆盖当前版本需求、需求点，写清核心规则、异常与可验证的验收口径。${termLine}`
}

export function buildBrpMessages(context: DeliveryGenerationContext, template?: DeliveryTemplate | null, modelInput = context): Array<{ role: 'system' | 'user'; content: string }> {
  return [
    { role: 'system', content: `${BRP_SYSTEM_PROMPT}${templateInstruction('BRP', template)}` },
    { role: 'user', content: JSON.stringify({ task: '基于以下版本上下文生成版本级 BRP 业务基线', context: modelInput, formatTemplate: template ? { name: template.name, version: template.version, sections: template.sections.map((section) => section.title) } : null }) }
  ]
}

export function buildPrdMessages(context: DeliveryGenerationContext, template?: DeliveryTemplate | null): Array<{ role: 'system' | 'user'; content: string }> {
  return [
    { role: 'system', content: `${PRD_SYSTEM_PROMPT}${templateInstruction('PRD', template)}` },
    { role: 'user', content: JSON.stringify({ task: '基于以下 BRP、版本需求点、需求设计与版本原型生成交付 PRD', context, formatTemplate: template ? { name: template.name, version: template.version, sections: template.sections.map((section) => section.title) } : null }) }
  ]
}

export function parseModelPrd(raw: string): { title: string; version: string; sections: PrdSection[] } {
  let text = raw.trim()
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) text = fence[1].trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型没有返回可解析的 PRD JSON')
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new Error('模型返回的 PRD JSON 格式无效，请重试或更换模型')
  }
  const obj = parsed as { title?: unknown; version?: unknown; sections?: unknown }
  if (!Array.isArray(obj.sections) || obj.sections.length < 1) throw new Error('模型返回的 PRD 缺少有效章节')
  const sections: PrdSection[] = obj.sections.map((item, index) => {
    const section = item as { id?: unknown; title?: unknown; body?: unknown; sourceRefs?: unknown; requirementPointIds?: unknown; openQuestions?: unknown }
    const title = String(section.title || '').trim()
    const body = typeof section.body === 'string' ? section.body.trim() : ''
    if (!title) throw new Error(`模型返回的 PRD 第 ${index + 1} 个章节标题为空`)
    // Background / scope / goals / roles / permissions and other optional skeleton chapters may be empty.
    // Keep the title with an empty body; hard coverage checks below still protect requirement changes.
    const stringList = (value: unknown): string[] | undefined => Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : undefined
    return {
      id: String(section.id || `s${index + 1}`), title, body,
      ...(Array.isArray(section.sourceRefs) ? { sourceRefs: stringList(section.sourceRefs) } : {}),
      ...(Array.isArray(section.requirementPointIds) ? { requirementPointIds: stringList(section.requirementPointIds) } : {}),
      ...(Array.isArray(section.openQuestions) ? { openQuestions: stringList(section.openQuestions) } : {})
    }
  })
  return { title: String(obj.title || '').trim() || '版本 PRD', version: String(obj.version || '').trim() || 'v1.0', sections }
}

/** Hard preflight for model BRP before it is allowed to overwrite the persisted draft. */
export function preflightBrpDraft(context: DeliveryGenerationContext, markdown: string, template?: DeliveryTemplate | null): string[] {
  const errors: string[] = []
  const headings = headingTexts(markdown)
  if (template) for (const title of templateMissingSections(headings, template)) errors.push(`缺少项目模板章节：${title}`)
  else for (const section of missingSections(headings, REQUIRED_BRP_SECTIONS)) errors.push(`缺少必需章节：${section.label}`)
  for (const requirement of context.requirements) {
    if (!markdown.includes(requirement.title) && !markdown.includes(requirement.requirementNo || requirement.id)) errors.push(`未覆盖版本需求：${requirement.title}`)
  }
  if (/市场规模|市场份额|竞品分析|TAM|SAM|SOM/.test(markdown)) errors.push('出现内部交付 BRP 不允许的市场分析 / 商业预测内容')
  if (markdown.replace(/\s/g, '').length < 80) errors.push('正文过短')
  return errors
}

/** Hard preflight for model PRD before persistence, screenshot capture or confirmation. */
export function preflightPrdDraft(context: DeliveryGenerationContext, draft: { title: string; version: string; sections: PrdSection[] }, template?: DeliveryTemplate | null): string[] {
  const errors: string[] = []
  const titles = draft.sections.map((section) => section.title)
  if (template) for (const title of templateMissingSections(titles, template)) errors.push(`缺少项目模板章节：${title}`)
  else for (const section of missingSections(titles, REQUIRED_PRD_SECTIONS)) errors.push(`缺少必需章节：${section.label}`)
  const body = draft.sections.map((section) => `## ${section.title}\n\n${section.body}`).join('\n\n')
  for (const requirement of context.requirements) {
    if (!body.includes(requirement.title) && !body.includes(requirement.requirementNo || requirement.id)) errors.push(`未覆盖版本需求：${requirement.title}`)
    for (const point of requirement.points) {
      if (!body.includes(point.title)) errors.push(`未覆盖需求点：${requirement.title} / ${point.title}`)
    }
  }
  if (body.replace(/\s/g, '').length < 120) errors.push('PRD 正文过短')
  return errors
}

export function stripModelMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  const fence = trimmed.match(/^```(?:markdown|md)?\s*([\s\S]*?)\s*```$/i)
  return (fence ? fence[1] : trimmed).trim()
}

/** Offline, deterministic BRP used only when no model is configured; it never pretends to be AI output. */
export function buildLocalBrpDraft(context: DeliveryGenerationContext, brpExcerpt = context.brpExcerpt): string {
  const { project, unitName, version, requirements, existingFunctionality: existing } = context
  const lines: string[] = [
    `# ${project.name} · 版本 ${version.label} BRP`, '',
    `> 版本：${unitName} / ${version.label} · 本地结构化草稿（未调用模型）· 纯文字业务基线`, ''
  ]
  lines.push('## 一、适用范围', '')
  lines.push(`- 适用项目 / 业务单元 / 版本：${project.name} / ${unitName} / ${version.label}`)
  lines.push('- 适用用户群与角色：[TODO: 待确认：补充本版本涉及的业务角色与权限边界。]')
  if (requirements.length) {
    lines.push('- 适用业务场景：')
    lines.push(...requirements.map((requirement) => `  - ${requirement.title}`))
  } else {
    lines.push('- 适用业务场景：当前版本尚未关联需求。')
  }
  lines.push('')
  lines.push('## 二、业务背景', '')
  lines.push(project.summary || '[TODO: 待确认：项目背景补充。]', '', version.summary || '[TODO: 待确认：版本目标补充。]')
  if (existing.indexedRepositories || existing.summary) {
    lines.push('', '### 现有功能与原逻辑（As-Is）', '', existing.summary.slice(0, 3000) || '未提供已有功能与原逻辑补充。')
    if (existing.matches.length) lines.push(...existing.matches.slice(0, 6).map((match) => `- 已有功能参考：${match}`))
  }
  lines.push('')
  lines.push('## 三、限制条件', '')
  lines.push('- 本期范围：仅覆盖下列需求与需求点，不自动把未列入本版本的内容视为承诺。')
  lines.push(...requirements.map((requirement) => `  - ${requirement.title}（${requirement.priority}）`))
  lines.push('- 不在本期范围 / 约束 / 假设 / 依赖：[TODO: 待确认：补充本期不做项、约束与外部依赖。]')
  lines.push('- 纯文字 BRP：不包含页面布局、控件细节、接口实现、原型截图或商业化市场分析预测。')
  lines.push('')
  lines.push('## 四、需求实现', '', '### 1. 整体流程图', '', '#### 1.1 功能说明', '')
  lines.push(`本版本按需求范围实现以下业务能力：${requirements.map((requirement) => requirement.title).join('、')}。`)
  lines.push('', '#### 1.2 业务流程图', '')
  const stepsOf = (requirement: GenerationRequirement): string[] => requirement.designFlows.length ? requirement.designFlows : (requirement.designFlow ? [requirement.designFlow] : [])
  const withFlow = requirements.filter((requirement) => stepsOf(requirement).length > 0)
  if (withFlow.length) {
    for (const requirement of withFlow) {
      lines.push(`${requirement.title}：`)
      lines.push(...stepsOf(requirement).map((step, index) => `${index + 1}. ${step}`))
      lines.push('')
    }
  } else {
    lines.push('[TODO: 待确认：补充端到端业务流程步骤。]', '')
  }
  lines.push('#### 1.3 各类型流程说明', '', '| 业务类型 | 流程说明 | 来源 |', '| --- | --- | --- |')
  for (const requirement of requirements) {
    lines.push(`| ${requirement.title} | ${stepsOf(requirement).join(' → ') || '[TODO: 待确认]'} | [来源: REQ:${requirement.id}] |`)
  }
  lines.push('')
  lines.push('### 2. 功能性需求', '')
  requirements.forEach((requirement, index) => {
    const moduleIndex = index + 1
    lines.push(`#### 2.${moduleIndex} ${requirement.title}`, '', `##### 2.${moduleIndex}.1 功能流程图`, '')
    const steps = stepsOf(requirement)
    if (steps.length) lines.push(...steps.map((step, stepIndex) => `${stepIndex + 1}. ${step}`))
    else lines.push('[TODO: 待确认：补充本模块业务流程步骤。]')
    lines.push('', `##### 2.${moduleIndex}.2 功能需求描述`, '')
    lines.push(`- 需求编号：${requirement.requirementNo || requirement.id}`)
    lines.push(`- 需求说明：${requirement.summary || '[TODO: 待确认：需求背景、目标与边界]'}`)
    if (requirement.points.length) {
      lines.push('- 需求点：')
      lines.push(...requirement.points.map((point) => `  - ${point.title}${point.detail ? `：${point.detail}` : ''}`))
    } else {
      lines.push('- 需求点：[TODO: 待确认：该需求尚未拆解为可独立验收的需求点]')
    }
    const rulesText = requirement.designLogic || requirement.designImpacts.map((impact) => `- ${impact.dimension}：${impact.detail}（${impact.status}）`).join('\n')
    lines.push(`- 业务规则与口径：${rulesText || '[TODO: 待确认：补充业务规则、字段口径与例外。]'}`)
    lines.push('', `##### 2.${moduleIndex}.3 优先级`, '', '| 功能点 | 优先级 | 说明 |', '| --- | --- | --- |')
    lines.push(`| ${requirement.title} | ${requirement.priority} | [来源: REQ:${requirement.id}] |`)
    lines.push('', `##### 2.${moduleIndex}.4 功能属性说明`, '', '| 属性 | 说明 |', '| --- | --- |')
    lines.push(`| 业务规则 | ${requirement.designLogic || '[TODO: 待确认]'} |`)
    for (const impact of requirement.designImpacts) lines.push(`| ${impact.dimension} | ${impact.detail}（${impact.status}） |`)
    lines.push(`| 来源 | [来源: REQ:${requirement.id}] |`)
    lines.push('')
  })
  lines.push('### 3. 非功能性需求（可选）', '', '本期未提供可靠性、性能要求与易用性补充；如不涉及可写“本期不涉及”，不虚构阈值。', '')
  lines.push('### 4. 安全需求（可选）', '', '本期未提供安全需求补充；如不涉及可写“本期不涉及”。', '')
  lines.push('### 5. 标准规范需求（可选）', '', '本期未提供标准规范需求补充；如不涉及可写“本期不涉及”。', '')
  lines.push('### 6. 接口需求', '', '#### 6.1 硬件接口', '', '本期未提供硬件接口需求；如不涉及写“本期不涉及”，不编造接口。', '')
  lines.push('#### 6.2 软件接口', '', '本期未提供软件接口需求；如不涉及写“本期不涉及”，不编造接口。', '')
  lines.push('### 7. 其他要求（可选）', '', '本期未提供其他要求补充；如不涉及可写“本期不涉及”。', '')
  return lines.join('\n')
}

export function buildLocalPrdDraft(db: WorkspaceDatabase, context: DeliveryGenerationContext): { title: string; version: string; sections: PrdSection[] } {
  const { project, unitName, version, requirements } = context
  const existing = db.getPrd(project.id, version.id)
  const brp = context.brpExcerpt.trim()
  const stepsOf = (requirement: GenerationRequirement): string[] => requirement.designFlows.length ? requirement.designFlows : (requirement.designFlow ? [requirement.designFlow] : [])
  const scopeLines = [
    `- 适用项目 / 业务单元 / 版本：${project.name} / ${unitName} / ${version.label}`,
    '- 适用用户群：[TODO: 待确认：补充本版本涉及的业务角色与权限边界。]',
    ...(requirements.length ? ['- 适用业务场景：', ...requirements.map((requirement) => `  - ${requirement.title}`)] : ['- 适用业务场景：当前版本尚未关联需求。'])
  ]
  const backgroundLines = [
    project.summary || '[TODO: 待确认：项目背景补充。]', '',
    version.summary || '[TODO: 待确认：版本目标补充。]',
    ...(brp ? ['', '### BRP 承接（当前版本业务基线）', '', `> ${brp.replace(/\n+/g, '\n> ')}`, '', `来源：[来源: BRP:版本 ${version.label}]`] : [])
  ]
  const constraintLines = [
    '- 本期范围：仅覆盖下列需求与需求点，不自动把未列入本版本的内容视为承诺。',
    ...requirements.map((requirement) => `  - ${requirement.title}（${requirement.priority}）`),
    '- 不在本期范围 / 约束 / 假设 / 依赖：[TODO: 待确认：补充本期不做项、约束与外部依赖。]',
    '- 金额 / 数值精度与编码规范以项目模板与平台规范为准；未确认时按 [TODO: 待确认] 标注。'
  ]
  const implementation: string[] = ['### 1. 整体流程图', '', '#### 1.1 功能说明', '', `本版本按需求范围实现以下业务能力：${requirements.map((requirement) => requirement.title).join('、')}。`, '', '#### 1.2 业务流程图', '']
  const withFlow = requirements.filter((requirement) => stepsOf(requirement).length > 0)
  if (withFlow.length) {
    for (const requirement of withFlow) {
      implementation.push(`${requirement.title}：`)
      implementation.push(...stepsOf(requirement).map((step, index) => `${index + 1}. ${step}`))
      implementation.push('')
    }
  } else {
    implementation.push('[TODO: 待确认：补充端到端业务流程步骤。]', '')
  }
  implementation.push('#### 1.3 各类型流程说明', '', '| 业务类型 | 流程说明 | 来源 |', '| --- | --- | --- |')
  for (const requirement of requirements) {
    implementation.push(`| ${requirement.title} | ${stepsOf(requirement).join(' → ') || '[TODO: 待确认]'} | [来源: REQ:${requirement.id}] |`)
  }
  implementation.push('', '### 2. 功能性需求', '')
  requirements.forEach((requirement, index) => {
    const moduleIndex = index + 1
    implementation.push(`#### 2.${moduleIndex} ${requirement.title}`, '', `##### 2.${moduleIndex}.1 功能流程图`, '')
    const steps = stepsOf(requirement)
    if (steps.length) implementation.push(...steps.map((step, stepIndex) => `${stepIndex + 1}. ${step}`))
    else implementation.push('[TODO: 待确认：补充本模块业务流程步骤。]')
    implementation.push('', `##### 2.${moduleIndex}.2 功能需求描述`, '')
    implementation.push(`- 需求编号：${requirement.requirementNo || requirement.id}`)
    implementation.push(`- 需求说明：${requirement.summary || '[TODO: 待确认：需求说明]'}`)
    if (requirement.points.length) {
      implementation.push('- 需求点：')
      implementation.push(...requirement.points.map((point) => `  - ${point.title}${point.detail ? `：${point.detail}` : ''}`))
    } else {
      implementation.push('- 需求点：[TODO: 待确认：尚未拆解需求点，请补全功能规则、字段与验收。]')
    }
    implementation.push(
      '',
      '| 查询条件 | 控件 | 匹配方式 | 说明 |',
      '| --- | --- | --- | --- |',
      '| [TODO: 待确认：查询条件] | [TODO: 待确认：控件] | [TODO: 待确认：匹配方式] | 需求「' + requirement.title + '」 |',
      '',
      '| 列表字段 | 说明 |',
      '| --- | --- |',
      '| [TODO: 待确认：列表字段] | 需求「' + requirement.title + '」的列表口径 |',
      '',
      '| 操作按钮 | 位置 | 可用条件 / 说明 |',
      '| --- | --- | --- |',
      '| [TODO: 待确认：操作按钮] | [TODO: 待确认：位置] | 按状态与权限控制 |',
      '',
      '| 字段 | 口径 |',
      '| --- | --- |',
      `| [TODO: 待确认：关键字段] | ${requirement.designLogic || '[TODO: 待确认：字段口径与计算规则]'} |`,
      '',
      '| 校验项 | 规则 | 不通过时 |',
      '| --- | --- | --- |',
      '| [TODO: 待确认：校验项] | [TODO: 待确认：校验规则] | [TODO: 待确认：提示与停留位置] |',
      '',
      '| 状态 | 可执行操作 | 流转 |',
      '| --- | --- | --- |',
      '| [TODO: 待确认：状态] | [TODO: 待确认：操作] | [TODO: 待确认：流转] |',
      '',
      `界面截图：[原型截图：${requirement.title}]`,
      '',
      `来源：[来源: REQ:${requirement.id}]`,
      '',
      `##### 2.${moduleIndex}.3 优先级`, '',
      '| 功能点 | 优先级 | 说明 |',
      '| --- | --- | --- |',
      `| ${requirement.title} | ${requirement.priority} | [来源: REQ:${requirement.id}] |`,
      '',
      `##### 2.${moduleIndex}.4 功能属性说明`, '',
      `- 业务规则：${requirement.designLogic || '[TODO: 待确认：业务规则、状态流转与边界条件。]'}`
    )
    for (const impact of requirement.designImpacts) implementation.push(`- ${impact.dimension}：${impact.detail}（${impact.status}）`)
    implementation.push('- 异常与恢复：[TODO: 待确认：无权限、校验失败、重复提交、结果未知时的恢复与提示。]', `- 来源：[来源: REQ:${requirement.id}]`, '')
  })
  implementation.push(
    '### 3. 非功能性需求（可选）', '', '本期未提供可靠性、性能要求与易用性补充；如不涉及可写“本期不涉及”，不虚构 SLA、QPS 或数据量。', '',
    '### 4. 安全需求（可选）', '', '本期未提供安全需求补充；如不涉及可写“本期不涉及”。', '',
    '### 5. 标准规范需求（可选）', '', '本期未提供标准规范需求补充；如不涉及可写“本期不涉及”。', '',
    '### 6. 接口需求', '', '#### 6.1 硬件接口', '', '本期未提供硬件接口需求；如不涉及写“本期不涉及”，不编造接口。', '',
    '#### 6.2 软件接口', '', '| 接口 | 说明 |', '| --- | --- |', '| [TODO: 待确认：接口] | [TODO: 待确认：接口说明] |', '',
    '### 7. 其他要求（可选）', '', '本期未提供其他要求补充；如不涉及可写“本期不涉及”。', ''
  )
  const sections: PrdSection[] = [
    { id: 's1', title: '一、适用范围', body: scopeLines.join('\n') },
    { id: 's2', title: '二、业务背景', body: backgroundLines.join('\n') },
    { id: 's3', title: '三、限制条件', body: constraintLines.join('\n') },
    { id: 's4', title: '四、需求实现', body: implementation.join('\n') }
  ]
  return { title: `版本 ${version.label} PRD`, version: existing?.version || 'v1.0', sections }
}

export function summarizeIssues(issues: DeliveryIssue[]): { blockers: number; warnings: number } {
  return { blockers: issues.filter((item) => item.severity === 'block').length, warnings: issues.filter((item) => item.severity === 'warn').length }
}

export function deliveryModelSummary(config: ModelConfig, configured: boolean): DeliveryModelSummary {
  const active = config.profiles?.find((profile) => profile.id === (config.profileId || config.selectedModelId))
  const name = config.provider === 'demo'
    ? '演示模式（本地结构化草稿）'
    : active?.name || config.model || '已配置模型'
  return { provider: config.provider, model: config.model, name, configured }
}

export function cleanPlainText(value: string): string {
  return stripMarkdownInline(value).trim()
}
