import type { AgentUsage, ModelConfig, WorkflowDefinition, WorkflowRun, WorkflowRunStep } from '../../shared/types'
import { chatCompletion, estimateUsageCost } from '../aiClient'
import type { WorkspaceDatabase } from '../db'

export async function runWorkflow(
  db: WorkspaceDatabase,
  workflow: WorkflowDefinition,
  input: string,
  modelConfig: ModelConfig,
  apiKey: string | undefined
): Promise<{ run: WorkflowRun; usage: AgentUsage }> {
  if (!workflow.enabled) throw new Error('工作流已停用')
  if (!input.trim()) throw new Error('请输入工作流输入')
  const steps = workflow.steps.length ? workflow.steps : [workflow.name]
  const logs: WorkflowRunStep[] = []
  let previous = ''
  let usage: AgentUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCost: 0,
    cachedPromptTokens: 0,
    cacheWriteTokens: 0,
    cacheReported: true
  }
  for (const step of steps) {
    let output = ''
    if (modelConfig.provider === 'demo') {
      output = `[演示] 已完成步骤「${step}」，基于输入与上一步产出继续推进。`
    } else {
      let response: Awaited<ReturnType<typeof chatCompletion>> | undefined
      let lastError: unknown
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          response = await chatCompletion(
            modelConfig,
            apiKey,
            [
              {
                role: 'system',
                content: `你是 AI 工作台的工作流执行助手。工作流：${workflow.name}\n${workflow.description}\n只完成当前步骤，输出简洁结果。`
              },
              {
                role: 'user',
                content: `用户输入：${input}\n\n当前步骤：${step}\n\n上一步输出：${previous || '无'}\n\n请输出当前步骤结果。`
              }
            ],
            []
          )
          break
        } catch (error) {
          lastError = error
        }
      }
      if (!response) throw lastError instanceof Error ? lastError : new Error('工作流步骤执行失败')
      output = response.content || '（无输出）'
      const stepUsage = {
        ...response.usage,
        estimatedCost: estimateUsageCost(response.usage, modelConfig)
      }
      usage = {
        promptTokens: usage.promptTokens + stepUsage.promptTokens,
        completionTokens: usage.completionTokens + stepUsage.completionTokens,
        totalTokens: usage.totalTokens + stepUsage.totalTokens,
        estimatedCost: Number((usage.estimatedCost + stepUsage.estimatedCost).toFixed(6)),
        cachedPromptTokens: (usage.cachedPromptTokens || 0) + (stepUsage.cachedPromptTokens || 0),
        cacheWriteTokens: (usage.cacheWriteTokens || 0) + (stepUsage.cacheWriteTokens || 0),
        cacheReported: (usage.cacheReported ?? usage.promptTokens === 0) && stepUsage.cacheReported === true
      }
    }
    logs.push({ step, output })
    previous = output
  }
  const run = db.createWorkflowRun(workflow.projectId, workflow.id, workflow.name, input, previous, logs, 'completed')
  if (usage.totalTokens > 0) {
    db.recordModelUsage(workflow.projectId, null, modelConfig.provider, modelConfig.model, usage.promptTokens, usage.completionTokens, usage.estimatedCost, {
      cachedPromptTokens: usage.cachedPromptTokens || 0,
      cacheWriteTokens: usage.cacheWriteTokens || 0,
      cacheReported: usage.cacheReported === true
    })
  }
  return { run, usage }
}
