import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgent } from '../legacy/agent'
import { WorkspaceDatabase } from '../db'
import { executeWorkbenchTool, getWorkbenchTool } from '../tools'
import { extractExplicitRequirementNos, normalizeRequirementNo } from '../../shared/requirementNumbers'

const tempDirs: string[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-requirement-intake-'))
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

describe('requirement intake', () => {
  it('normalizes explicit business requirement numbers and detects multiple codes in one message', () => {
    expect(normalizeRequirementNo('  req-001  ')).toBe('REQ-001')
    expect(normalizeRequirementNo('需求号：ＡＢ-０１２')).toBe('AB-012')
    expect(normalizeRequirementNo('#1.2、')).toBe('1.2')
    expect(normalizeRequirementNo('REQ 008')).toBe('REQ-008')
    expect(normalizeRequirementNo('')).toBeUndefined()
    expect(normalizeRequirementNo('REQ@001')).toBeUndefined()
    expect(normalizeRequirementNo('x'.repeat(33))).toBeUndefined()
    expect(extractExplicitRequirementNos('请新增 REQ-101、req-102 和 SRS-7.2，以及普通数字 2026 和版本 v1.2'))
      .toEqual(['REQ-101', 'REQ-102', 'SRS-7.2'])
    expect(extractExplicitRequirementNos('需求号：1、需求号：2，共 2 个需求')).toEqual(['1', '2'])
    expect(extractExplicitRequirementNos('新增需求：经销商信息维护、经销商账户维护')).toEqual([])
    const batch = getWorkbenchTool('workbench_create_requirements_batch')
    expect(batch?.write).toBe(true)
    expect(JSON.stringify(batch?.parameters)).toContain('requirementNo')
    expect(JSON.stringify(batch?.parameters)).toContain('points')
  })

  it('stores a provided requirement number alongside the internal id and keeps it unique per project', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '需求号项目' })
      const version = db.listVersions(project.id)[0]
      const unit = db.listBusinessUnits(project.id)[0]
      const created = db.createRequirement(project.id, {
        title: '经销商信息维护',
        summary: '维护集团与网点经销商信息',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1',
        requirementNo: 'req-101'
      })
      expect(created.id).toMatch(/^req-/)
      expect(created.requirementNo).toBe('REQ-101')
      expect(db.listRequirements(project.id)[0]).toMatchObject({ id: created.id, requirementNo: 'REQ-101' })
      expect(() => db.createRequirement(project.id, {
        title: '重复需求号',
        summary: 'x',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1',
        requirementNo: 'REQ-101'
      })).toThrow('已存在')
      expect(() => db.createRequirement(project.id, {
        title: '非法需求号',
        summary: 'x',
        versionId: version.id,
        businessUnitId: unit.id,
        priority: 'P1',
        requirementNo: 'REQ@101'
      })).toThrow('需求号格式无效')

      const other = db.createProject({ name: '另一个需求号项目' })
      const otherVersion = db.listVersions(other.id)[0]
      const otherUnit = db.listBusinessUnits(other.id)[0]
      expect(db.createRequirement(other.id, {
        title: '另一个项目允许同号',
        summary: 'x',
        versionId: otherVersion.id,
        businessUnitId: otherUnit.id,
        priority: 'P1',
        requirementNo: 'REQ-101'
      }).requirementNo).toBe('REQ-101')

      const serialized = db.exportProject(project.id)
      const imported = db.importProject(serialized)
      expect(db.listRequirements(imported.id).map((item) => item.requirementNo)).toEqual(['REQ-101'])
    } finally {
      db.close()
    }
  })

  it('creates multiple independent requirements with explicit numbers and points, and rolls back bad batches', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '批量需求项目' })
      const version = db.listVersions(project.id)[0]
      const result = await executeWorkbenchTool(db, 'workbench_create_requirements_batch', {
        requirements: [
          {
            requirementNo: 'REQ-101',
            title: '经销商信息维护',
            description: '维护经销商基础档案，区分集团和网点。',
            priority: 'P1',
            points: [
              { title: '经销商类型区分', detail: '支持集团与网点两级经销商，待确认层级关系。' },
              { title: '经销商基础资料维护', detail: '新增、编辑、查询、停用基础资料。' }
            ]
          },
          {
            requirementNo: 'REQ-102',
            title: '经销商账户维护',
            description: '为经销商维护账户信息，支持不同币种。',
            points: [
              { title: '多币种账户', detail: '同一经销商可维护多个币种账户。' },
              { title: '账户状态管理', detail: '启用、停用账户并保留审计记录。' }
            ]
          }
        ]
      }) as { count: number; requirements: Array<{ id: string; requirementNo: string; requirementNoSource: string; points: Array<{ title: string }> }> }
      expect(result.count).toBe(2)
      expect(result.requirements.map((item) => item.requirementNo)).toEqual(['REQ-101', 'REQ-102'])
      expect(result.requirements.every((item) => item.requirementNoSource === 'provided')).toBe(true)
      expect(result.requirements.map((item) => item.points.length)).toEqual([2, 2])
      expect(result.requirements.map((item) => item.id).every((id) => /^req-/.test(id))).toBe(true)
      const stored = db.listRequirements(project.id)
      expect(stored).toHaveLength(2)
      expect(stored.map((item) => [item.requirementNo, item.title, item.pointCount])).toEqual([
        ['REQ-101', '经销商信息维护', 2],
        ['REQ-102', '经销商账户维护', 2]
      ])
      const firstDetail = db.getRequirementDetail(stored[0].id)
      expect(firstDetail.points.map((point) => point.title)).toEqual(['经销商类型区分', '经销商基础资料维护'])
      expect(firstDetail.points[0].detail).toContain('集团与网点')

      // A batch without user-provided numbers still yields separate auto-numbered requirements.
      const auto = await executeWorkbenchTool(db, 'workbench_create_requirements_batch', {
        versionId: version.id,
        requirements: [
          { title: '自动判断需求一', description: '第一项独立需求', points: [{ title: '需求点 A' }] },
          { title: '自动判断需求二', description: '第二项独立需求', points: [{ title: '需求点 B' }] }
        ]
      }) as { count: number; requirements: Array<{ requirementNo: string; requirementNoSource: string }> }
      expect(auto.count).toBe(2)
      expect(auto.requirements.every((item) => item.requirementNo === '' && item.requirementNoSource === 'auto-id')).toBe(true)
      const beforeBadBatches = db.listRequirements(project.id).length

      // Missing points must fail instead of creating a requirement without understanding its description.
      await expect(executeWorkbenchTool(db, 'workbench_create_requirements_batch', {
        requirements: [{ requirementNo: 'REQ-301', title: '缺少需求点', description: '描述' }]
      })).rejects.toThrow('缺少需求点')
      expect(db.listRequirements(project.id)).toHaveLength(beforeBadBatches)

      // Duplicate explicit number inside one batch rolls back the whole transaction.
      await expect(executeWorkbenchTool(db, 'workbench_create_requirements_batch', {
        requirements: [
          { requirementNo: 'REQ-401', title: '第一条', description: '描述一', points: [{ title: '点一' }] },
          { requirementNo: 'req-401', title: '第二条', description: '描述二', points: [{ title: '点二' }] }
        ]
      })).rejects.toThrow('已存在')
      expect(db.listRequirements(project.id)).toHaveLength(beforeBadBatches)

      // A legacy single-create call that still contains several explicit numbers is rejected
      // and told to use the batch tool, preventing silent merging by a model.
      await expect(executeWorkbenchTool(db, 'workbench_create_requirement', {
        title: 'REQ-501 与 REQ-502 合并需求',
        summary: '两个独立需求被错误合并'
      })).rejects.toThrow('workbench_create_requirements_batch')
      expect(db.listRequirements(project.id)).toHaveLength(beforeBadBatches)
    } finally {
      db.close()
    }
  })

  it('injects the batch-intake rule and explicit requirement-number reminder into the append-only prompt', async () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '需求录入提示项目' })
      const session = db.createSession(project.id, 'execute')
      const result = await runAgent({
        mode: 'execute',
        text: '新增需求：REQ-101 经销商信息维护：集团与网点档案；REQ-102 经销商账户维护：支持多币种。',
        sessionId: session.id,
        project,
        requirements: [],
        modelConfig: { provider: 'demo', baseUrl: 'http://localhost', model: 'demo', hasApiKey: false },
        apiKey: undefined
      }, [], [], {
        db,
        transcript: [],
        history: db.listSessionMessagesAfter(session.id, null),
        memoryLayers: { settings: '', project: '', version: '', session: '' },
        onTranscript: (messages) => db.setSessionTranscript(session.id, messages)
      })
      expect(result.text).toContain('执行模式')
      const transcript = db.getSessionTranscript(session.id) || []
      const modeLayer = transcript.find((message) => message.transcriptLayer === 'mode')
      expect(modeLayer?.content).toContain('workbench_create_requirements_batch')
      expect(modeLayer?.content).toContain('requirementNo')
      expect(modeLayer?.content).toContain('需求点')
      const queryLayer = transcript.find((message) => message.transcriptLayer === 'query')
      expect(queryLayer?.content).toContain('REQ-101')
      expect(queryLayer?.content).toContain('REQ-102')
      expect(queryLayer?.content).toContain('不得合并')
    } finally {
      db.close()
    }
  })
})
