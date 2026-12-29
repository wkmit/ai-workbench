import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { shouldArchiveRequirementQa, WorkspaceDatabase } from '../db'

const tempDirs: string[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-p1-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P1 workbench features', () => {
  it('supports board card CRUD, move and persistence', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '看板项目' })
      let board = db.createBoardCard(project.id, { columnId: 'clarify', title: '主题一', tag: '需求', owner: '我', note: '说明' })
      expect(board[0]?.cards).toHaveLength(1)
      board = db.updateBoardCard(board[0].cards[0].id, { title: '主题一改' })
      expect(board[0]?.cards[0]?.title).toBe('主题一改')
      board = db.moveBoardCard(board[0].cards[0].id, 'done')
      expect(board.find((column) => column.id === 'done')?.cards).toHaveLength(1)
      board = db.deleteBoardCard(board[3].cards[0].id)
      expect(board.reduce((sum, column) => sum + column.cards.length, 0)).toBe(0)
      expect(() => db.moveBoardCard('missing', 'done')).toThrow('看板主题不存在')
    } finally {
      db.close()
    }
  })

  it('supports PRD templates, save revisions, restore and automatic document sync', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'PRD 项目' })
      const version = db.listVersions(project.id)[0]
      const generated = db.generatePrd(project.id, version.id, 'review')
      expect(generated.sections.length).toBe(5)
      const saved = db.savePrd(project.id, version.id, {
        title: 'PRD 修订',
        version: 'v0.2',
        sections: [
          { title: '目标', body: '新目标' },
          { title: '验收', body: '新验收' }
        ]
      })
      expect(saved.title).toBe('PRD 修订')
      const revisions = db.listPrdRevisions(project.id, version.id)
      expect(revisions.length).toBeGreaterThanOrEqual(2)
      const synced = db.listDocuments(project.id).find((doc) => doc.type === 'PRD' && doc.versionId === version.id)
      expect(synced?.title).toBe('PRD 修订')
      expect(synced?.content).toContain('新目标')
      expect(synced?.folderId).toBeTruthy()
      const restored = db.restorePrdRevision(revisions[revisions.length - 1].id)
      expect(restored.sections.length).toBeGreaterThanOrEqual(3)
    } finally {
      db.close()
    }
  })

  it('persists requirement design, prototype, effort and history', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '需求设计项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '字段脱敏',
        summary: '需求描述',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      expect(db.saveRequirementDesign(requirement.id, { designFlow: 'A → B', designNote: '说明' }).designFlow).toBe('A → B')
      const structured = db.saveRequirementDesign(requirement.id, {
        designFlow: '选择账期 → 检索记录 → 内控审批',
        designLogic: '增加审批边界并保留下载日志',
        designImpacts: [{ dimension: '流程', detail: '增加内控审批节点', status: '待确认' }],
        designFlows: ['选择账期', '检索记录', '内控审批'],
        designStatus: '待确认'
      })
      expect(structured.designLogic).toBe('增加审批边界并保留下载日志')
      expect(structured.designImpacts[0]?.dimension).toBe('流程')
      expect(structured.designFlows).toEqual(['选择账期', '检索记录', '内控审批'])
      expect(db.confirmRequirementDesign(requirement.id).designStatus).toBe('已确认')
      expect(db.saveRequirementPlan(requirement.id, { effortHours: 12, actualHours: 6, dueDate: '2026-12-31', deliveryNote: '待验收' }).effortHours).toBe(12)
      const prototype = db.saveRequirementPrototype(requirement.id, {
        draft: '原型草稿',
        pages: [{ title: '首页', description: '字段列表' }]
      })
      expect(prototype.prototypePages[0]?.title).toBe('首页')
      const withHistory = db.appendRequirementHistory(requirement.id, '澄清', '确认审批人为内控负责人')
      expect(withHistory.history.some((item) => item.kind === '澄清')).toBe(true)
      expect(db.listDocuments(project.id).some((doc) => doc.type === '原型')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('versions documents, restores them and moves folders', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '文档项目' })
      const folderA = db.createDocumentFolder(project.id, { name: 'A' })
      const folderB = db.createDocumentFolder(project.id, { name: 'B' })
      const doc = db.createDocument(project.id, { title: '文档', type: '文档', content: 'v1' })
      expect(db.listDocumentVersions(doc.id)).toHaveLength(1)
      const updated = db.updateDocument(doc.id, { content: 'v2' })
      expect(updated.content).toBe('v2')
      const versions = db.listDocumentVersions(doc.id)
      expect(versions).toHaveLength(2)
      const restored = db.restoreDocumentVersion(versions[versions.length - 1].id)
      expect(restored.content).toBe('v1')
      const moved = db.moveDocumentFolder(folderB.id, folderA.id)
      expect(moved.find((folder) => folder.id === folderB.id)?.parentId).toBe(folderA.id)
    } finally {
      db.close()
    }
  })

  it('searches projects, requirements, documents, PRD, skills and workflows', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '搜索项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      db.createRequirement(project.id, { title: '搜索需求', summary: '摘要', versionId: version.id, businessUnitId: unit.id, priority: 'P1' })
      db.createDocument(project.id, { title: '搜索文档', type: '文档', content: '内容' })
      db.generatePrd(project.id, version.id)
      db.createSkill(project.id, { name: '搜索技能', description: '技能简介', instructions: '说明' })
      db.createWorkflow(project.id, { name: '搜索工作流', description: '流程', steps: ['步骤'] })
      const hits = db.globalSearch('搜索')
      expect(hits.some((hit) => hit.type === 'project')).toBe(true)
      expect(hits.some((hit) => hit.type === 'requirement')).toBe(true)
      expect(hits.some((hit) => hit.type === 'document')).toBe(true)
      expect(hits.some((hit) => hit.type === 'skill')).toBe(true)
      expect(hits.some((hit) => hit.type === 'workflow')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('versions and restores skills and workflows', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '能力版本项目' })
      const skill = db.createSkill(project.id, { name: '技能 A', description: '第一版', instructions: '规则一' })
      db.updateSkill(skill.id, { name: '技能 B', instructions: '规则二' })
      const skillVersions = db.listCapabilityVersions(project.id, 'skill', skill.id)
      expect(skillVersions).toHaveLength(2)
      db.restoreCapabilityVersion(skillVersions[skillVersions.length - 1].id)
      const restored = db.listSkills(project.id).find((item) => item.id === skill.id)
      expect(restored?.name).toBe('技能 A')
      expect(db.listCapabilityVersions(project.id, 'skill', skill.id)).toHaveLength(3)

      const workflow = db.createWorkflow(project.id, { name: '流程 A', description: '第一版', steps: ['一'] })
      db.updateWorkflow(workflow.id, { name: '流程 B', steps: ['一', '二'] })
      const workflowVersions = db.listCapabilityVersions(project.id, 'workflow', workflow.id)
      expect(workflowVersions).toHaveLength(2)
      db.restoreCapabilityVersion(workflowVersions[workflowVersions.length - 1].id)
      expect(db.listWorkflows(project.id).find((item) => item.id === workflow.id)?.name).toBe('流程 A')
    } finally {
      db.close()
    }
  })

  it('records vault audit and password update dates', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '密码箱项目' })
      const environment = db.listEnvironments(project.id)[0]
      const entry = db.createVaultEntry(project.id, {
        environmentId: environment.id,
        site: '测试站点',
        url: 'https://example.com',
        username: 'tester',
        passwordEncrypted: 'encrypted-1',
        note: '',
        strength: '强'
      })
      expect(entry.type).toBe('website')
      expect(entry.passwordUpdatedAt).toBeTruthy()
      expect(entry.allowReveal).toBe(true)
      expect(entry.allowCopy).toBe(true)
      expect(entry.allowAutoFill).toBe(false)
      expect(db.listVaultAudit(project.id).some((item) => item.action === '创建条目')).toBe(true)
      db.updateVaultEntry(entry.id, { passwordEncrypted: 'encrypted-2', strength: '强' })
      expect(db.listVaultAudit(project.id).some((item) => item.action === '更新密码')).toBe(true)
      const permitted = db.updateVaultEntry(entry.id, { allowAutoFill: true, allowedDomains: ['example.com', '*.example.com'] })
      expect(permitted.allowAutoFill).toBe(true)
      expect(permitted.allowedDomains).toEqual(['example.com', '*.example.com'])
      db.recordVaultAudit(project.id, entry.id, '查看密码', entry.site)
      db.deleteVaultEntry(entry.id)
      expect(db.listVaultAudit(project.id).map((item) => item.action)).toContain('删除条目')
    } finally {
      db.close()
    }
  })

  it('exports and imports a project bundle with core data and new IDs', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '导出项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      db.createRequirement(project.id, { title: '导出需求', summary: '摘要', versionId: version.id, businessUnitId: unit.id, priority: 'P1' })
      db.createDocument(project.id, { title: '导出文档', type: '文档', content: '内容' })
      db.createBoardCard(project.id, { columnId: 'clarify', title: '导出主题', tag: '需求', owner: '我', note: '说明' })
      db.createSkill(project.id, { name: '导出技能', description: '说明', instructions: '规则' })
      const serialized = db.exportProject(project.id)
      const imported = db.importProject(serialized)
      expect(imported.id).not.toBe(project.id)
      expect(imported.name).toContain('（导入）')
      expect(db.listRequirements(imported.id).some((item) => item.title === '导出需求')).toBe(true)
      expect(db.listDocuments(imported.id).some((item) => item.title === '导出文档')).toBe(true)
      expect(db.listBoard(imported.id).some((column) => column.cards.some((card) => card.title === '导出主题'))).toBe(true)
      expect(db.listSkills(imported.id).some((item) => item.name === '导出技能')).toBe(true)
      expect(() => db.importProject('{bad json')).toThrow('项目文件不是有效的 JSON')
    } finally {
      db.close()
    }
  })

  it('persists workflow trigger settings and last run time', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '触发器项目' })
      const workflow = db.createWorkflow(project.id, {
        name: '每日流程',
        description: '说明',
        steps: ['步骤'],
        triggerType: 'daily',
        triggerTime: '09:30'
      })
      expect(workflow.triggerType).toBe('daily')
      expect(workflow.triggerTime).toBe('09:30')
      db.setWorkflowLastRun(workflow.id, '2026-12-17T09:30:00.000Z')
      expect(db.listWorkflows(project.id).find((item) => item.id === workflow.id)?.lastRunAt).toBe('2026-12-17T09:30:00.000Z')
      const updated = db.updateWorkflow(workflow.id, { triggerType: 'manual', triggerTime: '' })
      expect(updated.triggerType).toBe('manual')
    } finally {
      db.close()
    }
  })

  it('exports and imports encrypted vault data with audit entries', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '密码箱导出项目' })
      const environment = db.listEnvironments(project.id)[0]
      const entry = db.createVaultEntry(project.id, {
        environmentId: environment.id,
        type: 'mysql',
        site: '导出站点',
        url: 'https://example.com',
        username: 'tester',
        passwordEncrypted: 'encrypted-export',
        note: '备注',
        strength: '强',
        allowAutoFill: true,
        allowedDomains: ['example.com']
      })
      const serialized = db.exportVault(project.id)
      const imported = db.importVault(serialized)
      expect(imported.entries).toBe(1)
      expect(db.listVaultEntries(project.id).some((entry) => entry.site === '导出站点')).toBe(true)
      expect(db.listVaultEntries(project.id).find((item) => item.site === entry.site)?.allowAutoFill).toBe(true)
      expect(db.listVaultEntries(project.id).find((item) => item.site === entry.site)?.type).toBe('mysql')
      expect(db.listVaultAudit(project.id).some((item) => item.action === '导入条目')).toBe(true)
      expect(() => db.importVault('{bad')).toThrow('密码箱文件不是有效的 JSON')
    } finally {
      db.close()
    }
  })

  it('stores multiple model versions and switches the active version', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '模型版本项目' })
      expect(project).toBeTruthy()
      db.saveModelConfigWithoutKey({
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        models: [
          { id: 'flash', model: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
          { id: 'pro', model: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' }
        ],
        selectedModelId: 'flash',
        inputPricePer1M: 1,
        outputPricePer1M: 2
      })
      const initial = db.getModelConfigWithoutKey()
      expect(initial.provider).toBe('deepseek')
      expect(initial.models).toHaveLength(2)
      expect(initial.selectedModelId).toBe('flash')
      db.selectModel('pro')
      const selected = db.getModelConfigWithoutKey()
      expect(selected.model).toBe('deepseek-v4-pro')
      expect(selected.selectedModelId).toBe('pro')
    } finally {
      db.close()
    }
  })

  it('generates interactive prototypes from requirements and lists them', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '原型项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '审计导出',
        summary: '审计导出原型',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '检索记录', '按账期检索')
      db.saveRequirementDesign(requirement.id, {
        designFlows: ['选择账期', '检索记录', '内控审批', '下载文件'],
        designLogic: '导出前审批'
      })
      const generated = db.generateRequirementPrototype(requirement.id)
      expect(generated.prototypeHtml).toContain('INTERACTIVE PROTOTYPE')
      expect(generated.prototypeHtml).toContain('data-act="start"')
      expect(generated.prototypeHtml).toContain('内控审批')
      expect(generated.prototypeGeneratedAt).toBeTruthy()
      const synced = db.listDocuments(project.id).find((doc) => doc.type === '原型' && doc.versionId === version.id)
      expect(synced?.title).toBe('需求原型：审计导出')
      expect(synced?.status).toBe('草稿')
      expect(synced?.content).toContain('页面清单')
      expect(synced?.content).toContain('内控审批')
      expect(synced?.folderId).toBeTruthy()
      const list = db.listPrototypeSummaries(project.id, version.label)
      expect(list.some((item) => item.id === requirement.id && item.screenCount === 3)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('creates a default version and classifies generated documents by business unit and version', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '默认版本项目' })
      const version = db.listVersions(project.id)[0]
      db.deleteVersion(version.id)
      expect(db.listVersions(project.id)).toHaveLength(0)
      const brp = db.generateBrp(project.id)
      expect(brp.type).toBe('BRP')
      expect(brp.versionId).toBeTruthy()
      expect(brp.businessUnitId).toBeTruthy()
      const versions = db.listVersions(project.id)
      expect(versions).toHaveLength(1)
      expect(versions[0]?.isCurrent).toBe(true)
      const unit = db.listBusinessUnits(project.id).find((item) => item.id === brp.businessUnitId)
      const folders = db.listDocumentFolders(project.id)
      const unitFolder = folders.find((folder) => folder.id && folder.name === unit?.name)
      const versionFolder = folders.find((folder) => folder.name === versions[0]?.label && folder.parentId === unitFolder?.id)
      expect(unitFolder).toBeTruthy()
      expect(versionFolder?.id).toBe(brp.folderId)
      expect(brp.enabled).toBe(false)
    } finally {
      db.close()
    }
  })

  it('maintains project/version memory and detects cross-version risks', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '记忆项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const oldVersion = db.createVersion(project.id, { label: 'v11.3', summary: '导入版本', businessUnitId: unit.id, releaseStatus: '未上线' })
      const newVersion = db.createVersion(project.id, { label: 'v11.4', summary: '导出版本', businessUnitId: unit.id, releaseStatus: '未上线' })
      const oldRequirement = db.createRequirement(project.id, {
        title: '经销商下单：批量导入订单',
        summary: '支持经销商批量导入采购订单',
        versionId: oldVersion.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(oldRequirement.id, '批量导入订单', '上传 Excel 导入订单，校验库存与价格')
      db.saveRequirementDesign(oldRequirement.id, {
        designLogic: '新增订单导入接口，校验订单类型与库存',
        designFlows: ['经销商上传订单文件', '系统校验订单数据', '生成采购订单'],
        designStatus: '已确认'
      })
      const newRequirement = db.createRequirement(project.id, {
        title: '经销商下单：批量导出订单',
        summary: '支持经销商批量导出采购订单',
        versionId: newVersion.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(newRequirement.id, '批量导出订单', '按经销商与时间范围导出订单')
      db.saveRequirementDesign(newRequirement.id, {
        designLogic: '新增订单导出接口，复用订单查询权限与类型规则',
        designFlows: ['经销商筛选订单', '系统按权限导出', '下载订单文件'],
        designStatus: '待确认'
      })
      const risks = db.generateVersionRisks(project.id, newVersion.id)
      expect(risks.length).toBeGreaterThan(0)
      expect(risks[0]?.relatedVersionId).toBe(oldVersion.id)
      const report = db.listDocuments(project.id).find((doc) => doc.type === '风险报告' && doc.versionId === newVersion.id)
      expect(report).toBeTruthy()
      const projectMemory = db.refreshProjectMemory(project.id)
      expect(projectMemory).toHaveLength(7)
      expect(projectMemory.some((item) => item.kind === 'project_existing_logic')).toBe(true)
      expect(projectMemory.some((item) => item.kind === 'project_learnings')).toBe(true)
      const versionMemory = db.refreshVersionMemory(project.id, newVersion.id)
      expect(versionMemory.some((item) => item.kind === 'version_summary')).toBe(true)
      expect(versionMemory.some((item) => item.kind === 'requirement')).toBe(true)
      const settings = db.saveMemorySettings({ persona: '测试人格' })
      expect(settings.persona).toBe('测试人格')
    } finally {
      db.close()
    }
  })

  it('splits requirement points to another version, a new version or unscheduled without moving the requirement', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '拆分版本项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const source = db.createVersion(project.id, { label: 'v1.0', summary: '源版本', businessUnitId: unit.id, releaseStatus: '未上线' })
      const target = db.createVersion(project.id, { label: 'v1.1', summary: '目标版本', businessUnitId: unit.id, releaseStatus: '未上线' })
      const requirement = db.createRequirement(project.id, {
        title: '需求拆分测试',
        summary: '验证需求点移动',
        versionId: source.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      const withPoints = db.addRequirementPoint(requirement.id, '需求点 A', '说明 A')
      const detail = db.addRequirementPoint(requirement.id, '需求点 B', '说明 B')
      const third = db.addRequirementPoint(requirement.id, '需求点 C', '说明 C')
      expect(withPoints.points.length).toBe(1)
      expect(detail.points.length).toBe(2)
      expect(third.points.length).toBe(3)
      const pointAId = withPoints.points[0]!.id
      const pointBId = detail.points[1]!.id
      const pointCId = third.points[2]!.id
      const candidates = db.listVersionSplitCandidates(project.id, source.id)
      expect(candidates.length).toBe(1)
      expect(candidates[0]?.points.length).toBe(3)

      const movedToTarget = db.splitVersionPoints(project.id, {
        sourceVersionId: source.id,
        targetVersionId: target.id,
        pointIds: [pointAId]
      })
      expect(movedToTarget.moved).toBe(1)
      expect(movedToTarget.toLabel).toBe('v1.1')
      let current = db.getRequirementDetail(requirement.id)
      expect(current.versionLabel).toBe('v1.0')
      expect(current.points.find((point) => point.id === pointAId)?.versionId).toBe(target.id)
      expect(current.points.find((point) => point.id === pointAId)?.versionLabel).toBe('v1.1')
      expect(current.points.find((point) => point.id === pointAId)?.history?.length).toBe(1)
      expect(db.listVersionSplitCandidates(project.id, source.id)[0]?.points.length).toBe(2)
      expect(db.listVersionSplitCandidates(project.id, target.id)[0]?.points.length).toBe(1)
      expect(db.listVersionSplits(project.id).length).toBe(1)

      const movedToNew = db.splitVersionPoints(project.id, {
        sourceVersionId: source.id,
        newVersionLabel: 'v1.2',
        pointIds: [pointBId]
      })
      expect(movedToNew.version?.label).toBe('v1.2')
      expect(movedToNew.version?.summary).toContain('从 v1.0 拆分')
      current = db.getRequirementDetail(requirement.id)
      expect(current.points.find((point) => point.id === pointBId)?.versionLabel).toBe('v1.2')

      const movedToUnscheduled = db.splitVersionPoints(project.id, {
        sourceVersionId: source.id,
        targetVersionId: 'unscheduled',
        pointIds: [pointCId]
      })
      expect(movedToUnscheduled.toLabel).toBe('未排期')
      current = db.getRequirementDetail(requirement.id)
      expect(current.points.find((point) => point.id === pointCId)?.versionId).toBe('unscheduled')
      const summary = db.listRequirements(project.id).find((item) => item.id === requirement.id)
      expect(summary?.pointVersionIds).toContain('unscheduled')
      expect(summary?.pointVersionIds).toContain(target.id)
    } finally {
      db.close()
    }
  })

  it('archives requirement-scoped QA messages for the requirement Q&A tab', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '问答归档项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '问答归档需求',
        summary: '验证问答归档',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      const qaSession = db.createSession(project.id, 'qa')
      db.addMessage(qaSession.id, 'user', '导出审批缺什么？', 'qa', [], {
        requirementId: requirement.id,
        versionId: version.id
      })
      db.addMessage(qaSession.id, 'assistant', '缺少内控审批与导出水印。', 'qa', ['req'], {
        requirementId: requirement.id,
        versionId: version.id
      })
      const executeSession = db.createSession(project.id, 'execute')
      db.addMessage(executeSession.id, 'user', '生成版本 PRD', 'execute', [], {
        requirementId: requirement.id,
        versionId: version.id
      })
      const qaMessages = db.listRequirementQaMessages(project.id, requirement.id)
      expect(qaMessages.length).toBe(2)
      expect(qaMessages.map((message) => message.role)).toEqual(['user', 'assistant'])
      expect(qaMessages[0]?.requirementId).toBe(requirement.id)
      expect(qaMessages[1]?.text).toContain('内控审批')
    } finally {
      db.close()
    }
  })

  it('screens requirement QA answers and stores only archived records', () => {
    expect(shouldArchiveRequirementQa('你好', '你好，有什么可以帮你？')).toBe(false)
    expect(shouldArchiveRequirementQa('当前需求的导出风险？', '已停止生成。')).toBe(false)
    expect(shouldArchiveRequirementQa(
      '当前需求的导出风险？',
      '## 风险\n\n| 项 | 证据 |\n| --- | --- |\n| 审批 | 导出前必须经过内控审批，并添加工单水印，否则无法满足审计要求。 |\n\n建议补充审批节点与导出留痕，并同步更新 PRD。',
      ['doc']
    )).toBe(true)
    const db = createDb()
    try {
      const project = db.createProject({ name: '问答筛选项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '结果筛选需求',
        summary: '验证问答归档筛选',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      const record = db.addRequirementQaRecord(project.id, {
        requirementId: requirement.id,
        versionId: version.id,
        question: '这个需求的风险是什么？',
        answer: '## 风险\n\n存在两个高风险点，需要补充审批节点和水印规则。',
        citations: ['doc']
      })
      expect(record.question).toContain('风险')
      const duplicate = db.addRequirementQaRecord(project.id, {
        requirementId: requirement.id,
        versionId: version.id,
        question: '这个需求的风险是什么？',
        answer: '## 风险\n\n存在两个高风险点，需要补充审批节点和水印规则。',
        citations: ['doc']
      })
      expect(duplicate.id).toBe(record.id)
      expect(db.listRequirementQaRecords(project.id, requirement.id)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('builds one version-level prototype and merges only the current requirement on incremental updates', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '版本原型项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]
      const first = db.createRequirement(project.id, {
        title: '审计导出',
        summary: '审计导出需求',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(first.id, '审计检索', '按账期检索')
      db.saveRequirementDesign(first.id, {
        designFlows: ['审计检索', '内控审批', '下载文件'],
        designLogic: '导出前审批'
      })
      const second = db.createRequirement(project.id, {
        title: '角色与权限',
        summary: '角色权限需求',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(second.id, '角色管理', '维护角色')
      db.addRequirementPoint(second.id, '权限配置', '分配权限')
      db.saveRequirementDesign(second.id, {
        designFlows: ['角色管理', '权限配置'],
        designLogic: '角色绑定权限'
      })
      const generated = db.generateRequirementPrototype(first.id)
      expect(generated.prototypeHtml).toContain('审计检索')
      expect(generated.prototypeHtml).toContain('角色管理')
      expect(generated.prototypeHtml).toContain('权限配置')
      const versionPrototype = db.getVersionPrototype(version.id)
      expect(versionPrototype?.screens).toEqual(expect.arrayContaining(['审计检索', '内控审批', '角色管理', '权限配置']))
      const secondDetail = db.getRequirementDetail(second.id)
      expect(secondDetail.prototypeHtml).toContain('审计检索')
      expect(secondDetail.prototypeHtml).toContain('角色管理')
      const summaries = db.listPrototypeSummaries(project.id, version.label)
      expect(summaries).toHaveLength(1)
      expect(summaries[0]?.requirementTitle).toBe(`版本 ${version.label} 原型`)
      // Add a new scope to the first requirement; incremental merge must keep second's pages.
      db.addRequirementPoint(first.id, '数据范围', '按经销商与区域控制数据范围')
      const incremental = db.generateRequirementPrototype(first.id, { incremental: true })
      expect(incremental.prototypeHtml).toContain('数据范围')
      expect(incremental.prototypeHtml).toContain('角色管理')
      expect(incremental.prototypeHtml).toContain('权限配置')
      const merged = db.getVersionPrototype(version.id)
      expect(merged?.screens).toEqual(expect.arrayContaining(['数据范围', '角色管理', '权限配置']))
      const docs = db.listDocuments(project.id).filter((doc) => doc.type === '原型' && doc.versionId === version.id)
      expect(docs.length).toBeGreaterThanOrEqual(2)
      expect(docs.find((doc) => doc.title === '需求原型：角色与权限')?.content).toContain('角色管理')
    } finally {
      db.close()
    }
  })

  it('keeps one canonical version release status and can switch it back to 未上线', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '版本状态项目' })
      const version = db.listVersions(project.id)[0]
      const online = db.updateVersion(version.id, { status: '已上线' })
      expect(online.releaseStatus).toBe('已上线')
      expect(online.status).toBe('已上线')
      const offline = db.updateVersion(version.id, { releaseStatus: '未上线' })
      expect(offline.releaseStatus).toBe('未上线')
      expect(offline.status).toBe('未上线')
    } finally {
      db.close()
    }
  })

  it('aggregates session turns, steps, cache hit rate and context tokens for the composer status bar', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '用量指标项目' })
      const version = db.listVersions(project.id)[0]
      db.createRequirement(project.id, {
        title: '指标需求',
        summary: '用于验证统计',
        versionId: version.id,
        businessUnitId: db.listBusinessUnits(project.id)[0].id,
        priority: 'P1'
      })
      const session = db.createSession(project.id, 'execute')
      db.addMessage(session.id, 'user', '请生成原型', 'execute')
      db.recordModelUsage(project.id, session.id, 'deepseek', 'deepseek-flash', 1000, 100, 0.02, {
        cachedPromptTokens: 900,
        steps: 5,
        toolCalls: 2,
        durationMs: 2000,
        contextTokens: 60000
      })
      const stats = db.getSessionStats(session.id)
      expect(stats.turns).toBe(1)
      expect(stats.steps).toBe(5)
      expect(stats.totalTokens).toBe(1100)
      expect(stats.cacheHitRate).toBeCloseTo(90)
      expect(stats.tokensPerSecond).toBeCloseTo(50)
      expect(stats.contextTokens).toBe(60000)
      expect(stats.requests).toBe(1)
    } finally {
      db.close()
    }
  })
})
