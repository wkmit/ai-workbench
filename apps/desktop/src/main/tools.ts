import type { WorkspaceDatabase } from './db'
import { extractExplicitRequirementNos } from '../shared/requirementNumbers'

export interface WorkbenchTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  write: boolean
  confirmation?: 'P0'
  execute: (db: WorkspaceDatabase, args: Record<string, unknown>, context?: WorkbenchToolContext) => unknown
}

export interface WorkbenchToolContext {
  requirementId?: string
}

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false }
}

const stringProperty = (description: string): Record<string, unknown> => ({ type: 'string', description })

const requirementNoProperty = stringProperty('可选。仅填写用户在输入中明确给出的需求号（如 REQ-001、1.2）；必须原样保留并规范化大写，不要编造或复用序号')

const requirementPointDraftsSchema = {
  type: 'array',
  description: '根据该需求的描述理解后拆分出的需求点；每个需求至少 1 个，不要把多个独立需求写成一个需求点',
  items: objectSchema({
    title: stringProperty('需求点标题，可独立验收的事项'),
    detail: stringProperty('需求点说明，可省略')
  }, ['title'])
}

function parseRequirementPointDrafts(value: unknown): Array<{ title: string; detail: string }> {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (typeof item === 'string') return { title: item.trim(), detail: '' }
      if (!item || typeof item !== 'object') return { title: '', detail: '' }
      const record = item as Record<string, unknown>
      return {
        title: String(record.title || record.name || '').trim(),
        detail: String(record.detail || record.description || '').trim()
      }
    })
    .filter((item) => item.title)
}

export const WORKBENCH_TOOLS: WorkbenchTool[] = [
  {
    name: 'workbench_get_context',
    description: '读取当前项目上下文：项目、业务单元、版本、需求、文档、技能、工作流与 MCP 名称。只读。',
    parameters: objectSchema({}),
    write: false,
    execute: (db) => {
      const project = db.getProject()
      const currentVersion = db.listVersions(project.id).find((version) => version.isCurrent)
      return {
        project,
        currentVersion,
        businessUnits: db.listBusinessUnits(project.id).map((unit) => ({ id: unit.id, name: unit.name, status: unit.status })),
        versions: db.listVersions(project.id).map((version) => ({ id: version.id, label: version.label, status: version.status, isCurrent: version.isCurrent })),
        requirements: db.listRequirements(project.id).map((item) => ({ id: item.id, title: item.title, version: item.versionLabel, priority: item.priority })),
        existingFunctionality: db.getExistingFunctionalitySnapshot(project.id).summary,
        codeRepositories: db.listCodeRepositories(project.id).map((item) => ({ id: item.id, name: item.name, module: item.module, businessUnitIds: item.businessUnitIds, bindings: item.bindings, indexed: Boolean(item.index), framework: item.index?.framework, uiLibrary: item.index?.uiLibrary })),
        documents: db.listDocuments(project.id).map((item) => ({ id: item.id, title: item.title, type: item.type, enabled: item.enabled })),
        skills: db.listSkills(project.id).map((item) => ({ id: item.id, name: item.name, enabled: item.enabled })),
        workflows: db.listWorkflows(project.id).map((item) => ({ id: item.id, name: item.name, enabled: item.enabled })),
        mcpServers: db.listMcpServers(project.id).map((item) => ({ id: item.id, name: item.name, enabled: item.enabled }))
      }
    }
  },
  {
    name: 'workbench_list_projects',
    description: '列出工作空间中的项目。只读。',
    parameters: objectSchema({}),
    write: false,
    execute: (db) => db.listProjects().map((project) => ({ id: project.id, name: project.name, stage: project.stage, progress: project.progress }))
  },
  {
    name: 'workbench_get_existing_functionality',
    description: '读取当前项目的已有功能与原逻辑快照：来自代码库索引的页面/组件、路由、接口、数据模型、现有链路、前端设计基线与既有需求设计。可按需求文本匹配相似已有功能。需求拆解、设计分析、生成原型/BRP/PRD 前应先调用，标注复用、改造或新增，不得脱离已有实现臆断。只读。',
    parameters: objectSchema({
      query: stringProperty('可选：需求标题、描述或关键词，用于匹配最相关的已有功能'),
      businessUnitId: stringProperty('可选：业务单元 ID，仅返回全项目与该单元适用的代码库'),
      limit: { type: 'number', description: '可选：最多匹配多少条已有功能，默认 16，最大 40' }
    }),
    write: false,
    execute: (db, args) => {
      const project = db.getProject()
      return db.getExistingFunctionalitySnapshot(project.id, {
        text: String(args.query || ''),
        businessUnitId: args.businessUnitId ? String(args.businessUnitId) : null,
        limit: Math.max(4, Math.min(40, Number(args.limit) || 16))
      })
    }
  },
  {
    name: 'workbench_get_memory',
    description: '读取当前项目的设定记忆、项目记忆与版本记忆。只读。',
    parameters: objectSchema({ versionId: stringProperty('版本 ID，可省略；默认当前版本') }),
    write: false,
    execute: (db, args) => {
      const project = db.getProject()
      const versionId = String(args.versionId || '') || db.listVersions(project.id).find((version) => version.isCurrent)?.id || ''
      db.refreshProjectMemory(project.id)
      if (versionId) db.refreshVersionMemory(project.id, versionId)
      return {
        settings: db.getMemorySettings(),
        projectMemory: db.listMemoryItems(project.id, { layer: 'project' }),
        versionMemory: versionId ? db.listMemoryItems(project.id, { layer: 'version', versionId }) : []
      }
    }
  },
  {
    name: 'workbench_list_versions',
    description: '列出当前项目的版本与当前版本。只读。',
    parameters: objectSchema({}),
    write: false,
    execute: (db) => db.listVersions(db.getProject().id)
  },
  {
    name: 'workbench_list_requirements',
    description: '列出当前项目的需求摘要。只读。',
    parameters: objectSchema({}),
    write: false,
    execute: (db) => db.listRequirements(db.getProject().id)
  },
  {
    name: 'workbench_get_requirement',
    description: '读取一条需求及其需求点、关联文档。只读。',
    parameters: objectSchema({ id: stringProperty('需求 ID') }, ['id']),
    write: false,
    execute: (db, args) => db.getRequirementDetail(String(args.id || ''))
  },
  {
    name: 'workbench_list_documents',
    description: '列出当前项目的文档摘要，不含正文。只读。',
    parameters: objectSchema({}),
    write: false,
    execute: (db) => db.listDocuments(db.getProject().id).map((doc) => ({
      id: doc.id,
      title: doc.title,
      type: doc.type,
      status: doc.status,
      folderId: doc.folderId,
      enabled: doc.enabled,
      updatedAt: doc.updatedAt
    }))
  },
  {
    name: 'workbench_get_prd',
    description: '读取当前项目某个版本的 PRD；不传版本时读取当前版本。只读。',
    parameters: objectSchema({ versionId: stringProperty('版本 ID，可省略') }),
    write: false,
    execute: (db, args) => {
      const project = db.getProject()
      const versionId = String(args.versionId || '') || db.listVersions(project.id).find((version) => version.isCurrent)?.id || ''
      if (!versionId) throw new Error('当前项目没有版本')
      return db.getPrd(project.id, versionId)
    }
  },
  {
    name: 'workbench_read_tool_output',
    description: '分页读取被落盘保存的超大工具输出。工具结果里出现 outputId 时调用；只读。',
    parameters: objectSchema({
      outputId: stringProperty('工具结果摘要中给出的 24 位 outputId'),
      start: { type: 'number', description: '起始字符偏移，默认 0' },
      maxChars: { type: 'number', description: '本次读取字符数，默认 2000，最大 2400' }
    }, ['outputId']),
    write: false,
    execute: (db, args) => {
      const outputId = String(args.outputId || '').trim()
      const start = typeof args.start === 'number' ? args.start : Number(args.start) || 0
      const maxChars = typeof args.maxChars === 'number' ? args.maxChars : Number(args.maxChars) || 2000
      return db.readToolOutput(outputId, start, maxChars)
    }
  },
  {
    name: 'workbench_create_project',
    description: '新建项目，并自动生成主业务单元、初始版本 v0.1、默认环境与内置 SKILL/MCP。执行模式需沙箱确认。',
    parameters: objectSchema({
      name: stringProperty('项目名称'),
      shortName: stringProperty('项目简称，可省略'),
      summary: stringProperty('项目摘要，可省略'),
      stage: stringProperty('当前阶段，可省略')
    }, ['name']),
    write: true,
    execute: (db, args) => db.createProject({
      name: String(args.name || ''),
      shortName: args.shortName ? String(args.shortName) : undefined,
      summary: args.summary ? String(args.summary) : undefined,
      stage: args.stage ? String(args.stage) : undefined
    })
  },
  {
    name: 'workbench_update_project',
    description: '更新当前项目的名称、简称、摘要、阶段或进度。执行模式需沙箱确认。',
    parameters: objectSchema({
      name: stringProperty('项目名称，可省略'),
      shortName: stringProperty('项目简称，可省略'),
      summary: stringProperty('项目摘要，可省略'),
      stage: stringProperty('当前阶段，可省略'),
      progress: { type: 'number', description: '进度 0-100，可省略' }
    }),
    write: true,
    execute: (db, args) => db.updateProject(db.getProject().id, {
      name: args.name ? String(args.name) : undefined,
      shortName: args.shortName ? String(args.shortName) : undefined,
      summary: args.summary ? String(args.summary) : undefined,
      stage: args.stage ? String(args.stage) : undefined,
      progress: typeof args.progress === 'number' ? args.progress : undefined
    })
  },
  {
    name: 'workbench_set_current_project',
    description: '切换当前项目。执行模式需沙箱确认。',
    parameters: objectSchema({ projectId: stringProperty('项目 ID') }, ['projectId']),
    write: true,
    execute: (db, args) => db.setCurrentProject(String(args.projectId || ''))
  },
  {
    name: 'workbench_create_version',
    description: '在当前项目新增版本。执行模式需沙箱确认。',
    parameters: objectSchema({
      label: stringProperty('版本号，例如 v1.4'),
      summary: stringProperty('版本摘要'),
      businessUnitId: stringProperty('业务单元 ID，可省略')
    }, ['label', 'summary']),
    write: true,
    execute: (db, args) => {
      const project = db.getProject()
      const unitId = String(args.businessUnitId || '') || db.listBusinessUnits(project.id)[0]?.id || ''
      if (!unitId) throw new Error('请先创建业务单元')
      return db.createVersion(project.id, {
        label: String(args.label || ''),
        summary: String(args.summary || ''),
        businessUnitId: unitId
      })
    }
  },
  {
    name: 'workbench_update_version',
    description: '更新版本号、摘要、状态或业务单元。执行模式需沙箱确认。',
    parameters: objectSchema({
      versionId: stringProperty('版本 ID'),
      label: stringProperty('版本号，可省略'),
      summary: stringProperty('版本摘要，可省略'),
      status: stringProperty('状态，可省略'),
      businessUnitId: stringProperty('业务单元 ID，可省略')
    }, ['versionId']),
    write: true,
    execute: (db, args) => db.updateVersion(String(args.versionId || ''), {
      label: args.label ? String(args.label) : undefined,
      summary: args.summary ? String(args.summary) : undefined,
      status: args.status ? String(args.status) : undefined,
      businessUnitId: args.businessUnitId ? String(args.businessUnitId) : undefined
    })
  },
  {
    name: 'workbench_set_current_version',
    description: '切换当前版本。执行模式需沙箱确认。',
    parameters: objectSchema({ versionId: stringProperty('版本 ID') }, ['versionId']),
    write: true,
    execute: (db, args) => db.setCurrentVersion(db.getProject().id, String(args.versionId || ''))
  },
  {
    name: 'workbench_create_requirement',
    description: '仅在确认只有「一个独立需求」时使用：创建该需求，并可按描述创建由你理解拆分出的需求点。创建前先调用 workbench_get_existing_functionality 对照已有功能与原逻辑，在需求点中写清复用/改造/新增。一次输入包含多个独立需求（尤其是出现多个需求号/编号）时，必须改用 workbench_create_requirements_batch 分别创建，绝不能合并成一个需求。执行模式直接写入。',
    parameters: objectSchema({
      requirementNo: requirementNoProperty,
      title: stringProperty('需求标题'),
      summary: stringProperty('需求描述：保留用户给出的需求标题、需求号和完整描述语义'),
      points: requirementPointDraftsSchema,
      versionId: stringProperty('版本 ID，可省略'),
      businessUnitId: stringProperty('业务单元 ID，可省略'),
      priority: stringProperty('P0 / P1 / P2，可省略')
    }, ['title']),
    write: true,
    execute: (db, args) => {
      const project = db.getProject()
      const version = db.listVersions(project.id).find((item) => item.id === args.versionId)
        || db.listVersions(project.id).find((item) => item.isCurrent)
        || db.listVersions(project.id)[0]
      if (!version) throw new Error('请先创建版本')
      const explicitNos = extractExplicitRequirementNos(`${args.title || ''}\n${args.summary || ''}`)
      if (explicitNos.length > 1) {
        throw new Error(`检测到多个需求号（${explicitNos.join('、')}）：请改用 workbench_create_requirements_batch，按需求号逐项拆分创建，不能合并为一个需求`)
      }
      const created = db.createRequirement(project.id, {
        requirementNo: args.requirementNo ? String(args.requirementNo) : undefined,
        title: String(args.title || ''),
        summary: String(args.summary || ''),
        versionId: version.id,
        businessUnitId: String(args.businessUnitId || '') || version.businessUnitId,
        priority: String(args.priority || 'P1')
      })
      for (const point of parseRequirementPointDrafts(args.points)) {
        db.addRequirementPoint(created.id, point.title, point.detail)
      }
      return db.getRequirementDetail(created.id)
    }
  },
  {
    name: 'workbench_create_requirements_batch',
    description: '批量创建多个独立需求，并为每个需求写入按描述理解拆分出的需求点。拆解前先调用 workbench_get_existing_functionality 对照现有页面、路由、接口、数据模型与原逻辑；对可复用能力在需求点中写明复用/改造点，不重复建设。只要用户一次输入两个及以上需求（多条标题+描述、列表、尤其存在多个需求号/编号），必须使用本工具并逐项提交：① 有需求号时按需求号逐项拆分，把原始需求号写入 requirementNo，不得改用自动编号，也不要编造需求号；② 没有需求号时根据语义自动判断独立需求个数并逐项创建；③ 每个需求单独 title/description，description 不要省略关键细节；④ 每个需求根据其描述拆出至少一个可独立验证的需求点 points（标题+说明），不得把多个独立需求塞进一个需求的 points。仅执行模式允许调用，直接写入。',
    parameters: objectSchema({
      versionId: stringProperty('版本 ID，可省略；默认当前版本'),
      businessUnitId: stringProperty('业务单元 ID，可省略'),
      priority: stringProperty('默认优先级 P0 / P1 / P2，可省略'),
      requirements: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        items: objectSchema({
          requirementNo: requirementNoProperty,
          title: stringProperty('该独立需求的标题'),
          description: stringProperty('该独立需求的完整描述，保留用户输入中的需求号/标题/细节，不要混入其他需求'),
          priority: stringProperty('该需求优先级 P0 / P1 / P2，可省略'),
          points: requirementPointDraftsSchema
        }, ['title', 'description', 'points'])
      }
    }, ['requirements']),
    write: true,
    execute: (db, args) => {
      const project = db.getProject()
      const version = db.listVersions(project.id).find((item) => item.id === args.versionId)
        || db.listVersions(project.id).find((item) => item.isCurrent)
        || db.listVersions(project.id)[0]
      if (!version) throw new Error('请先创建版本')
      if (!Array.isArray(args.requirements) || args.requirements.length === 0) throw new Error('请提供 requirements 数组')
      const drafts = (args.requirements as unknown[])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      if (drafts.length !== args.requirements.length) throw new Error('requirements 中存在无效项')
      const inputs = drafts.map((draft, index) => {
        const title = String(draft.title || '').trim()
        const description = String(draft.description || draft.summary || '').trim()
        if (!title) throw new Error(`第 ${index + 1} 个需求缺少标题`)
        if (!description) throw new Error(`需求「${title}」缺少 description 需求描述`)
        const points = parseRequirementPointDrafts(draft.points)
        if (!points.length) throw new Error(`需求「${title}」缺少需求点：请先理解描述并拆出至少一个可独立验证的 points`)
        const requirementNo = draft.requirementNo || draft.requirement_no || draft.no
        return {
          requirementNo: requirementNo ? String(requirementNo) : undefined,
          title,
          summary: description,
          versionId: version.id,
          businessUnitId: String(args.businessUnitId || '') || version.businessUnitId,
          priority: String(draft.priority || args.priority || 'P1'),
          points
        }
      })
      const created = db.createRequirementBatch(project.id, inputs)
      return {
        count: created.length,
        createdVersion: version.label,
        requirements: created.map((detail) => ({
          id: detail.id,
          requirementNo: detail.requirementNo || '',
          requirementNoSource: detail.requirementNo ? 'provided' : 'auto-id',
          title: detail.title,
          description: detail.summary,
          priority: detail.priority,
          status: detail.refineStatus,
          points: detail.points.map((point) => ({
            id: point.id,
            title: point.title,
            detail: point.detail,
            status: point.status
          }))
        }))
      }
    }
  },
  {
    name: 'workbench_update_requirement',
    description: '更新需求标题、描述、版本、业务单元、优先级、完善/交付/设计状态。执行模式需沙箱确认。',
    parameters: objectSchema({
      id: stringProperty('需求 ID'),
      title: stringProperty('标题，可省略'),
      summary: stringProperty('描述，可省略'),
      versionId: stringProperty('版本 ID，可省略'),
      businessUnitId: stringProperty('业务单元 ID，可省略'),
      priority: stringProperty('优先级，可省略'),
      refineStatus: stringProperty('完善状态，可省略'),
      deliveryStatus: stringProperty('交付状态，可省略'),
      designStatus: stringProperty('设计状态，可省略')
    }, ['id']),
    write: true,
    execute: (db, args) => db.updateRequirement(String(args.id || ''), {
      title: args.title ? String(args.title) : undefined,
      summary: args.summary ? String(args.summary) : undefined,
      versionId: args.versionId ? String(args.versionId) : undefined,
      businessUnitId: args.businessUnitId ? String(args.businessUnitId) : undefined,
      priority: args.priority ? String(args.priority) : undefined,
      refineStatus: args.refineStatus ? String(args.refineStatus) : undefined,
      deliveryStatus: args.deliveryStatus ? String(args.deliveryStatus) : undefined,
      designStatus: args.designStatus ? String(args.designStatus) : undefined
    })
  },
  {
    name: 'workbench_delete_requirement',
    description: '删除需求及其需求点与文档关联。执行模式需沙箱确认。',
    parameters: objectSchema({ id: stringProperty('需求 ID') }, ['id']),
    write: true,
    confirmation: 'P0',
    execute: (db, args) => {
      db.deleteRequirement(String(args.id || ''))
      return { deleted: true, id: String(args.id || '') }
    }
  },
  {
    name: 'workbench_add_requirement_point',
    description: '为需求新增需求点。执行模式需沙箱确认。',
    parameters: objectSchema({
      requirementId: stringProperty('需求 ID'),
      title: stringProperty('需求点标题'),
      detail: stringProperty('说明，可省略')
    }, ['requirementId', 'title']),
    write: true,
    execute: (db, args) => db.addRequirementPoint(String(args.requirementId || ''), String(args.title || ''), String(args.detail || ''))
  },
  {
    name: 'workbench_update_requirement_point',
    description: '更新需求点标题、说明或状态。执行模式需沙箱确认。',
    parameters: objectSchema({
      id: stringProperty('需求点 ID'),
      title: stringProperty('标题，可省略'),
      detail: stringProperty('说明，可省略'),
      status: stringProperty('状态，可省略')
    }, ['id']),
    write: true,
    execute: (db, args) => db.updateRequirementPoint(String(args.id || ''), {
      title: args.title ? String(args.title) : undefined,
      detail: args.detail ? String(args.detail) : undefined,
      status: args.status ? String(args.status) : undefined
    })
  },
  {
    name: 'workbench_delete_requirement_point',
    description: '删除需求点。执行模式需沙箱确认。',
    parameters: objectSchema({ id: stringProperty('需求点 ID') }, ['id']),
    write: true,
    confirmation: 'P0',
    execute: (db, args) => db.deleteRequirementPoint(String(args.id || ''))
  },
  {
    name: 'workbench_link_requirement_document',
    description: '关联或取消关联需求与项目文档。执行模式需沙箱确认。',
    parameters: objectSchema({
      requirementId: stringProperty('需求 ID'),
      documentId: stringProperty('文档 ID'),
      linked: { type: 'boolean', description: 'true 关联，false 取消关联' }
    }, ['requirementId', 'documentId']),
    write: true,
    execute: (db, args) => db.setRequirementDocument(String(args.requirementId || ''), String(args.documentId || ''), args.linked !== false)
  },
  {
    name: 'workbench_create_document',
    description: '在当前项目创建项目文档；生成的设计类文档默认按业务单元 / 版本归类到项目文档目录。执行模式需沙箱确认。',
    parameters: objectSchema({
      title: stringProperty('文档标题'),
      type: stringProperty('类型，例如 会议 / 需求 / 规则 / 文档'),
      content: stringProperty('Markdown 正文'),
      status: stringProperty('状态，可省略'),
      folderId: stringProperty('文件夹 ID，可省略'),
      businessUnitId: stringProperty('业务单元 ID，可省略（默认当前版本所属业务单元）'),
      versionId: stringProperty('版本 ID，可省略（默认当前版本）')
    }, ['title']),
    write: true,
    execute: (db, args) => db.createDocument(db.getProject().id, {
      title: String(args.title || ''),
      type: String(args.type || '文档'),
      content: String(args.content || ''),
      status: String(args.status || '草稿'),
      folderId: args.folderId ? String(args.folderId) : null,
      businessUnitId: args.businessUnitId ? String(args.businessUnitId) : null,
      versionId: args.versionId ? String(args.versionId) : null,
      autoClassify: true
    })
  },
  {
    name: 'workbench_update_document',
    description: '更新文档标题、类型、状态、正文、目录或启用状态。执行模式需沙箱确认。',
    parameters: objectSchema({
      id: stringProperty('文档 ID'),
      title: stringProperty('标题，可省略'),
      type: stringProperty('类型，可省略'),
      status: stringProperty('状态，可省略'),
      content: stringProperty('正文，可省略'),
      folderId: stringProperty('文件夹 ID，可省略'),
      enabled: { type: 'boolean', description: '是否启用，可省略' }
    }, ['id']),
    write: true,
    execute: (db, args) => db.updateDocument(String(args.id || ''), {
      title: args.title ? String(args.title) : undefined,
      type: args.type ? String(args.type) : undefined,
      status: args.status ? String(args.status) : undefined,
      content: args.content !== undefined ? String(args.content) : undefined,
      folderId: args.folderId !== undefined ? String(args.folderId || '') || null : undefined,
      enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined
    })
  },
  {
    name: 'workbench_delete_document',
    description: '删除项目文档并移除需求关联。执行模式需沙箱确认。',
    parameters: objectSchema({ id: stringProperty('文档 ID') }, ['id']),
    write: true,
    confirmation: 'P0',
    execute: (db, args) => {
      db.deleteDocument(String(args.id || ''))
      return { deleted: true, id: String(args.id || '') }
    }
  },
  {
    name: 'workbench_create_folder',
    description: '创建项目文档文件夹。执行模式需沙箱确认。',
    parameters: objectSchema({
      name: stringProperty('文件夹名称'),
      parentId: stringProperty('父文件夹 ID，可省略')
    }, ['name']),
    write: true,
    execute: (db, args) => db.createDocumentFolder(db.getProject().id, {
      name: String(args.name || ''),
      parentId: args.parentId ? String(args.parentId) : null
    })
  },
  {
    name: 'workbench_generate_brp',
    description: '为当前版本（或指定版本）生成纯文字 BRP 草稿并同步到项目文档；会先对照已有功能与原逻辑（As-Is）再写版本范围。执行模式需沙箱确认。',
    parameters: objectSchema({ versionId: stringProperty('版本 ID，可省略') }),
    write: true,
    execute: (db, args) => {
      const project = db.getProject()
      const versionId = String(args.versionId || '') || undefined
      return db.generateBrp(project.id, versionId)
    }
  },
  {
    name: 'workbench_save_brp',
    description: '写入或更新版本 BRP 的标题与纯文字正文，并同步到项目文档。执行模式需沙箱确认。',
    parameters: objectSchema({
      versionId: stringProperty('版本 ID，可省略'),
      title: stringProperty('标题，可省略'),
      content: stringProperty('BRP 正文')
    }, ['content']),
    write: true,
    execute: (db, args) => db.saveBrp(db.getProject().id, args.versionId ? String(args.versionId) : undefined, {
      title: args.title ? String(args.title) : undefined,
      content: String(args.content || '')
    })
  },
  {
    name: 'workbench_generate_prototype',
    description: '在版本级原型基础上，仅为指定需求新增/更新其原型页面，保留其他需求的原型页面；不整体重建版本原型。生成时会匹配已有功能并依据前端代码库设计基线进行风格自检迭代。执行模式需沙箱确认。',
    parameters: objectSchema({ requirementId: stringProperty('需求 ID') }, ['requirementId']),
    write: true,
    execute: (db, args, context) => {
      const selected = context?.requirementId || ''
      const requested = String(args.requirementId || '')
      if (selected && requested && selected !== requested) {
        throw new Error('当前上下文已选择其他需求，只能新增当前需求的原型页面')
      }
      const requirementId = selected || requested
      if (!requirementId) throw new Error('请先选择需求')
      return db.generateRequirementPrototype(requirementId, { incremental: true })
    }
  },
  {
    name: 'workbench_check_version_risks',
    description: '检测当前版本与未上线版本之间的需求冲突、重复建设与跨版本风险，输出风险项和风险报告。执行模式需沙箱确认。',
    parameters: objectSchema({ versionId: stringProperty('版本 ID，可省略') }),
    write: true,
    execute: (db, args) => {
      const project = db.getProject()
      const versionId = String(args.versionId || '') || db.listVersions(project.id).find((version) => version.isCurrent)?.id || ''
      if (!versionId) throw new Error('当前项目没有版本')
      return db.generateVersionRisks(project.id, versionId)
    }
  },
  {
    name: 'workbench_generate_prd',
    description: '为版本生成 PRD 草稿；会先对照已有功能与原逻辑与前端设计基线。若已存在则返回现有 PRD。执行模式需沙箱确认。',
    parameters: objectSchema({ versionId: stringProperty('版本 ID，可省略') }),
    write: true,
    execute: (db, args) => {
      const project = db.getProject()
      const versionId = String(args.versionId || '') || db.listVersions(project.id).find((version) => version.isCurrent)?.id || ''
      if (!versionId) throw new Error('当前项目没有版本')
      return db.generatePrd(project.id, versionId)
    }
  },
  {
    name: 'workbench_save_prd',
    description: '写入或更新版本 PRD 的标题、版本号和章节。执行模式需沙箱确认。',
    parameters: objectSchema({
      versionId: stringProperty('版本 ID'),
      title: stringProperty('PRD 标题，可省略'),
      version: stringProperty('文档版本，可省略'),
      sections: {
        type: 'array',
        description: 'PRD 章节数组',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            body: { type: 'string' }
          },
          required: ['title', 'body']
        }
      }
    }, ['versionId', 'sections']),
    write: true,
    execute: (db, args) => db.savePrd(db.getProject().id, String(args.versionId || ''), {
      title: args.title ? String(args.title) : undefined,
      version: args.version ? String(args.version) : undefined,
      sections: Array.isArray(args.sections)
        ? (args.sections as Array<{ id?: string; title?: string; body?: string }>).map((section, index) => ({
            id: section.id || `s-${index + 1}`,
            title: section.title || `章节 ${index + 1}`,
            body: section.body || ''
          }))
        : []
    })
  }
]

export function getWorkbenchTool(name: string): WorkbenchTool | undefined {
  return WORKBENCH_TOOLS.find((tool) => tool.name === name)
}

export async function executeWorkbenchTool(
  db: WorkspaceDatabase,
  name: string,
  args: Record<string, unknown>,
  context?: WorkbenchToolContext
): Promise<unknown> {
  const tool = getWorkbenchTool(name)
  if (!tool) throw new Error(`未知工作台工具：${name}`)
  return tool.execute(db, args, context)
}
