import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DeliveryGenerationResult } from '../../shared/types'
import { WorkspaceDatabase } from '../db'
import { buildProjectLearningEvolution } from '../projectIntelligence'
import { pythonRequest, stopPythonSidecar } from '../pythonSidecar'

const tempDirs: string[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-domain-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

async function tool<T>(db: WorkspaceDatabase, name: string, args: Record<string, unknown> = {}, context?: Record<string, unknown>): Promise<T> {
  const response = await pythonRequest<{ result: T }>(
    path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'agent_tool_execute',
    { name, args, ...(context ? { context } : {}) }, 30000
  )
  expect(response, `python ${name} should return a result`).not.toBeNull()
  return response!.result
}

afterEach(async () => {
  stopPythonSidecar()
  await new Promise((resolve) => setTimeout(resolve, 150))
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* Windows sqlite handle */ }
  }
})

describe('Python-owned remaining workbench domain tools', () => {
  it('persists vault entries, normalizes permissions/domains, and exports/imports encrypted bundles through Python', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'Python 密码箱项目' })
      const env = db.listEnvironments(project.id)[0]
      const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
      const created = await pythonRequest<{ entry?: ReturnType<WorkspaceDatabase['createVaultEntry']> }>(dbFile, 'vault_create_entry', {
        projectId: project.id, input: {
          environmentId: env.id, site: ' 业务后台 ', url: ' https://admin.example.com ', username: ' alice ',
          passwordEncrypted: 'ENCRYPTED-OPAQUE-1', note: ' 备注 ', strength: '强', allowReveal: true, allowCopy: true,
          allowAutoFill: true, allowedDomains: ['https://Admin.Example.com/login', 'admin.example.com', 'https://admin.example.com/', 'other.example.com']
        }
      })
      expect(created?.entry).toMatchObject({
        site: '业务后台', url: 'https://admin.example.com', username: 'alice', note: '备注', strength: '强',
        hasPassword: true, allowReveal: true, allowCopy: true, allowAutoFill: true,
        allowedDomains: ['admin.example.com', 'other.example.com']
      })
      const updated = await pythonRequest<{ entry?: ReturnType<WorkspaceDatabase['updateVaultEntry']> }>(dbFile, 'vault_update_entry', {
        entryId: created!.entry!.id, input: { site: '业务后台二', note: '更新备注', allowReveal: false, passwordEncrypted: 'ENCRYPTED-OPAQUE-2', allowedDomains: ['new.example.com'] }
      })
      expect(updated?.entry).toMatchObject({ site: '业务后台二', note: '更新备注', allowReveal: false, allowCopy: true, allowedDomains: ['new.example.com'] })
      expect(db.listVaultEntries(project.id)[0]).toMatchObject({ site: '业务后台二', allowReveal: false })
      const encrypted = await pythonRequest<{ encrypted?: string }>(dbFile, 'vault_get_encrypted', { entryId: created!.entry!.id })
      expect(encrypted?.encrypted).toBe('ENCRYPTED-OPAQUE-2')
      const candidates = await pythonRequest<{ credentials?: Array<{ id: string; site: string; passwordEncrypted: string; environment: string }> }>(dbFile, 'vault_fill_candidates', {
        projectId: project.id, targetUrl: 'https://login.new.example.com/sign-in'
      })
      expect(candidates?.credentials).toHaveLength(1)
      expect(candidates?.credentials?.[0]).toMatchObject({ id: created?.entry?.id, site: '业务后台二', passwordEncrypted: 'ENCRYPTED-OPAQUE-2', environment: '默认环境' })
      const noCandidates = await pythonRequest<{ credentials?: unknown[] }>(dbFile, 'vault_fill_candidates', { projectId: project.id, targetUrl: 'https://old.example.com/' })
      expect(noCandidates?.credentials).toEqual([])
      await pythonRequest(dbFile, 'vault_record_audit', { projectId: project.id, entryId: created!.entry!.id, action: '查看密码', detail: '业务后台二' })
      const audit = db.listVaultAudit(project.id)
      expect(audit.some((item) => item.action === '查看密码')).toBe(true)
      const exported = await pythonRequest<{ json?: string }>(dbFile, 'vault_export', { projectId: project.id })
      const pyBundle = JSON.parse(exported!.json!)
      const tsBundle = JSON.parse(db.exportVault(project.id))
      expect(pyBundle.entries).toEqual(tsBundle.entries)
      expect(pyBundle.environments).toEqual(tsBundle.environments)
      expect(pyBundle.note).toBe(tsBundle.note)
      const second = db.createProject({ name: 'Python 密码箱导入项目' })
      const imported = await pythonRequest<{ result?: { environments: number; entries: number } }>(dbFile, 'vault_import', { serialized: exported!.json! })
      expect(imported?.result).toEqual({ environments: 0, entries: 1 })
      expect(db.listVaultEntries(second.id)).toHaveLength(1)
      expect(db.listVaultEntries(second.id)[0]).toMatchObject({ site: '业务后台二', allowedDomains: ['new.example.com'], allowReveal: false, hasPassword: true })
      expect(db.getVaultEntryEncrypted(db.listVaultEntries(second.id)[0].id)).toBe('ENCRYPTED-OPAQUE-2')
      const fillStarted = await pythonRequest<{ status?: { running: boolean; port: number; token: string; url: string; extensionPath: string } }>(dbFile, 'vault_fill_start', { dbPath: dbFile, extensionPath: 'ext-path' }, 30000)
      expect(fillStarted?.status).toMatchObject({ running: true, extensionPath: 'ext-path' })
      expect(fillStarted?.status?.port).toBeGreaterThan(0)
      expect(fillStarted?.status?.token.length).toBe(64)
      expect(fillStarted?.status?.url).toBe(`http://127.0.0.1:${fillStarted?.status?.port}`)
      const fillStatus = await pythonRequest<{ status?: { running: boolean; port: number } }>(dbFile, 'vault_fill_status', { extensionPath: 'ext-path' })
      expect(fillStatus?.status).toMatchObject({ running: true, port: fillStarted?.status?.port })
      const fillStopped = await pythonRequest<{ status?: { running: boolean; url: string; token: string } }>(dbFile, 'vault_fill_stop', {})
      expect(fillStopped?.status).toMatchObject({ running: false, url: '', token: '' })
    } finally {
      db.close()
    }
  }, 60000)

  it('serves PRD, BRP, manual, revisions, risks, prototypes, search and project deletion through Python RPC', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'Python 文档中心项目', summary: '文档中心验证', stage: '开发中' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '文档中心需求', summary: '生成文档', versionId: version.id, businessUnitId: unit.id, priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '主流程', '可操作')
      const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
      const pid = project.id
      const detail = await pythonRequest<{ detail?: ReturnType<WorkspaceDatabase['getRequirementDetail']> }>(dbFile, 'requirement_detail', { requirementId: requirement.id })
      expect(detail?.detail).toEqual(db.getRequirementDetail(requirement.id))

      const brp = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['generateBrp']> }>(dbFile, 'brp_generate', { projectId: pid, versionId: version.id })
      expect(brp?.document?.content).toContain('版本 v0.1 BRP')
      expect(db.getBrp(pid, version.id)?.id).toBe(brp?.document?.id)
      const savedBrp = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['saveBrp']> }>(dbFile, 'brp_save', { projectId: pid, versionId: version.id, input: { title: '业务需求说明', content: '# 业务\nPython 正文' } })
      expect(savedBrp?.document).toMatchObject({ title: '业务需求说明', content: '# 业务\nPython 正文' })
      const gotBrp = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['getBrp']> }>(dbFile, 'brp_get', { projectId: pid, versionId: version.id })
      expect(gotBrp?.document?.id).toBe(savedBrp?.document?.id)

      const prd = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['generatePrd']> }>(dbFile, 'prd_generate', { projectId: pid, versionId: version.id, template: 'lite' })
      expect(prd?.prd?.sections.map((section) => section.title)).toEqual(['1. 版本目标', '2. 业务需求（BRP）', '3. 页面与交互（原型）', '4. 验收标准'])
      expect(db.getPrd(pid, version.id)?.sections).toEqual(prd?.prd?.sections)
      const revs1 = await pythonRequest<{ revisions?: ReturnType<WorkspaceDatabase['listPrdRevisions']> }>(dbFile, 'prd_revisions', { projectId: pid, versionId: version.id })
      expect(revs1?.revisions?.[0].source).toBe('template:lite')
      const savedPrd = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['savePrd']> }>(dbFile, 'prd_save', { projectId: pid, versionId: version.id, input: { title: 'Python PRD', version: 'v1.0', sections: [{ title: '目标', body: '完成迁移' }, { title: '页面', body: 'PRD 页面' }] } })
      expect(savedPrd?.prd).toMatchObject({ title: 'Python PRD', version: 'v1.0' })
      expect(savedPrd?.prd?.sections).toHaveLength(2)
      const revs2 = await pythonRequest<{ revisions?: ReturnType<WorkspaceDatabase['listPrdRevisions']> }>(dbFile, 'prd_revisions', { projectId: pid, versionId: version.id })
      expect(revs2?.revisions?.map((rev) => rev.source).slice(0, 2)).toEqual(['manual', 'template:lite'])
      const restored = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['restorePrdRevision']> }>(dbFile, 'prd_restore_revision', { revisionId: revs2!.revisions![1].id })
      expect(restored?.prd?.sections).toHaveLength(4)
      const shots = [{ requirementId: requirement.id, requirementTitle: '文档中心需求', screenTitle: '主页面', filePath: 'shots/main.jpg' }]
      const withShots = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['getPrd']> }>(dbFile, 'prd_save_screenshots', { projectId: pid, versionId: version.id, screenshots: shots })
      expect(withShots?.prd?.screenshots).toEqual(shots)

      const manual = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['generateOperationManual']> }>(dbFile, 'manual_generate', { projectId: pid, versionId: version.id })
      expect(manual?.document?.content).toContain('# 版本 v0.1 操作手册')
      expect(manual?.document?.content).toContain('文档中心需求')
      expect(manual?.document?.content).toContain('适用对象：当前项目的业务用户（最终使用者）')
      expect(manual?.document?.content).toContain('使用建议与常见问题')
      expect(manual?.document?.content).not.toContain('发布、验收与回滚')
      expect(db.getOperationManual(pid, version.id)?.id).toBe(manual?.document?.id)
      const savedManual = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['saveOperationManual']> }>(dbFile, 'manual_save', { projectId: pid, versionId: version.id, input: { title: '上线操作手册', content: '人工维护正文' } })
      expect(savedManual?.document).toMatchObject({ title: '上线操作手册', content: '人工维护正文' })
      const gotManual = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['getOperationManual']> }>(dbFile, 'manual_get', { projectId: pid, versionId: version.id })
      expect(gotManual?.document?.id).toBe(savedManual?.document?.id)

      const prototype = await pythonRequest<{ detail?: ReturnType<WorkspaceDatabase['generateRequirementPrototype']> }>(dbFile, 'requirement_generate_prototype', { requirementId: requirement.id }, 120000)
      expect(prototype?.detail?.prototypeHtml).toContain('interactive-prototype-v2')
      const screenshotPlan = await pythonRequest<{ plan?: { prototypeHtml: string; screenModels: Array<{ title: string }>; outputSubdir: string } }>(dbFile, 'prd_screenshot_plan', { projectId: pid, versionId: version.id }, 120000)
      expect(screenshotPlan?.plan?.prototypeHtml).toContain('interactive-prototype-v2')
      expect(screenshotPlan?.plan?.prototypeHtml).not.toContain('prototype-annotation-runtime')
      expect(screenshotPlan?.plan?.outputSubdir).toBe(`files/prd-screenshots/${version.id}`)
      const screenTitle = screenshotPlan?.plan?.screenModels[0]?.title || '主页面'
      const finalizedShots = await pythonRequest<{ screenshots?: Array<{ id: string; requirementId: string; requirementTitle: string; screenTitle: string; filePath: string; capturedAt: string }> }>(dbFile, 'prd_screenshot_finalize', {
        projectId: pid, versionId: version.id, workspacePath: db.getWorkspacePath(),
        captured: [{ screenTitle, fileName: 'screen-01.jpg', capturedAt: '2026-12-26T15:00:00.000Z' }]
      }, 60000)
      expect(finalizedShots?.screenshots).toHaveLength(1)
      expect(finalizedShots?.screenshots?.[0]).toMatchObject({
        id: `${version.id}-screen-01.jpg`, requirementTitle: '文档中心需求', screenTitle,
        filePath: `files/prd-screenshots/${version.id}/${version.id}-screen-01.jpg`, capturedAt: '2026-12-26T15:00:00.000Z'
      })
      expect(db.getPrd(pid, version.id)?.screenshots).toEqual(finalizedShots?.screenshots)
      const summaries = await pythonRequest<{ summaries?: ReturnType<WorkspaceDatabase['listPrototypeSummaries']> }>(dbFile, 'prototype_summaries_list', { projectId: pid, versionLabel: null })
      expect(summaries?.summaries).toEqual(db.listPrototypeSummaries(pid))
      const batch = await pythonRequest<{ result?: { created: ReturnType<WorkspaceDatabase['getRequirementDetail']>[] } }>(dbFile, 'requirements_ai_batch', {
        projectId: pid, config: { provider: 'demo' }, input: { text: '批量需求甲|批量说明甲\n批量需求乙|批量说明乙', versionId: version.id, priority: 'P2' }
      })
      expect(batch?.result?.created.map((item) => item.title)).toEqual(['批量需求甲', '批量需求乙'])
      expect(batch?.result?.created.every((item) => item.versionId === version.id && item.priority === 'P2')).toBe(true)
      const analyzed = await pythonRequest<{ result?: ReturnType<WorkspaceDatabase['getRequirementDetail']> }>(dbFile, 'requirements_analyze_design', {
        requirementId: requirement.id, config: { provider: 'demo' }
      })
      expect(analyzed?.result?.designLogic).toContain('文档中心需求')
      expect(analyzed?.result?.designImpacts.length).toBeGreaterThanOrEqual(5)
      expect(analyzed?.result?.designFlows.length).toBeGreaterThan(0)
      const deliveryConfig = { provider: 'demo', model: 'demo' }
      const deliveryParams = { projectId: pid, versionId: version.id, config: deliveryConfig, configured: true }
      const overviewBefore = await pythonRequest<{ overview?: { versionId?: string; artifacts: Array<{ kind: string; exists: boolean }> } }>(dbFile, 'delivery_overview', deliveryParams)
      expect(overviewBefore?.overview?.artifacts.map((item) => item.kind)).toEqual(expect.arrayContaining(['brp', 'prototype', 'prd']))
      const deliveryBrp = await pythonRequest<{ result?: DeliveryGenerationResult; handled?: boolean; error?: string }>(dbFile, 'delivery_generate', { ...deliveryParams, kind: 'brp', apiKey: undefined }, 120000)
      expect(deliveryBrp?.error).toBeUndefined()
      expect(deliveryBrp?.result).toMatchObject({ kind: 'brp', mode: 'local', title: '版本 v0.1 BRP' })
      expect(db.getBrp(pid, version.id)?.content).toContain('版本 v0.1 BRP')
      const deliveryPrd = await pythonRequest<{ result?: DeliveryGenerationResult; handled?: boolean; error?: string }>(dbFile, 'delivery_generate', { ...deliveryParams, kind: 'prd', apiKey: undefined }, 120000)
      expect(deliveryPrd?.error).toBeUndefined()
      expect(deliveryPrd?.result).toMatchObject({ kind: 'prd', mode: 'local' })
      expect(db.getPrd(pid, version.id)?.sections.length).toBeGreaterThan(0)
      const overviewAfter = await pythonRequest<{ overview?: { artifacts: Array<{ kind: string; exists: boolean; confirmed?: boolean; confirmedAt?: string; issues?: Array<{ id: string; severity: string }> }> } }>(dbFile, 'delivery_overview', deliveryParams)
      expect(overviewAfter?.overview?.artifacts.find((item) => item.kind === 'brp')?.exists).toBe(true)
      expect(overviewAfter?.overview?.artifacts.find((item) => item.kind === 'prd')?.exists).toBe(true)
      const acceptedWarningIds = (overviewAfter?.overview?.artifacts.find((item) => item.kind === 'brp')?.issues || [])
        .filter((item) => item.severity === 'warn').map((item) => item.id)
      expect(acceptedWarningIds.length).toBeGreaterThan(0)
      const confirmed = await pythonRequest<{ overview?: { artifacts: Array<{ kind: string; confirmed?: boolean }> } }>(dbFile, 'delivery_confirm', { ...deliveryParams, kind: 'brp', acceptedWarningIds })
      expect(confirmed?.overview?.artifacts.find((item) => item.kind === 'brp')?.confirmed).toBe(true)
      const exportPrepared = await pythonRequest<{ document?: { kind: string; title: string; projectName: string; markdown: string; status: string; screenshots: Array<{ title: string; kind: string; data: string }> } }>(dbFile, 'delivery_export_prepare', {
        projectId: pid, versionId: version.id, kind: 'brp', statusOverride: '已确认基线', workspacePath: db.getWorkspacePath()
      }, 60000)
      expect(exportPrepared?.document).toMatchObject({ kind: 'brp', title: '版本 v0.1 BRP', projectName: 'Python 文档中心项目', status: '已确认基线' })
      expect(exportPrepared?.document?.markdown).toContain('# 版本 v0.1 BRP')
      expect(exportPrepared?.document?.markdown).toContain('确认记录')
      const prdPrepared = await pythonRequest<{ document?: { kind: string; title: string; markdown: string; screenshotsMarkdown: string } }>(dbFile, 'delivery_export_prepare', {
        projectId: pid, versionId: version.id, kind: 'prd', statusOverride: '草稿', workspacePath: db.getWorkspacePath()
      }, 60000)
      expect(prdPrepared?.document?.kind).toBe('prd')
      expect(prdPrepared?.document?.markdown.length).toBeGreaterThan(200)
      const exportDoc = db.listDocuments(pid)[0]
      expect(exportDoc).toBeTruthy()
      const markdown = await pythonRequest<{ markdown?: string }>(dbFile, 'document_export_markdown', { projectId: pid, documentId: exportDoc.id })
      expect(markdown?.markdown).toContain(`# ${exportDoc.title}`)
      expect(markdown?.markdown).toContain(exportDoc.updatedAt)
      const exportAll = await pythonRequest<{ result?: { content: string; count: number } }>(dbFile, 'documents_export_all_markdown', { projectId: pid })
      expect(exportAll?.result?.count).toBe(db.listDocuments(pid).length)
      expect(exportAll?.result?.content).toContain('# Python 文档中心项目 · 项目文档')
      expect(exportAll?.result?.content).toContain(`# ${exportDoc.title}`)
      const risks = await pythonRequest<{ risks?: ReturnType<WorkspaceDatabase['generateVersionRisks']> }>(dbFile, 'memory_generate_risks', { projectId: pid, versionId: version.id })
      expect(risks?.risks).toEqual(db.listRiskItems(pid, version.id))
      const risksRead = await pythonRequest<{ risks?: ReturnType<WorkspaceDatabase['listRiskItems']> }>(dbFile, 'risk_items_list', { projectId: pid, versionId: version.id })
      expect(risksRead?.risks).toEqual(risks?.risks)

      const hitText = 'Python需求独立命中词'
      const hitRequirement = db.createRequirement(pid, { title: hitText, summary: '全局检索', versionId: version.id, businessUnitId: unit.id, priority: 'P2' })
      const search = await pythonRequest<{ hits?: ReturnType<WorkspaceDatabase['globalSearch']> }>(dbFile, 'global_search', { query: '独立命中词' })
      expect(search?.hits).toEqual(db.globalSearch('独立命中词'))
      expect(search?.hits?.some((hit) => hit.id === hitRequirement.id && hit.type === 'requirement')).toBe(true)

      const second = db.createProject({ name: '待删除的 Python 项目' })
      const removed = await pythonRequest<{ ok?: boolean }>(dbFile, 'delete_project', { projectId: second.id })
      expect(removed?.ok).toBe(true)
      expect(db.listProjects().some((item) => item.id === second.id)).toBe(false)
      expect(db.listProjects().some((item) => item.id === pid)).toBe(true)
      const created = await pythonRequest<{ project?: ReturnType<WorkspaceDatabase['createProject']> }>(dbFile, 'create_project', { input: { name: 'Python 新建项目', summary: 'RPC 新建', stage: '启动' } })
      expect(created?.project).toMatchObject({ name: 'Python 新建项目', summary: 'RPC 新建', stage: '启动' })
      expect(db.listProjects().some((item) => item.id === created?.project?.id)).toBe(true)
    } finally {
      db.close()
    }
  }, 120000)

  it('exports the full project bundle identically to TS and imports it through Python with remapped relations', async () => {
    const db = createDb()
    try {
      const project = db.createProject({
        name: '便携项目', shortName: 'Port', summary: '导出导入验证', stage: '开发中', color: '#123456'
      })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '导入需求', summary: '可移植需求', versionId: version.id, businessUnitId: unit.id, priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '要点一', '说明一')
      db.addRequirementPoint(requirement.id, '要点二', '说明二')
      db.saveRequirementDesign(requirement.id, {
        designLogic: '设计规则', designFlows: ['提交', '确认'],
        designImpacts: [{ dimension: '数据', detail: '新增字段', status: '待确认' }]
      })
      const doc = db.createDocument(project.id, {
        title: '项目说明', type: '项目', content: '导出正文', enabled: true,
        businessUnitId: unit.id, versionId: version.id, autoClassify: true
      })
      db.setRequirementDocument(requirement.id, doc.id, true)
      const repository = db.createCodeRepository(project.id, {
        name: '导出仓库', path: db.getWorkspacePath(), businessUnitId: unit.id, module: '核心', branch: 'main', description: '仓库描述'
      })
      db.saveCodeRepositoryIndex(repository.id, {
        fileCount: 3, modules: ['src（3 个文件）'], routes: ['/portable'], apis: ['GET /api/portable'],
        tables: ['PortableRecord'], components: ['PortablePage'], readme: '# Portable', framework: 'React',
        uiLibrary: 'Ant Design', primaryColor: '#0f766e', stack: ['React'], frontendConstraints: ['框架：React'],
        architecture: ['框架：React'], coreFlows: ['页面路由 1 个：/portable'], entryFiles: ['src/main.tsx'], scripts: ['dev: vite']
      })
      db.createBoardCard(project.id, { columnId: 'clarify', title: '待办卡片', tag: '', owner: '', note: '备注' })
      db.createSkill(project.id, { name: '自定义导出技能', description: '描述', instructions: '规则' })
      db.createWorkflow(project.id, { name: '导出工作流', description: '流程', steps: ['一步'], enabled: true })
      db.createMcpServer(project.id, {
        name: '导出 MCP', transport: 'stdio', command: 'node', args: ['server.mjs'], env: { SECRET: 'not-exported' }, allowedTools: ['echo'], enabled: true
      })

      const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
      const exported = await pythonRequest<{ json?: string }>(dbFile, 'export_project', { projectId: project.id }, 30000)
      expect(typeof exported?.json).toBe('string')
      const pyBundle = JSON.parse(exported!.json!)
      const tsBundle = JSON.parse(db.exportProject(project.id))
      expect(pyBundle.exportedAt).toBeTruthy()
      delete pyBundle.exportedAt
      delete tsBundle.exportedAt
      expect(pyBundle).toEqual(tsBundle)
      expect(pyBundle.mcpServers[0].env_json).toBe('{}')

      const importedResponse = await pythonRequest<{ project?: ReturnType<WorkspaceDatabase['createProject']> }>(
        dbFile, 'import_project', { serialized: exported!.json! }, 60000
      )
      const imported = importedResponse?.project
      expect(imported).toMatchObject({ name: '便携项目（导入）', short: 'Port', summary: '导出导入验证', stage: '开发中', color: '#123456' })
      expect(imported?.id).not.toBe(project.id)
      expect(db.listProjects()).toHaveLength(2)
      const importedUnits = db.listBusinessUnits(imported!.id)
      const importedVersions = db.listVersions(imported!.id)
      expect(importedUnits).toHaveLength(1)
      expect(importedVersions).toHaveLength(1)
      expect(importedVersions[0].id).not.toBe(version.id)
      expect(importedVersions[0].id).toBe(imported?.currentVersionId)
      expect(importedVersions[0].isCurrent).toBe(true)
      const importedRequirements = db.listRequirements(imported!.id)
      expect(importedRequirements).toHaveLength(1)
      const importedDetail = db.getRequirementDetail(importedRequirements[0].id)
      expect(importedDetail.title).toBe('导入需求')
      expect(importedDetail.points).toHaveLength(2)
      expect(importedDetail.points.map((point) => point.title)).toEqual(['要点一', '要点二'])
      // The v1 bundle importer mirrors TS: v1 schema did not carry the legacy design_logic columns.
      expect(importedDetail.designLogic).toBe('')
      expect(importedDetail.documentIds).toHaveLength(1)
      expect(importedDetail.documentIds[0]).not.toBe(doc.id)
      expect(importedDetail.businessUnitId).toBe(importedUnits[0].id)
      const importedDocs = db.listDocuments(imported!.id)
      expect(importedDocs).toHaveLength(1)
      expect(importedDocs[0]).toMatchObject({ title: '项目说明', content: '导出正文', enabled: true, businessUnitId: importedUnits[0].id, versionId: importedVersions[0].id })
      expect(importedDocs[0].id).toBe(importedDetail.documentIds[0])
      const importedRepos = db.listCodeRepositories(imported!.id)
      expect(importedRepos).toHaveLength(1)
      expect(importedRepos[0]).toMatchObject({ name: '导出仓库', module: '核心', branch: 'main', businessUnitIds: [importedUnits[0].id], enabled: true })
      expect(importedRepos[0].index).toMatchObject({ fileCount: 3, framework: 'React' })
      expect(db.listBoard(imported!.id).flatMap((column) => column.cards)).toHaveLength(1)
      expect(db.listSkills(imported!.id)).toHaveLength(pyBundle.skills.length)
      expect(db.listWorkflows(imported!.id)).toHaveLength(1)
      const importedMcp = db.listMcpServers(imported!.id)
      expect(importedMcp).toHaveLength(pyBundle.mcpServers.length)
      expect(importedMcp.find((item) => item.name === '导出 MCP')?.env).toEqual({})
    } finally {
      db.close()
    }
  }, 60000)

  it('saves memory settings in Python and preserves defaults/partial updates', async () => {
    const db = createDb()
    try {
      const defaults = await pythonRequest<{ settings?: { persona: string; boundaries: string; rules: string } }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_settings_get', {}, 15000
      )
      expect(defaults?.settings?.persona).toContain('AI 工作台')
      const saved = await pythonRequest<{ settings?: { persona: string; boundaries: string; rules: string } }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_settings_save',
        { input: { persona: ' 新人格 ', boundaries: ' 新边界 ', rules: ' 新规则 ' } }, 15000
      )
      expect(saved?.settings).toEqual({ persona: '新人格', boundaries: '新边界', rules: '新规则' })
      expect(db.getMemorySettings()).toEqual(saved?.settings)
      const partial = await pythonRequest<{ settings?: { persona: string; boundaries: string; rules: string } }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_settings_save',
        { input: { rules: ' 只更新规则 ' } }, 15000
      )
      expect(partial?.settings).toEqual({ persona: '新人格', boundaries: '新边界', rules: '只更新规则' })
      expect(db.getMemorySettings().persona).toBe('新人格')
    } finally {
      db.close()
    }
  }, 60000)

  it('splits requirement points through Python into new, existing and unscheduled targets with history and memory parity', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: 'Python 版本拆分项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const source = db.listVersions(project.id)[0]
      const target = db.createVersion(project.id, { label: 'v1.0', summary: '目标版本', businessUnitId: unit.id })
      const requirement = db.createRequirement(project.id, {
        title: '拆分需求', summary: '验证 Python 版本拆分', versionId: source.id, businessUnitId: unit.id, priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '拆分点一', '进入新版本')
      db.addRequirementPoint(requirement.id, '拆分点二', '进入已有版本')
      db.addRequirementPoint(requirement.id, '拆分点三', '进入未排期')
      db.addRequirementPoint(requirement.id, '保留点', '继续留在源版本')
      const points = db.getRequirementDetail(requirement.id).points
      expect(points).toHaveLength(4)
      const [first, second, third, remaining] = points
      const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')

      const created = await pythonRequest<{ result?: { version?: { id: string; label: string; businessUnitId: string; releaseStatus: string }; toLabel: string; moved: number; record: { id: string; points: unknown[] } } }>(
        dbFile, 'version_split_points', { projectId: project.id, input: { sourceVersionId: source.id, newVersionLabel: ' v1.1 ', pointIds: [first.id, first.id, first.id] } }, 30000
      )
      expect(created?.result).toMatchObject({ toLabel: 'v1.1', moved: 1 })
      expect(created?.result?.version).toMatchObject({ label: 'v1.1', businessUnitId: unit.id, releaseStatus: '未上线' })
      expect(created?.result?.record.points).toHaveLength(1)
      const newVersionId = created!.result!.version!.id
      expect(db.getRequirementDetail(requirement.id).points.find((point) => point.id === first.id)).toMatchObject({
        versionId: newVersionId, versionLabel: 'v1.1'
      })

      const existing = await pythonRequest<{ result?: { version?: unknown; moved: number; record: { id: string; toVersionId: string; toLabel: string } } }>(
        dbFile, 'version_split_points', { projectId: project.id, input: { sourceVersionId: source.id, targetVersionId: target.id, pointIds: [second.id] } }, 30000
      )
      expect(existing?.result?.moved).toBe(1)
      expect(existing?.result?.record).toMatchObject({ toVersionId: target.id, toLabel: 'v1.0' })
      expect(existing?.result?.version).toBeUndefined()

      const unscheduled = await pythonRequest<{ result?: { toLabel: string; moved: number; record: { toVersionId: string } } }>(
        dbFile, 'version_split_points', { projectId: project.id, input: { sourceVersionId: source.id, targetVersionId: 'unscheduled', pointIds: [third.id] } }, 30000
      )
      expect(unscheduled?.result).toMatchObject({ toLabel: '未排期', moved: 1, record: { toVersionId: 'unscheduled' } })

      const detail = db.getRequirementDetail(requirement.id)
      expect(detail.points.find((point) => point.id === second.id)).toMatchObject({ versionId: target.id, versionLabel: 'v1.0' })
      expect(detail.points.find((point) => point.id === third.id)).toMatchObject({ versionId: 'unscheduled', versionLabel: '未排期' })
      expect(detail.points.find((point) => point.id === remaining.id)).toMatchObject({ versionId: null, versionLabel: source.label })
      expect(detail.points.find((point) => point.id === first.id)?.history?.[0]).toMatchObject({
        fromVersionId: source.id, fromLabel: source.label, toVersionId: newVersionId, toLabel: 'v1.1'
      })
      expect(detail.history.filter((item) => item.kind === '拆分').length).toBeGreaterThanOrEqual(3)
      expect(detail.history.some((item) => item.content.includes('拆分点二') && item.content.includes('v1.0'))).toBe(true)
      const splits = db.listVersionSplits(project.id)
      expect(splits).toHaveLength(3)
      expect(splits.map((item) => item.toVersionId)).toEqual(expect.arrayContaining([newVersionId, target.id, 'unscheduled']))
      const candidates = db.listVersionSplitCandidates(project.id, source.id)
      expect(candidates.flatMap((group) => group.points).map((point) => point.id)).toEqual([remaining.id])

      const refreshed = await pythonRequest<{ items?: unknown[] }>(dbFile, 'refresh_project_memory', { projectId: project.id }, 30000)
      expect(refreshed?.items?.length).toBeGreaterThan(0)
      const runsBeforeTs = db.listMemoryEvolutionRuns(project.id, 10)
      expect(runsBeforeTs).toHaveLength(1)
      db.refreshProjectMemory(project.id)
      expect(db.listMemoryEvolutionRuns(project.id, 10)).toHaveLength(1)
    } finally {
      db.close()
    }
  }, 60000)

  it('covers existing functionality, auto-classified documents, BRP, prototype, risks, PRD and project creation', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '迁移验证项目', summary: '验证完整工具链' })
      const unit = db.listBusinessUnits(project.id)[0]
      const version = db.listVersions(project.id)[0]
      const requirement = db.createRequirement(project.id, {
        title: '审批导出', summary: '审批列表支持导出结果', versionId: version.id,
        businessUnitId: unit.id, priority: 'P1'
      })
      db.addRequirementPoint(requirement.id, '审批列表', '按账期筛选审批数据')
      db.addRequirementPoint(requirement.id, '导出结果', '导出审批报表')
      db.saveRequirementDesign(requirement.id, {
        designLogic: '审批列表提供导出入口并记录审计日志',
        designFlows: ['审批列表：筛选待审批数据', '导出结果：生成审批报表'],
        designImpacts: [{ dimension: '接口', detail: '新增审批导出接口', status: '待确认' }]
      })
      const repository = db.createCodeRepository(project.id, {
        name: '审批前端', path: db.getWorkspacePath(), businessUnitId: unit.id, module: '审批中心', description: '现有审批页面'
      })
      db.saveCodeRepositoryIndex(repository.id, {
        fileCount: 18, modules: ['approval'], routes: ['/approval', '/approval/export'],
        apis: ['GET /api/approvals', 'POST /api/approvals/export'], tables: ['approval_orders'],
        components: ['ApprovalList', 'ExportDialog'], readme: '# Approval', description: '审批前端应用',
        framework: 'React', uiLibrary: 'Ant Design', primaryColor: '#0f766e',
        frontendConstraints: ['沿用现有审批列表布局'], architecture: ['审批页面使用统一 Layout'],
        coreFlows: ['审批列表 → 导出结果'],
        designProfile: {
          primaryColor: '#0f766e', backgroundColor: '#f0fdfa', surfaceColor: '#ffffff',
          textColor: '#12372a', borderColor: '#cce7df', fontFamily: 'Inter, sans-serif', borderRadius: '12px'
        }
      })
      const otherVersion = db.createVersion(project.id, {
        label: 'v1.0', summary: '下一版本', businessUnitId: unit.id
      })
      db.createRequirement(project.id, {
        title: '审批导出', summary: '审批列表支持导出结果', versionId: otherVersion.id,
        businessUnitId: unit.id, priority: 'P1'
      })

      const memory = await tool<{
        projectMemory: Array<{ kind: string; title: string; content: string }>
        versionMemory: Array<{ kind: string; title: string; content: string }>
      }>(db, 'workbench_get_memory', { versionId: version.id })
      expect(memory.projectMemory.map((item) => item.kind)).toEqual(expect.arrayContaining([
        'project_overview', 'project_existing_logic', 'project_flows', 'project_architecture',
        'project_core_links', 'project_data_links'
      ]))
      expect(memory.projectMemory.find((item) => item.kind === 'project_overview')?.content).toContain('迁移验证项目')
      expect(memory.projectMemory.find((item) => item.kind === 'project_existing_logic')?.content).toContain('审批前端')
      expect(memory.versionMemory.some((item) => item.kind === 'requirement' && item.title.includes('审批导出'))).toBe(true)
      expect(memory.versionMemory.find((item) => item.kind === 'version_summary')?.content).toContain('需求 1 条')
      expect(memory.versionMemory.find((item) => item.kind === 'version_summary')?.content).toContain('关联代码库（1 个）')
      const evolutionRuns = db.listMemoryEvolutionRuns(project.id, 10)
      expect(evolutionRuns).toHaveLength(1)
      const tsEvolution = buildProjectLearningEvolution({
        projectName: project.name, iteration: 1, now: evolutionRuns[0].createdAt,
        repositories: db.listCodeRepositories(project.id).filter((repo) => repo.enabled),
        units: db.listBusinessUnits(project.id),
        requirements: db.listRequirements(project.id).map((item) => db.getRequirementDetail(item.id)),
        documents: db.listDocuments(project.id).map((item) => ({ title: item.title, type: item.type }))
      })
      expect(evolutionRuns[0].evidenceFingerprint).toBe(tsEvolution.evidenceFingerprint)
      expect(evolutionRuns[0]).toMatchObject({
        projectId: project.id, trigger: 'auto', iteration: 1, status: 'applied',
        stats: { repositories: 1, indexedRepositories: 1, requirements: 2 }
      })
      expect(evolutionRuns[0].skillUpdates.length).toBeGreaterThan(0)
      expect(evolutionRuns[0].skillUpdates.every((item) => item.versionNo > 0 && item.skillId.startsWith(`builtin:skill:${project.id}:`))).toBe(true)
      expect(memory.projectMemory.find((item) => item.kind === 'project_learnings')?.content).toContain('自动迭代 · 第 1 版')
      expect(memory.projectMemory.find((item) => item.kind === 'project_learnings')?.content).toContain('审批前端')
      const analysisSkill = db.listSkills(project.id).find((item) => item.id.endsWith(':requirement-analysis'))
      expect(analysisSkill?.instructions).toContain('<!-- SELF_EVOLUTION_ADDENDUM_START -->')
      expect(analysisSkill?.instructions).toContain('自动迭代第 1 版')
      expect(analysisSkill?.instructions).toContain('审批前端')
      const customSkill = db.createSkill(project.id, { name: '自定义技能', description: '保持原样', instructions: '不要自动改写' })
      const secondMemory = await tool<{ projectMemory: Array<{ kind: string; content: string }> }>(db, 'workbench_get_memory', { versionId: version.id })
      expect(secondMemory.projectMemory.find((item) => item.kind === 'project_learnings')?.content).toBe(
        memory.projectMemory.find((item) => item.kind === 'project_learnings')?.content
      )
      expect(db.listMemoryEvolutionRuns(project.id, 10)).toHaveLength(1)
      expect(db.listSkills(project.id).find((item) => item.id === customSkill.id)?.instructions).toBe('不要自动改写')
      expect(db.listCapabilityVersions(project.id, 'skill', analysisSkill!.id).length).toBeGreaterThanOrEqual(2)
      db.saveRequirementDesign(requirement.id, {
        designLogic: '审批列表提供导出入口并记录审计日志', designFlows: ['审批列表：筛选待审批数据', '导出结果：生成审批报表'],
        designImpacts: [{ dimension: '接口', detail: '新增审批导出接口', status: '待确认' }], designStatus: '已确认'
      })
      const thirdMemory = await tool<{ projectMemory: Array<{ kind: string; content: string }> }>(db, 'workbench_get_memory', { versionId: version.id })
      const runsAfterChange = db.listMemoryEvolutionRuns(project.id, 10)
      expect(runsAfterChange).toHaveLength(2)
      expect(runsAfterChange[0]).toMatchObject({ iteration: 2, status: 'applied' })
      expect(runsAfterChange[0].stats.confirmedRequirements).toBe(1)
      expect(runsAfterChange[0].changes.join(' ')).toContain('同步优化')
      expect(thirdMemory.projectMemory.find((item) => item.kind === 'project_learnings')?.content).toContain('自动迭代 · 第 2 版')
      const refreshedAnalysisSkill = db.listSkills(project.id).find((item) => item.id.endsWith(':requirement-analysis'))
      expect(refreshedAnalysisSkill?.instructions).toContain('自动迭代第 2 版')
      expect(refreshedAnalysisSkill?.instructions).not.toContain('自动迭代第 1 版')
      expect(refreshedAnalysisSkill?.instructions.match(/<!-- SELF_EVOLUTION_ADDENDUM_START -->/g)).toHaveLength(1)
      expect(refreshedAnalysisSkill?.instructions).toContain('「审批导出」：审批列表提供导出入口并记录审计日志')
      expect(db.listSkills(project.id).find((item) => item.id === customSkill.id)?.instructions).toBe('不要自动改写')
      expect(db.listCapabilityVersions(project.id, 'skill', analysisSkill!.id).length).toBeGreaterThanOrEqual(3)
      const manual = await pythonRequest<{ run?: { iteration: number; trigger: string; status: string; skillUpdates: unknown[] } }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'evolve_project_knowledge',
        { projectId: project.id, trigger: 'manual', force: true }, 30000
      )
      expect(manual?.run).toMatchObject({ iteration: 3, trigger: 'manual', status: 'applied' })
      expect(manual?.run?.skillUpdates.length).toBeGreaterThan(0)
      const overview = await pythonRequest<{
        overview?: { projectItems: Array<{ kind: string; content: string }>; versionItems: unknown[]; evolutionRuns: Array<{ iteration: number }>; settings: { persona: string } }
      }>(path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_overview',
        { projectId: project.id, versionId: version.id }, 30000)
      expect(overview?.overview?.projectItems.find((item) => item.kind === 'project_learnings')?.content).toContain('自动迭代 · 第 3 版')
      expect(overview?.overview?.projectItems.find((item) => item.kind === 'project_learnings')?.content).toContain('已确认业务规则')
      expect(overview?.overview?.versionItems.length).toBeGreaterThan(0)
      expect(overview?.overview?.evolutionRuns[0].iteration).toBe(3)
      expect(overview?.overview?.settings.persona.length).toBeGreaterThan(0)

      const existing = await tool<{ summary: string; matches: Array<{ label: string }>; repositories: unknown[] }>(
        db, 'workbench_get_existing_functionality', { query: '审批列表导出 ApprovalList', businessUnitId: unit.id, limit: 16 }
      )
      expect(existing.summary).toContain('审批前端')
      expect(existing.summary).toContain('现有路由：/approval')
      expect(existing.matches.some((match) => match.label === 'ApprovalList')).toBe(true)
      expect(existing.repositories).toHaveLength(1)

      const context = await tool<{ existingFunctionality: string; codeRepositories: Array<{ name: string; indexed: boolean; framework: string }> }>(
        db, 'workbench_get_context'
      )
      expect(context.existingFunctionality).toContain('审批前端')
      expect(context.codeRepositories[0]).toMatchObject({ name: '审批前端', indexed: true, framework: 'React' })

      const document = await tool<{ id: string; folderId: string; businessUnitId: string; versionId: string }>(
        db, 'workbench_create_document', { title: '自动归类文档', type: '会议', content: '正文' }
      )
      expect(document.businessUnitId).toBe(unit.id)
      expect(document.versionId).toBe(version.id)
      const folders = db.listDocumentFolders(project.id)
      const unitFolder = folders.find((folder) => folder.name === unit.name)
      const versionFolder = folders.find((folder) => folder.name === version.label && folder.parentId === unitFolder?.id)
      expect(versionFolder).toBeTruthy()
      expect(document.folderId).toBe(versionFolder!.id)
      expect(db.listDocuments(project.id).find((item) => item.id === document.id)?.content).toBe('正文')

      const brp = await tool<{ id: string; type: string; content: string; folderId: string; versionId: string }>(
        db, 'workbench_generate_brp', { versionId: version.id }
      )
      expect(brp.type).toBe('BRP')
      expect(brp.versionId).toBe(version.id)
      expect(brp.folderId).toBe(versionFolder!.id)
      expect(brp.content).toContain('## 二、业务背景')
      expect(brp.content).toContain('现有功能与原逻辑（As-Is）')
      expect(brp.content).toContain('审批前端')
      expect(brp.content).toContain('## 四、需求实现')

      const updatedBrp = await tool<{ id: string; title: string; content: string }>(
        db, 'workbench_save_brp', { versionId: version.id, title: '人工 BRP', content: '# 人工 BRP\n\n手工正文' }
      )
      expect(updatedBrp.id).toBe(brp.id)
      expect(updatedBrp.title).toBe('人工 BRP')
      expect(updatedBrp.content).toContain('手工正文')

      const prototypeDetail = await tool<{ id: string; prototypeHtml: string; prototypeVersionLevel: boolean; prototypeDesign?: { appliedProfile: { primaryColor?: string }; references: unknown[]; iterations: unknown[] } }>(
        db, 'workbench_generate_prototype', { requirementId: requirement.id }, { requirementId: requirement.id }
      )
      expect(prototypeDetail.id).toBe(requirement.id)
      expect(prototypeDetail.prototypeVersionLevel).toBe(true)
      expect(prototypeDetail.prototypeHtml).toContain('interactive-prototype-v2')
      expect(prototypeDetail.prototypeHtml).toContain('id="codebase-design-profile"')
      expect(prototypeDetail.prototypeHtml).toContain('id="codebase-design-a11y"')
      expect(prototypeDetail.prototypeDesign?.appliedProfile.primaryColor).toBe('#0f766e')
      expect(prototypeDetail.prototypeDesign?.references.length).toBeGreaterThan(0)
      expect(prototypeDetail.prototypeDesign?.iterations.length).toBeGreaterThan(0)
      const prototypeDocs = db.listDocuments(project.id).filter((doc) => doc.type === '原型')
      expect(prototypeDocs).toHaveLength(1)
      expect(prototypeDocs[0].title).toBe('需求原型：审批导出')

      const risks = await tool<Array<{ title: string; severity: string; riskType: string }>>(
        db, 'workbench_check_version_risks', { versionId: version.id }
      )
      expect(risks.length).toBeGreaterThan(0)
      expect(risks[0].title).toContain('审批导出 ↔ 审批导出')
      expect(['高', '中', '低']).toContain(risks[0].severity)
      expect(db.listRiskItems(project.id, version.id).length).toBe(risks.length)
      expect(db.listDocuments(project.id).some((doc) => doc.type === '风险报告' && doc.versionId === version.id)).toBe(true)

      const prd = await tool<{ title: string; sections: Array<{ title: string; body: string }>; screenshots: unknown[] }>(
        db, 'workbench_generate_prd', { versionId: version.id }
      )
      expect(prd.title).toBe(`版本 ${version.label} PRD`)
      expect(prd.sections.map((section) => section.title)).toEqual(['一、适用范围', '二、业务背景', '三、限制条件', '四、需求实现'])
      expect(prd.sections[3].body).toContain('2. 功能性需求')
      expect(prd.sections[3].body).toContain('审批导出')
      expect(db.listDocuments(project.id).some((doc) => doc.type === 'PRD' && doc.versionId === version.id)).toBe(true)
      expect(db.listPrdRevisions(project.id, version.id).length).toBeGreaterThanOrEqual(1)

      const savedPrd = await tool<{ title: string; version: string; sections: Array<{ id: string; title: string; body: string }> }>(
        db, 'workbench_save_prd', {
          versionId: version.id, title: '人工 PRD', version: 'v1.2',
          sections: [{ title: '范围', body: '人工章节正文' }, { id: 'custom', title: '验收', body: '人工验收' }]
        }
      )
      expect(savedPrd.title).toBe('人工 PRD')
      expect(savedPrd.version).toBe('v1.2')
      expect(savedPrd.sections).toEqual([
        { id: 's-1', title: '范围', body: '人工章节正文' },
        { id: 'custom', title: '验收', body: '人工验收' }
      ])
      const syncedPrd = db.listDocuments(project.id).find((doc) => doc.type === 'PRD' && doc.versionId === version.id)
      expect(syncedPrd?.content).toContain('## 范围')
      expect(syncedPrd?.content).toContain('人工章节正文')
      expect(db.getPrd(project.id, version.id)?.title).toBe('人工 PRD')
      expect(db.listPrdRevisions(project.id, version.id).length).toBeGreaterThanOrEqual(2)

      const created = await tool<{ id: string; name: string }>(db, 'workbench_create_project', {
        name: 'Python 新建项目', shortName: 'PyNew', summary: '自动初始化', stage: '验证'
      })
      expect(created.name).toBe('Python 新建项目')
      expect(db.listProjects().some((item) => item.id === created.id)).toBe(true)
      expect(db.listBusinessUnits(created.id).map((item) => item.name)).toContain('主业务单元')
      expect(db.listVersions(created.id).map((item) => item.label)).toContain('v0.1')
      expect(db.listEnvironments(created.id).some((item) => item.name === '默认环境')).toBe(true)
      expect(db.listSkills(created.id).length).toBeGreaterThanOrEqual(7)
      expect(db.listSkills(created.id).every((item) => item.id.startsWith(`builtin:skill:${created.id}:`))).toBe(true)
      expect(db.listMcpServers(created.id).length).toBe(5)
      expect(db.listMcpServers(created.id).filter((item) => item.enabled).length).toBe(4)
      const sessions = db.listSessions(created.id)
      expect(sessions).toHaveLength(1)
      expect(sessions[0].mode).toBe('execute')
      expect(sessions[0].messageCount).toBe(1)
      expect(db.getModelRequestUsage(sessions[0].id)).toHaveLength(0)
    } finally {
      db.close()
    }
  }, 60000)
})
