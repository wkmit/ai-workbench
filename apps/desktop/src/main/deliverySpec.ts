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

const REQUIRED_BRP_SECTIONS: Array<{ key: string; label: string; pattern: RegExp }> = [
  { key: 'capabilities', label: '业务能力与需求', pattern: /业务能力|业务需求|需求范围|需求清单|变更需求|需求与影响|功能需求|需求说明|本期变更/ },
  { key: 'rules', label: '业务规则与例外', pattern: /规则/ },
  { key: 'acceptance', label: '验收口径', pattern: /验收/ }
]

const REQUIRED_PRD_SECTIONS: Array<{ key: string; label: string; pattern: RegExp }> = [
  { key: 'functions', label: '功能需求', pattern: /功能需求|需求说明|功能详述|功能设计|需求变更|变更内容|本期变更/ },
  { key: 'rules', label: '业务规则与异常处理', pattern: /规则|异常|边界/ },
  { key: 'acceptance', label: '验收标准', pattern: /验收/ }
]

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
  const repoCount = db.listCodeRepositories(projectId).filter((repository) => repository.enabled && repository.index && (!repository.businessUnitIds.length || repository.businessUnitIds.includes(version.businessUnitId))).length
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

const BRP_SYSTEM_PROMPT = `你是个人产品工作台的版本变更业务说明负责人。输出的是「当前版本变更的阐述」，不是全产品手册，也不是把所有模板栏目填满的作业。只写本版本新增、修改、移除及直接影响边界，不重复整个产品存量。
规则：
1. 只依据输入中的版本目标、当前版本需求与需求点、关联文档、需求设计、已有功能摘要。事实必须回链：[来源: REQ:需求ID]、[来源: DOC:文档标题]、[来源: CODE:库名或模块名]。缺关键依据写 [TODO: 待确认：缺什么]，禁止编造角色、场景、权限、数字、流程或承诺。
2. BRP 是版本级纯文字业务说明，不得写页面布局、控件细节、接口实现、市场规模或商业预测。BRP 与 PRD 可共用同一套项目格式；BRP 不包含原型截图或截图附录。
3. 必须逐条覆盖当前版本需求和需求点，并说明本版本变更；保留来源之间的约束与冲突，不抹平。
4. 格式服从项目模板：先上传的 BRP 模板，否则沿用当前项目 PRD 模板（忽略截图相关章节）；无模板时可使用精简默认结构。背景、范围、目标、角色、场景、权限、流程、数据接口、非功能、依赖风险、追溯等是可选章节，可省略、留空或写“本期不涉及”，不得为填满而编造。
5. 对当前版本变更真正需要说明的部分：变更需求与影响、业务规则与例外、验收口径，必须写清；其余按相关性写。
6. 只输出 Markdown 文档，不要解释或代码围栏。以 \`# {项目名} · 版本 {版本号} BRP\` 作为一级标题；按模板或默认章节使用二级标题。
7. 缺依据的仅限与本次变更核心规则直接相关的缺口写 [TODO: 待确认：...]；不相关的可选栏目直接省略，不制造 TODO。`

const PRD_SYSTEM_PROMPT = `你是个人产品工作台的版本变更交付规格负责人。输出的是「当前版本变更」的开发讨论规格，不是全量产品说明。只承接与当前版本变化直接相关的业务基线、需求设计、文档与版本原型。
规则：
1. 只能依据输入中的 BRP、当前版本需求与需求点、需求设计、关联文档、已有功能摘要。事实、规则、数据、权限必须回链：[来源: REQ:需求ID]、[来源: BRP:章节]、[来源: DOC:文档标题]、[来源: CODE:库名]。缺关键资料标 [TODO: 待确认：...]，禁止编造字段、接口、权限、指标、性能阈值或上线结论。
2. 每条输入需求及其每个需求点必须出现在 PRD 中并可追踪，不得遗漏或合并不见。需求点有版本归属时优先尊重。
3. 以当前版本变化为中心组织内容。正常、边界、失败与恢复只在适用的流程中说明；角色、场景、权限、数据接口、非功能、依赖风险、追溯矩阵等都是可选章节，本期不涉及即可省略、留空或写“本期不涉及”，不要套话、不要为了填满而编造。
4. 固定格式的背景、范围、目标章节可以保留标题并留空或省略，不作为强制内容。重点是本次变更的需求、规则、异常和可测试的验收标准。
5. 截图以当前版本原型为准，界面需求在正文用 [原型截图：{screenTitle}] 标注，由工作台后续绑定；无界面或本期不涉及可不用截图，不编造 UI 或后端能力。
6. 只输出合法 JSON 对象，不要 Markdown 代码围栏或解释：
{"title":"版本号 + PRD 标题","version":"v1.0","sections":[{"id":"s1","title":"...","body":"Markdown 正文，可为空","sourceRefs":["REQ:需求ID"],"requirementPointIds":["需求点ID"],"openQuestions":["待确认问题"]}]}
7. 有项目模板时按项目模板的标题与顺序输出；无模板时默认参考：1. 版本目标与范围；2. 业务背景与 BRP 承接；3. 角色与权限；4. 业务流程与用户旅程；5. 功能需求；6. 业务规则与异常处理；7. 数据与接口；8. 非功能需求；9. 验收标准；10. 依赖、风险与发布；11. 追溯矩阵。其中目标 / 范围 / 背景 / 角色 / 权限 / 流程 / 数据接口 / 非功能 / 风险发布 / 追溯均为可选，可以留空或省略；至少要有本次变更需求与验收。
8. 在适用的功能需求章节按需求逐条写清：需求点、规则、边界与异常、来源；若模板提供追溯矩阵，用表格列出 需求ID | 需求点 | 页面/截图 | 验收项 | 来源；如本期不涉及角色权限等，不强制生成对应表格。`

function templateInstruction(kind: 'BRP' | 'PRD', template: DeliveryTemplate | null | undefined): string {
  if (!template) return ''
  const sections = template.sections.filter((section) => kind !== 'BRP' || !isScreenshotTemplateSection(section.title))
  const titles = sections.map((section, index) => `${kind === 'BRP' ? '##' : `${index + 1}.`} ${section.title}${section.required === false ? '（可选，可留空或省略）' : ''}`).join('\n')
  return `\n\n【本项目专用格式，优先于上文默认章节建议】项目启用格式「${template.name} v${template.version}」${kind === 'BRP' && template.name.startsWith('沿用 PRD 格式') ? '（BRP 未单独上传模板，沿用 PRD 格式并排除截图章节）' : ''}：\n${titles}\n${kind === 'BRP' ? 'BRP 请按这些二级标题输出（截图相关章节已排除）；标为可选的章节可留空或省略，不要编造。' : 'PRD 的 sections 请按以上标题与顺序输出；标为可选的章节可留空或省略，不要编造。'}只强制覆盖当前版本需求、需求点及核心变更规则 / 验收。${template.terminology.length ? `\n模板术语参考（仅术语，不是事实）：${template.terminology.join('、')}` : ''}`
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
  const { project, unitName, version, requirements } = context
  const lines: string[] = [`# ${project.name} · 版本 ${version.label} BRP`, '', `> 版本：${unitName} / ${version.label} · 本地结构化草稿（未调用模型）`, '']
  lines.push('## 1. 背景与问题', '', project.summary || '（本期未提供背景补充，可留空。背景是可选骨架章节。）', '', version.summary || '（本期未提供版本背景补充，可留空。）', '')
  lines.push('## 2. 版本目标与收益', '', `- 版本目标：${version.summary || '（本期未提供目标补充，可留空；仅阐述当前版本变更。）'}`, '')
  lines.push('## 3. 范围与不做项', '', '### 3.1 本期范围', '', ...requirements.map((requirement) => `- ${requirement.title}（${requirement.priority}）`), '', '### 3.2 不在本期范围', '', '- 本期未提供明确不做项，可留空；不把未列入本版本需求清单的内容自动视为承诺。', '')
  lines.push('## 4. 角色与场景', '', '本期未提供角色、场景补充；本次版本变更如不涉及，可留空，不作为强制项。', '')
  lines.push('## 5. 业务能力与需求', '')
  for (const requirement of requirements) {
    lines.push(`### ${requirement.title}`, '', `- 需求编号：${requirement.requirementNo || requirement.id}`, `- 优先级：${requirement.priority}`, `- 需求说明：${requirement.summary || '[TODO: 待确认：需求背景、目标与边界]'}`, `- 来源：[来源: REQ:${requirement.id}]`)
    if (requirement.points.length) {
      lines.push('- 需求点：', ...requirement.points.map((point) => `  - ${point.title}${point.detail ? `：${point.detail}` : ''}`))
    } else {
      lines.push('- 需求点：[TODO: 待确认：该需求尚未拆解为可独立验收的需求点]')
    }
    lines.push('')
  }
  lines.push('## 6. 业务流程', '')
  const withFlow = requirements.filter((requirement) => requirement.designFlows.length || requirement.designFlow)
  if (withFlow.length) {
    for (const requirement of withFlow) {
      const steps = requirement.designFlows.length ? requirement.designFlows : [requirement.designFlow]
      lines.push(`### ${requirement.title}`, '', steps.map((step) => `- ${step}`).join('\n') || '[TODO: 待确认：补充端到端流程]', '', `来源：[来源: REQ:${requirement.id}]`, '')
    }
  } else {
    lines.push('（本期未提供流程设计；流程是可选骨架章节，如不涉及可留空。）', '')
  }
  lines.push('## 7. 业务规则与例外', '')
  const withRule = requirements.filter((requirement) => requirement.designLogic || requirement.designImpacts.length)
  if (withRule.length) {
    for (const requirement of withRule) {
      lines.push(`### ${requirement.title}`, '', requirement.designLogic || requirement.designImpacts.map((impact) => `- ${impact.dimension}：${impact.detail}（${impact.status}）`).join('\n'), '', `来源：[来源: REQ:${requirement.id}]`, '')
    }
  } else {
    lines.push('[TODO: 待确认：请补充业务规则、约束、计算口径、权限边界与例外。]', '')
  }
  lines.push('## 8. 现有功能、依赖与风险', '', context.existingFunctionality.indexedRepositories ? context.existingFunctionality.summary || '（未提供已有功能与原逻辑补充。）' : '（当前尚未加载代码库索引；如需对照已有功能可在代码库页加载后重新生成。本节非强制。）', '')
  if (context.existingFunctionality.matches.length) lines.push(...context.existingFunctionality.matches.slice(0, 6).map((match) => `- 已有功能参考：${match}`), '')
  lines.push('## 9. 验收口径', '')
  for (const requirement of requirements) {
    lines.push(`### ${requirement.title}`, '', requirement.points.length ? requirement.points.map((point) => `- ${point.title}：${point.detail || '[TODO: 待确认：可测试的验收条件]'}`).join('\n') : `- [TODO: 待确认：为「${requirement.title}」补充可验证验收标准]`, '')
  }
  lines.push('## 10. 待确认事项', '', '- [TODO: 待确认：角色、场景与不做的范围。]', '- [TODO: 待确认：业务规则例外、依赖与可量化收益。]', '- [TODO: 待确认：未确认需求点与验收口径。]', '')
  return lines.join('\n')
}

/** Offline, deterministic PRD composed from the same facts; marked explicitly as a local draft. */
export function buildLocalPrdDraft(db: WorkspaceDatabase, context: DeliveryGenerationContext): { title: string; version: string; sections: PrdSection[] } {
  const { project, unitName, version, requirements } = context
  const existing = db.getPrd(project.id, version.id)
  const brp = context.brpExcerpt.trim()
  const risks = db.listRiskItems(project.id, version.id).slice(0, 8)
  const traceRows = requirements.flatMap((requirement) => (requirement.points.length ? requirement.points : [{ id: `${requirement.id}-all`, title: requirement.title, detail: requirement.summary, status: '待确认' }]).map((point) => (
    `| ${requirement.requirementNo || requirement.id} | ${point.title} | ${context.prototype.screens.slice(0, 2).join('、') || '[待截图]'} | 验收：${point.title}符合预期并通过人工评审 | [来源: REQ:${requirement.id}] |`
  )))
  const sections: PrdSection[] = [
    { id: 's1', title: '1. 版本目标与范围', body: [`- 版本：${unitName} / ${version.label}`, `- 版本目标：${version.summary || '（本期未提供目标补充，可留空；本文只阐述当前版本变更。）'}`, '', '本期范围：', ...requirements.map((requirement) => `- ${requirement.title}（${requirement.priority}）`), '', '不在本期范围 / 约束：本期未提供明确不做项，可留空（背景、目标、范围为可选骨架章节）。'].join('\n') },
    { id: 's2', title: '2. 业务背景与 BRP 承接', body: brp ? `以下内容承接当前版本 BRP，只作为规格输入，不替代 BRP：\n\n> ${brp.replace(/\n+/g, '\n> ')}\n\n来源：[来源: BRP:版本 ${version.label}]` : '[TODO: 待确认：当前版本尚无 BRP，请先生成并确认 BRP 业务基线。]' },
    { id: 's3', title: '3. 角色与权限', body: ['本期未提供完整角色、场景与权限清单。本次版本变更如不涉及这些内容，本节可留空（非强制）；如涉及，才需补充角色、数据范围与可执行操作。', '', ...requirements.filter((requirement) => requirement.designImpacts.some((impact) => /权限|角色/.test(impact.dimension))).flatMap((requirement) => [`- ${requirement.title}：[来源: REQ:${requirement.id}]`, ...requirement.designImpacts.filter((impact) => /权限|角色/.test(impact.dimension)).map((impact) => `  - ${impact.detail}（${impact.status}）`)])].join('\n') },
    { id: 's4', title: '4. 业务流程与用户旅程', body: context.requirements.some((requirement) => requirement.designFlows.length || requirement.designFlow) ? context.requirements.filter((requirement) => requirement.designFlows.length || requirement.designFlow).map((requirement) => `### ${requirement.title}\n\n${(requirement.designFlows.length ? requirement.designFlows : [requirement.designFlow]).map((step, index) => `${index + 1}. ${step}`).join('\n')}\n\n来源：[来源: REQ:${requirement.id}]`).join('\n\n') : '（本期未提供流程设计；流程是可选骨架章节，如不涉及可留空，不强制补充。）' },
    { id: 's5', title: '5. 功能需求', body: requirements.map((requirement, index) => {
      const pointLines = requirement.points.length ? requirement.points.map((point, pointIndex) => `- **${point.title}**：${point.detail || '[TODO: 待确认：规则、字段与异常]'}（来源：[来源: REQ:${requirement.id}]，需求点 ${pointIndex + 1}）`).join('\n') : '- [TODO: 待确认：尚未拆解需求点，请补全功能规则、字段与验收。]'
      return `### 5.${index + 1} ${requirement.title}\n\n- 需求编号：${requirement.requirementNo || requirement.id}\n- 优先级：${requirement.priority}\n- 需求背景：${requirement.designLogic || requirement.designFlow || '[TODO: 待确认：需求背景与现状]'}\n- 需求说明：${requirement.summary || '[TODO: 待确认：需求说明]'}\n\n**需求点与规则**\n\n${pointLines}\n\n**异常与恢复**\n\n- [TODO: 待确认：针对「${requirement.title}」补充无权限、校验失败、重复提交、结果未知时的恢复与提示。]\n\n**页面截图**\n\n- [原型截图：${requirement.title}]\n\n来源：[来源: REQ:${requirement.id}]`
    }).join('\n\n') },
    { id: 's6', title: '6. 业务规则与异常处理', body: [...requirements.flatMap((requirement) => [`### ${requirement.title}`, '', requirement.designLogic ? `- 设计逻辑：${requirement.designLogic}` : '- [TODO: 待确认：补充业务规则、状态流转和边界条件。]', ...requirement.designImpacts.filter((impact) => !/权限|角色/.test(impact.dimension)).map((impact) => `- ${impact.dimension}：${impact.detail}（${impact.status}）`), `- 来源：[来源: REQ:${requirement.id}]`, '']), '统一异常要求：[TODO: 待确认：逐项确认无权限、非法输入、重复提交、网络/依赖失败、并发冲突与数据回滚范围。]'].join('\n') },
    { id: 's7', title: '7. 数据与接口', body: '（本期未提供数据模型、字段约束或接口补充；数据与接口是可选骨架章节，如本次变更不涉及可留空，不编造接口。）' },
    { id: 's8', title: '8. 非功能需求', body: '（本期未提供性能、可用性、兼容性等补充；非功能是可选骨架章节，不涉及可留空，不虚构 SLA、QPS 或数据量。）' },
    { id: 's9', title: '9. 验收标准', body: requirements.flatMap((requirement) => [`### ${requirement.title}`, '', ...(requirement.points.length ? requirement.points.map((point, index) => `- AC-${requirement.title.slice(0, 4)}-${index + 1}（${point.title}）：前置条件满足时，执行对应操作应得到「${point.detail || '符合需求约定'}」的结果，并能从页面或下游读取确认；异常路径提示明确且保留可恢复状态。来源：[来源: REQ:${requirement.id}]`) : [`- [TODO: 待确认：为「${requirement.title}」补充可测试的验收标准。]`])].join('\n')).join('\n\n') },
    { id: 's10', title: '10. 依赖、风险与发布', body: risks.length ? risks.map((risk) => `- [${risk.severity}] ${risk.title}：${risk.detail}${risk.suggestion ? `；建议：${risk.suggestion}` : ''}`).join('\n') : '（本期未提供依赖、风险与发布补充；该章节可选，可留空。）' },
    { id: 's11', title: '11. 追溯矩阵', body: ['| 需求 | 需求点 | 原型页面/截图 | 验收项 | 来源 |', '| --- | --- | --- | --- | --- |', ...traceRows].join('\n') }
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
