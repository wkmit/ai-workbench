import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceDatabase } from '../db'
import {
  acceptTemplateOptimization,
  activateDeliveryTemplate,
  getActiveDeliveryTemplate,
  getEffectiveBrpTemplate,
  importDeliveryTemplate,
  listDeliveryTemplateLibrary,
  normalizeTemplateHeading,
  parseMarkdownTemplateStructure,
  proposeTemplateOptimization
} from '../deliveryTemplates'
import { preflightPrdDraft, buildGenerationContext, buildLocalPrdDraft, getDeliveryOverview } from '../deliverySpec'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function setup(): { root: string; db: WorkspaceDatabase; projectId: string; versionId: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-template-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  const db = new WorkspaceDatabase(root)
  const project = db.createProject({ name: '个人格式试点' })
  const version = db.listVersions(project.id)[0]
  return { root, db, projectId: project.id, versionId: version.id }
}

describe('project delivery template configuration', () => {
  it('parses Markdown chapter structure, table headers and terminology without copying business facts', async () => {
    const structure = parseMarkdownTemplateStructure([
      '# 某项目 PRD',
      '',
      '## 1. 项目背景与目标',
      '正文包含特定客户和业务金额，不应当被当作结构规则。',
      '## 2. 范围与角色',
      '## 3. 功能与规则',
      '| 字段 | 类型 | 校验 |',
      '| --- | --- | --- |',
      '| 客户名称 | 文本 | 必填 |',
      '## 4. 验收与 TBD',
      '涉及 RBAC、SLA 等术语。'
    ].join('\n'))
    expect(structure.sections.map((section) => normalizeTemplateHeading(section.title))).toEqual(['项目背景与目标', '范围与角色', '功能与规则', '验收与tbd'])
    expect(structure.tableHeaders[0]).toEqual(['字段', '类型', '校验'])
    expect(structure.terminology).toContain('RBAC')
    expect(structure.terminology).toContain('SLA')
    expect(JSON.stringify(structure)).not.toContain('客户名称')
  })

  it('imports a candidate, activates it, validates generated structure against it, and self-optimizes only after acceptance', async () => {
    const { root, db, projectId, versionId } = setup()
    try {
      const version = db.listVersions(projectId)[0]!
      const unit = db.listBusinessUnits(projectId)[0]!
      const req = db.createRequirement(projectId, { title: '配置项管理', summary: '维护配置项', versionId, businessUnitId: unit.id, priority: 'P1' })
      db.saveRequirementDesign(req.id, { designFlow: '打开配置 → 修改 → 保存', designLogic: '字段必填校验', designFlows: ['打开配置', '修改', '保存'], designStatus: '待确认' })
      const markdown = '# 自定义 PRD\n\n## 1. 项目背景与目标\n\n...\n\n## 2. 范围与角色\n\n...\n\n## 3. 功能与规则\n\n...\n\n| 字段 | 类型 |\n| --- | --- |\n| 名称 | 文本 |\n\n## 4. 验收与待决\n\n...\n'
      const template = await importDeliveryTemplate(db, root, projectId, { kind: 'prd', fileName: '我的PRD模板.md', base64: Buffer.from(markdown).toString('base64') })
      expect(template.status).toBe('candidate')
      expect(template.version).toBe(1)
      expect(template.sections).toHaveLength(4)
      expect(fs.existsSync(path.resolve(root, template.styleRefPath))).toBe(true)
      expect(getActiveDeliveryTemplate(db, projectId, 'prd')?.id).toBe('builtin:delivery-template')

      activateDeliveryTemplate(db, projectId, template.id)
      expect(getActiveDeliveryTemplate(db, projectId, 'prd')?.id).toBe(template.id)
      const library = listDeliveryTemplateLibrary(db, projectId)
      expect(library.prd.filter((item) => item.status === 'active')).toHaveLength(1)

      const context = buildGenerationContext(db, projectId, versionId)
      const localDraft = buildLocalPrdDraft(db, context)
      expect(preflightPrdDraft(context, localDraft, template).some((message) => message.includes('项目模板章节'))).toBe(true)
      const customDraft = {
        title: '自定义 PRD', version: 'v1.0',
        sections: [
          { id: 's1', title: '1. 项目背景与目标', body: '配置项管理：维护配置项。覆盖 配置项管理。' },
          { id: 's2', title: '2. 范围与角色', body: '角色待确认。补充足够长的正文以通过长度检查；配置项管理属于本次范围。' },
          { id: 's3', title: '3. 功能与规则', body: '### 配置项管理\n\n维护配置项，字段校验必须通过。来源：[来源: REQ:req]。补充更多正文文本。' },
          { id: 's4', title: '4. 验收与待决', body: '验收：修改并保存后重新打开应看到结果。待确认项：角色。' }
        ]
      }
      // preflight still hard-checks version requirements/points; this custom template-shaped draft is only for template matching.
      expect(preflightPrdDraft(context, customDraft, template).some((message) => message.includes('项目模板章节'))).toBe(false)
      const missingCustom = preflightPrdDraft(context, { ...customDraft, sections: customDraft.sections.slice(0, 2) }, template)
      expect(missingCustom.some((message) => message.includes('项目模板章节：3. 功能与规则'))).toBe(true)
      expect(missingCustom.some((message) => message.includes('项目模板章节：4. 验收与待决'))).toBe(true)

      // The latest artifact has a user-added section. It becomes a proposal only; active template is unchanged until accepted.
      db.savePrd(projectId, versionId, {
        title: '自定义 PRD', version: 'v1.0',
        sections: [
          ...template.sections.map((section, index) => ({ id: `s${index + 1}`, title: section.title, body: `配置项管理：维护配置项，覆盖 配置项管理。字段校验待确认。第 ${index + 1} 节。` })),
          { id: 's5', title: '5. 数据迁移与停用', body: '配置项管理：旧数据处置说明。' }
        ]
      })
      const proposed = proposeTemplateOptimization(db, projectId, template.id)
      expect(proposed.optimization?.addedSections).toEqual(['5. 数据迁移与停用'])
      expect(getActiveDeliveryTemplate(db, projectId, 'prd')?.version).toBe(1)
      const next = acceptTemplateOptimization(db, projectId, template.id)
      expect(next.version).toBe(2)
      expect(next.status).toBe('active')
      expect(next.sections.map((section) => section.title)).toContain('5. 数据迁移与停用')
      expect(listDeliveryTemplateLibrary(db, projectId).prd.filter((item) => item.status === 'active')).toHaveLength(1)
      expect(listDeliveryTemplateLibrary(db, projectId).prd.find((item) => item.id === template.id)?.status).toBe('archived')
      const prdIssues = getDeliveryOverview(db, projectId, versionId, { provider: 'demo', model: 'demo', name: '演示', configured: true }).artifacts.find((item) => item.kind === 'prd')?.issues || []
      expect(prdIssues.some((item) => item.id.startsWith('prd-template'))).toBe(false)
    } finally {
      db.close()
    }
  })

  it('uses the active PRD template for BRP when no BRP template is uploaded, excluding screenshots and optional skeleton requirements', async () => {
    const { root, db, projectId } = setup()
    try {
      const markdown = [
        '# 团队通用格式', '',
        '## 1. 背景与目标', '', '可空。', '',
        '## 2. 角色、场景与权限', '', '不一定涉及。', '',
        '## 3. 功能需求', '', '必填内容。', '',
        '## 4. 业务规则与异常处理', '', '必填内容。', '',
        '## 5. 验收标准', '', '必填内容。', '',
        '## 6. 附录：版本原型截图', '', '仅 PRD 使用。', ''
      ].join('\n')
      const prdTemplate = await importDeliveryTemplate(db, root, projectId, { kind: 'prd', fileName: '通用PRD格式.md', base64: Buffer.from(markdown).toString('base64') })
      activateDeliveryTemplate(db, projectId, prdTemplate.id)
      expect(getActiveDeliveryTemplate(db, projectId, 'brp')).toBeNull()
      const effective = getEffectiveBrpTemplate(db, projectId)
      expect(effective?.kind).toBe('brp')
      expect(effective?.name).toContain('沿用 PRD 格式')
      expect(effective?.sections.map((section) => section.title)).not.toContain('6. 附录：版本原型截图')
      expect(effective?.sections.find((section) => section.title.includes('背景'))?.required).toBe(false)
      expect(effective?.sections.find((section) => section.title.includes('角色'))?.required).toBe(false)
      expect(effective?.sections.find((section) => section.title.includes('功能需求'))?.required).toBe(true)
      expect(effective?.sections.find((section) => section.title.includes('验收'))?.required).toBe(true)
    } finally {
      db.close()
    }
  })
})
