import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { WorkspaceDatabase } from '../db'
import { listRepositoryBranches, scanCodeRepository, syncCodeRepository } from '../codeIndex'
import { parseSkillUpload } from '../skillParser'
import type { CodeIndexSummary } from '../../shared/types'

const tempDirs: string[] = []

function createTestWorkspace(): { root: string; db: WorkspaceDatabase } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-test-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  const db = new WorkspaceDatabase(root)
  tempDirs.push(root)
  return { root, db }
}

function fakeIndex(framework: string, overrides: Partial<CodeIndexSummary> = {}): CodeIndexSummary {
  return {
    fileCount: 12,
    modules: ['orders'],
    routes: ['/orders'],
    apis: ['GET /api/orders'],
    tables: ['orders'],
    components: ['OrderList'],
    readme: '# Orders',
    framework,
    stack: ['TypeScript'],
    architecture: [`${framework} 分层架构`],
    coreFlows: ['打开订单列表 → 查询订单'],
    ...overrides
  }
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('WorkspaceDatabase', () => {
  it('starts with no demo project', () => {
    const { db } = createTestWorkspace()
    try {
      expect(db.listProjects()).toHaveLength(0)
      expect(db.getCurrentProject()).toBeNull()
      expect(() => db.getProject()).toThrow('工作空间还没有项目')
    } finally {
      db.close()
    }
  })

  it('creates a project with a default unit and initial version, and switches projects', () => {
    const { db } = createTestWorkspace()
    try {
      const first = db.createProject({ name: '项目 A' })
      expect(first.currentVersionId).toBeTruthy()
      expect(db.listProjects()).toHaveLength(1)
      expect(db.listBusinessUnits(first.id)).toHaveLength(1)
      expect(db.listVersions(first.id).map((item) => item.label)).toEqual(['v0.1'])

      const second = db.createProject({ name: '项目 B', shortName: 'B' })
      expect(db.getProject().id).toBe(second.id)
      expect(db.setCurrentProject(first.id).id).toBe(first.id)
      expect(db.getProject().id).toBe(first.id)
    } finally {
      db.close()
    }
  })

  it('persists requirements, points, documents, PRD, sessions and sandbox items', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '项目 A' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]

      const requirement = db.createRequirement(project.id, {
        title: '字段脱敏',
        summary: '导出敏感字段需脱敏',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P0'
      })
      expect(requirement.versionLabel).toBe('v0.1')
      expect(db.addRequirementPoint(requirement.id, '手机号脱敏', '保留前三位').points).toHaveLength(1)
      expect(db.getRequirementDetail(requirement.id).points[0]?.title).toBe('手机号脱敏')

      const prd = db.generatePrd(project.id, version.id)
      expect(prd.sections.some((section) => section.body.includes('字段脱敏'))).toBe(true)

      const doc = db.createDocument(project.id, {
        title: '补充访谈',
        type: '会议',
        content: '## 补充\n\n- 新增审批要求'
      })
      expect(db.listDocuments(project.id).some((item) => item.id === doc.id)).toBe(true)

      const session = db.createSession(project.id, 'plan')
      db.addMessage(session.id, 'user', '规划 PRD 产出', 'plan')
      expect(db.listMessages(session.id)).toHaveLength(2)
      const sandbox = db.createSandboxItem(project.id, session.id, 'prd', 'v0.1 PRD 草稿', '待确认')
      expect(sandbox.status).toBe('pending')
      expect(db.listSandboxItems(project.id).some((item) => item.id === sandbox.id)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('supports full CRUD for projects, units, versions, requirements and documents', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '项目 A', shortName: 'A' })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]

      expect(db.updateProject(project.id, { name: '项目 A2', progress: 30 }).name).toBe('项目 A2')
      const unit2 = db.createBusinessUnit(project.id, { name: '交付单元', description: '交付', owner: '我', status: '进行中' })
      expect(db.updateBusinessUnit(unit.id, { owner: '负责人' }).owner).toBe('负责人')
      expect(db.deleteBusinessUnit(unit2.id)).toBeUndefined()
      expect(db.createVersion(project.id, { label: 'v0.2', summary: '第二版', businessUnitId: unit.id }).label).toBe('v0.2')
      expect(db.updateVersion(version.id, { label: 'v0.1.1', summary: '初始版本修订', status: '进行中' }).label).toBe('v0.1.1')
      expect(db.listVersions(project.id).find((item) => item.isCurrent)?.label).toBe('v0.1.1')

      const requirement = db.createRequirement(project.id, {
        title: '字段脱敏',
        summary: '导出敏感字段需脱敏',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P0'
      })
      const point = db.addRequirementPoint(requirement.id, '手机号脱敏', '保留前三位').points[0]
      expect(db.updateRequirement(requirement.id, { title: '导出字段脱敏', refineStatus: '完善中', designStatus: '设计中' }).title).toBe('导出字段脱敏')
      expect(db.updateRequirementPoint(point.id, { status: '已确认' }).points[0]?.status).toBe('已确认')

      const folder = db.createDocumentFolder(project.id, { name: '访谈' })
      const childFolder = db.createDocumentFolder(project.id, { name: '一期', parentId: folder.id })
      const doc = db.createDocument(project.id, {
        title: '访谈纪要',
        type: '会议',
        content: '## 访谈\n\n- 记录',
        folderId: childFolder.id
      })
      expect(db.updateDocument(doc.id, { title: '访谈纪要 v2', enabled: false, folderId: folder.id }).enabled).toBe(false)
      expect(db.setRequirementDocument(requirement.id, doc.id, true).documentIds).toContain(doc.id)
      expect(db.setRequirementDocument(requirement.id, doc.id, false).documentIds).not.toContain(doc.id)
      expect(db.deleteRequirementPoint(point.id).points).toHaveLength(0)
      db.deleteRequirement(requirement.id)
      db.deleteDocumentFolder(folder.id)
      expect(db.listDocumentFolders(project.id).find((item) => item.id === childFolder.id)?.parentId).toBeNull()
      expect(db.listDocuments(project.id).find((item) => item.id === doc.id)?.folderId).toBeNull()
      db.deleteDocument(doc.id)

      const other = db.createProject({ name: '项目 B' })
      db.setCurrentProject(project.id)
      db.deleteProject(project.id)
      expect(db.listProjects().some((item) => item.id === project.id)).toBe(false)
      expect(db.listProjects().some((item) => item.id === other.id)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('manages skills, workflows, MCP configs, environments and vault entries', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: 'AI 能力测试' })
      const builtinSkills = db.listSkills(project.id).filter((item) => item.id.startsWith('builtin:skill:'))
      const builtinMcp = db.listMcpServers(project.id).filter((item) => item.id.startsWith('builtin:mcp:'))
      expect(builtinSkills).toHaveLength(7)
      expect(builtinSkills.map((item) => item.name)).toEqual(expect.arrayContaining([
        '需求文档与设计（企业版）',
        'BRP 撰写与评审（企业版）',
        'PRD 撰写与评审（企业版）',
        '原型设计与走查（企业版）'
      ]))
      const prdSkill = builtinSkills.find((item) => item.name === 'PRD 撰写与评审（企业版）')
      expect(prdSkill?.instructions).toContain('追溯矩阵')
      expect(prdSkill ? db.listCapabilityVersions(project.id, 'skill', prdSkill.id).some((item) => item.source.includes('正式版')) : false).toBe(true)
      expect(builtinMcp).toHaveLength(5)
      expect(builtinMcp.some((item) => item.name.includes('数据库') && item.args.some((arg) => arg.includes('workbench.db')))).toBe(true)
      const skill = db.createSkill(project.id, { name: '需求助手', description: '辅助整理', instructions: '读取需求点' })
      expect(db.updateSkill(skill.id, { enabled: false }).enabled).toBe(false)
      db.deleteSkill(skill.id)
      expect(db.listSkills(project.id).some((item) => item.id === skill.id)).toBe(false)

      const workflow = db.createWorkflow(project.id, { name: '交付流程', description: '步骤', steps: ['读取需求', '生成 PRD'] })
      expect(db.updateWorkflow(workflow.id, { steps: ['读取需求'] }).steps).toEqual(['读取需求'])
      db.deleteWorkflow(workflow.id)

      const mcp = db.createMcpServer(project.id, { name: 'filesystem', transport: 'stdio', command: 'npx', args: ['-y', 'server'] })
      expect(db.updateMcpServer(mcp.id, { enabled: false }).enabled).toBe(false)
      db.deleteMcpServer(mcp.id)
      expect(db.listMcpServers(project.id).some((item) => item.id === mcp.id)).toBe(false)
      for (let index = 0; index < 15; index++) {
        db.appendMcpAudit(project.id, 'server-test', '测试服务', 'echo', { index }, `result-${index}`)
      }
      const firstAuditPage = db.listMcpAuditPage(project.id, 1, 10)
      expect(firstAuditPage.total).toBe(15)
      expect(firstAuditPage.items).toHaveLength(10)
      expect(firstAuditPage.page).toBe(1)
      const secondAuditPage = db.listMcpAuditPage(project.id, 2, 10)
      expect(secondAuditPage.items).toHaveLength(5)
      expect(secondAuditPage.page).toBe(2)
      expect(db.listMcpAuditPage(project.id, 99, 10).page).toBe(2)

      expect(db.listEnvironments(project.id)).toHaveLength(1)
      const env = db.createEnvironment(project.id, { name: '生产', kind: '生产', baseUrl: 'https://example.com', isCurrent: true })
      expect(db.updateEnvironment(env.id, { kind: '预发' }).kind).toBe('预发')
      for (let index = 0; index < 15; index++) {
        db.recordVaultAudit(project.id, 'entry-test', '测试操作', `记录-${index}`)
      }
      const firstVaultAuditPage = db.listVaultAuditPage(project.id, 1, 10)
      expect(firstVaultAuditPage.total).toBe(15)
      expect(firstVaultAuditPage.items).toHaveLength(10)
      const secondVaultAuditPage = db.listVaultAuditPage(project.id, 2, 10)
      expect(secondVaultAuditPage.items).toHaveLength(5)
      expect(secondVaultAuditPage.page).toBe(2)
      expect(db.listVaultAuditPage(project.id, 99, 10).page).toBe(2)
      const entry = db.createVaultEntry(project.id, {
        environmentId: env.id,
        site: '客户后台',
        url: 'https://example.com',
        username: 'demo@example.com',
        passwordEncrypted: 'encrypted-test-value',
        note: '测试',
        strength: '强'
      })
      expect(db.listVaultEntries(project.id)[0]?.hasPassword).toBe(true)
      expect(db.getVaultEntryEncrypted(entry.id)).toBe('encrypted-test-value')
      expect(db.updateVaultEntry(entry.id, { note: '更新备注' }).note).toBe('更新备注')
      expect(() => db.deleteEnvironment(env.id)).toThrow('该环境下还有密码条目')
      db.deleteVaultEntry(entry.id)
      db.deleteEnvironment(env.id)
    } finally {
      db.close()
    }
  })

  it('creates online and local repositories with business-unit branches and scans code understanding', async () => {
    const { root, db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '代码库解析测试' })
      const unit = db.listBusinessUnits(project.id)[0]
      const remote = db.createCodeRepository(project.id, {
        name: '前端仓库',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/web.git',
        businessUnitId: unit.id,
        branch: 'release/1.0'
      })
      expect(remote.sourceType).toBe('remote')
      expect(remote.remoteUrl).toBe('https://github.com/acme/web.git')
      expect(remote.businessUnitId).toBe(unit.id)
      expect(remote.path).toContain('code-repositories')
      expect(db.updateCodeRepository(remote.id, { branch: 'develop' }).branch).toBe('develop')

      const localPath = path.join(root, 'demo-web')
      fs.mkdirSync(path.join(localPath, 'src'), { recursive: true })
      fs.writeFileSync(path.join(localPath, 'package.json'), JSON.stringify({
        name: 'demo-web',
        dependencies: { react: '^19.0.0' },
        devDependencies: { typescript: '^5.0.0', vite: '^6.0.0', tailwindcss: '^4.0.0' }
      }))
      fs.writeFileSync(path.join(localPath, 'src', 'App.tsx'), "export function App() { return fetch('/api/orders').then(() => null) }\n")
      const local = db.createCodeRepository(project.id, { name: '本地前端', path: localPath, businessUnitId: unit.id })
      expect(local.sourceType).toBe('local')
      const summary = await scanCodeRepository(localPath)
      expect(summary.framework).toBe('React')
      expect(summary.frontendConstraints).toEqual(expect.arrayContaining(['框架：React', '样式体系：Tailwind CSS', '语言：TypeScript，改动需通过类型检查']))
      expect(summary.coreFlows?.length).toBeGreaterThan(0)
      db.saveCodeRepositoryIndex(local.id, summary)
      const memory = db.refreshProjectMemory(project.id)
      expect(memory.find((item) => item.kind === 'project_architecture')?.content).toContain('前端约束')
      expect(memory.find((item) => item.kind === 'project_flows')?.content).toContain('本地前端 代码链路')
    } finally {
      db.close()
    }
  })

  it('supports multiple repositories per business unit and shares one repository across units', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '多代码库项目' })
      const unitA = db.listBusinessUnits(project.id)[0]
      const unitB = db.createBusinessUnit(project.id, { name: '移动端业务', description: 'App 与小程序', owner: '我', status: '进行中' })
      const versionA = db.listVersions(project.id)[0]

      // Backend is created first on purpose: prototype constraints must still prefer
      // the frontend repository when both belong to the same business unit.
      const api = db.createCodeRepository(project.id, {
        name: '订单后端 API',
        module: '后端',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/order-api.git',
        businessUnitIds: [unitA.id, unitB.id],
        branch: 'release/1.0'
      })
      const web = db.createCodeRepository(project.id, {
        name: '订单 Web',
        module: '前端',
        path: path.join(os.tmpdir(), 'order-web'),
        businessUnitIds: [unitA.id],
        branch: 'develop'
      })
      const app = db.createCodeRepository(project.id, {
        name: '订单 App',
        module: 'App 端',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/order-app.git',
        businessUnitId: unitB.id
      })
      const shared = db.createCodeRepository(project.id, {
        name: '公共设计系统',
        module: '公共库',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/design-system.git'
      })

      expect(db.listCodeRepositories(project.id).map((repo) => repo.name)).toEqual(['订单后端 API', '订单 Web', '订单 App', '公共设计系统'])
      expect(api.businessUnitIds).toEqual([unitA.id, unitB.id])
      expect(api.businessUnitId).toBe(unitA.id)
      expect(api.module).toBe('后端')
      expect(web.businessUnitIds).toEqual([unitA.id])
      expect(app.businessUnitIds).toEqual([unitB.id])
      expect(shared.businessUnitIds).toEqual([])
      expect(shared.businessUnitId).toBeNull()
      // unitA owns the web + API repositories; unitB owns the App + the same shared API repository.
      expect(db.listCodeRepositories(project.id).filter((repo) => repo.businessUnitIds.includes(unitA.id))).toHaveLength(2)
      expect(db.listCodeRepositories(project.id).filter((repo) => repo.businessUnitIds.includes(unitB.id))).toHaveLength(2)

      db.saveCodeRepositoryIndex(api.id, fakeIndex('Spring Boot'))
      db.saveCodeRepositoryIndex(web.id, fakeIndex('React', {
        uiLibrary: 'Ant Design',
        frontendConstraints: ['框架：React', 'UI 库：Ant Design'],
        primaryColor: '#123456'
      }))
      db.saveCodeRepositoryIndex(app.id, fakeIndex('React Native', {
        frontendConstraints: ['框架：React Native']
      }))
      db.saveCodeRepositoryIndex(shared.id, fakeIndex('Storybook', {
        frontendConstraints: ['组件库：纯 CSS']
      }))

      const projectMemory = db.refreshProjectMemory(project.id)
      const overview = projectMemory.find((item) => item.kind === 'project_overview')?.content || ''
      expect(overview).toContain('代码库（4 个）')
      expect(overview).toContain('订单后端 API［后端］')
      expect(overview).toContain('公共设计系统［公共库］（全项目）')
      const architecture = projectMemory.find((item) => item.kind === 'project_architecture')?.content || ''
      expect(architecture).toContain('订单后端 API（后端）')
      expect(architecture).toContain('订单 Web（前端）')
      expect(architecture).toContain('公共设计系统（公共库）')
      const coreLinks = projectMemory.find((item) => item.kind === 'project_core_links')?.content || ''
      expect(coreLinks).toContain('订单 Web · 前端')
      expect(coreLinks).toContain('公共设计系统 · 公共库 · 全项目')

      const versionMemory = db.refreshVersionMemory(project.id, versionA.id)
      const versionSummary = versionMemory.find((item) => item.kind === 'version_summary')?.content || ''
      expect(versionSummary).toContain('关联代码库（3 个）')
      expect(versionSummary).toContain('订单后端 API（后端）[release/1.0]')
      expect(versionSummary).toContain('订单 Web（前端）[develop]')
      expect(versionSummary).toContain('公共设计系统（公共库）')
      expect(versionSummary).not.toContain('订单 App')

      const doc = db.refreshCodeUnderstandingDocument(project.id)
      const docRow = db.listDocuments(project.id).find((item) => item.id === doc?.id)
      for (const name of ['订单后端 API', '订单 Web', '订单 App', '公共设计系统']) expect(docRow?.content).toContain(`## ${name}`)
      expect(docRow?.content).toContain('- 模块 / 用途：后端')
      expect(docRow?.content).toContain('- 业务单元：移动端业务')
      expect(docRow?.content).toContain('- 业务单元：全项目')

      const requirement = db.createRequirement(project.id, {
        title: '订单列表', summary: '支持按状态筛选', versionId: versionA.id, businessUnitId: unitA.id, priority: 'P1'
      })
      db.generateRequirementPrototype(requirement.id)
      expect(db.getVersionPrototype(versionA.id)?.html).toContain('name="design-framework" content="React"')

      // Editing only the branch keeps every business-unit binding.
      expect(db.updateCodeRepository(api.id, { branch: 'release/2.0' }).businessUnitIds).toEqual([unitA.id, unitB.id])
      // Explicit binding updates replace the set; the legacy single field mirrors the first binding.
      expect(db.updateCodeRepository(app.id, { businessUnitIds: [unitB.id], module: 'App 端（新版）' }).businessUnitIds).toEqual([unitB.id])
      expect(db.updateCodeRepository(app.id, { businessUnitIds: [unitA.id, unitB.id], branch: 'main' }).businessUnitIds).toEqual([unitA.id, unitB.id])
      expect(() => db.updateCodeRepository(api.id, { businessUnitIds: [unitA.id, 'missing-unit'] })).toThrow('业务单元不存在')
      // Bind the App repository to unitB only so deleting unitB leaves it without any business unit.
      expect(db.updateCodeRepository(app.id, { businessUnitIds: [unitB.id] }).businessUnitIds).toEqual([unitB.id])

      // Deleting a unit removes only its bindings; a repository left without any unit becomes project-wide.
      db.deleteBusinessUnit(unitB.id)
      const afterDelete = db.listCodeRepositories(project.id)
      expect(afterDelete.find((repo) => repo.id === api.id)?.businessUnitIds).toEqual([unitA.id])
      expect(afterDelete.find((repo) => repo.id === app.id)?.businessUnitIds).toEqual([])
      expect(afterDelete.find((repo) => repo.id === app.id)?.businessUnitId).toBeNull()
      expect(afterDelete.find((repo) => repo.id === web.id)?.businessUnitIds).toEqual([unitA.id])
      expect(afterDelete.find((repo) => repo.id === web.id)?.businessUnitId).toBe(unitA.id)

      db.removeCodeRepository(shared.id)
      expect(db.listCodeRepositories(project.id).some((repo) => repo.id === shared.id)).toBe(false)
      expect(db.listCodeRepositories(project.id)).toHaveLength(3)
    } finally {
      db.close()
    }
  })

  it('migrates legacy single business-unit bindings into the repository join table', () => {
    const { root, db } = createTestWorkspace()
    let closed = false
    try {
      const project = db.createProject({ name: '旧代码库迁移' })
      const unit = db.listBusinessUnits(project.id)[0]
      const legacy = db.createCodeRepository(project.id, {
        name: '旧前端', sourceType: 'remote', remoteUrl: 'https://github.com/acme/legacy-web.git', businessUnitId: unit.id
      })
      expect(db.listCodeRepositories(project.id)[0]?.businessUnitIds).toEqual([unit.id])
      db.close()
      closed = true
      // Simulate a database created before the join table existed: only the legacy column remains.
      const raw = new Database(path.join(root, '.workbench', 'workbench.db'))
      raw.prepare('DELETE FROM code_repository_units').run()
      raw.close()
      const reopened = new WorkspaceDatabase(root)
      try {
        const migrated = reopened.listCodeRepositories(project.id).find((repo) => repo.id === legacy.id)
        expect(migrated?.businessUnitIds).toEqual([unit.id])
        expect(migrated?.businessUnitId).toBe(unit.id)
        expect(migrated?.module).toBe('')
      } finally {
        reopened.close()
      }
    } finally {
      if (!closed) db.close()
    }
  })

  it('preserves multiple repositories and business-unit bindings in project export and import', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '多仓库导出' })
      const unitA = db.listBusinessUnits(project.id)[0]
      const unitB = db.createBusinessUnit(project.id, { name: '移动端业务单元', description: '', owner: '我', status: '进行中' })
      db.createCodeRepository(project.id, {
        name: '订单后端 API',
        module: '后端',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/order-api.git',
        branch: 'develop',
        businessUnitIds: [unitA.id, unitB.id]
      })
      db.createCodeRepository(project.id, {
        name: '订单 App',
        module: 'App 端',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/order-app.git',
        businessUnitId: unitB.id
      })
      db.createCodeRepository(project.id, {
        name: '公共设计系统',
        module: '公共库',
        sourceType: 'remote',
        remoteUrl: 'https://github.com/acme/design-system.git'
      })

      const bundle = db.exportProject(project.id)
      const imported = db.importProject(bundle)
      const importedUnits = db.listBusinessUnits(imported.id)
      const importedRepos = db.listCodeRepositories(imported.id)
      expect(importedRepos.map((repo) => repo.name)).toEqual(['订单后端 API', '订单 App', '公共设计系统'])
      const api = importedRepos.find((repo) => repo.name === '订单后端 API')
      expect(api?.module).toBe('后端')
      expect(api?.branch).toBe('develop')
      expect(api?.businessUnitIds.map((unitId) => importedUnits.find((unit) => unit.id === unitId)?.name)).toEqual(['主业务单元', '移动端业务单元'])
      const app = importedRepos.find((repo) => repo.name === '订单 App')
      expect(app?.businessUnitIds.map((unitId) => importedUnits.find((unit) => unit.id === unitId)?.name)).toEqual(['移动端业务单元'])
      const design = importedRepos.find((repo) => repo.name === '公共设计系统')
      expect(design?.businessUnitIds).toEqual([])
      expect(design?.businessUnitId).toBeNull()
    } finally {
      db.close()
    }
  })

  it('learns the frontend design baseline and self-iterates prototype, memory and skill from evidence', async () => {
    const { root, db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '自迭代设计项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const frontendRoot = path.join(root, 'order-web')
      fs.mkdirSync(path.join(frontendRoot, 'src', 'pages'), { recursive: true })
      fs.mkdirSync(path.join(frontendRoot, 'src', 'styles'), { recursive: true })
      fs.writeFileSync(path.join(frontendRoot, 'package.json'), JSON.stringify({
        name: 'order-web',
        dependencies: { react: '^18.3.0', antd: '^5.20.0', 'react-router-dom': '^6.0.0' },
        devDependencies: { typescript: '^5.0.0', vite: '^5.0.0' }
      }))
      fs.writeFileSync(path.join(frontendRoot, 'src', 'styles', 'theme.css'), [
        ':root{',
        '  --brand:#1f6feb;--color-accent:#f59e0b;--bg:#f5f7fa;--surface:#ffffff;',
        '  --text:#1f2937;--text-muted:#64748b;--border:#dbe3ea;--sidebar-bg:#0f172a;',
        '  --radius:12px;--font-sans:"Inter","PingFang SC",sans-serif;',
        '}',
        'body{font-family:"Inter","PingFang SC",sans-serif}',
        '.panel{border-radius:12px}'
      ].join('\n'))
      fs.writeFileSync(path.join(frontendRoot, 'src', 'App.tsx'), [
        "import './styles/theme.css'",
        'export function App(){ return <div className="app-shell"><aside className="sidebar">导航</aside><header className="topbar">顶栏</header><main><OrderListPage /><订单导出 /></main></div> }',
        "const routes=['/orders','/orders/review','/orders/export']",
        "fetch('/api/orders')"
      ].join('\n'))
      fs.writeFileSync(path.join(frontendRoot, 'src', 'pages', 'OrderListPage.tsx'), [
        'export function OrderListPage(){ return <table><caption>订单列表</caption></table> }',
        "const ddl='CREATE TABLE orders (id TEXT PRIMARY KEY, title TEXT)'"
      ].join('\n'))
      fs.writeFileSync(path.join(frontendRoot, 'src', 'pages', '订单导出.tsx'), 'export function OrderExport(){ return null }\nexport const label = "订单导出"\n')
      fs.writeFileSync(path.join(frontendRoot, 'README.md'), '# 订单前端\n订单列表、订单审核与订单导出页面。')
      const repo = db.createCodeRepository(project.id, {
        name: '订单前端', module: '前端', path: frontendRoot, businessUnitIds: [unit.id]
      })
      const summary = await scanCodeRepository(frontendRoot)
      expect(summary.designProfile?.primaryColor).toBe('#1f6feb')
      expect(summary.designProfile?.accentColor).toBe('#f59e0b')
      expect(summary.designProfile?.backgroundColor).toBe('#f5f7fa')
      expect(summary.designProfile?.surfaceColor).toBe('#ffffff')
      expect(summary.designProfile?.textColor).toBe('#1f2937')
      expect(summary.designProfile?.mutedColor).toBe('#64748b')
      expect(summary.designProfile?.borderColor).toBe('#dbe3ea')
      expect(summary.designProfile?.sidebarColor).toBe('#0f172a')
      expect(summary.designProfile?.fontFamily).toContain('Inter')
      expect(summary.designProfile?.borderRadius).toBe('12px')
      expect(summary.designProfile?.layout).toBe('mixed')
      expect(summary.designProfile?.colorTokens).toEqual(expect.arrayContaining(['#1f6feb']))
      db.saveCodeRepositoryIndex(repo.id, summary)

      const snapshot = db.getExistingFunctionalitySnapshot(project.id, {
        text: '在现有订单列表基础上新增订单导出与订单审核', businessUnitId: unit.id, limit: 12
      })
      expect(snapshot.summary).toContain('订单前端')
      expect(snapshot.summary).toContain('设计基线')
      expect(snapshot.summary).toContain('OrderListPage')
      expect(snapshot.matches.map((match) => match.label)).toEqual(expect.arrayContaining(['订单导出']))
      expect(snapshot.matches.length).toBeGreaterThan(0)

      const requirement = db.createRequirement(project.id, {
        title: '订单导出',
        summary: '在现有订单列表基础上增加导出功能，导出当前筛选的订单',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '订单导出', '复用订单列表筛选条件，导出订单为 Excel')
      const generated = db.generateRequirementPrototype(requirement.id)
      expect(generated.prototypeHtml).toContain('id="codebase-design-profile"')
      expect(generated.prototypeHtml).toContain('#1f6feb')
      expect(generated.prototypeHtml).toContain('Inter')
      expect(generated.prototypeHtml).toContain('12px')
      expect(generated.prototypeHtml).toContain('id="codebase-design-a11y"')
      expect(generated.prototypeHtml).toContain('data-design-references="true"')
      expect(generated.prototypeHtml).toContain('已有功能对照')
      expect(generated.prototypeHtml).toContain('订单导出')
      expect(generated.prototypeHtml).toContain('design-reference')
      expect(generated.prototypeDesign?.sourceRepositories[0]?.name).toBe('订单前端')
      expect(generated.prototypeDesign?.appliedProfile.primaryColor).toBe('#1f6feb')
      expect(generated.prototypeDesign?.references.length).toBeGreaterThan(0)
      expect(generated.prototypeDesign?.references[0]?.labels).toEqual(expect.arrayContaining(['订单导出']))
      expect(generated.prototypeDesign?.iterations.length).toBeGreaterThanOrEqual(2)
      const scores = generated.prototypeDesign?.iterations.map((iteration) => iteration.score) || []
      expect(scores[0]).toBeLessThan(scores[scores.length - 1] ?? 0)
      expect(generated.prototypeDesign?.finalScore).toBe(100)
      expect(generated.prototypeDesign?.iterations.some((iteration) => iteration.optimizations.some((item) => item.includes('设计令牌')))).toBe(true)
      expect(generated.prototypeDesign?.iterations.some((iteration) => iteration.optimizations.some((item) => item.includes('键盘焦点')))).toBe(true)
      const versionMeta = db.getVersionPrototype(version.id)
      expect(versionMeta?.screenModels.length).toBeGreaterThan(0)
      expect(db.getRequirementDetail(requirement.id).prototypeDesign?.finalScore).toBe(100)

      const customSkill = db.createSkill(project.id, {
        name: '我的自定义技能',
        description: '手工上传的评审规则',
        instructions: '这是自定义技能的原始指令，只能由人工修改，自我迭代不得触碰。',
        enabled: true
      })
      const memory = db.refreshProjectMemory(project.id)
      expect(memory.some((item) => item.kind === 'project_existing_logic' && item.content.includes('订单前端'))).toBe(true)
      const learnings = memory.find((item) => item.kind === 'project_learnings')
      expect(learnings?.content).toContain('前端设计基线')
      expect(learnings?.content).toContain('#1f6feb')
      expect(learnings?.content).toContain('待确认设计的需求 1 条')
      expect(learnings?.content).toContain('订单导出')
      const skillsAfterFirst = db.listSkills(project.id)
      expect(skillsAfterFirst.some((skill) => skill.id.startsWith('auto-skill:'))).toBe(false)
      const builtinsAfterFirst = skillsAfterFirst.filter((skill) => skill.id.startsWith('builtin:skill:'))
      expect(builtinsAfterFirst).toHaveLength(7)
      const requirementSkillId = builtinsAfterFirst.find((skill) => skill.name.startsWith('需求文档与设计'))!.id
      const prototypeSkillId = builtinsAfterFirst.find((skill) => skill.name.startsWith('原型设计与走查'))!.id
      const requirementSkill = skillsAfterFirst.find((skill) => skill.id === requirementSkillId)!
      expect(requirementSkill.instructions).toContain('<!-- SELF_EVOLUTION_ADDENDUM_START -->')
      expect(requirementSkill.instructions).toContain('自动迭代第 1 版')
      expect(requirementSkill.instructions).toContain('现有功能与原逻辑')
      expect(requirementSkill.instructions).toContain('#1f6feb')
      expect(requirementSkill.instructions).toContain('待确认设计的需求')
      expect(requirementSkill.instructions).toContain('你是企业级产品需求负责人') // base instruction remains
      const prototypeSkill = skillsAfterFirst.find((skill) => skill.id === prototypeSkillId)!
      expect(prototypeSkill.instructions).toContain('自迭代要求')
      expect(prototypeSkill.instructions).toContain('设计令牌')
      expect(prototypeSkill.instructions).toContain('相似已有功能参考')
      expect(builtinsAfterFirst.every((skill) => skill.instructions.includes('自动迭代第 1 版'))).toBe(true)
      // Custom skills are never auto-modified.
      const customAfterFirst = skillsAfterFirst.find((skill) => skill.id === customSkill.id)!
      expect(customAfterFirst.instructions).toBe(customSkill.instructions)
      expect(customAfterFirst.description).toBe(customSkill.description)
      expect(db.listCapabilityVersions(project.id, 'skill', customSkill.id)).toHaveLength(1)
      // Built-in skills reject manual content edits, deletion and rollback.
      expect(() => db.updateSkill(requirementSkillId, { instructions: '手动篡改内置技能' })).toThrow('内置技能不可手动编辑')
      expect(() => db.deleteSkill(requirementSkillId)).toThrow('内置技能不可删除')
      const builtinHistory = db.listCapabilityVersions(project.id, 'skill', requirementSkillId)
      expect(builtinHistory.length).toBeGreaterThanOrEqual(2)
      expect(() => db.restoreCapabilityVersion(builtinHistory[0].id)).toThrow('内置技能不可手动回滚')
      expect(db.updateSkill(requirementSkillId, { enabled: false }).enabled).toBe(false)
      expect(db.updateSkill(requirementSkillId, { enabled: true }).enabled).toBe(true)
      const firstRuns = db.listMemoryEvolutionRuns(project.id)
      expect(firstRuns).toHaveLength(1)
      expect(firstRuns[0]?.iteration).toBe(1)
      expect(firstRuns[0]?.skillUpdates).toHaveLength(7)
      expect(firstRuns[0]?.skillUpdates.every((update) => update.skillId.startsWith('builtin:skill:'))).toBe(true)
      expect(firstRuns[0]?.skillUpdates.find((update) => update.skillId === requirementSkillId)?.versionNo).toBeGreaterThanOrEqual(2)
      expect(firstRuns[0]?.stats.frontendRepositories).toBe(1)
      expect(firstRuns[0]?.stats.indexedRepositories).toBe(1)

      const builtinVersionCountBeforeNoop = db.listCapabilityVersions(project.id, 'skill', requirementSkillId).length
      const customVersionCountBeforeNoop = db.listCapabilityVersions(project.id, 'skill', customSkill.id).length
      // Same evidence: automatic refresh is a no-op and creates no noisy versions.
      db.refreshProjectMemory(project.id)
      expect(db.listMemoryEvolutionRuns(project.id)).toHaveLength(1)
      expect(db.listCapabilityVersions(project.id, 'skill', requirementSkillId)).toHaveLength(builtinVersionCountBeforeNoop)
      expect(db.listCapabilityVersions(project.id, 'skill', customSkill.id)).toHaveLength(customVersionCountBeforeNoop)

      // A confirmed design becomes trusted evidence and produces iteration 2.
      db.confirmRequirementDesign(requirement.id)
      const memoryAfterConfirm = db.refreshProjectMemory(project.id)
      const secondRuns = db.listMemoryEvolutionRuns(project.id)
      expect(secondRuns).toHaveLength(2)
      expect(secondRuns[0]?.iteration).toBe(2)
      expect(secondRuns[0]?.stats.confirmedRequirements).toBe(1)
      expect(secondRuns[0]?.changes.join(' ')).toContain('订单导出')
      expect(memoryAfterConfirm.find((item) => item.kind === 'project_learnings')?.content).toMatch(/二、已确认业务规则[\s\S]*订单导出/)
      const skillsAfterConfirm = db.listSkills(project.id)
      const requirementSkillAfterConfirm = skillsAfterConfirm.find((skill) => skill.id === requirementSkillId)!
      expect(requirementSkillAfterConfirm.instructions).toContain('自动迭代第 2 版')
      expect(requirementSkillAfterConfirm.instructions).toContain('已确认业务规则')
      expect(requirementSkillAfterConfirm.instructions).toContain('订单导出')
      expect(skillsAfterConfirm.find((skill) => skill.id === customSkill.id)?.instructions).toBe(customSkill.instructions)
      expect(db.listCapabilityVersions(project.id, 'skill', requirementSkillId)).toHaveLength(builtinVersionCountBeforeNoop + 1)

      const forced = db.evolveProjectKnowledge(project.id, { trigger: 'manual', force: true })
      expect(forced.status).toBe('applied')
      expect(forced.iteration).toBe(3)
      expect(forced.skillUpdates).toHaveLength(7)
      const skillsAfterForce = db.listSkills(project.id)
      expect(skillsAfterForce.find((skill) => skill.id === requirementSkillId)?.instructions).toContain('自动迭代第 3 版')
      expect(skillsAfterForce.find((skill) => skill.id === customSkill.id)?.instructions).toBe(customSkill.instructions)
      const builtinVersionCountAfterForce = db.listCapabilityVersions(project.id, 'skill', requirementSkillId).length
      expect(builtinVersionCountAfterForce).toBe(builtinVersionCountBeforeNoop + 2)
      const unchanged = db.evolveProjectKnowledge(project.id, { trigger: 'auto' })
      expect(unchanged.status).toBe('unchanged')
      expect(db.listMemoryEvolutionRuns(project.id)).toHaveLength(3)
      expect(db.listMemoryEvolutionRuns(project.id)[0]?.skillInstructions).toContain('现有功能与原逻辑')
      expect(db.listCapabilityVersions(project.id, 'skill', requirementSkillId)).toHaveLength(builtinVersionCountAfterForce)

      const context = db.buildMemoryLayers(project.id, '', version.id)
      expect(context.project).toContain('已有功能与原逻辑')
      expect(context.project).toContain('项目学习记忆')
      // Automatic refresh through buildMemoryLayers did not add another run.
      expect(db.listMemoryEvolutionRuns(project.id)).toHaveLength(3)
    } finally {
      db.close()
    }
  })

  it('parses uploaded custom skills from JSON and Markdown and keeps them editable and enableable', () => {
    const json = parseSkillUpload('review-helper.json', JSON.stringify({
      schemaVersion: 1,
      entityType: 'skill',
      name: '评审助手',
      description: '自定义评审规则',
      instructions: '逐条对照验收标准并输出问题清单。',
      enabled: false
    }))
    expect(json).toEqual({ name: '评审助手', description: '自定义评审规则', instructions: '逐条对照验收标准并输出问题清单。', enabled: false })
    const markdown = parseSkillUpload('接口走查.md', [
      '---',
      'name: 接口走查',
      'description: 上传的 Markdown 技能',
      'enabled: true',
      '---',
      '# 接口走查',
      '',
      '检查接口的幂等、错误码与权限边界。'
    ].join('\n'))
    expect(markdown.name).toBe('接口走查')
    expect(markdown.description).toBe('上传的 Markdown 技能')
    expect(markdown.instructions).toContain('检查接口的幂等')
    expect(markdown.enabled).toBe(true)
    const plain = parseSkillUpload('plain-skill.txt', '每次发布前检查回滚脚本。')
    expect(plain.name).toBe('plain-skill')
    expect(plain.enabled).toBe(true)
    expect(() => parseSkillUpload('bad.json', '{bad')).toThrow('不是有效的 JSON')
    expect(() => parseSkillUpload('workflow.json', JSON.stringify({ schemaVersion: 1, entityType: 'workflow', name: 'x', steps: [] }))).toThrow('不是技能文件')
    expect(() => parseSkillUpload('empty.md', '---\nname: 空技能\n---\n')).toThrow('缺少指令内容')

    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '自定义 Skill 上传项目' })
      const uploaded = db.createSkill(project.id, { ...markdown, enabled: true })
      expect(uploaded.id.startsWith('skill-')).toBe(true)
      expect(uploaded.enabled).toBe(true)
      const edited = db.updateSkill(uploaded.id, { name: '接口走查（已编辑）', instructions: '自定义指令已更新' })
      expect(edited.name).toBe('接口走查（已编辑）')
      expect(edited.instructions).toBe('自定义指令已更新')
      expect(db.updateSkill(uploaded.id, { enabled: false }).enabled).toBe(false)
      expect(db.updateSkill(uploaded.id, { enabled: true }).enabled).toBe(true)
      expect(db.listSkills(project.id).some((skill) => skill.id === uploaded.id && skill.enabled)).toBe(true)
      db.deleteSkill(uploaded.id)
      expect(db.listSkills(project.id).some((skill) => skill.id === uploaded.id)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('clones an online repository into the workspace cache at the selected branch', async () => {
    const { root, db } = createTestWorkspace()
    try {
      const source = path.join(root, 'remote-source')
      fs.mkdirSync(source, { recursive: true })
      fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({
        name: 'remote-demo',
        dependencies: { react: '^19.0.0' },
        devDependencies: { typescript: '^5.0.0', vite: '^6.0.0' }
      }))
      const git = (args: string[]): string => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git(['init'])
      git(['config', 'user.email', 'test@example.com'])
      git(['config', 'user.name', 'Workbench Test'])
      git(['checkout', '-b', 'release/1.0'])
      git(['add', '.'])
      git(['commit', '-m', 'init'])
      const project = db.createProject({ name: '在线代码库测试' })
      const unit = db.listBusinessUnits(project.id)[0]
      const remote = db.createCodeRepository(project.id, {
        name: 'remote-demo',
        sourceType: 'remote',
        remoteUrl: `file:///${source.replace(/\\/g, '/')}`,
        businessUnitId: unit.id,
        branch: 'release/1.0'
      })
      const synced = await syncCodeRepository(remote)
      expect(synced.branch).toBe('release/1.0')
      expect(fs.existsSync(path.join(synced.path, 'package.json'))).toBe(true)
      const summary = await scanCodeRepository(synced.path)
      expect(summary.framework).toBe('React')
      git(['branch', 'master'])
      const head = git(['rev-parse', 'HEAD']).trim()
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: source,
        encoding: 'utf8',
        input: [
          `create refs/remotes/origin/remote-only ${head}`,
          `create refs/remotes/origin/HEAD ${head}`,
          ...Array.from({ length: 105 }, (_, index) => `create refs/heads/bulk-${String(index).padStart(3, '0')} ${head}`)
        ].join('\n') + '\n',
        stdio: ['pipe', 'pipe', 'pipe']
      })
      const branches = await listRepositoryBranches('local', source)
      expect(branches).toEqual(expect.arrayContaining(['master', 'release/1.0']))
      expect(branches).toEqual(expect.arrayContaining(['remote-only']))
      expect(branches).not.toContain('HEAD')
      expect(branches).not.toContain('origin')
      expect(branches.length).toBeGreaterThanOrEqual(108)
      const localBranchRepo = db.createCodeRepository(project.id, {
        name: 'local-branch',
        sourceType: 'local',
        path: source,
        branch: 'master',
        businessUnitId: unit.id
      })
      const localSynced = await syncCodeRepository(localBranchRepo, path.join(root, 'local-branch-cache'))
      expect(localSynced.branch).toBe('master')
      expect(path.resolve(localSynced.path)).not.toBe(path.resolve(source))
      for (const repository of db.listCodeRepositories(project.id)) {
        const saved = await scanCodeRepository(repository.id === localBranchRepo.id ? localSynced.path : synced.path)
        db.saveCodeRepositoryIndex(repository.id, saved)
      }
      db.refreshProjectMemory(project.id)
      const doc = db.refreshCodeUnderstandingDocument(project.id)
      expect(doc?.title).toContain('代码库理解')
      expect(db.listDocuments(project.id).some((item) => item.title === doc?.title && item.type === '代码')).toBe(true)
    } finally {
      db.close()
    }
  }, 30000)

  it('regenerates PRD sections while preserving screenshots and recording history', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: 'PRD 更新测试' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '登录改造',
        summary: '支持短信验证码登录',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '手机号校验', '输入合法手机号并获取验证码')
      db.generatePrd(project.id, version.id, 'lite')
      db.savePrdScreenshots(project.id, version.id, [{
        id: 'shot-test',
        requirementId: requirement.id,
        requirementTitle: requirement.title,
        screenTitle: '登录页',
        filePath: 'login.png',
        capturedAt: new Date().toISOString()
      }])
      const updated = db.generatePrd(project.id, version.id, 'ralph')
      expect(updated.screenshots).toHaveLength(1)
      expect(updated.sections.some((section) => section.title.includes('User Stories'))).toBe(true)
      expect(updated.sections.some((section) => /US-001/.test(section.body))).toBe(true)
      expect(db.listPrdRevisions(project.id, version.id).length).toBeGreaterThanOrEqual(2)
      const prdDoc = db.listDocuments(project.id).find((doc) => doc.type === 'PRD')
      expect(prdDoc?.content).toContain('![登录页](login.png)')
      expect(prdDoc?.content.indexOf('## 6. Design & Technical Considerations')).toBeLessThan(prdDoc?.content.indexOf('![登录页](login.png)') ?? 0)
      expect(prdDoc?.content.indexOf('![登录页](login.png)')).toBeLessThan(prdDoc?.content.indexOf('## 7. Success Metrics') ?? 0)
    } finally {
      db.close()
    }
  })

  it('generates and saves a version operation manual', () => {
    const { db } = createTestWorkspace()
    try {
      const project = db.createProject({ name: '操作手册测试' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '登录改造',
        summary: '支持短信验证码登录',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '手机号校验', '输入合法手机号并获取验证码')
      const generated = db.generateOperationManual(project.id, version.id)
      expect(generated.type).toBe('操作手册')
      expect(generated.content).toContain('版本 v0.1 操作手册')
      expect(generated.content).toContain('登录改造')
      expect(generated.content).toContain('适用对象：当前项目的业务用户（最终使用者）')
      expect(generated.content).toContain('使用建议与常见问题')
      expect(generated.content).not.toContain('发布、验收与回滚')
      const saved = db.saveOperationManual(project.id, version.id, { title: '版本 v0.1 操作手册（人工）', content: '# 人工维护的操作手册' })
      expect(saved.title).toBe('版本 v0.1 操作手册（人工）')
      expect(db.getOperationManual(project.id, version.id)?.content).toContain('人工维护的操作手册')
      expect(db.listDocumentVersions(generated.id).length).toBeGreaterThanOrEqual(1)
    } finally {
      db.close()
    }
  })
})
