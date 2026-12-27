import path from 'node:path'
import type { WorkspaceManager } from './workspace'
import { activeModelApiKey, hydrateModelConfig } from './modelConfigRuntime'
import { pythonRequest } from './pythonSidecar'

export function startWorkflowScheduler(manager: WorkspaceManager): () => void {
  let running = false
  const tick = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      if (!manager.getCurrent()) return
      const db = manager.getDb()
      const secrets = manager.getSecrets()
      const modelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
      if (modelConfig.provider !== 'demo' && modelConfig.provider !== 'ollama' && !modelConfig.hasApiKey) return
      const apiKey = activeModelApiKey(modelConfig, secrets)
      const py = await pythonRequest<{ ok?: boolean; ran?: string[] }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'workflow_scheduler_tick',
        { config: modelConfig, apiKey }, 600000
      )
      if (py?.ok) return
      // No TS fallback: workflow execution is Python-owned. The next 30s tick retries sidecar absence.
    } catch {
      // 未打开工作空间或当前模型不可用时，调度器保持静默。
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => { void tick() }, 30_000)
  void tick()
  return () => clearInterval(timer)
}
