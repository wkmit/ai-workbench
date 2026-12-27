import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import AdmZip from 'adm-zip'
import { WorkspaceDatabase } from '../db'
import {
  buildGenerationContext,
  buildLocalBrpDraft,
  buildLocalPrdDraft,
  confirmDeliveryArtifact,
  getDeliveryOverview,
  parseBrpStructuredSections,
  parseModelPrd,
  preflightBrpDraft,
  preflightPrdDraft,
  structuredFieldsFromMarkdown,
  validateBrp,
  validatePrd,
  validatePrototype
} from '../deliverySpec'
import { buildDocxBuffer, buildExportContent, renderExportHtml } from '../documentExport'
import { extractMarkdownHeadings } from '../../shared/markdownOutline'
import { stripPrototypeAnnotations } from '../prototypeAnnotations'

const tempDirs: string[] = []

function setup(): { db: WorkspaceDatabase; projectId: string; versionId: string; requirementId: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-delivery-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  const db = new WorkspaceDatabase(root)
  const project = db.createProject({ name: '交付中心试点项目', summary: '把版本需求整理成 BRP、版本原型和带截图的 PRD。' })
  const version = db.listVersions(project.id)[0]
  const unit = db.listBusinessUnits(project.id)[0]
  const requirement = db.createRequirement(project.id, {
    title: '批记录检索与受控导出',
    summary: '审核前快速找到批记录，导出必须审批并加水印。',
    versionId: version.id,
    businessUnitId: unit.id,
    priority: 'P0'
  })
  db.addRequirementPoint(requirement.id, '批记录检索', '支持按批号与审核周期筛选并查看命中记录')
  db.addRequirementPoint(requirement.id, '受控导出', '导出前必须通过审批，文件带水印且保留审计记录')
  db.saveRequirementDesign(requirement.id, {
    designFlow: '收到审核通知 → 批记录检索 → 受控导出审批 → 加水印导出',
    designLogic: '检索只读；导出必须审批，不允许修改批记录原文。',
    designFlows: ['收到审核通知', '批记录检索', '受控导出审批', '加水印导出'],
    designImpacts: [{ dimension: '权限', detail: '质量经理可检索，合规负责人审批导出', status: '待确认' }],
    designStatus: '待确认'
  })
  db.confirmRequirementDesign(requirement.id)
  db.createDocument(project.id, {
    title: '客户审核访谈纪要',
    type: '会议',
    content: '质量经理反馈：客户审核前需要三个人花两天翻批记录。',
    businessUnitId: unit.id,
    versionId: version.id,
    enabled: true
  })
  return { db, projectId: project.id, versionId: version.id, requirementId: requirement.id }
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('version delivery context and strong gates', () => {
  it('assembles the version context from requirements, points, designs and linked documents', () => {
    const { db, projectId, versionId } = setup()
    try {
      const context = buildGenerationContext(db, projectId, versionId)
      expect(context.requirements).toHaveLength(1)
      expect(context.requirements[0]?.points.map((point) => point.title)).toEqual(['批记录检索', '受控导出'])
      expect(context.requirements[0]?.designStatus).toBe('已确认')
      expect(context.requirements[0]?.designFlows).toContain('受控导出审批')
      expect(context.documents.some((document) => document.title === '客户审核访谈纪要')).toBe(true)
      expect(context.prototype.exists).toBe(false)
    } finally {
      db.close()
    }
  })

  it('builds a standards-shaped local BRP/PRD, passes preflight and reports screenshot gaps', () => {
    const { db, projectId, versionId, requirementId } = setup()
    try {
      const context = buildGenerationContext(db, projectId, versionId)
      const brpMarkdown = buildLocalBrpDraft(context)
      expect(preflightBrpDraft(context, brpMarkdown)).toEqual([])
      expect(brpMarkdown).toContain('[TODO:')
      db.saveBrp(projectId, versionId, { title: '版本 v0.1 BRP', content: brpMarkdown })
      const brpIssues = validateBrp(db, projectId, db.listVersions(projectId)[0]!, db.listRequirements(projectId))
      expect(brpIssues.some((item) => item.severity === 'block')).toBe(false)
      expect(brpIssues.some((item) => item.id === 'brp-todo' && item.severity === 'warn')).toBe(true)

      const version = db.listVersions(projectId)[0]!
      const draft = buildLocalPrdDraft(db, buildGenerationContext(db, projectId, versionId))
      expect(preflightPrdDraft(context, draft)).toEqual([])
      db.savePrd(projectId, versionId, draft)
      let issues = validatePrd(db, projectId, version, db.listRequirements(projectId))
      expect(issues.some((item) => item.id === 'prd-no-screenshots' && item.severity === 'block')).toBe(true)
      db.savePrdScreenshots(projectId, versionId, [{
        id: 'shot-1', requirementId, requirementTitle: '批记录检索与受控导出', screenTitle: '批记录检索',
        filePath: 'files/prd-screenshots/test.jpg', capturedAt: new Date().toISOString()
      }])
      issues = validatePrd(db, projectId, version, db.listRequirements(projectId))
      expect(issues.some((item) => item.severity === 'block')).toBe(false)
      expect(issues.some((item) => item.id.startsWith('prd-todo') && item.severity === 'warn')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('produces a version-level interactive prototype and validates coverage', () => {
    const { db, versionId, requirementId } = setup()
    try {
      const version = db.listVersions(db.getProject().id)[0]!
      expect(validatePrototype(db, version, db.listRequirements(db.getProject().id)).some((item) => item.severity === 'block')).toBe(true)
      const detail = db.generateRequirementPrototype(requirementId)
      expect(detail.prototypeHtml).toContain('interactive-prototype-v2')
      expect(detail.prototypeVersionLevel).toBe(true)
      const prototype = db.getVersionPrototype(versionId)
      expect(prototype?.screens.length).toBeGreaterThan(0)
      const issues = validatePrototype(db, version, db.listRequirements(db.getProject().id))
      expect(issues.some((item) => item.severity === 'block')).toBe(false)
      db.setSetting(`prototype_annotations:${db.getProject().id}`, '1')
      const annotated = db.generateRequirementPrototype(requirementId)
      expect(annotated.prototypeHtml).toContain('id="prototype-annotation-panel"')
      expect(annotated.prototypeHtml).toContain('需求注释')
      expect(annotated.prototypeHtml).toContain('批记录检索')
      expect(stripPrototypeAnnotations(annotated.prototypeHtml)).not.toContain('prototype-annotation-panel')
      expect(stripPrototypeAnnotations(annotated.prototypeHtml)).toContain('interactive-prototype-v2')
    } finally {
      db.close()
    }
  })

  it('reports context sources and per-artifact gates through the delivery overview', () => {
    const { db, projectId, versionId } = setup()
    try {
      const empty = getDeliveryOverview(db, projectId, versionId, { provider: 'demo', model: 'demo', name: '演示模式', configured: true })
      expect(empty.sources.find((source) => source.key === 'requirements')?.state).toBe('ready')
      expect(empty.sources.find((source) => source.key === 'points')?.count).toBe(2)
      expect(empty.sources.find((source) => source.key === 'designs')?.state).toBe('ready')
      expect(empty.sources.find((source) => source.key === 'documents')?.state).toBe('ready')
      expect(empty.artifacts.find((artifact) => artifact.kind === 'brp')?.ready).toBe(false)
      expect(empty.artifacts.find((artifact) => artifact.kind === 'prd')?.ready).toBe(false)
      const context = buildGenerationContext(db, projectId, versionId)
      db.saveBrp(projectId, versionId, { title: 'v0.1 BRP', content: buildLocalBrpDraft(context) })
      const after = getDeliveryOverview(db, projectId, versionId, { provider: 'demo', model: 'demo', name: '演示模式', configured: true })
      expect(after.artifacts.find((artifact) => artifact.kind === 'brp')?.ready).toBe(true)
      expect(() => confirmDeliveryArtifact(db, projectId, versionId, 'brp')).toThrow('人工确认')
      confirmDeliveryArtifact(db, projectId, versionId, 'brp', ['brp-todo'])
      const confirmed = getDeliveryOverview(db, projectId, versionId, { provider: 'demo', model: 'demo', name: '演示模式', configured: true })
      const confirmedBrp = confirmed.artifacts.find((artifact) => artifact.kind === 'brp')
      expect(confirmedBrp?.confirmed).toBe(true)
      expect(confirmedBrp?.stale).toBe(false)
      expect(confirmedBrp?.confirmedAt).toBeTruthy()
      expect(confirmedBrp?.confirmation?.acceptedDeterministicWarnings.map((item) => item.id)).toContain('brp-todo')
      expect(confirmedBrp?.confirmation?.confirmedAt).toBe(confirmedBrp?.confirmedAt)
      const evidenceExport = buildExportContent(db, projectId, versionId, 'brp', [], '已确认基线')
      expect(evidenceExport.markdown).toContain('确认记录：')
      expect(evidenceExport.markdown).toContain('确认内容指纹：')
      expect(evidenceExport.markdown).toMatch(/已接受提示：\d+ 项/)
      // Any content change after confirmation must make that confirmation visibly stale.
      db.saveBrp(projectId, versionId, { title: 'v0.1 BRP', content: `${buildLocalBrpDraft(context)}\n\n补充一行。` })
      const changed = getDeliveryOverview(db, projectId, versionId, { provider: 'demo', model: 'demo', name: '演示模式', configured: true })
      expect(changed.artifacts.find((artifact) => artifact.kind === 'brp')?.confirmed).toBe(false)
      expect(changed.artifacts.find((artifact) => artifact.kind === 'brp')?.stale).toBe(true)
      expect(() => confirmDeliveryArtifact(db, projectId, versionId, 'prd')).toThrow('尚未生成该产物')
    } finally {
      db.close()
    }
  })

  it('rejects model output that breaks structure or misses requirements', () => {
    const { db, projectId, versionId } = setup()
    try {
      const context = buildGenerationContext(db, projectId, versionId)
      expect(parseModelPrd('```json\n{"title":"PRD","version":"v1.0","sections":[{"title":"目标","body":"a"},{"title":"流程","body":"b"},{"title":"验收","body":"c"}]}\n```').sections).toHaveLength(3)
      expect(() => parseModelPrd('not json')).toThrow('没有返回可解析')
      const broken = { title: 'PRD', version: 'v1.0', sections: [{ id: 's1', title: '1. 目标与范围', body: '只写了目标。' }] }
      const errors = preflightPrdDraft(context, broken)
      expect(errors.some((message) => message.includes('缺少必需章节'))).toBe(true)
      expect(errors.some((message) => message.includes('未覆盖版本需求'))).toBe(true)
      expect(preflightBrpDraft(context, '# BRP\n\n## 1. 背景与问题\n\n一句空话。').length).toBeGreaterThan(0)
    } finally {
      db.close()
    }
  })
})

describe('document export', () => {
  it('extracts stable Unicode-friendly heading anchors, including duplicate headings', () => {
    const headings = extractMarkdownHeadings('# 版本 PRD\n\n## 1. 目标与范围\n\n### 1.1 目标\n\n### 1.1 目标\n\n```\n## 代码里的标题不是目录\n```', 'doc-')
    expect(headings.map((heading) => heading.id)).toEqual(['doc-版本-prd', 'doc-1-目标与范围', 'doc-11-目标', 'doc-11-目标-2'])
  })

  it('exports canonical BRP/PRD Markdown, printable HTML with anchors/TOC, and valid DOCX', async () => {
    const { db, projectId, versionId } = setup()
    try {
      const version = db.listVersions(projectId)[0]!
      const context = buildGenerationContext(db, projectId, versionId)
      db.saveBrp(projectId, versionId, { title: '版本 v0.1 BRP', content: buildLocalBrpDraft(context) })
      const brp = buildExportContent(db, projectId, versionId, 'brp')
      expect(brp.markdown).toContain('[1. 背景与问题](#1-背景与问题)')
      const confirmedExport = buildExportContent(db, projectId, versionId, 'brp', [], '已确认基线')
      expect(confirmedExport.status).toBe('已确认基线')
      expect(confirmedExport.markdown).toContain('状态：已确认基线')
      expect(confirmedExport.markdown).not.toContain('工作台导出草稿')
      const html = renderExportHtml(brp)
      expect(html).toContain('id="doc-1-背景与问题"')
      expect(html).toContain('href="#doc-1-背景与问题"')
      expect(html).toContain('版本级业务需求基线')
      expect(html).not.toContain('<script')

      const docx = await buildDocxBuffer({
        title: brp.title, kindLabel: 'BRP · 版本级业务需求基线', subtitle: '交付中心试点项目 · 主业务单元 · v0.1',
        meta: [['项目', '交付中心试点项目'], ['状态', '草稿']], markdown: brp.markdown, status: '草稿', screenshots: []
      })
      expect(docx.subarray(0, 2).toString()).toBe('PK')
      const zip = new AdmZip(docx)
      const xml = zip.readAsText('word/document.xml')
      expect(xml).toContain('交付中心试点项目')
      expect(xml).toContain('背景与问题')
      expect(xml).toContain('TOC')
      expect(zip.getEntry('word/styles.xml')).toBeTruthy()

      const pd = buildLocalPrdDraft(db, context)
      db.savePrd(projectId, versionId, pd)
      const prd = buildExportContent(db, projectId, versionId, 'prd')
      expect(prd.markdown).toContain('## 5. 功能需求')
      expect(prd.markdown).toContain('**目录**')
      expect(validatePrd(db, projectId, version, db.listRequirements(projectId)).some((item) => item.severity === 'block')).toBe(true)
    } finally {
      db.close()
    }
  })
})

describe('structured delivery fields', () => {
  it('derives BRP and Markdown section references, TODOs and requirement points for deterministic validation', () => {
    const markdown = '# 版本 BRP\n\n## 1. 目标与收益\n目标收益 [来源: REQ:req-1]。\n[TODO: 待确认：收益计量口径]\n\n## 2. 业务规则与例外\n规则 [来源: DOC:制度说明]。\n'
    const sections = parseBrpStructuredSections(markdown)
    expect(sections.map((section) => section.title)).toEqual(['1. 目标与收益', '2. 业务规则与例外'])
    expect(sections[0].sourceRefs).toEqual(['REQ:req-1'])
    expect(sections[0].openQuestions).toContain('[TODO: 待确认：收益计量口径]')
    const fields = structuredFieldsFromMarkdown('规则 [来源: CODE:src/rules.ts] ...')
    expect(fields.sourceRefs).toEqual(['CODE:src/rules.ts'])
  })
})

describe('version-change rules: optional skeleton sections', () => {
  it('allows BRP/PRD without background, goals, scope, roles, flows, permissions, data or non-functional sections', () => {
    const { db, projectId, versionId, requirementId } = setup()
    try {
      const context = buildGenerationContext(db, projectId, versionId)
      const brp = [
        '# 版本 v0.1 变更 BRP', '',
        '## 本次变更需求与影响', '',
        '本版本仅调整批记录检索与受控导出。批记录检索：按批号查看。受控导出：导出前审批并带水印。来源：[来源: REQ:' + requirementId + ']', '',
        '## 业务规则与例外', '', '只读检索，导出必须审批；不涉及角色权限、场景与数据接口变更。', '',
        '## 验收口径', '', '命中记录可查看；受控导出经审批后成功并保留审计。'
      ].join('\n')
      expect(preflightBrpDraft(context, brp)).toEqual([])
      db.saveBrp(projectId, versionId, { title: '版本 v0.1 BRP', content: brp })
      const version = db.listVersions(projectId)[0]!
      const brpIssues = validateBrp(db, projectId, version, db.listRequirements(projectId))
      expect(brpIssues.some((item) => item.id.startsWith('brp-missing'))).toBe(false)
      expect(brpIssues.some((item) => item.severity === 'block')).toBe(false)

      const prd = {
        title: '版本 v0.1 PRD', version: 'v1.0',
        sections: [
          { id: 's1', title: '1. 版本目标与范围', body: '' },
          { id: 's2', title: '2. 业务背景与 BRP 承接', body: '' },
          { id: 's3', title: '3. 角色与权限', body: '' },
          { id: 's4', title: '4. 业务流程与用户旅程', body: '' },
          { id: 's5', title: '5. 本期变更与功能需求', body: '批记录检索与受控导出：批记录检索按批号查询；受控导出必须审批，结果带水印并留痕。来源：[来源: REQ:' + requirementId + ']' },
          { id: 's6', title: '6. 业务规则与异常处理', body: '检索只读；导出未审批则提示，审批完成后可重试导出。' },
          { id: 's7', title: '7. 数据与接口', body: '' },
          { id: 's8', title: '8. 非功能需求', body: '' },
          { id: 's9', title: '9. 验收标准', body: '能够按批号检索；未经审批不可导出；审批通过后导出成功并保留记录。' },
          { id: 's10', title: '10. 依赖、风险与发布', body: '' }
        ]
      }
      const errors = preflightPrdDraft(context, prd)
      expect(errors).toEqual([])
      db.savePrd(projectId, versionId, prd as never)
      const prdIssues = validatePrd(db, projectId, version, db.listRequirements(projectId))
      expect(prdIssues.some((item) => item.id.startsWith('prd-missing'))).toBe(false)
      expect(prdIssues.some((item) => item.id === 'prd-no-brp')).toBe(false)
      // Screenshot requirement is orthogonal and can still be a deterministic block until prototype screenshots exist.
      expect(prdIssues.some((item) => item.severity === 'block' && !item.id.startsWith('prd-shot') && item.id !== 'prd-no-screenshots')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('accepts an empty optional PRD section from a model and does not require all old default headings', () => {
    const parsed = parseModelPrd('{"title":"版本 PRD","version":"v1.0","sections":[{"title":"背景与目标","body":""},{"title":"功能需求","body":"新增查询"},{"title":"角色与权限","body":""}]}')
    expect(parsed.sections).toHaveLength(3)
    expect(parsed.sections[0]?.body).toBe('')
    const single = parseModelPrd('{"title":"版本 PRD","version":"v1.0","sections":[{"title":"功能需求","body":"只新增一个筛选项，并保持现有操作不变。"}]}')
    expect(single.sections).toHaveLength(1)
  })
})
