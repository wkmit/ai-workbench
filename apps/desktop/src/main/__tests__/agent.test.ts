import { describe, expect, it } from 'vitest'
import type { FlowCard, ModelConfig, ProjectSummary, RequirementSummary } from '../../shared/types'
import { runAgent } from '../legacy/agent'

const project: ProjectSummary = {
  id: 'p1',
  name: '华东汽配 · 审计工作台',
  short: '华东汽配',
  summary: '审计记录整理与受控导出。',
  stage: '方案验证',
  progress: 64,
  color: '#0b7285'
}

const requirements: RequirementSummary[] = [{
  id: 'req1',
  projectId: 'p1',
  title: '审计记录整理与受控导出',
  summary: '整理审计记录并按权限导出。',
  versionLabel: 'v1.2',
  priority: 'P1',
  refineStatus: '已完善',
  deliveryStatus: '已产出'
}]

const flow: FlowCard = {
  id: 'flow1',
  title: '审计导出审批流程',
  summary: '提交申请后进入内控审批。',
  steps: [
    { id: 's1', position: 0, label: '提交申请', kind: 'start', note: '选择范围' },
    { id: 's2', position: 1, label: '内控审批', kind: 'approval', note: '审批' },
    { id: 's3', position: 2, label: '水印下载', kind: 'end', note: '下载' }
  ]
}

const demoConfig: ModelConfig = {
  provider: 'demo',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  hasApiKey: false
}

describe('runAgent', () => {
  it('runs execute, plan and qa graphs with distinct behaviors', async () => {
    const execute = await runAgent(
      { mode: 'execute', text: '生成版本 PRD', sessionId: 's', project, requirements, modelConfig: demoConfig },
      requirements,
      [flow]
    )
    expect(execute.text).toContain('执行模式')
    expect(execute.sandboxItem).toBeUndefined()

    const plan = await runAgent(
      { mode: 'plan', text: '规划版本 PRD 的生成步骤', sessionId: 's', project, requirements, modelConfig: demoConfig },
      requirements,
      [flow]
    )
    expect(plan.text).toContain('计划模式')
    expect(plan.sandboxItem).toBeUndefined()

    const qa = await runAgent(
      { mode: 'qa', text: '导出审批流程是什么？', sessionId: 's', project, requirements, modelConfig: demoConfig },
      requirements,
      [flow]
    )
    expect(qa.text).toContain('提交申请')
    expect(qa.citations).toContain('flow')
  })

  it('respects optional version and requirement context', async () => {
    const second: RequirementSummary = {
      ...requirements[0],
      id: 'req2',
      title: '导出字段清单',
      versionLabel: 'v1.3',
      priority: 'P2'
    }
    const plan = await runAgent(
      {
        mode: 'plan',
        text: '规划字段清单',
        sessionId: 's',
        project,
        requirements: [requirements[0], second],
        context: { versionId: 'v13', versionLabel: 'v1.3', requirementId: 'req2' },
        modelConfig: demoConfig
      },
      [requirements[0], second],
      [flow]
    )
    expect(plan.text).toContain('v1.3')
    expect(plan.text).toContain('req2 导出字段清单')
  })
})
