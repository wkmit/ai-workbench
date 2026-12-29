import { BrowserWindow, app, clipboard, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron'
import AdmZip from 'adm-zip'
import { autoUpdater } from 'electron-updater'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import mammoth from 'mammoth'
import type {
  AgentContextSelection,
  AgentMode,
  AgentStreamEvent,
  AppUpdateEvent,
  AppUpdateResult,
  BootstrapData,
  CodeRepository,
  CodeRepositoryInput,
  CodeRepositoryLoadJob,
  CodeRepositoryUpdateInput,
  DeliveryExportFormat,
  DeliveryGenerationResult,
  DeliveryTemplateImportInput,
  DeliveryTemplateLibrary,
  DocumentExportResult,
  DocumentSummary,
  ModelProfile,
  ModelConfig,
  MemorySettings,
  ModelProvider,
  AgentToolResultRecord,
  PendingAgentAction,
  PausedTurnRecord,
  PausedTurnState,
  PrdScreenshot,
  SendMessageResult,
  VaultOpenResult
} from '../shared/types'
import type { runAgent } from './legacy/agent'
import type { runWorkflow } from './legacy/workflowRunner'
import { chatCompletion, estimateUsageCost, listModels, testModelConnection } from './aiClient'
import { diffRepositoryMemory, listRepositoryBranches, repositoryMemoryParts, scanCodeRepository, syncCodeRepository } from './codeIndex'
import { describeExistingFeatureMatch } from './projectIntelligence'
import type { WorkspaceDatabase } from './db'
import { shouldArchiveRequirementQa } from './db'
import { reindexKnowledge, searchKnowledge } from './knowledge'
import { McpToolError } from './mcpError'
import type { McpManager } from './legacy/mcp'
import { activeModelApiKey, hydrateModelConfig } from './modelConfigRuntime'
import { captureVersionPrdScreenshots } from './prdScreenshots'
import { decryptLocalSecret, encryptLocalSecret, LEGACY_CREDENTIAL_REF } from './secrets'
import { VaultFillServer } from './vaultFillServer'
import { onPythonSidecarEvent, pythonRequest, sendPythonHostResponse } from './pythonSidecar'
import { compareVersions } from './version'
import { WorkspaceManager } from './workspace'
import { parseSkillUpload } from './skillParser'
import {
  buildBrpMessages,
  buildGenerationContext,
  buildLocalBrpDraft,
  buildLocalPrdDraft,
  buildPrdMessages,
  confirmDeliveryArtifact,
  deliveryArtifactDigest,
  deliveryModelSummary,
  getDeliveryOverview,
  parseBrpStructuredSections,
  parseModelPrd,
  preflightBrpDraft,
  preflightPrdDraft,
  requirementsForVersion,
  structuredFieldsFromMarkdown,
  stripModelMarkdownFence
} from './deliverySpec'
import { buildSemanticReviewMessages, parseSemanticReviewResult, saveSemanticReview } from './deliveryReview'
import { buildExportContent, writeDocumentExport, type ExportImage } from './documentExport'
import {
  acceptTemplateOptimization,
  activateDeliveryTemplate,
  dismissTemplateOptimization,
  getActiveDeliveryTemplate,
  getEffectiveBrpTemplate,
  importDeliveryTemplate,
  listDeliveryTemplateLibrary,
  proposeTemplateOptimization
} from './deliveryTemplates'

interface SaveModelConfigInput {
  provider: ModelProvider
  baseUrl: string
  model: string
  apiKey?: string
  clearApiKey?: boolean
  profileId?: string
  profiles?: Array<Omit<ModelProfile, 'hasApiKey'> & { apiKey?: string; clearApiKey?: boolean }>
  inputPricePer1M?: number
  outputPricePer1M?: number
  cacheHitInputPricePer1M?: number
  cacheWriteInputPricePer1M?: number
  contextWindow?: number
  maxToolIterations?: number
  models?: import('../shared/types').ModelOption[]
  selectedModelId?: string
}

export function registerIpc(manager: WorkspaceManager): void {
  const requirePython = <T>(value: T | null | undefined, area: string): T => {
    if (value === null || value === undefined) throw new Error(`Python ${area}服务不可用`)
    return value
  }
  onPythonSidecarEvent(({ event, payload }) => {
    if (event === 'agent:mcp_call') {
      const call = (payload || {}) as {
        requestId?: string; serverId?: string; toolName?: string; args?: Record<string, unknown>
      }
      if (!call.requestId) return
      sendPythonHostResponse(call.requestId, {
        ok: false, error: 'MCP 连接由 Python 管理；未找到本地连接，请重新连接后再试',
        errorCode: 'MCP_SERVER_UNAVAILABLE', retryScope: 'next_turn'
      })
      return
    }
    if (event === 'vault:decrypt') {
      const request = (payload || {}) as { requestId?: string; encrypted?: string }
      if (!request.requestId) return
      void (async () => {
        try {
          const password = decryptLocalSecret(String(request.encrypted || ''))
          sendPythonHostResponse(request.requestId!, { ok: true, password })
        } catch (error) {
          sendPythonHostResponse(request.requestId!, {
            ok: false, error: error instanceof Error ? error.message : '密码解密失败'
          })
        }
      })()
      return
    }
    if (!event.startsWith('agent:')) return
    const data = (payload || {}) as {
      sessionId?: string; text?: string; name?: string; status?: string
    }
    if (typeof data.sessionId !== 'string' || !data.sessionId) return
    const streamEvent: AgentStreamEvent | null = event === 'agent:token'
      ? { sessionId: data.sessionId, type: 'token', text: data.text || '' }
      : event === 'agent:status'
        ? { sessionId: data.sessionId, type: 'status', text: data.text || '' }
        : event === 'agent:tool'
          ? {
              sessionId: data.sessionId, type: 'tool', toolName: data.name || '',
              toolStatus: data.status as 'running' | 'done' | 'sandbox' | 'error'
            }
          : null
    if (!streamEvent) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('control:stream', streamEvent)
    }
  })
  const vaultFillServer = new VaultFillServer(manager)
  const activeControllers = new Map<string, AbortController>()
  const pendingRepositoryUpdates = new Map<string, { branches: Array<{ branch: string; commit: string; index: Awaited<ReturnType<typeof scanCodeRepository>> }> }>()
  const assertStringArg = (value: unknown, name: string, max = 8192): void => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`参数 ${name} 必须是非空字符串`)
    if (value.length > max) throw new Error(`参数 ${name} 过长`)
  }
  const assertPlainObjectArg = (value: unknown, name: string): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`参数 ${name} 必须是对象`)
  }
  const assertMcpConfigArg = (value: unknown): void => {
    assertPlainObjectArg(value, 'MCP 配置')
    const input = value as Record<string, unknown>
    if (input.transport !== undefined && !['stdio', 'sse', 'http'].includes(String(input.transport))) throw new Error('不支持的 MCP 传输方式')
    if (input.command !== undefined) assertStringArg(input.command, 'MCP 命令', 4096)
    if (input.args !== undefined && (!Array.isArray(input.args) || input.args.some((item) => typeof item !== 'string'))) throw new Error('MCP args 必须是字符串数组')
    if (input.env !== undefined) {
      assertPlainObjectArg(input.env, 'MCP env')
      if (Object.values(input.env as Record<string, unknown>).some((item) => typeof item !== 'string')) throw new Error('MCP env 值必须是字符串')
    }
  }
  /**
   * Runtime validation for high-risk channels. The TypeScript signatures are
   * compile-time only; these guards are the trust boundary for IPC input.
   */
  const argValidators: Record<string, (args: unknown[]) => void> = {
    'workspace:openRecent': ([value]) => assertStringArg(value, 'workspacePath', 4096),
    'workspace:initializeAt': ([value]) => assertStringArg(value, 'workspacePath', 4096),
    'mcp:create': ([value]) => assertMcpConfigArg(value),
    'mcp:update': ([id, value]) => { assertStringArg(id, 'id'); assertMcpConfigArg(value) },
    'mcp:connect': ([id]) => assertStringArg(id, 'id'),
    'mcp:callTool': ([serverId, toolName, args]) => {
      assertStringArg(serverId, 'serverId')
      assertStringArg(toolName, 'toolName', 512)
      assertPlainObjectArg(args, 'args')
    },
    'model:test': ([value]) => assertPlainObjectArg(value, '模型测试参数'),
    'model:listModels': ([value]) => assertPlainObjectArg(value, '模型列表参数'),
    'model:saveConfig': ([value]) => assertPlainObjectArg(value, '模型配置'),
    'repositories:branches': ([value]) => assertPlainObjectArg(value, '代码库源'),
    'repositories:create': ([value]) => assertPlainObjectArg(value, '代码库'),
    'repositories:update': ([id, value]) => { assertStringArg(id, 'id'); assertPlainObjectArg(value, '代码库') },
    'sandbox:confirm': ([id]) => assertStringArg(id, 'id'),
    'sandbox:setStatus': ([id, status]) => {
      assertStringArg(id, 'id')
      if (!['pending', 'archived', 'discarded'].includes(String(status))) throw new Error('无效的沙箱状态')
    }
  }

  const isTrustedRendererEvent = (event: Electron.IpcMainInvokeEvent): boolean => {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame) return false
    const url = frame.url || ''
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (devUrl) {
      try {
        const dev = new URL(devUrl)
        const current = new URL(url)
        if (current.origin === dev.origin) return true
      } catch {
        // Fall through to the packaged file check.
      }
    }
    if (!url.startsWith('file://')) return false
    try {
      const pathname = fileURLToPath(url.split('#')[0].split('?')[0])
      return pathname.replace(/\\/g, '/').endsWith('/out/renderer/index.html')
    } catch {
      return false
    }
  }

  /**
   * Single entry point for privileged IPC: rejects non-main-frame / foreign
   * renderer senders and validates high-risk arguments before any handler runs.
   */
  const nativeIpcHandle = ipcMain.handle.bind(ipcMain)
  const guardedHandle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void => {
    nativeIpcHandle(channel, (event, ...args) => {
      if (!isTrustedRendererEvent(event)) throw new Error(`IPC 拒绝：不可信来源（${channel}）`)
      argValidators[channel]?.(args)
      return listener(event, ...args)
    })
  }
  // Route every subsequent ipcMain.handle(...) registration in this module
  // through the guard above without touching each channel individually.
  ;(ipcMain as unknown as { handle: typeof guardedHandle }).handle = guardedHandle

  const refreshProjectMemorySafe = async (db: WorkspaceDatabase, projectId: string): Promise<void> => {
    try {
      const py = await pythonRequest<{ items?: unknown }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'refresh_project_memory', { projectId }, 60000
      )
      if (!py || !Array.isArray(py.items)) throw new Error('Python project memory refresh returned no items')
    } catch (error) {
      console.error('Project memory refresh failed:', error)
    }
  }

  const refreshVersionMemorySafe = async (db: WorkspaceDatabase, projectId: string, versionId: string): Promise<void> => {
    try {
      const py = await pythonRequest<{ items?: unknown }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'refresh_version_memory',
        { projectId, versionId }, 60000
      )
      if (!py || !Array.isArray(py.items)) throw new Error('Python version memory refresh returned no items')
    } catch (error) {
      console.error('Version memory refresh failed:', error)
    }
  }

  const refreshAllVersionMemoriesSafe = async (db: WorkspaceDatabase, projectId: string): Promise<void> => {
    for (const version of db.listVersions(projectId)) await refreshVersionMemorySafe(db, projectId, version.id)
  }

  const refreshVersionArtifacts = async (db: WorkspaceDatabase, projectId: string, versionId: string, withRisks = true): Promise<void> => {
    await refreshProjectMemorySafe(db, projectId)
    await refreshVersionMemorySafe(db, projectId, versionId)
    if (!withRisks) return
    try {
      const py = await pythonRequest<{ risks?: unknown[] }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_generate_risks',
        { projectId, versionId }, 60000
      )
      if (!py || !Array.isArray(py.risks)) throw new Error('Python risk generation returned no risks')
      await refreshVersionMemorySafe(db, projectId, versionId)
    } catch (error) {
      console.error('Version risk refresh failed:', error)
    }
  }

  const refreshRequirementArtifacts = async (db: WorkspaceDatabase, requirementId: string): Promise<void> => {
    try {
      const detail = db.getRequirementDetail(requirementId)
      await refreshProjectMemorySafe(db, detail.projectId)
      const version = db.listVersions(detail.projectId).find((item) => item.label === detail.versionLabel)
      if (version) await refreshVersionArtifacts(db, detail.projectId, version.id)
    } catch (error) {
      console.error('Requirement memory refresh failed:', error)
    }
  }

  /** Turn-end session memory refresh: Python owns the write, TS fallback only on sidecar failure. */
  const refreshSessionMemorySafe = async (
    db: WorkspaceDatabase,
    projectId: string,
    sessionId: string,
    options: { versionId?: string | null; businessUnitId?: string | null } = {}
  ): Promise<void> => {
    try {
      const py = await pythonRequest<{ memory?: unknown }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'refresh_session_memory',
        {
          projectId, sessionId, versionId: options.versionId || null,
          businessUnitId: options.businessUnitId || null
        }, 15000
      )
      if (py?.memory) return
    } catch (error) {
      console.error('Python session memory refresh failed:', error)
    }
    console.error('Python session memory refresh failed')
  }

  /** Deterministic repository scan in Python; TS scanner is only the sidecar-failure fallback. */
  const scanRepositoryWithPython = async (
    db: WorkspaceDatabase,
    repositoryPath: string
  ): Promise<Awaited<ReturnType<typeof scanCodeRepository>>> => {
    const py = await pythonRequest<{ summary?: Awaited<ReturnType<typeof scanCodeRepository>> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'scan_code_repository',
      { path: repositoryPath }, 120000
    )
    return requirePython(py?.summary, '代码库扫描')
  }

  const syncRepositoryWithPython = async (
    db: WorkspaceDatabase,
    repository: CodeRepository,
    branch?: string
  ): Promise<Awaited<ReturnType<typeof syncCodeRepository>>> => {
    const py = await pythonRequest<{ result?: Awaited<ReturnType<typeof syncCodeRepository>> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'sync_code_repository',
      { repository, branch: branch ?? repository.branch, cachePath: path.join(db.getWorkspacePath(), '.workbench', 'code-repositories', repository.id) },
      300000
    )
    return requirePython(py?.result, '代码库同步')
  }

  const saveRepositoryIndexWithPython = async (
    db: WorkspaceDatabase,
    repositoryId: string,
    index: Awaited<ReturnType<typeof scanCodeRepository>>,
    branch?: string,
    commit?: string
  ): Promise<ReturnType<WorkspaceDatabase['saveCodeRepositoryIndex']>> => {
    const py = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['saveCodeRepositoryIndex']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'save_code_repository_index',
      { repositoryId, index, branch, commit: commit || '' }, 30000
    )
    return requirePython(py?.repository, '代码库索引')
  }

  const refreshCodeUnderstandingWithPython = async (
    db: WorkspaceDatabase,
    projectId: string
  ): Promise<ReturnType<WorkspaceDatabase['refreshCodeUnderstandingDocument']>> => {
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['refreshCodeUnderstandingDocument']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'code_understanding_refresh',
      { projectId }, 60000
    )
    if (py) return py.document ?? null
    throw new Error('Python 代码库理解服务不可用')
  }

  const reindexKnowledgeWithPython = async (
    db: WorkspaceDatabase,
    projectId: string
  ): Promise<ReturnType<WorkspaceDatabase['getKnowledgeStatus']>> => {
    const py = await pythonRequest<ReturnType<WorkspaceDatabase['getKnowledgeStatus']>>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'reindex_knowledge', { projectId }, 180000
    )
    return requirePython(py, '知识库重建')
  }

  ipcMain.handle('workspace:recent', () => manager.listRecent())
  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch
  }))
  let availableUpdateVersion: string | null = null
  let updateDownloaded = false
  let activeUpdateDownload: Promise<AppUpdateResult> | null = null
  const updaterErrorMessage = (caught: unknown): string => caught instanceof Error ? caught.message : '更新服务返回未知错误'
  const sendUpdateEvent = (event: AppUpdateEvent): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('app:update-event', event)
    }
  }
  const updaterGuard = (): AppUpdateResult | null => app.isPackaged
    ? null
    : { status: 'development', message: '开发模式不执行自动更新；请安装打包版后使用。' }

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('checking-for-update', () => sendUpdateEvent({ status: 'checking', message: '正在检查 GitHub Releases…' }))
  autoUpdater.on('update-available', (info) => {
    availableUpdateVersion = info.version
    sendUpdateEvent({ status: 'available', version: info.version, message: `发现新版本 ${info.version}（当前 ${app.getVersion()}）` })
  })
  autoUpdater.on('update-not-available', (info) => sendUpdateEvent({
    status: 'upToDate', version: info.version, message: `当前版本 ${app.getVersion()} 已是最新版本。`
  }))
  autoUpdater.on('download-progress', (progress) => sendUpdateEvent({
    status: 'downloading',
    version: availableUpdateVersion ?? undefined,
    percent: Math.min(100, Math.max(0, Math.round(progress.percent))),
    transferred: progress.transferred,
    total: progress.total
  }))
  autoUpdater.on('update-downloaded', (info) => {
    updateDownloaded = true
    availableUpdateVersion = info.version
    sendUpdateEvent({
      status: 'downloaded', version: info.version, percent: 100, message: `新版本 ${info.version} 已下载，重启并安装即可。`
    })
  })
  autoUpdater.on('error', (error) => sendUpdateEvent({
    status: 'error', message: updaterErrorMessage(error)
  }))

  const checkPackagedUpdate = async (): Promise<AppUpdateResult> => {
    try {
      const feedUrl = process.env['WORKBENCH_UPDATE_URL']?.trim()
      if (feedUrl) autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl })
      const result = await autoUpdater.checkForUpdates()
      if (!result) return { status: 'error', message: '更新服务没有返回版本信息。' }
      const latest = result.updateInfo.version
      if (compareVersions(latest, app.getVersion()) > 0) {
        availableUpdateVersion = latest
        return { status: 'available', version: latest, message: `发现新版本 ${latest}（当前 ${app.getVersion()}）` }
      }
      availableUpdateVersion = null
      return { status: 'upToDate', version: app.getVersion(), message: `当前版本 ${app.getVersion()} 已是最新版本。` }
    } catch (caught) {
      const message = updaterErrorMessage(caught)
      sendUpdateEvent({ status: 'error', message })
      return { status: 'error', message: `检查更新失败：${message}` }
    }
  }

  ipcMain.handle('app:checkUpdate', async (): Promise<AppUpdateResult> => updaterGuard() ?? checkPackagedUpdate())
  ipcMain.handle('app:downloadUpdate', async (): Promise<AppUpdateResult> => {
    const guard = updaterGuard()
    if (guard) return guard
    if (updateDownloaded) {
      return { status: 'downloaded', version: availableUpdateVersion ?? undefined, message: '更新已下载，重启并安装即可。' }
    }
    if (activeUpdateDownload) return activeUpdateDownload
    if (!availableUpdateVersion) {
      const checked = await checkPackagedUpdate()
      if (checked.status !== 'available') return checked
    }
    const version = availableUpdateVersion ?? undefined
    sendUpdateEvent({ status: 'downloading', version, percent: 0, message: '正在下载更新…' })
    activeUpdateDownload = (async (): Promise<AppUpdateResult> => {
      try {
        await autoUpdater.downloadUpdate()
        updateDownloaded = true
        return { status: 'downloaded', version, message: '更新已下载，重启并安装即可。' }
      } catch (caught) {
        const message = updaterErrorMessage(caught)
        sendUpdateEvent({ status: 'error', message })
        return { status: 'error', message: `下载更新失败：${message}` }
      } finally {
        activeUpdateDownload = null
      }
    })()
    return activeUpdateDownload
  })
  ipcMain.handle('app:installUpdate', async (): Promise<AppUpdateResult> => {
    const guard = updaterGuard()
    if (guard) return guard
    if (!updateDownloaded) return { status: 'error', message: '更新尚未下载完成，请先下载更新。' }
    const version = availableUpdateVersion ?? undefined
    setImmediate(() => autoUpdater.quitAndInstall(false, true))
    return { status: 'installing', version, message: '正在重启并安装更新…' }
  })
  ipcMain.handle('workspace:chooseExisting', async () => {
    await vaultFillServer.stop()
    return manager.chooseExisting()
  })
  ipcMain.handle('workspace:chooseNew', async () => {
    await vaultFillServer.stop()
    return manager.chooseNew()
  })
  ipcMain.handle('workspace:openRecent', async (_event, workspacePath: string) => {
    await vaultFillServer.stop()
    return manager.openRecent(workspacePath)
  })
  ipcMain.handle('workspace:initializeAt', async (_event, workspacePath: string) => {
    await vaultFillServer.stop()
    return manager.initializeAt(workspacePath)
  })
  ipcMain.handle('workspace:current', () => manager.getCurrent())

  ipcMain.handle('workspace:backup', async (event) => {
    const current = manager.getCurrent()
    if (!current) throw new Error('尚未打开工作空间')
    const win = BrowserWindow.fromWebContents(event.sender)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const defaultPath = path.join(app.getPath('documents'), `AI-Workbench-backup-${stamp}.zip`)
    const save = win
      ? await dialog.showSaveDialog(win, { title: '备份工作空间', defaultPath, filters: [{ name: 'ZIP 备份', extensions: ['zip'] }] })
      : await dialog.showSaveDialog({ title: '备份工作空间', defaultPath, filters: [{ name: 'ZIP 备份', extensions: ['zip'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    manager.getDb().checkpoint()
    const zip = new AdmZip()
    zip.addLocalFolder(current.path)
    await fs.writeFile(save.filePath, zip.toBuffer())
    return { canceled: false, path: save.filePath }
  })

  ipcMain.handle('workspace:restore', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '选择工作空间备份',
      properties: ['openFile'],
      filters: [{ name: 'ZIP 备份', extensions: ['zip'] }]
    }
    const open = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (open.canceled || !open.filePaths.length) return { canceled: true }
    const destinationOptions: OpenDialogOptions = {
      title: '选择恢复位置',
      properties: ['openDirectory', 'createDirectory']
    }
    const destination = win ? await dialog.showOpenDialog(win, destinationOptions) : await dialog.showOpenDialog(destinationOptions)
    if (destination.canceled || !destination.filePaths.length) return { canceled: true }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const restoredPath = path.join(destination.filePaths[0], `AI-Workbench-restored-${stamp}`)
    await fs.mkdir(restoredPath, { recursive: true })
    const zip = new AdmZip(open.filePaths[0])
    zip.extractAllTo(restoredPath, true)
    await fs.access(path.join(restoredPath, '.workbench', 'workspace.json'))
    await vaultFillServer.stop()
    const result = await manager.openRecent(restoredPath)
    return { canceled: false, path: restoredPath, result }
  })
  ipcMain.handle('workspace:close', async () => {
    await vaultFillServer.stop()
    manager.closeCurrent()
    return true
  })

  ipcMain.handle('bootstrap:get', async (): Promise<BootstrapData> => {
    const workspace = manager.getCurrent()
    const db = manager.getDb()
    const secrets = manager.getSecrets()
    if (!workspace) throw new Error('尚未打开工作空间')
    try {
      db.cleanupUnreferencedToolOutputs()
    } catch (error) {
      console.error('Tool-output cleanup failed:', error)
    }
    const project = db.getCurrentProject()
    const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    const model = db.getModelConfigWithoutKey()
    const [pyProjects, pyVersions, pyRequirements, pyDocuments, pyBusinessUnits, pyDocumentFolders, pySessions, pyFlowCards, pySkills, pyWorkflows, pyEnvironments, pySandboxItems, pyMcpServers, pyVaultEntries, pyBoardColumns] = await Promise.all([
        pythonRequest<{ projects?: ReturnType<WorkspaceDatabase['listProjects']> }>(dbFile, 'projects_list', {}),
        project ? pythonRequest<{ versions?: ReturnType<WorkspaceDatabase['listVersions']> }>(dbFile, 'versions_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ requirements?: ReturnType<WorkspaceDatabase['listRequirements']> }>(dbFile, 'requirements_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ documents?: ReturnType<WorkspaceDatabase['listDocuments']> }>(dbFile, 'documents_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ businessUnits?: ReturnType<WorkspaceDatabase['listBusinessUnits']> }>(dbFile, 'business_units_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ documentFolders?: ReturnType<WorkspaceDatabase['listDocumentFolders']> }>(dbFile, 'document_folders_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ sessions?: ReturnType<WorkspaceDatabase['listSessions']> }>(dbFile, 'control_sessions_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ flowCards?: ReturnType<WorkspaceDatabase['listFlowCards']> }>(dbFile, 'flow_cards_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ skills?: ReturnType<WorkspaceDatabase['listSkills']> }>(dbFile, 'skills_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ workflows?: ReturnType<WorkspaceDatabase['listWorkflows']> }>(dbFile, 'workflows_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ environments?: ReturnType<WorkspaceDatabase['listEnvironments']> }>(dbFile, 'environments_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ sandboxItems?: ReturnType<WorkspaceDatabase['listSandboxItems']> }>(dbFile, 'sandbox_items_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ mcpServers?: ReturnType<WorkspaceDatabase['listMcpServers']> }>(dbFile, 'mcp_servers_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ vaultEntries?: ReturnType<WorkspaceDatabase['listVaultEntries']> }>(dbFile, 'vault_entries_list', { projectId: project.id }) : Promise.resolve(null),
        project ? pythonRequest<{ boardColumns?: ReturnType<WorkspaceDatabase['listBoard']> }>(dbFile, 'board_columns_list', { projectId: project.id }) : Promise.resolve(null)
    ])
    const projects = requirePython(pyProjects?.projects, '项目列表')
    const versions = project ? requirePython(pyVersions?.versions, '版本列表') : []
    const requirements = project ? requirePython(pyRequirements?.requirements, '需求列表') : []
    const documents = project ? requirePython(pyDocuments?.documents, '文档列表') : []
    const businessUnits = project ? requirePython(pyBusinessUnits?.businessUnits, '业务单元列表') : []
    const documentFolders = project ? requirePython(pyDocumentFolders?.documentFolders, '文档目录列表') : []
    const sessions = project ? requirePython(pySessions?.sessions, '会话列表') : []
    const flowCards = project ? requirePython(pyFlowCards?.flowCards, '流程图列表') : []
    const skills = project ? requirePython(pySkills?.skills, '技能列表') : []
    const workflows = project ? requirePython(pyWorkflows?.workflows, '工作流列表') : []
    const environments = project ? requirePython(pyEnvironments?.environments, '环境列表') : []
    const sandboxItems = project ? requirePython(pySandboxItems?.sandboxItems, '沙箱列表') : []
    const mcpServers = project ? requirePython(pyMcpServers?.mcpServers, 'MCP 列表') : []
    const vaultEntries = project ? requirePython(pyVaultEntries?.vaultEntries, '密码箱列表') : []
    const boardColumns = project ? requirePython(pyBoardColumns?.boardColumns, '看板列表') : []
    const currentVersion = versions.find((version) => version.isCurrent) || versions[0]
    const pyUsage = await pythonRequest<{ stats?: ReturnType<WorkspaceDatabase['getUsageStats']> }>(dbFile, 'usage_stats', {})
    const usageStats = requirePython(pyUsage?.stats, '用量统计')
    const pyPrd = project && currentVersion ? await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['getPrd']> }>(
      dbFile, 'prd_get', { projectId: project.id, versionId: currentVersion.id }, 30000
    ) : null
    return {
      workspace,
      project,
      projects,
      requirements,
      boardColumns,
      businessUnits,
      versions,
      documents,
      documentFolders,
      prd: project && currentVersion ? (requirePython(pyPrd, 'PRD 读取').prd ?? null) : null,
      sessions,
      flowCards,
      skills,
      workflows,
      mcpServers,
      environments,
      vaultEntries,
      usageStats,
      modelConfig: hydrateModelConfig(model, secrets),
      sandboxItems
    }
  })

  ipcMain.handle('projects:list', async () => {
    const db = manager.getDb()
    const py = await pythonRequest<{ projects?: ReturnType<WorkspaceDatabase['listProjects']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'projects_list', {}
    )
    if (py?.projects) return py.projects
    throw new Error('Python 项目服务不可用')
  })
  ipcMain.handle('projects:versions', async (_event, projectId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ versions?: ReturnType<WorkspaceDatabase['listVersions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'versions_list', { projectId }
    )
    if (py?.versions) return py.versions
    throw new Error('Python 版本服务不可用')
  })
  ipcMain.handle('projects:businessUnits', async (_event, projectId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ businessUnits?: ReturnType<WorkspaceDatabase['listBusinessUnits']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'business_units_list', { projectId }, 15000
    )
    if (py?.businessUnits) return py.businessUnits
    return db.listBusinessUnits(projectId)
  })

  ipcMain.handle('projects:export', async (event) => {
    const db = manager.getDb()
    const project = db.getProject()
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), `${project.name}-workbench-project.json`)
    const save = win
      ? await dialog.showSaveDialog(win, { title: '导出项目', defaultPath, filters: [{ name: '工作台项目 JSON', extensions: ['json'] }] })
      : await dialog.showSaveDialog({ title: '导出项目', defaultPath, filters: [{ name: '工作台项目 JSON', extensions: ['json'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    const py = await pythonRequest<{ json?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'export_project', { projectId: project.id }, 60000
    )
    await fs.writeFile(save.filePath, typeof py?.json === 'string' ? py.json : db.exportProject(project.id), 'utf8')
    return { canceled: false, path: save.filePath, name: project.name }
  })

  ipcMain.handle('projects:import', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '导入项目',
      properties: ['openFile'],
      filters: [{ name: '工作台项目 JSON', extensions: ['json'] }]
    }
    const open = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (open.canceled || !open.filePaths.length) return { canceled: true }
    const json = await fs.readFile(open.filePaths[0], 'utf8')
    const db = manager.getDb()
    const py = await pythonRequest<{ project?: ReturnType<WorkspaceDatabase['importProject']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'import_project', { serialized: json }, 120000
    )
    const project = requirePython(py?.project, '项目导入')
    return { canceled: false, project }
  })

  ipcMain.handle('search:global', async (_event, query: string) => {
    const db = manager.getDb()
    const text = String(query || '')
    const py = await pythonRequest<{ hits?: ReturnType<WorkspaceDatabase['globalSearch']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'global_search', { query: text }, 15000
    )
    return { query: text, hits: requirePython(py?.hits, '全局搜索') }
  })

  ipcMain.handle('prototypes:list', async (_event, projectId?: string, versionLabel?: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ summaries?: ReturnType<WorkspaceDatabase['listPrototypeSummaries']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prototype_summaries_list',
      { projectId: projectId || null, versionLabel: versionLabel || null }, 30000
    )
    if (py?.summaries) return py.summaries
    throw new Error('Python 原型服务不可用')
  })

  ipcMain.handle('prototypes:exportHtml', async (event, requirementId: string) => {
    const db = manager.getDb()
    const detail = db.getRequirementDetail(requirementId)
    if (!detail.prototypeHtml) throw new Error('该需求还没有生成原型')
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), `${detail.title}-prototype.html`)
    const save = win
      ? await dialog.showSaveDialog(win, { title: '导出 HTML 原型', defaultPath, filters: [{ name: 'HTML 原型', extensions: ['html'] }] })
      : await dialog.showSaveDialog({ title: '导出 HTML 原型', defaultPath, filters: [{ name: 'HTML 原型', extensions: ['html'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    await fs.writeFile(save.filePath, detail.prototypeHtml, 'utf8')
    return { canceled: false, path: save.filePath }
  })

  ipcMain.handle('prototypes:exportJson', async (event, requirementId: string) => {
    const db = manager.getDb()
    const detail = db.getRequirementDetail(requirementId)
    if (!detail.prototypeHtml) throw new Error('该需求还没有生成原型')
    const project = db.getProject()
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), `${detail.title}-prototype.json`)
    const save = win
      ? await dialog.showSaveDialog(win, { title: '导出通用原型 JSON', defaultPath, filters: [{ name: '通用原型 JSON', extensions: ['json'] }] })
      : await dialog.showSaveDialog({ title: '导出通用原型 JSON', defaultPath, filters: [{ name: '通用原型 JSON', extensions: ['json'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    const payload = {
      schemaVersion: 1,
      format: 'ai-workbench-prototype-v1',
      exportedAt: new Date().toISOString(),
      project: { id: project.id, name: project.name },
      requirement: {
        id: detail.id,
        title: detail.title,
        summary: detail.summary,
        version: detail.versionLabel,
        priority: detail.priority,
        points: detail.points,
        designLogic: detail.designLogic,
        designImpacts: detail.designImpacts,
        designFlows: detail.designFlows,
        prototypeGeneratedAt: detail.prototypeGeneratedAt
      },
      devices: ['pc', 'mobile'],
      modao: {
        html_list: [{ name: detail.title, html: detail.prototypeHtml }]
      }
    }
    await fs.writeFile(save.filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { canceled: false, path: save.filePath }
  })

  ipcMain.handle('projects:create', async (_event, input: { name: string; shortName?: string; summary?: string; stage?: string; color?: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ project?: ReturnType<WorkspaceDatabase['createProject']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_project', { input }, 30000
    )
    const project = requirePython(py?.project, '项目创建')
    await refreshProjectMemorySafe(db, project.id)
    return { project, projects: db.listProjects() }
  })

  ipcMain.handle('projects:setCurrent', async (_event, projectId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ project?: ReturnType<WorkspaceDatabase['setCurrentProject']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'projects_set_current', { projectId }
    )
    const project = requirePython(py?.project, '项目切换')
    return { project, projects: db.listProjects() }
  })

  ipcMain.handle(
    'projects:update',
    async (_event, projectId: string, input: { name?: string; shortName?: string; summary?: string; stage?: string; progress?: number; color?: string }) => {
      const db = manager.getDb()
      const py = await pythonRequest<{ project?: ReturnType<WorkspaceDatabase['updateProject']> }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'projects_update', { projectId, input }
      )
      const project = requirePython(py?.project, '项目更新')
      await refreshProjectMemorySafe(db, projectId)
      return { project, projects: db.listProjects() }
    }
  )

  ipcMain.handle('projects:delete', async (_event, projectId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_project', { projectId }, 30000
    )
    if (!py?.ok) throw new Error('Python 项目删除服务不可用')
    return { project: db.getCurrentProject(), projects: db.listProjects() }
  })

  ipcMain.handle('projects:createUnit', async (_event, input: { name: string; description: string; owner: string; status: string }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ unit?: ReturnType<WorkspaceDatabase['createBusinessUnit']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_business_unit', { projectId, input }
    )
    const unit = requirePython(py?.unit, '业务单元创建')
    await refreshProjectMemorySafe(db, unit.projectId)
    await refreshAllVersionMemoriesSafe(db, unit.projectId)
    await refreshCodeUnderstandingWithPython(db, unit.projectId)
    return unit
  })

  ipcMain.handle('projects:updateUnit', async (_event, unitId: string, input: { name?: string; description?: string; owner?: string; status?: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ unit?: ReturnType<WorkspaceDatabase['updateBusinessUnit']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_business_unit', { unitId, input }
    )
    const unit = requirePython(py?.unit, '业务单元更新')
    await refreshProjectMemorySafe(db, unit.projectId)
    await refreshAllVersionMemoriesSafe(db, unit.projectId)
    await refreshCodeUnderstandingWithPython(db, unit.projectId)
    return unit
  })

  ipcMain.handle('projects:deleteUnit', async (_event, unitId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_business_unit', { unitId }
    )
    if (!py?.ok) throw new Error('Python 业务单元删除服务不可用')
    await refreshProjectMemorySafe(db, projectId)
    await refreshAllVersionMemoriesSafe(db, projectId)
    await refreshCodeUnderstandingWithPython(db, projectId)
    return true
  })

  ipcMain.handle('projects:createVersion', async (_event, input: { label: string; summary: string; businessUnitId: string; releaseStatus?: string }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ version?: ReturnType<WorkspaceDatabase['createVersion']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_version', { projectId, input }
    )
    const version = requirePython(py?.version, '版本创建')
    await refreshProjectMemorySafe(db, projectId)
    try { db.refreshProjectRisks(projectId) } catch (error) { console.error('Risk refresh failed:', error) }
    return version
  })

  ipcMain.handle('projects:setCurrentVersion', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ versions?: ReturnType<WorkspaceDatabase['listVersions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'set_current_version', { projectId, versionId }
    )
    return requirePython(py?.versions, '版本切换')
  })

  ipcMain.handle('projects:updateVersion', async (_event, versionId: string, input: { label?: string; summary?: string; status?: string; businessUnitId?: string; releaseStatus?: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ version?: ReturnType<WorkspaceDatabase['updateVersion']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_version', { versionId, input }
    )
    const version = requirePython(py?.version, '版本更新')
    await refreshProjectMemorySafe(db, version.projectId)
    try { db.refreshProjectRisks(version.projectId) } catch (error) { console.error('Risk refresh failed:', error) }
    return version
  })

  ipcMain.handle('projects:deleteVersion', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_version', { versionId }
    )
    if (!py?.ok) throw new Error('Python 版本删除服务不可用')
    await refreshProjectMemorySafe(db, projectId)
    try { db.refreshProjectRisks(projectId) } catch (error) { console.error('Risk refresh failed:', error) }
    return true
  })

  ipcMain.handle('projects:splitCandidates', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ candidates?: ReturnType<WorkspaceDatabase['listVersionSplitCandidates']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'version_split_candidates',
      { projectId, sourceVersionId: versionId }
    )
    return requirePython(py?.candidates, '版本拆分候选')
  })

  ipcMain.handle('projects:versionSplits', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ splits?: ReturnType<WorkspaceDatabase['listVersionSplits']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'version_splits_list', { projectId }
    )
    return requirePython(py?.splits, '版本拆分历史')
  })

  ipcMain.handle('projects:splitVersion', async (
    _event,
    input: { sourceVersionId: string; targetVersionId?: string; newVersionLabel?: string; pointIds: string[] }
  ) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ result?: ReturnType<WorkspaceDatabase['splitVersionPoints']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'version_split_points',
      { projectId, input }, 60000
    )
    const result = requirePython(py?.result, '版本拆分')
    await refreshVersionArtifacts(db, projectId, input.sourceVersionId)
    if (input.targetVersionId && input.targetVersionId !== 'unscheduled') {
      await refreshVersionArtifacts(db, projectId, input.targetVersionId)
    }
    if (result.version) await refreshVersionArtifacts(db, projectId, result.version.id)
    return result
  })

  ipcMain.handle('board:createCard', async (_event, input: { columnId: string; title: string; tag: string; owner: string; note: string }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ boardColumns?: ReturnType<WorkspaceDatabase['listBoard']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_board_card', { projectId, input }
    )
    return requirePython(py?.boardColumns, '看板')
  })

  ipcMain.handle('board:updateCard', async (_event, cardId: string, input: { title?: string; tag?: string; owner?: string; note?: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ boardColumns?: ReturnType<WorkspaceDatabase['listBoard']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_board_card', { cardId, input }
    )
    return requirePython(py?.boardColumns, '看板')
  })

  ipcMain.handle('board:deleteCard', async (_event, cardId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ boardColumns?: ReturnType<WorkspaceDatabase['listBoard']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_board_card', { cardId }
    )
    return requirePython(py?.boardColumns, '看板')
  })

  ipcMain.handle('board:moveCard', async (_event, cardId: string, targetColumnId: string, targetIndex?: number) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ boardColumns?: ReturnType<WorkspaceDatabase['listBoard']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'move_board_card',
      { cardId, targetColumnId, targetIndex }
    )
    return requirePython(py?.boardColumns, '看板')
  })

  ipcMain.handle('requirements:get', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ detail?: ReturnType<WorkspaceDatabase['getRequirementDetail']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'requirement_detail', { requirementId }, 15000
    )
    if (py?.detail) return py.detail
    throw new Error('Python 需求服务不可用')
  })
  ipcMain.handle('requirements:qaMessages', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ messages?: ReturnType<WorkspaceDatabase['listRequirementQaMessages']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'requirement_qa_messages',
      { projectId, requirementId }
    )
    if (py?.messages) return py.messages
    throw new Error('Python 需求 QA 服务不可用')
  })
  ipcMain.handle('requirements:qaRecords', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ records?: ReturnType<WorkspaceDatabase['listRequirementQaRecords']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'requirement_qa_records',
      { projectId, requirementId }
    )
    if (py?.records) return py.records
    throw new Error('Python 需求 QA 服务不可用')
  })

  ipcMain.handle(
    'requirements:create',
    async (_event, input: { title: string; summary: string; versionId: string; businessUnitId: string; priority: string }) => {
      const db = manager.getDb()
      const py = await pythonRequest<{ ok?: boolean; requirementId?: string }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_requirement',
        { projectId: db.getProject().id, input }
      )
      if (!py?.ok || !py.requirementId) throw new Error('Python 需求创建服务不可用')
      const created = db.getRequirementDetail(py.requirementId)
      await refreshRequirementArtifacts(db, created.id)
      return created
    }
  )

  ipcMain.handle('requirements:aiBatch', async (_event, input: { text: string; versionId?: string; priority?: string }) => {
    const db = manager.getDb()
    const project = db.getProject()
    const version = db.listVersions(project.id).find((item) => item.id === input.versionId)
      || db.listVersions(project.id).find((item) => item.isCurrent)
    if (!version) throw new Error('请先选择业务版本')
    const text = input.text.trim()
    if (!text) throw new Error('请输入需要拆分的内容')
    const secrets = manager.getSecrets()
    const modelConfig: ModelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
    if (modelConfig.provider !== 'demo' && modelConfig.provider !== 'ollama' && !modelConfig.hasApiKey) {
      throw new Error('AI 批量录入需要配置模型 API Key / SK')
    }
    const py = await pythonRequest<{ result?: { created: Array<ReturnType<WorkspaceDatabase['createRequirement']>> } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'requirements_ai_batch',
      {
        projectId: project.id, input, config: modelConfig,
        apiKey: activeModelApiKey(modelConfig, secrets)
      }, 180000
    )
    if (py?.result) {
      await refreshVersionArtifacts(db, project.id, version.id)
      return py.result
    }
    let items: Array<{ title: string; summary: string }> = []
    if (modelConfig.provider === 'demo') {
      items = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 30).map((line) => {
        const [title, ...rest] = line.split('|')
        return { title: title.trim(), summary: rest.join('|').trim() }
      })
    } else {
      const response = await chatCompletion(
        modelConfig,
        activeModelApiKey(modelConfig, secrets),
        [
          {
            role: 'system',
            content: '你是产品需求分析助手。把用户输入拆成多条可独立跟踪的需求，只返回 JSON 数组，格式为 [{"title":"需求标题","summary":"需求说明"}]，不要输出 Markdown 或额外解释。每条标题简洁明确，说明保留背景、目标或边界。'
          },
          { role: 'user', content: text }
        ],
        []
      )
      if (response.usage.totalTokens > 0) {
        db.recordModelUsage(project.id, null, modelConfig.provider, modelConfig.model, response.usage.promptTokens, response.usage.completionTokens, estimateUsageCost(response.usage, modelConfig), {
          cachedPromptTokens: response.usage.cachedPromptTokens || 0,
          cacheWriteTokens: response.usage.cacheWriteTokens || 0,
          cacheReported: response.usage.cacheReported === true
        })
      }
      const raw = response.content
      const start = raw.indexOf('[')
      const end = raw.lastIndexOf(']')
      let parsed: unknown
      try {
        parsed = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw)
      } catch {
        parsed = raw.split(/\r?\n/).filter(Boolean).map((line) => ({ title: line.replace(/^[-*\d.\s]+/, '').trim(), summary: '' }))
      }
      if (Array.isArray(parsed)) {
        items = parsed
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => ({
            title: String(item.title || item.name || '').trim(),
            summary: String(item.summary || item.description || '').trim()
          }))
          .filter((item) => item.title)
          .slice(0, 30)
      }
    }
    if (!items.length) throw new Error('没有识别出可创建的需求')
    const created = []
    for (const item of items) {
      created.push(db.createRequirement(project.id, {
        title: item.title,
        summary: item.summary,
        versionId: version.id,
        businessUnitId: version.businessUnitId,
        priority: input.priority || 'P1'
      }))
    }
    await refreshVersionArtifacts(db, project.id, version.id)
    return { created }
  })

  ipcMain.handle('requirements:addPoint', async (_event, requirementId: string, title: string, detail: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'add_requirement_point',
      { requirementId, title, detail }
    )
    if (!py?.ok) throw new Error('Python 需求点服务不可用')
    const next = db.getRequirementDetail(requirementId)
    await refreshRequirementArtifacts(db, requirementId)
    return next
  })

  ipcMain.handle(
    'requirements:update',
    async (_event, requirementId: string, input: { title?: string; summary?: string; versionId?: string; businessUnitId?: string; priority?: string; refineStatus?: string; deliveryStatus?: string; designStatus?: string }) => {
      const db = manager.getDb()
      const py = await pythonRequest<{ ok?: boolean }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_requirement',
        { requirementId, input }
      )
      if (!py?.ok) throw new Error('Python 需求更新服务不可用')
      const next = db.getRequirementDetail(requirementId)
      await refreshRequirementArtifacts(db, requirementId)
      return next
    }
  )

  ipcMain.handle('requirements:delete', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const detail = db.getRequirementDetail(requirementId)
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_requirement', { requirementId }
    )
    if (!py?.ok) throw new Error('Python 需求删除服务不可用')
    await refreshProjectMemorySafe(db, detail.projectId)
    const version = db.listVersions(detail.projectId).find((item) => item.label === detail.versionLabel)
    if (version) await refreshVersionArtifacts(db, detail.projectId, version.id)
    return true
  })

  ipcMain.handle('requirements:updatePoint', async (_event, pointId: string, input: { title?: string; detail?: string; status?: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean; requirementId?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_requirement_point',
      { pointId, input }
    )
    if (!py?.ok || !py.requirementId) throw new Error('Python 需求点服务不可用')
    const next = db.getRequirementDetail(py.requirementId)
    const requirementId = next.points.find((point) => point.id === pointId)?.requirementId || ''
    if (requirementId) await refreshRequirementArtifacts(db, requirementId)
    return next
  })

  ipcMain.handle('requirements:deletePoint', async (_event, pointId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean; requirementId?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_requirement_point', { pointId }
    )
    const requirementId = requirePython(py?.requirementId, '需求点')
    if (!py?.ok || !py.requirementId) throw new Error('Python 需求点服务不可用')
    const next = db.getRequirementDetail(py.requirementId)
    if (requirementId) await refreshRequirementArtifacts(db, requirementId)
    return next
  })

  ipcMain.handle('requirements:setDocument', async (_event, requirementId: string, documentId: string, linked: boolean) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'set_requirement_document',
      { requirementId, documentId, linked }
    )
    if (!py?.ok) throw new Error('Python 需求关联服务不可用')
    return db.getRequirementDetail(requirementId)
  })

  ipcMain.handle('requirements:saveDesign', async (_event, requirementId: string, input: {
    designFlow?: string
    designNote?: string
    designLogic?: string
    designImpacts?: Array<{ dimension: string; detail: string; status: string }>
    designFlows?: string[]
    designStatus?: string
  }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'save_requirement_design',
      { requirementId, input }
    )
    if (!py?.ok) throw new Error('Python 需求设计服务不可用')
    const next = db.getRequirementDetail(requirementId)
    await refreshRequirementArtifacts(db, requirementId)
    return next
  })

  ipcMain.handle('requirements:analyzeDesign', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const detail = db.getRequirementDetail(requirementId)
    const pythonSecrets = manager.getSecrets()
    const pythonModelConfig: ModelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), pythonSecrets)
    const py = await pythonRequest<{ result?: ReturnType<WorkspaceDatabase['getRequirementDetail']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'requirements_analyze_design', {
        requirementId, config: pythonModelConfig, apiKey: activeModelApiKey(pythonModelConfig, pythonSecrets)
      }, 180000
    )
    if (py?.result) {
      await refreshRequirementArtifacts(db, requirementId)
      return py.result
    }
    const fallbackFlows = (detail.designFlows.length
      ? detail.designFlows
      : detail.designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean))
    const flows = fallbackFlows.length
      ? fallbackFlows
      : detail.points.map((point) => point.title).filter(Boolean).slice(0, 8)
    const analysisText = [
      detail.title,
      detail.summary,
      detail.designFlow,
      detail.designNote,
      detail.points.map((point) => `${point.title} ${point.detail}`).join(' ')
    ].join(' ')
    const existing = db.getExistingFunctionalitySnapshot(detail.projectId, {
      text: analysisText,
      businessUnitId: detail.businessUnitId || null,
      limit: 12
    })
    const existingMatches = existing.matches.slice(0, 6).map((match) => describeExistingFeatureMatch(match))
    const existingImpact = existingMatches.length
      ? { dimension: '现有功能 / 原逻辑', detail: `先复用或改造现有能力：${existingMatches.join('；')}。沿用已有入口、字段、接口与流程，仅对变更部分标注改造或新增。`, status: '待确认' }
      : {
          dimension: '现有功能 / 原逻辑',
          detail: existing.repositories.some((repo) => repo.indexed)
            ? '未匹配到直接相关的已有功能；请对照现有模块清单确认无重复建设后，按新增功能设计。'
            : '尚未加载代码库索引，无法核对原有功能逻辑；请先加载代码记忆或补充依据，并将相关判断标注【待确认】。',
          status: '待确认'
        }
    const existingHint = existingMatches.length
      ? `先对照现有功能：${existingMatches.slice(0, 4).join('；')}，复用可复用的原逻辑，仅对差异部分改造或新增。`
      : ''
    const fallback = {
      logic: `${existingHint}围绕“${detail.title}”检查逻辑变更、权限边界与下游影响；当前版本 ${detail.versionLabel}，涉及 ${detail.points.length} 个需求点。`,
      impacts: [
        existingImpact,
        { dimension: '页面', detail: `与“${detail.title}”相关的页面、字段和交互需要同步调整`, status: '待确认' },
        { dimension: '流程', detail: flows.length ? flows.join(' → ') : '关键流程待补充', status: '待确认' },
        { dimension: '权限 / 数据', detail: '确认角色、可见范围、数据字段与接口兼容性', status: '待确认' },
        { dimension: '测试 / 验收', detail: detail.points.length ? detail.points.map((point) => point.title).join('；') : '补充验收标准', status: '待确认' }
      ],
      flows: flows.length ? flows : [detail.title]
    }
    let design = fallback
    const secrets = manager.getSecrets()
    const modelConfig: ModelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
    if (modelConfig.provider !== 'demo' && (modelConfig.provider === 'ollama' || modelConfig.hasApiKey)) {
      try {
        const response = await chatCompletion(
          modelConfig,
          activeModelApiKey(modelConfig, secrets),
          [
            {
              role: 'system',
              content: '你是产品需求设计助手。必须先根据 existingFunctionality（来自代码库索引与既有需求的现有功能与原逻辑）梳理 As-Is：需求涉及哪些已有页面、路由、接口、数据模型与流程，哪些可以复用，哪些需要改造，哪些确实是新增；再输出 To-Be 的逻辑变更、影响范围与关键流程。严禁忽略已有功能重复设计，引用已有功能时写明名称；不确定的信息标【待确认】。只返回 JSON：{"logic":"先写现有功能与原逻辑，再写逻辑变更说明","impacts":[{"dimension":"现有功能 / 原逻辑","detail":"复用、改造、新增的具体说明","status":"待确认"}],"flows":["步骤1","步骤2"]}。维度可包含现有功能 / 原逻辑、页面、流程、权限/数据、定时任务、数据/接口、测试/验收。不要输出 Markdown。'
            },
            {
              role: 'user',
              content: JSON.stringify({
                title: detail.title,
                summary: detail.summary,
                version: detail.versionLabel,
                points: detail.points.map((point) => ({ title: point.title, detail: point.detail, status: point.status })),
                designFlow: detail.designFlow,
                designNote: detail.designNote,
                existingFunctionality: {
                  summary: existing.summary.slice(0, 4500),
                  matches: existing.matches.slice(0, 14).map((match) => ({
                    kind: match.kind,
                    label: match.label,
                    repository: match.repositoryName,
                    detail: match.detail,
                    score: match.score
                  }))
                }
              })
            }
          ],
          []
        )
        if (response.usage.totalTokens > 0) {
          db.recordModelUsage(detail.projectId, null, modelConfig.provider, modelConfig.model, response.usage.promptTokens, response.usage.completionTokens, estimateUsageCost(response.usage, modelConfig), {
            cachedPromptTokens: response.usage.cachedPromptTokens || 0,
            cacheWriteTokens: response.usage.cacheWriteTokens || 0,
            cacheReported: response.usage.cacheReported === true
          })
        }
        const raw = response.content
        const start = raw.indexOf('{')
        const end = raw.lastIndexOf('}')
        if (start >= 0 && end > start) {
          const parsed = JSON.parse(raw.slice(start, end + 1)) as {
            logic?: string
            impacts?: Array<{ dimension?: string; detail?: string; status?: string }>
            flows?: string[]
          }
          if (parsed.logic) design.logic = parsed.logic
          if (Array.isArray(parsed.impacts) && parsed.impacts.length) {
            design.impacts = parsed.impacts
              .map((impact) => ({
                dimension: String(impact.dimension || '').trim(),
                detail: String(impact.detail || '').trim(),
                status: String(impact.status || '待确认').trim()
              }))
              .filter((impact) => impact.dimension && impact.detail)
          }
          if (Array.isArray(parsed.flows) && parsed.flows.length) {
            design.flows = parsed.flows.map((flow) => String(flow).trim()).filter(Boolean)
          }
        }
      } catch {
        // 模型不可用时保留本地影响分析结果。
      }
    }
    const saved = db.saveRequirementDesign(requirementId, {
      designLogic: design.logic,
      designImpacts: design.impacts,
      designFlows: design.flows,
      designStatus: '待确认'
    })
    await refreshRequirementArtifacts(db, requirementId)
    return saved
  })

  ipcMain.handle('requirements:confirmDesign', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'confirm_requirement_design',
      { requirementId }
    )
    if (!py?.ok) throw new Error('Python 需求设计确认服务不可用')
    const next = db.getRequirementDetail(requirementId)
    await refreshRequirementArtifacts(db, requirementId)
    return next
  })

  ipcMain.handle('requirements:savePlan', async (_event, requirementId: string, input: { effortHours: number; actualHours: number; dueDate: string; deliveryNote: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'save_requirement_plan',
      { requirementId, input }
    )
    if (!py?.ok) throw new Error('Python 需求计划服务不可用')
    return db.getRequirementDetail(requirementId)
  })

  ipcMain.handle('requirements:savePrototype', async (_event, requirementId: string, input: { draft: string; pages: Array<{ id?: string; title: string; description: string }> }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'save_requirement_prototype',
      { requirementId, input }
    )
    if (!py?.ok) throw new Error('Python 需求原型服务不可用')
    return db.getRequirementDetail(requirementId)
  })

  ipcMain.handle('requirements:addHistory', async (_event, requirementId: string, kind: string, content: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'append_requirement_history',
      { requirementId, kind, content }
    )
    if (!py?.ok) throw new Error('Python 需求历史服务不可用')
    return db.getRequirementDetail(requirementId)
  })

  ipcMain.handle('requirements:generatePrototype', async (_event, requirementId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ detail?: ReturnType<WorkspaceDatabase['generateRequirementPrototype']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'requirement_generate_prototype',
      { requirementId }, 120000
    )
    const next = requirePython(py?.detail, '原型生成')
    await refreshRequirementArtifacts(db, requirementId)
    return next
  })

  ipcMain.handle('prd:get', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['getPrd']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_get', { projectId, versionId }, 30000
    )
    if (py) return py.prd ?? null
    throw new Error('Python PRD 服务不可用')
  })

  ipcMain.handle('prd:generate', async (_event, versionId: string, template?: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['generatePrd']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_generate',
      { projectId, versionId, template: template || 'standard' }, 120000
    )
    const prd = requirePython(py?.prd, 'PRD 生成')
    const workspace = manager.getCurrent()
    if (workspace) {
      try {
        await captureVersionPrdScreenshots(db, workspace.path, projectId, versionId)
      } catch (error) {
        console.error('PRD screenshot capture failed:', error)
      }
    }
    await refreshProjectMemorySafe(db, projectId)
    await refreshVersionMemorySafe(db, projectId, versionId)
    return db.getPrd(projectId, versionId) || prd
  })

  ipcMain.handle('prd:save', async (_event, versionId: string, input: { title?: string; version?: string; sections: Array<{ id?: string; title: string; body: string }> }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['savePrd']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_save',
      { projectId, versionId, input }, 30000
    )
    const next = requirePython(py?.prd, 'PRD 保存')
    await refreshProjectMemorySafe(db, projectId)
    await refreshVersionMemorySafe(db, projectId, versionId)
    return next
  })

  ipcMain.handle('prd:revisions', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ revisions?: ReturnType<WorkspaceDatabase['listPrdRevisions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_revisions', { projectId, versionId }, 15000
    )
    if (py?.revisions) return py.revisions
    throw new Error('Python PRD 服务不可用')
  })

  ipcMain.handle('prd:restore', async (_event, revisionId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ prd?: ReturnType<WorkspaceDatabase['restorePrdRevision']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_restore_revision', { revisionId }, 30000
    )
    const next = requirePython(py?.prd, 'PRD 历史恢复')
    await refreshProjectMemorySafe(db, next.projectId)
    await refreshVersionMemorySafe(db, next.projectId, next.versionId)
    return next
  })

  ipcMain.handle('prd:captureScreenshots', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    if (!db.getPrd(projectId, versionId)) throw new Error('该版本还没有 PRD')
    const workspace = manager.getCurrent()
    if (!workspace) throw new Error('尚未打开工作空间')
    await captureVersionPrdScreenshots(db, workspace.path, projectId, versionId)
    await refreshProjectMemorySafe(db, projectId)
    await refreshVersionMemorySafe(db, projectId, versionId)
    return db.getPrd(projectId, versionId)
  })

  ipcMain.handle('prd:screenshots', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const prd = db.getPrd(projectId, versionId)
    const workspace = manager.getCurrent()
    if (!prd || !workspace) return []
    const root = path.resolve(workspace.path)
    const result: Array<PrdScreenshot & { dataUrl: string }> = []
    for (const screenshot of prd.screenshots) {
      const absolutePath = path.resolve(workspace.path, screenshot.filePath)
      if (!absolutePath.startsWith(`${root}${path.sep}`)) continue
      try {
        const data = await fs.readFile(absolutePath)
        result.push({ ...screenshot, dataUrl: `data:image/jpeg;base64,${data.toString('base64')}` })
      } catch {
        // screenshot file may have been removed; skip it
      }
    }
    return result
  })

  ipcMain.handle('brp:get', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['getBrp']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'brp_get', { projectId, versionId }, 15000
    )
    if (py) return py.document ?? null
    throw new Error('Python BRP 服务不可用')
  })

  ipcMain.handle('brp:generate', async (_event, versionId?: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['generateBrp']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'brp_generate',
      { projectId, versionId: versionId || null }, 60000
    )
    const next = requirePython(py?.document, 'BRP 生成')
    await refreshProjectMemorySafe(db, projectId)
    if (next.versionId) await refreshVersionMemorySafe(db, projectId, next.versionId)
    return next
  })

  ipcMain.handle('brp:save', async (_event, versionId: string | undefined, input: { title?: string; content: string }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['saveBrp']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'brp_save',
      { projectId, versionId: versionId || null, input }, 30000
    )
    const next = requirePython(py?.document, 'BRP 保存')
    await refreshProjectMemorySafe(db, projectId)
    if (next.versionId) await refreshVersionMemorySafe(db, projectId, next.versionId)
    return next
  })

  ipcMain.handle('manual:get', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['getOperationManual']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'manual_get', { projectId, versionId }, 15000
    )
    if (py) return py.document ?? null
    throw new Error('Python 操作手册服务不可用')
  })

  ipcMain.handle('manual:generate', async (_event, versionId?: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['generateOperationManual']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'manual_generate',
      { projectId, versionId: versionId || null }, 60000
    )
    const next = requirePython(py?.document, '操作手册生成')
    await refreshProjectMemorySafe(db, projectId)
    if (next.versionId) await refreshVersionMemorySafe(db, projectId, next.versionId)
    return next
  })

  ipcMain.handle('manual:save', async (_event, versionId: string | undefined, input: { title?: string; content: string }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['saveOperationManual']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'manual_save',
      { projectId, versionId: versionId || null, input }, 30000
    )
    const next = requirePython(py?.document, '操作手册保存')
    await refreshProjectMemorySafe(db, projectId)
    if (next.versionId) await refreshVersionMemorySafe(db, projectId, next.versionId)
    return next
  })

  ipcMain.handle('documents:create', async (_event, input: { title: string; type: string; content: string; folderId?: string | null; status?: string }) => {
    const db = manager.getDb()
    const project = db.getProject()
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['createDocument']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_document',
      { projectId: project.id, input }
    )
    const document = requirePython(py?.document, '文档创建')
    await reindexKnowledgeWithPython(db, project.id)
    await refreshProjectMemorySafe(db, project.id)
    return document
  })

  ipcMain.handle('documents:update', async (_event, documentId: string, input: { title?: string; type?: string; status?: string; content?: string; folderId?: string | null; enabled?: boolean }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['updateDocument']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_document',
      { documentId, input }
    )
    const document = requirePython(py?.document, '文档更新')
    await reindexKnowledgeWithPython(db, document.projectId)
    await refreshProjectMemorySafe(db, document.projectId)
    return document
  })

  ipcMain.handle('documents:delete', async (_event, documentId: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_document', { documentId }
    )
    if (!py?.ok) throw new Error('Python 文档删除服务不可用')
    await reindexKnowledgeWithPython(db, project.id)
    await refreshProjectMemorySafe(db, project.id)
    return true
  })

  ipcMain.handle('documents:createFolder', async (_event, input: { name: string; parentId?: string | null }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ folder?: ReturnType<WorkspaceDatabase['createDocumentFolder']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_document_folder',
      { projectId, input }
    )
    return requirePython(py?.folder, '文档目录')
  })

  ipcMain.handle('documents:updateFolder', async (_event, folderId: string, input: { name?: string; parentId?: string | null }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ folder?: ReturnType<WorkspaceDatabase['updateDocumentFolder']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_document_folder',
      { folderId, input }
    )
    return requirePython(py?.folder, '文档目录')
  })

  ipcMain.handle('documents:deleteFolder', async (_event, folderId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_document_folder', { folderId }
    )
    if (!py?.ok) throw new Error('Python 文档目录删除服务不可用')
    return true
  })

  ipcMain.handle('documents:moveFolder', async (_event, folderId: string, parentId: string | null, targetIndex?: number) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ documentFolders?: ReturnType<WorkspaceDatabase['listDocumentFolders']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'move_document_folder',
      { folderId, parentId, targetIndex }
    )
    return requirePython(py?.documentFolders, '文档目录')
  })

  ipcMain.handle('documents:versions', async (_event, documentId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ versions?: ReturnType<WorkspaceDatabase['listDocumentVersions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'document_versions_list', { documentId }
    )
    if (py?.versions) return py.versions
    throw new Error('Python 文档服务不可用')
  })

  ipcMain.handle('documents:restoreVersion', async (_event, revisionId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ document?: ReturnType<WorkspaceDatabase['restoreDocumentVersion']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'restore_document_version', { revisionId }
    )
    const document = requirePython(py?.document, '文档历史恢复')
    await reindexKnowledgeWithPython(db, document.projectId)
    return document
  })

  ipcMain.handle('documents:import', async (event, input?: { folderId?: string | null; enabled?: boolean }): Promise<DocumentSummary[]> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '导入文档',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '文档', extensions: ['md', 'markdown', 'txt', 'html', 'htm', 'csv', 'json', 'log', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'docx', 'doc'] },
        { name: 'Markdown / 文本', extensions: ['md', 'markdown', 'txt', 'html', 'htm', 'csv', 'json', 'log'] },
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
        { name: 'PDF / Word', extensions: ['pdf', 'docx', 'doc'] }
      ]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return []
    const db = manager.getDb()
    const project = db.getProject()
    const workspace = manager.getCurrent()
    const imported: DocumentSummary[] = []
    for (const filePath of result.filePaths) {
      const ext = path.extname(filePath).toLowerCase()
      const title = path.basename(filePath, path.extname(filePath))
      if (['.md', '.markdown', '.txt', '.html', '.htm', '.csv', '.json', '.log'].includes(ext)) {
        imported.push(db.createDocument(project.id, {
          title,
          type: '文档',
          content: await fs.readFile(filePath, 'utf8'),
          folderId: input?.folderId || null,
          enabled: input?.enabled === true
        }))
        continue
      }
      if (!workspace) throw new Error('尚未打开工作空间')
      const mimeTypes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.pdf': 'application/pdf',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.doc': 'application/msword'
      }
      const mimeType = mimeTypes[ext] || 'application/octet-stream'
      const targetDir = path.join(workspace.path, 'files', 'documents')
      await fs.mkdir(targetDir, { recursive: true })
      const storedName = `${randomUUID()}${ext}`
      const storedPath = path.join(targetDir, storedName)
      await fs.copyFile(filePath, storedPath)
      let content = `原文件：${path.basename(filePath)}`
      if (ext === '.docx') {
        try {
          const extracted = await mammoth.extractRawText({ buffer: await fs.readFile(filePath) })
          content = extracted.value.trim() || content
        } catch {
          content = `${content}\n\n（Word 文本提取失败，可保留原文件）`
        }
      } else if (ext === '.doc') {
        content = `${content}\n\n旧版 Word 文档暂不支持在线文本解析，已保留原文件。`
      }
      imported.push(db.createDocument(project.id, {
        title,
        type: ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext.slice(1)) ? '图片' : ext === '.pdf' ? 'PDF' : 'Word',
        content,
        folderId: input?.folderId || null,
        filePath: path.relative(workspace.path, storedPath).replace(/\\/g, '/'),
        mimeType,
        enabled: input?.enabled === true
      }))
    }
    if (imported.length) {
      await reindexKnowledgeWithPython(db, project.id)
      await refreshProjectMemorySafe(db, project.id)
    }
    return imported
  })

  ipcMain.handle('documents:readFile', async (_event, documentId: string) => {
    const db = manager.getDb()
    const document = db.listDocuments(db.getProject().id).find((item) => item.id === documentId)
    if (!document?.filePath) throw new Error('该文档没有可预览的原文件')
    const workspace = manager.getCurrent()
    if (!workspace) throw new Error('尚未打开工作空间')
    const data = await fs.readFile(path.join(workspace.path, document.filePath))
    const mimeType = document.mimeType || 'application/octet-stream'
    return { mimeType, dataUrl: `data:${mimeType};base64,${data.toString('base64')}` }
  })

  ipcMain.handle('knowledge:status', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<ReturnType<WorkspaceDatabase['getKnowledgeStatus']>>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'knowledge_status', { projectId }
    )
    if (py) return py
    throw new Error('Python 知识库服务不可用')
  })

  ipcMain.handle('knowledge:backendStatus', async () => {
    const db = manager.getDb()
    const py = await pythonRequest<{ status?: {
      mode: string; provider: string; model?: string; dimension?: number; fallback: boolean
      index?: string; knowledgeCount?: number; memoryCount?: number; modelCacheDir?: string; error?: string
    } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_backend_status', {}, 120000
    )
    return requirePython(py?.status, '语义记忆后端')
  })

  ipcMain.handle('memory:backend:get', async () => {
    const db = manager.getDb()
    const py = await pythonRequest<{ config?: Record<string, unknown> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_backend_get', {}, 15000
    )
    return requirePython(py?.config, '记忆后端配置')
  })

  ipcMain.handle('memory:backend:save', async (_event, input: Record<string, any>) => {
    const db = manager.getDb()
    const config: Record<string, any> = JSON.parse(JSON.stringify(input || {}))
    const secrets: Record<string, string | null> = {}
    for (const section of ['embedding', 'vectorStore']) {
      const raw = config[section]
      if (!raw || typeof raw !== 'object') continue
      if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
        secrets[section] = encryptLocalSecret(raw.apiKey.trim())
      } else if (raw.clearApiKey === true) {
        secrets[section] = null
      }
      delete raw.apiKey
      delete raw.clearApiKey
    }
    const py = await pythonRequest<{ config?: Record<string, unknown> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_backend_save',
      { config, secrets }, 30000
    )
    return requirePython(py?.config, '记忆后端配置')
  })

  ipcMain.handle('knowledge:reindex', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<ReturnType<WorkspaceDatabase['getKnowledgeStatus']>>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'reindex_knowledge', { projectId }
    )
    return requirePython(py, '知识库重建')
  })

  ipcMain.handle('knowledge:search', async (_event, query: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ hits?: ReturnType<typeof searchKnowledge> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'search_knowledge',
      { projectId, query: String(query || '') }
    )
    if (py && Array.isArray(py.hits)) return py.hits
    throw new Error('Python 知识库检索服务不可用')
  })

  type MemoryOverviewSnapshot = {
    settings: ReturnType<WorkspaceDatabase['getMemorySettings']>
    projectItems: ReturnType<WorkspaceDatabase['refreshProjectMemory']>
    versionItems: ReturnType<WorkspaceDatabase['refreshVersionMemory']>
    sessionItems: ReturnType<WorkspaceDatabase['listMemoryItems']>
    repositories: ReturnType<WorkspaceDatabase['listCodeRepositories']>
    risks: ReturnType<WorkspaceDatabase['listRiskItems']>
    evolutionRuns: ReturnType<WorkspaceDatabase['listMemoryEvolutionRuns']>
  }

  ipcMain.handle('memory:settings:get', async () => {
    const db = manager.getDb()
    const py = await pythonRequest<{ settings?: ReturnType<WorkspaceDatabase['getMemorySettings']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_settings_get', {}, 15000
    )
    return requirePython(py?.settings, '记忆设置')
  })
  ipcMain.handle('memory:settings:save', async (_event, input: Partial<MemorySettings>) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ settings?: ReturnType<WorkspaceDatabase['saveMemorySettings']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_settings_save', { input }, 15000
    )
    return requirePython(py?.settings, '记忆设置')
  })
  ipcMain.handle('memory:overview', async (_event, versionId?: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ overview?: MemoryOverviewSnapshot }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_overview',
      { projectId: db.getProject().id, versionId: versionId || null }, 60000
    )
    return requirePython(py?.overview, '记忆概览')
  })
  ipcMain.handle('memory:rebuild', async (_event, versionId?: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    if (versionId) {
      await pythonRequest(dbFile, 'memory_generate_risks', { projectId, versionId }, 120000)
    }
    const py = await pythonRequest<{ overview?: MemoryOverviewSnapshot }>(
      dbFile, 'memory_overview', { projectId, versionId: versionId || null }, 60000
    )
    if (py?.overview) return py.overview
    throw new Error('Python 记忆重建服务不可用')
  })
  ipcMain.handle('memory:evolve', async (_event, trigger?: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    const py = await pythonRequest<{ run?: ReturnType<WorkspaceDatabase['evolveProjectKnowledge']> }>(
      dbFile, 'evolve_project_knowledge', { projectId, trigger: trigger || 'manual', force: true }, 120000
    )
    if (py?.run) {
      const refreshed = await pythonRequest<{ items?: unknown[] }>(dbFile, 'refresh_project_memory', { projectId }, 60000)
      if (!refreshed?.items) throw new Error('Python 记忆刷新服务不可用')
      return py.run
    }
    throw new Error('Python 记忆进化服务不可用')
  })
  ipcMain.handle('memory:evolutionHistory', async () => {
    const db = manager.getDb()
    const py = await pythonRequest<{ runs?: ReturnType<WorkspaceDatabase['listMemoryEvolutionRuns']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_evolution_runs',
      { projectId: db.getProject().id, limit: 50 }, 30000
    )
    if (py?.runs) return py.runs
    throw new Error('Python 记忆进化历史服务不可用')
  })
  ipcMain.handle('memory:risks', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ risks?: ReturnType<WorkspaceDatabase['listRiskItems']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'risk_items_list', { projectId, versionId }, 15000
    )
    if (py?.risks) return py.risks
    throw new Error('Python 风险服务不可用')
  })
  ipcMain.handle('memory:generateRisks', async (_event, versionId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ risks?: ReturnType<WorkspaceDatabase['generateVersionRisks']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'memory_generate_risks', { projectId, versionId }, 30000
    )
    const risks = requirePython(py?.risks, '风险生成')
    await refreshVersionMemorySafe(db, projectId, versionId)
    return risks
  })
  ipcMain.handle('repositories:list', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ repositories?: ReturnType<WorkspaceDatabase['listCodeRepositories']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'code_repositories_list', { projectId }, 15000
    )
    if (py?.repositories) return py.repositories
    throw new Error('Python 代码库服务不可用')
  })
  ipcMain.handle('repositories:branches', async (_event, input: { sourceType: 'local' | 'remote'; source: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ branches?: string[] }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'list_repository_branches',
      { sourceType: input.sourceType === 'remote' ? 'remote' : 'local', source: input.source }, 90000
    )
    if (Array.isArray(py?.branches)) return py.branches
    throw new Error('Python 代码库分支服务不可用')
  })
  ipcMain.handle('repositories:create', async (_event, input: CodeRepositoryInput & { enabled?: boolean }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['createCodeRepository']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_code_repository',
      { projectId, input }, 30000
    )
    const repository = requirePython(py?.repository, '代码库创建')
    await refreshProjectMemorySafe(db, projectId)
    await refreshAllVersionMemoriesSafe(db, projectId)
    await refreshCodeUnderstandingWithPython(db, projectId)
    return repository
  })
  ipcMain.handle('repositories:update', async (_event, repositoryId: string, input: CodeRepositoryUpdateInput) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['updateCodeRepository']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_code_repository',
      { repositoryId, input }, 30000
    )
    const repository = requirePython(py?.repository, '代码库更新')
    await refreshProjectMemorySafe(db, repository.projectId)
    await refreshAllVersionMemoriesSafe(db, repository.projectId)
    await refreshCodeUnderstandingWithPython(db, repository.projectId)
    return repository
  })
  ipcMain.handle('repositories:remove', async (_event, repositoryId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_code_repository',
      { repositoryId }, 15000
    )
    if (!py?.ok) throw new Error('Python 代码库删除服务不可用')
    await refreshProjectMemorySafe(db, projectId)
    await refreshAllVersionMemoriesSafe(db, projectId)
    await refreshCodeUnderstandingWithPython(db, projectId)
    return true
  })
  ipcMain.handle('repositories:index', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const errors: string[] = []
    for (const repository of db.listCodeRepositories(projectId).filter((item) => item.enabled)) {
      const branches = Array.from(new Set(repository.bindings.map((binding) => binding.branch).filter(Boolean)))
      for (const branch of branches) {
        try {
          const synced = await syncRepositoryWithPython(db, repository, branch)
          const summary = await scanRepositoryWithPython(db, synced.path)
          await saveRepositoryIndexWithPython(db, repository.id, summary, synced.branch || branch, synced.commit)
        } catch (error) {
          errors.push(`${repository.name} [${branch}]: ${error instanceof Error ? error.message : '索引失败'}`)
        }
      }
    }
    await refreshProjectMemorySafe(db, projectId)
    await refreshAllVersionMemoriesSafe(db, projectId)
    await refreshCodeUnderstandingWithPython(db, projectId)
    return { repositories: db.listCodeRepositories(projectId), errors }
  })
  ipcMain.handle('repositories:startLoad', async (_event, repositoryIds?: string[]) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ job?: CodeRepositoryLoadJob }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'code_load_start',
      { projectId, repositoryIds: Array.isArray(repositoryIds) ? repositoryIds : [] }, 600000
    )
    if (py?.job) return py.job
    throw new Error('Python 代码库加载服务不可用')
  })
  ipcMain.handle('repositories:loadStatus', async () => {
    const db = manager.getDb()
    const py = await pythonRequest<{ job?: CodeRepositoryLoadJob }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'code_load_status', {}, 15000
    )
    if (py?.job) return py.job
    throw new Error('Python 代码库加载服务不可用')
  })

  ipcMain.handle('repositories:updatePreview', async (_event, repositoryId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const repository = db.listCodeRepositories(projectId).find((item) => item.id === repositoryId)
    if (!repository) throw new Error('代码库不存在')
    const py = await pythonRequest<{ preview?: {
      repositoryId: string; repositoryName: string; unitName: string; branch: string
      hasExistingMemory: boolean; changed: boolean; changes: Array<{ label: string; before: string; after: string }>
    } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'repository_update_preview',
      { repositoryId }, 300000
    )
    if (py?.preview) return py.preview
    const units = db.listBusinessUnits(projectId)
    const unitName = repository.bindings.length
      ? repository.bindings.map((binding) => units.find((unit) => unit.id === binding.businessUnitId)?.name || '未知业务单元').join('、')
      : '未关联业务单元'
    const branches = Array.from(new Set(repository.bindings.map((binding) => binding.branch).filter(Boolean)))
    const prepared: Array<{ branch: string; commit: string; index: Awaited<ReturnType<typeof scanCodeRepository>> }> = []
    const changes: Array<{ label: string; before: string; after: string }> = []
    let hasExistingMemory = false
    for (const branch of branches) {
      const synced = await syncRepositoryWithPython(db, repository, branch)
      const index = await scanRepositoryWithPython(db, synced.path)
      const effectiveBranch = synced.branch || branch
      const beforeBinding = repository.bindings.find((binding) => binding.branch === effectiveBranch)
      const beforeRepo: CodeRepository = {
        ...repository,
        branch: effectiveBranch,
        businessUnitIds: beforeBinding ? [beforeBinding.businessUnitId] : [],
        bindings: [],
        ...(beforeBinding?.index ? { index: beforeBinding.index } : {})
      }
      if (!beforeBinding?.index) delete beforeRepo.index
      const afterRepo: CodeRepository = { ...repository, branch: effectiveBranch, index, bindings: [] }
      changes.push(...diffRepositoryMemory(repositoryMemoryParts(beforeRepo, unitName), repositoryMemoryParts(afterRepo, unitName)))
      if (beforeBinding?.index) hasExistingMemory = true
      prepared.push({ branch: effectiveBranch, commit: synced.commit, index })
    }
    pendingRepositoryUpdates.set(repositoryId, { branches: prepared })
    return {
      repositoryId,
      repositoryName: repository.name,
      unitName,
      branch: branches.join('、'),
      branches: repository.bindings.map((binding) => ({
        projectId: binding.projectId,
        businessUnitId: binding.businessUnitId,
        unitName: units.find((unit) => unit.id === binding.businessUnitId)?.name || '未知业务单元',
        branch: binding.branch,
        commit: prepared.find((item) => item.branch === binding.branch)?.commit || ''
      })),
      hasExistingMemory,
      changed: hasExistingMemory && changes.length > 0,
      changes
    }
  })

  ipcMain.handle('repositories:applyUpdate', async (_event, repositoryId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const repository = db.listCodeRepositories(projectId).find((item) => item.id === repositoryId)
    if (!repository) throw new Error('代码库不存在')
    const py = await pythonRequest<{ result?: { repositoryId: string } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'repository_apply_update',
      { repositoryId }, 600000
    )
    if (py?.result) {
      await refreshProjectMemorySafe(db, projectId)
      await refreshAllVersionMemoriesSafe(db, projectId)
      const doc = await refreshCodeUnderstandingWithPython(db, projectId)
      pendingRepositoryUpdates.delete(repositoryId)
      return {
        repositoryId, repositories: db.listCodeRepositories(projectId), documentTitle: doc?.title || ''
      }
    }
    let pending = pendingRepositoryUpdates.get(repositoryId)
    if (!pending) {
      const branches = Array.from(new Set(repository.bindings.map((binding) => binding.branch).filter(Boolean)))
      const prepared: Array<{ branch: string; commit: string; index: Awaited<ReturnType<typeof scanCodeRepository>> }> = []
      for (const branch of branches) {
        const synced = await syncRepositoryWithPython(db, repository, branch)
        prepared.push({ branch: synced.branch || branch, commit: synced.commit, index: await scanRepositoryWithPython(db, synced.path) })
      }
      pending = { branches: prepared }
    }
    for (const item of pending.branches) {
      await saveRepositoryIndexWithPython(db, repositoryId, item.index, item.branch, item.commit)
    }
    await refreshProjectMemorySafe(db, projectId)
    await refreshAllVersionMemoriesSafe(db, projectId)
    const doc = await refreshCodeUnderstandingWithPython(db, projectId)
    pendingRepositoryUpdates.delete(repositoryId)
    return {
      repositoryId,
      repositories: db.listCodeRepositories(projectId),
      documentTitle: doc?.title || ''
    }
  })

  ipcMain.handle('repositories:discardUpdate', async (_event, repositoryId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'repository_discard_update',
      { repositoryId }, 15000
    )
    pendingRepositoryUpdates.delete(repositoryId)
    if (!py?.ok) return true
    return true
  })

  ipcMain.handle('documents:export', async (event, documentId: string) => {
    const db = manager.getDb()
    const doc = db.listDocuments(db.getProject().id).find((item) => item.id === documentId)
    if (!doc) throw new Error('文档不存在')
    const win = BrowserWindow.fromWebContents(event.sender)
    const workspace = manager.getCurrent()
    const originalExt = doc.filePath ? path.extname(doc.filePath) : ''
    const exportExt = originalExt || '.md'
    const options = {
      title: '导出文档',
      defaultPath: path.join(workspace?.path || '', 'exports', `${safeFileName(doc.title)}${exportExt}`),
      filters: originalExt
        ? [{ name: '原文件', extensions: [exportExt.replace(/^\./, '')] }]
        : [{ name: 'Markdown', extensions: ['md'] }]
    }
    const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { canceled: true }
    if (doc.filePath) {
      if (!workspace) throw new Error('尚未打开工作空间')
      await fs.copyFile(path.join(workspace.path, doc.filePath), result.filePath)
      return { canceled: false, path: result.filePath }
    }
    const py = await pythonRequest<{ markdown?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'document_export_markdown',
      { projectId: db.getProject().id, documentId }, 15000
    )
    const markdown = requirePython(py?.markdown, '文档导出')
    await fs.writeFile(result.filePath, markdown, 'utf8')
    return { canceled: false, path: result.filePath }
  })

  ipcMain.handle('documents:exportAll', async (event) => {
    const db = manager.getDb()
    const project = db.getProject()
    const docs = db.listDocuments(project.id)
    const win = BrowserWindow.fromWebContents(event.sender)
    const workspace = manager.getCurrent()
    const options = {
      title: '导出全部项目文档',
      defaultPath: path.join(workspace?.path || '', 'exports', `${safeFileName(project.short)}-项目文档.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    }
    const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { canceled: true, count: 0 }
    const py = await pythonRequest<{ result?: { content: string; count: number } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'documents_export_all_markdown',
      { projectId: project.id }, 30000
    )
    const content = requirePython(py?.result?.content, '项目文档导出')
    await fs.writeFile(result.filePath, content, 'utf8')
    return { canceled: false, path: result.filePath, count: docs.length }
  })

  ipcMain.handle('skills:create', async (_event, input: { name: string; description: string; instructions: string; enabled?: boolean }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ skill?: ReturnType<WorkspaceDatabase['createSkill']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_skill', { projectId, input }
    )
    return requirePython(py?.skill, '技能创建')
  })

  ipcMain.handle('skills:update', async (_event, id: string, input: { name?: string; description?: string; instructions?: string; enabled?: boolean }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ skill?: ReturnType<WorkspaceDatabase['updateSkill']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_skill', { skillId: id, input }
    )
    return requirePython(py?.skill, '技能更新')
  })

  ipcMain.handle('skills:delete', async (_event, id: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_skill', { skillId: id }
    )
    if (!py?.ok) throw new Error('Python 技能删除服务不可用')
    return true
  })

  ipcMain.handle('skills:versions', async (_event, id: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ versions?: ReturnType<WorkspaceDatabase['listCapabilityVersions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'capability_versions_list',
      { projectId, entityType: 'skill', entityId: id }
    )
    if (py?.versions) return py.versions
    throw new Error('Python 技能服务不可用')
  })

  ipcMain.handle('workflows:create', async (_event, input: { name: string; description: string; steps: string[]; enabled?: boolean; triggerType?: 'manual' | 'daily'; triggerTime?: string }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ workflow?: ReturnType<WorkspaceDatabase['createWorkflow']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_workflow', { projectId, input }
    )
    return requirePython(py?.workflow, '工作流创建')
  })

  ipcMain.handle('workflows:update', async (_event, id: string, input: { name?: string; description?: string; steps?: string[]; enabled?: boolean; triggerType?: 'manual' | 'daily'; triggerTime?: string }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ workflow?: ReturnType<WorkspaceDatabase['updateWorkflow']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_workflow', { workflowId: id, input }
    )
    return requirePython(py?.workflow, '工作流更新')
  })

  ipcMain.handle('workflows:delete', async (_event, id: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_workflow', { workflowId: id }
    )
    if (!py?.ok) throw new Error('Python 工作流删除服务不可用')
    return true
  })

  ipcMain.handle('workflows:versions', async (_event, id: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ versions?: ReturnType<WorkspaceDatabase['listCapabilityVersions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'capability_versions_list',
      { projectId, entityType: 'workflow', entityId: id }
    )
    if (py?.versions) return py.versions
    throw new Error('Python 工作流服务不可用')
  })

  ipcMain.handle('capabilities:restoreVersion', async (_event, revisionId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ result?: ReturnType<WorkspaceDatabase['restoreCapabilityVersion']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'restore_capability_version', { revisionId }
    )
    return requirePython(py?.result, '能力版本恢复')
  })

  ipcMain.handle('capabilities:exportTemplate', async (event, entityType: 'skill' | 'workflow', entityId: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const entity = entityType === 'skill'
      ? db.listSkills(project.id).find((item) => item.id === entityId)
      : db.listWorkflows(project.id).find((item) => item.id === entityId)
    if (!entity) throw new Error('能力不存在')
    const payload = entityType === 'skill'
      ? {
          schemaVersion: 1,
          entityType: 'skill',
          name: entity.name,
          description: entity.description,
          instructions: (entity as { instructions?: string }).instructions || '',
          enabled: entity.enabled
        }
      : {
          schemaVersion: 1,
          entityType: 'workflow',
          name: entity.name,
          description: entity.description,
          steps: (entity as { steps?: string[] }).steps || [],
          enabled: entity.enabled
        }
    const py = await pythonRequest<{ payload?: typeof payload }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'capability_template_export',
      { projectId: project.id, entityType, entityId }, 15000
    )
    if (py?.payload) Object.assign(payload, py.payload)
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), `${entity.name}-${entityType}-template.json`)
    const save = win
      ? await dialog.showSaveDialog(win, { title: '导出模板', defaultPath, filters: [{ name: '模板 JSON', extensions: ['json'] }] })
      : await dialog.showSaveDialog({ title: '导出模板', defaultPath, filters: [{ name: '模板 JSON', extensions: ['json'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    await fs.writeFile(save.filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { canceled: false, path: save.filePath }
  })

  ipcMain.handle('capabilities:importTemplate', async (event, entityType: 'skill' | 'workflow') => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '导入模板',
      properties: ['openFile'],
      filters: [{ name: '模板 JSON', extensions: ['json'] }]
    }
    const open = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (open.canceled || !open.filePaths.length) return { canceled: true }
    const data = JSON.parse(await fs.readFile(open.filePaths[0], 'utf8')) as {
      schemaVersion?: number
      entityType?: string
      name?: string
      description?: string
      instructions?: string
      steps?: string[]
      enabled?: boolean
    }
    if (Number(data.schemaVersion) !== 1 || !data.name?.trim()) throw new Error('模板文件格式无效')
    const db = manager.getDb()
    const project = db.getProject()
    const py = await pythonRequest<{ result?: { type: 'skill' | 'workflow'; entity: ReturnType<WorkspaceDatabase['createSkill']> | ReturnType<WorkspaceDatabase['createWorkflow']> } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'capability_template_import',
      { projectId: project.id, entityType, data }, 30000
    )
    if (py?.result) return { canceled: false, ...py.result }
    if (data.entityType === 'workflow') {
      return {
        canceled: false,
        type: 'workflow',
        entity: db.createWorkflow(project.id, {
          name: `${data.name.trim()}（模板导入）`,
          description: data.description || '',
          steps: Array.isArray(data.steps) ? data.steps : [],
          enabled: data.enabled !== false
        })
      }
    }
    if (data.entityType === 'skill') {
      return {
        canceled: false,
        type: 'skill',
        entity: db.createSkill(project.id, {
          name: `${data.name.trim()}（模板导入）`,
          description: data.description || '',
          instructions: data.instructions || '',
          enabled: data.enabled !== false
        })
      }
    }
    throw new Error(`模板类型与目标不匹配：${entityType}`)
  })

  ipcMain.handle('capabilities:uploadSkill', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '上传自定义 Skill',
      properties: ['openFile'],
      filters: [{ name: 'Skill 文件（JSON / Markdown / 文本）', extensions: ['json', 'md', 'markdown', 'txt'] }]
    }
    const open = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (open.canceled || !open.filePaths.length) return { canceled: true }
    const filePath = open.filePaths[0]
    const rawText = await fs.readFile(filePath, 'utf8')
    const db = manager.getDb()
    const project = db.getProject()
    const py = await pythonRequest<{ skill?: ReturnType<WorkspaceDatabase['createSkill']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'upload_skill',
      { projectId: project.id, fileName: path.basename(filePath), raw: rawText }, 30000
    )
    if (py?.skill) return { canceled: false, entity: py.skill }
    const parsed = parseSkillUpload(path.basename(filePath), rawText)
    // Uploaded files always become custom skills, auto-enabled so the next control turn can use them.
    const entity = db.createSkill(project.id, {
      name: parsed.name,
      description: parsed.description,
      instructions: parsed.instructions,
      enabled: true
    })
    return { canceled: false, entity }
  })

  ipcMain.handle('workflows:run', async (_event, id: string, input: string) => {
    const db = manager.getDb()
    const secrets = manager.getSecrets()
    const project = db.getProject()
    const workflow = db.listWorkflows(project.id).find((item) => item.id === id)
    if (!workflow) throw new Error('工作流不存在')
    const modelConfig: ModelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
    if (modelConfig.provider !== 'demo' && modelConfig.provider !== 'ollama' && !modelConfig.hasApiKey) {
      throw new Error('尚未配置模型 API Key / SK')
    }
    const py = await pythonRequest<{ result?: Awaited<ReturnType<typeof runWorkflow>>; handled?: boolean; error?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'run_workflow', {
        projectId: project.id, workflowId: workflow.id, input, config: modelConfig,
        apiKey: activeModelApiKey(modelConfig, secrets)
      }, 600000
    )
    if (py?.handled) throw new Error(py.error || '工作流执行失败')
    if (py?.result) return py.result
    throw new Error('Python 工作流执行服务不可用')
  })

  ipcMain.handle('workflows:runs', async (_event, workflowId?: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ runs?: ReturnType<WorkspaceDatabase['listWorkflowRuns']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'workflow_runs_list',
      { projectId: db.getProject().id, workflowId: workflowId || null }, 15000
    )
    if (Array.isArray(py?.runs)) return py.runs
    return db.listWorkflowRuns(db.getProject().id, workflowId)
  })

  ipcMain.handle('mcp:create', async (_event, input: { name: string; transport: 'stdio' | 'sse' | 'http'; command: string; args: string[]; env?: Record<string, string>; allowedTools?: string[]; enabled?: boolean }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ server?: ReturnType<WorkspaceDatabase['createMcpServer']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_mcp_server', { projectId, input }
    )
    return requirePython(py?.server, 'MCP 创建')
  })

  ipcMain.handle('mcp:update', async (_event, id: string, input: { name?: string; transport?: 'stdio' | 'sse' | 'http'; command?: string; args?: string[]; env?: Record<string, string>; allowedTools?: string[]; enabled?: boolean }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ server?: ReturnType<WorkspaceDatabase['updateMcpServer']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_mcp_server', { serverId: id, input }
    )
    return requirePython(py?.server, 'MCP 更新')
  })

  ipcMain.handle('mcp:delete', async (_event, id: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_mcp_server', { serverId: id }
    )
    if (!py?.ok) throw new Error('Python MCP 删除服务不可用')
    return true
  })

  ipcMain.handle('mcp:statuses', async () => {
    const db = manager.getDb()
    const project = db.getProject()
    const servers = db.listMcpServers(project.id)
    const py = await pythonRequest<{ statuses?: ReturnType<McpManager['listStatuses']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'mcp_statuses', { projectId: project.id }, 15000
    )
    if (!py?.statuses) throw new Error('Python MCP 服务不可用')
    return servers.map((server) => py.statuses!.find((status) => status.serverId === server.id) || {
      serverId: server.id, serverName: server.name, status: 'disconnected' as const, tools: []
    })
  })

  ipcMain.handle('mcp:connect', async (event, id: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const server = db.listMcpServers(project.id).find((item) => item.id === id)
    if (!server) throw new Error('MCP 配置不存在')
    const mcpDbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    const pyCurrent = await pythonRequest<{ statuses?: ReturnType<McpManager['listStatuses']> }>(mcpDbFile, 'mcp_statuses', { projectId: project.id }, 15000)
    if (!pyCurrent?.statuses) throw new Error('Python MCP 服务不可用')
    const currentStatus = pyCurrent.statuses.find((item) => item.serverId === id)
    if (currentStatus?.status !== 'connected') {
      const win = BrowserWindow.fromWebContents(event.sender)
      const detail = server.transport === 'stdio'
        ? `将启动本地进程：\n${server.command} ${server.args.join(' ')}${server.env && Object.keys(server.env).length ? `\n环境变量：${Object.keys(server.env).join('、')}` : ''}`
        : `将连接地址：\n${server.command}`
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['取消', '允许连接'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: '确认连接 MCP 服务',
        message: `确认连接「${server.name}」并允许其暴露工具？`,
        detail
      }
      const confirmation = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
      if (confirmation.response !== 1) throw new Error('已取消 MCP 连接')
    }
    const py = await pythonRequest<{ status?: ReturnType<McpManager['listStatuses']>[number] }>(
      mcpDbFile, 'mcp_connect',
      { projectId: project.id, serverId: id }, 120000
    )
    if (py?.status) return py.status
    throw new Error('Python MCP 服务不可用')
  })

  ipcMain.handle('mcp:disconnect', async (_event, id: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ statuses?: ReturnType<McpManager['listStatuses']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'mcp_disconnect', { projectId, serverId: id }, 30000
    )
    if (!py?.statuses) throw new Error('Python MCP 服务不可用')
    return db.listMcpServers(projectId).map((server) => py.statuses!.find((status) => status.serverId === server.id) || {
      serverId: server.id, serverName: server.name, status: 'disconnected' as const, tools: []
    })
  })

  ipcMain.handle('mcp:callTool', async (_event, serverId: string, toolName: string, args: Record<string, unknown>) => {
    const db = manager.getDb()
    const project = db.getProject()
    const server = db.listMcpServers(project.id).find((item) => item.id === serverId)
    if (!server) throw new Error('MCP 配置不存在')
    const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    const pyStatus = await pythonRequest<{ statuses?: ReturnType<McpManager['listStatuses']> }>(dbFile, 'mcp_statuses', { projectId: project.id }, 15000)
    if (!pyStatus?.statuses) throw new Error('Python MCP 服务不可用')
    const currentPython = pyStatus.statuses.find((item) => item.serverId === serverId)
    if (currentPython && currentPython.status !== 'connected') {
      const connected = await pythonRequest<{ status?: ReturnType<McpManager['listStatuses']>[number] }>(dbFile, 'mcp_connect', { projectId: project.id, serverId }, 120000)
      if (connected?.status?.status !== 'connected' && connected?.status) throw new Error(connected.status.error || 'MCP 连接失败')
    }
    const pyResult = await pythonRequest<{ ok?: boolean; result?: string; error?: string; errorCode?: string; retryScope?: 'next_turn' }>(dbFile, 'mcp_call_tool', { serverId, toolName, args }, 120000)
    if (!pyResult) throw new Error('Python MCP 服务不可用')
    if (pyResult.ok) {
      db.appendMcpAudit(project.id, serverId, server.name, toolName, args, pyResult.result || '')
      return pyResult.result || ''
    }
    const code = pyResult.errorCode === 'MCP_TOOL_TIMEOUT' || pyResult.errorCode === 'MCP_TOOL_NOT_ALLOWED' ? pyResult.errorCode : 'MCP_TOOL_CALL_FAILED'
    throw new McpToolError(code, pyResult.error || 'MCP 工具调用失败', pyResult.retryScope)
  })

  ipcMain.handle('mcp:audit', async (_event, input?: { page?: number; pageSize?: number }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ page?: ReturnType<WorkspaceDatabase['listMcpAuditPage']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'mcp_audit_page',
      { projectId, page: input?.page || 1, pageSize: input?.pageSize || 10 }
    )
    return requirePython(py?.page, 'MCP 审计')
  })

  ipcMain.handle('environments:create', async (_event, input: { name: string; kind: string; baseUrl: string; isCurrent?: boolean }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ environment?: ReturnType<WorkspaceDatabase['createEnvironment']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'create_environment', { projectId, input }
    )
    return requirePython(py?.environment, '环境创建')
  })

  ipcMain.handle('environments:update', async (_event, id: string, input: { name?: string; kind?: string; baseUrl?: string; isCurrent?: boolean }) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ environment?: ReturnType<WorkspaceDatabase['updateEnvironment']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'update_environment', { envId: id, input }
    )
    return requirePython(py?.environment, '环境更新')
  })

  ipcMain.handle('environments:delete', async (_event, id: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_environment', { envId: id }
    )
    if (!py?.ok) throw new Error('Python 环境删除服务不可用')
    return true
  })

  ipcMain.handle('vault:list', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ vaultEntries?: ReturnType<WorkspaceDatabase['listVaultEntries']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_entries_list', { projectId }
    )
    if (py?.vaultEntries) return py.vaultEntries
    throw new Error('Python 密码箱服务不可用')
  })

  ipcMain.handle(
    'vault:create',
    async (_event, input: { environmentId: string; type?: string; site: string; url: string; username: string; password: string; note: string; allowReveal?: boolean; allowCopy?: boolean; allowAutoFill?: boolean; allowedDomains?: string[] }) => {
      if (!input.password?.trim()) throw new Error('密码不能为空')
      const db = manager.getDb()
      const projectId = db.getProject().id
      const input_ = {
        environmentId: input.environmentId,
        type: input.type,
        site: input.site,
        url: input.url,
        username: input.username,
        note: input.note,
        passwordEncrypted: encryptLocalSecret(input.password),
        strength: passwordStrength(input.password),
        allowReveal: input.allowReveal,
        allowCopy: input.allowCopy,
        allowAutoFill: input.allowAutoFill,
        allowedDomains: input.allowedDomains
      }
      const py = await pythonRequest<{ entry?: ReturnType<WorkspaceDatabase['createVaultEntry']> }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_create_entry', { projectId, input: input_ }, 30000
      )
      if (py?.entry) return py.entry
      throw new Error('Python 密码箱服务不可用')
    }
  )

  ipcMain.handle(
    'vault:update',
    async (_event, id: string, input: { environmentId?: string; type?: string; site?: string; url?: string; username?: string; password?: string; note?: string; allowReveal?: boolean; allowCopy?: boolean; allowAutoFill?: boolean; allowedDomains?: string[] }) => {
      const { password, ...rest } = input
      const next = password?.trim()
        ? { ...rest, passwordEncrypted: encryptLocalSecret(password), strength: passwordStrength(password) }
        : rest
      const db = manager.getDb()
      const py = await pythonRequest<{ entry?: ReturnType<WorkspaceDatabase['updateVaultEntry']> }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_update_entry', { entryId: id, input: next }, 30000
      )
      if (py?.entry) return py.entry
      throw new Error('Python 密码箱服务不可用')
    }
  )

  ipcMain.handle('vault:delete', async (_event, id: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delete_vault_entry', { entryId: id }
    )
    if (!py?.ok) throw new Error('Python 密码箱服务不可用')
    return true
  })

  ipcMain.handle('vault:reveal', async (_event, id: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const pyEntries = await pythonRequest<{ vaultEntries?: ReturnType<WorkspaceDatabase['listVaultEntries']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_entries_list', { projectId }, 15000
    )
    if (!pyEntries?.vaultEntries) throw new Error('Python 密码箱服务不可用')
    const entry = pyEntries.vaultEntries.find((item) => item.id === id)
    if (!entry) throw new Error('密码条目不存在')
    const recordAudit = async (action: string, detail: string): Promise<void> => {
      const result = await pythonRequest<{ ok?: boolean }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_record_audit',
        { projectId, entryId: id, action, detail }, 15000
      )
      if (!result?.ok) throw new Error('Python 密码箱审计服务不可用')
    }
    if (!entry.allowReveal) {
      await recordAudit('拒绝查看密码', entry.site)
      throw new Error('该条目未授权查看密码，请在密码箱权限设置中开启')
    }
    const encryptedResult = await pythonRequest<{ encrypted?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_get_encrypted', { entryId: id }, 15000
    )
    if (!encryptedResult?.encrypted) throw new Error('Python 密码箱服务不可用')
    const encrypted = encryptedResult.encrypted
    await recordAudit('查看密码', entry.site)
    return decryptLocalSecret(encrypted)
  })

  ipcMain.handle('vault:copyPassword', async (_event, id: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const pyEntries = await pythonRequest<{ vaultEntries?: ReturnType<WorkspaceDatabase['listVaultEntries']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_entries_list', { projectId }, 15000
    )
    if (!pyEntries?.vaultEntries) throw new Error('Python 密码箱服务不可用')
    const entry = pyEntries.vaultEntries.find((item) => item.id === id)
    if (!entry) throw new Error('密码条目不存在')
    const recordAudit = async (action: string, detail: string): Promise<void> => {
      const result = await pythonRequest<{ ok?: boolean }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_record_audit',
        { projectId, entryId: id, action, detail }, 15000
      )
      if (!result?.ok) throw new Error('Python 密码箱审计服务不可用')
    }
    if (!entry.allowCopy) {
      await recordAudit('拒绝复制密码', entry.site)
      throw new Error('该条目未授权复制密码，请在密码箱权限设置中开启')
    }
    const encryptedResult = await pythonRequest<{ encrypted?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_get_encrypted', { entryId: id }, 15000
    )
    if (!encryptedResult?.encrypted) throw new Error('Python 密码箱服务不可用')
    clipboard.writeText(decryptLocalSecret(encryptedResult.encrypted))
    await recordAudit('复制密码', entry.site)
    return true
  })

  ipcMain.handle('vaultFill:status', async () => {
    if (!manager.getCurrent()) return vaultFillServer.status()
    const db = manager.getDb()
    const extensionPath = vaultFillServer.status().extensionPath
    const py = await pythonRequest<{ status?: { running: boolean; port: number; token: string; url: string; extensionPath: string } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_fill_status', { extensionPath }, 15000
    )
    if (py?.status) return { ...py.status, extensionPath: py.status.extensionPath || extensionPath }
    return vaultFillServer.status()
  })
  ipcMain.handle('vault:openUrl', async (_event, id: string): Promise<VaultOpenResult> => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    const pyEntries = await pythonRequest<{ vaultEntries?: ReturnType<WorkspaceDatabase['listVaultEntries']> }>(
      dbFile, 'vault_entries_list', { projectId }, 15000
    )
    if (!pyEntries?.vaultEntries) throw new Error('Python 密码箱服务不可用')
    const entry = pyEntries.vaultEntries.find((item) => item.id === id)
    if (!entry) throw new Error('密码条目不存在')
    if (entry.type !== 'website') throw new Error('仅网站类型凭据支持打开网址')
    let parsedUrl: URL
    try {
      parsedUrl = new URL(entry.url.trim())
    } catch {
      throw new Error('请先填写有效的网址')
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Error('仅支持 http/https 网址')
    const targetUrl = parsedUrl.toString()
    const recordAudit = async (detail: string): Promise<void> => {
      const result = await pythonRequest<{ ok?: boolean }>(
        dbFile, 'vault_record_audit', { projectId, entryId: id, action: '打开网址', detail }, 15000
      )
      if (!result?.ok) throw new Error('Python 密码箱审计服务不可用')
    }
    const detail = `${parsedUrl.hostname} · ${entry.site}`
    if (!entry.allowAutoFill) {
      await shell.openExternal(targetUrl)
      await recordAudit(`${detail}（未开启自动填充）`)
      return { opened: true, autoFill: false, reason: 'auto-fill-disabled', url: targetUrl }
    }
    const extensionPath = vaultFillServer.status().extensionPath
    let pythonFillStatus: { running?: boolean } | undefined
    try {
      const statusResult = await pythonRequest<{ status?: { running?: boolean } }>(
        dbFile, 'vault_fill_status', { extensionPath }, 15000
      )
      pythonFillStatus = statusResult?.status
    } catch {
      pythonFillStatus = undefined
    }
    const running = Boolean(pythonFillStatus?.running) || vaultFillServer.status().running
    if (!running) {
      await shell.openExternal(targetUrl)
      await recordAudit(`${detail}（填充服务未启动）`)
      return { opened: true, autoFill: false, reason: 'fill-service-stopped', url: targetUrl }
    }
    let prepared = false
    try {
      const intentResult = await pythonRequest<{ intent?: { token?: string } }>(
        dbFile, 'vault_fill_prepare', { entryId: id, targetUrl }, 15000
      )
      if (intentResult?.intent?.token) prepared = true
    } catch {
      prepared = false
    }
    if (!prepared) {
      try {
        vaultFillServer.prepareIntent(id, targetUrl)
        prepared = true
      } catch {
        prepared = false
      }
    }
    if (!prepared) {
      await shell.openExternal(targetUrl)
      await recordAudit(`${detail}（自动填充未准备成功）`)
      return { opened: true, autoFill: false, reason: 'fill-intent-failed', url: targetUrl }
    }
    await shell.openExternal(targetUrl)
    await recordAudit(`${detail}（等待浏览器扩展自动填充）`)
    return { opened: true, autoFill: true, reason: 'intent-prepared', url: targetUrl }
  })
  ipcMain.handle('vaultFill:start', async () => {
    if (!manager.getCurrent()) throw new Error('尚未打开工作空间')
    const db = manager.getDb()
    const extensionPath = vaultFillServer.status().extensionPath
    const py = await pythonRequest<{ status?: { running: boolean; port: number; token: string; url: string; extensionPath: string } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_fill_start', {
        dbPath: path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), extensionPath
      }, 30000
    )
    if (py?.status) {
      const status = { ...py.status, extensionPath: py.status.extensionPath || extensionPath }
      db.recordVaultAudit(db.getProject().id, 'vault-fill', '启动填充服务', `127.0.0.1:${status.port}`)
      return status
    }
    const status = await vaultFillServer.start()
    db.recordVaultAudit(db.getProject().id, 'vault-fill', '启动填充服务', `127.0.0.1:${status.port}`)
    return status
  })
  ipcMain.handle('vaultFill:stop', async () => {
    if (manager.getCurrent()) {
      const db = manager.getDb()
      const py = await pythonRequest<{ status?: { running: boolean; port: number; token: string; url: string; extensionPath: string } }>(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_fill_stop', {}, 30000
      )
      if (py?.status) {
        await vaultFillServer.stop()
        db.recordVaultAudit(db.getProject().id, 'vault-fill', '停止填充服务', '本地服务已停止')
        return { ...py.status, running: false, port: 0, token: '', url: '', extensionPath: py.status.extensionPath || vaultFillServer.status().extensionPath }
      }
    }
    const status = await vaultFillServer.stop()
    if (manager.getCurrent()) {
      const db = manager.getDb()
      db.recordVaultAudit(db.getProject().id, 'vault-fill', '停止填充服务', '本地服务已停止')
    }
    return status
  })

  ipcMain.handle('vault:audit', async (_event, input?: { page?: number; pageSize?: number }) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ page?: ReturnType<WorkspaceDatabase['listVaultAuditPage']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_audit_page',
      { projectId, page: input?.page || 1, pageSize: input?.pageSize || 10 }
    )
    return requirePython(py?.page, '密码箱审计')
  })

  ipcMain.handle('vault:export', async (event) => {
    const db = manager.getDb()
    const project = db.getProject()
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), `${project.name}-vault-export.json`)
    const save = win
      ? await dialog.showSaveDialog(win, { title: '导出密码箱', defaultPath, filters: [{ name: '密码箱 JSON', extensions: ['json'] }] })
      : await dialog.showSaveDialog({ title: '导出密码箱', defaultPath, filters: [{ name: '密码箱 JSON', extensions: ['json'] }] })
    if (save.canceled || !save.filePath) return { canceled: true }
    const py = await pythonRequest<{ json?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_export', { projectId: project.id }, 30000
    )
    if (typeof py?.json !== 'string') throw new Error('Python 密码箱服务不可用')
    await fs.writeFile(save.filePath, py.json, 'utf8')
    return { canceled: false, path: save.filePath }
  })

  ipcMain.handle('vault:import', async (event) => {
    const db = manager.getDb()
    const project = db.getProject()
    db.recordVaultAudit(project.id, 'vault-import', '开始导入密码箱', '通过文件导入')
    const win = BrowserWindow.fromWebContents(event.sender)
    const options: OpenDialogOptions = {
      title: '导入密码箱',
      properties: ['openFile'],
      filters: [{ name: '密码箱 JSON', extensions: ['json'] }]
    }
    const open = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (open.canceled || !open.filePaths.length) return { canceled: true }
    const serialized = await fs.readFile(open.filePaths[0], 'utf8')
    const py = await pythonRequest<{ result?: { environments: number; entries: number } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'vault_import', { serialized }, 30000
    )
    if (!py?.result) throw new Error('Python 密码箱服务不可用')
    const result = py.result
    return { canceled: false, ...result }
  })

  ipcMain.handle('clipboard:write', (_event, text: string) => {
    clipboard.writeText(String(text))
    return true
  })

  ipcMain.handle('control:createSession', async (_event, mode: AgentMode) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ session?: ReturnType<WorkspaceDatabase['createSession']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'control_create_session', { projectId, mode }
    )
    return requirePython(py?.session, '会话创建')
  })

  ipcMain.handle('control:listSessions', async () => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ sessions?: ReturnType<WorkspaceDatabase['listSessions']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'control_sessions_list', { projectId }
    )
    return requirePython(py?.sessions, '会话列表')
  })

  ipcMain.handle('control:listMessages', async (_event, sessionId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ messages?: ReturnType<WorkspaceDatabase['listMessages']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'control_messages_list', { sessionId }
    )
    if (py?.messages) return py.messages
    throw new Error('Python 会话服务不可用')
  })
  ipcMain.handle('control:sessionStats', async (_event, sessionId: string) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ stats?: ReturnType<WorkspaceDatabase['getSessionStats']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'control_session_stats', { sessionId }
    )
    return requirePython(py?.stats, '会话统计')
  })
  ipcMain.handle('control:modelRequests', async (_event, sessionId: string, limit?: number) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ requests?: ReturnType<WorkspaceDatabase['getModelRequestUsage']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'control_model_requests',
      { sessionId, limit: limit || 100 }
    )
    return requirePython(py?.requests, '请求用量')
  })

  ipcMain.handle('control:setMode', async (_event, sessionId: string, mode: AgentMode) => {
    const db = manager.getDb()
    const py = await pythonRequest<{ session?: ReturnType<WorkspaceDatabase['setSessionMode']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'control_set_mode', { sessionId, mode }
    )
    return requirePython(py?.session, '会话模式')
  })

  const localUserLabel = (): string => process.env['USERNAME'] || process.env['USER'] || '本机用户'

  /**
   * Persist a paused turn atomically with the sandbox rows it waits for. The
   * assistant tool_calls message is kept in this checkpoint (not in the live
   * transcript) until every matching tool result exists.
   */
  const persistPausedTurn = (
    db: WorkspaceDatabase,
    projectId: string,
    sessionId: string,
    paused: PausedTurnState,
    actions: PendingAgentAction[]
  ): ReturnType<WorkspaceDatabase['createSandboxItem']>[] => {
    const now = new Date().toISOString()
    const record: PausedTurnRecord = {
      state: paused,
      resolvedResults: [],
      pendingActions: actions,
      createdAt: now,
      updatedAt: now
    }
    db.setPausedTurn(sessionId, record)
    return actions.map((action) => db.createSandboxItem(
      projectId,
      sessionId,
      'tool-action',
      action.title,
      action.description,
      action,
      {
        turnId: paused.turnId,
        toolCallId: action.toolCallId || '',
        step: paused.iterations,
        sideEffectClass: action.kind === 'mcp' ? 'external-mcp-write' : 'workbench-content-delete'
      }
    ))
  }

  const resolvePausedResult = (
    db: WorkspaceDatabase,
    sessionId: string,
    item: ReturnType<WorkspaceDatabase['getSandboxItem']>,
    content: string
  ): { paused: PausedTurnRecord | null; allResolved: boolean } => {
    const paused = db.getPausedTurn(sessionId)
    if (!paused || !item.turnId || paused.state.turnId !== item.turnId) return { paused: null, allResolved: false }
    const callId = item.toolCallId || item.id
    const resolved: AgentToolResultRecord[] = [
      ...paused.resolvedResults.filter((entry) => entry.toolCallId !== callId),
      { toolCallId: callId, name: String((item.payload as { name?: string } | undefined)?.name || item.title), content }
    ]
    const results = new Map<string, AgentToolResultRecord>()
    for (const entry of [...paused.state.completedResults, ...resolved]) results.set(entry.toolCallId, entry)
    const allResolved = paused.state.toolOrder.every((id) => results.has(id))
    const next: PausedTurnRecord = {
      ...paused,
      resolvedResults: resolved,
      updatedAt: new Date().toISOString()
    }
    db.setPausedTurn(sessionId, next)
    return { paused: next, allResolved }
  }

  /**
   * Continue a paused turn after every P0 call in its batch has a result. No
   * new user message is appended: the tool results are attached to the
   * original assistant tool_calls and callModel resumes at the same boundary.
   */
  const continuePausedTurn = async (
    event: Electron.IpcMainInvokeEvent | { sender: Electron.WebContents },
    db: WorkspaceDatabase,
    sessionId: string
  ): Promise<{ pending: boolean }> => {
    const paused = db.getPausedTurn(sessionId)
    if (!paused) return { pending: false }
    const session = db.getSession(sessionId)
    const project = db.getProject()
    if (project.id !== paused.state.projectId) throw new Error('当前项目已切换，不能继续原会话的暂停回合')
    if (session.mode !== 'execute') throw new Error('当前会话已不是执行模式，不能继续执行待确认操作')
    const secrets = manager.getSecrets()
    const modelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
    if (modelConfig.provider !== 'demo' && modelConfig.provider !== 'ollama' && !modelConfig.hasApiKey) {
      throw new Error('尚未配置模型 API Key / SK，无法继续执行')
    }
    const controller = new AbortController()
    activeControllers.set(sessionId, controller)
    const emit = (payload: AgentStreamEvent): void => {
      if (!event.sender.isDestroyed()) event.sender.send('control:stream', payload)
    }
    const contextRequirementId = paused.state.contextRequirementId
    try {
      emit({ sessionId, type: 'status', text: '已确认，继续执行…' })
      let result: Awaited<ReturnType<typeof runAgent>>
      const pyResumed = await pythonRequest<{
        result?: {
          text: string
          messages: Parameters<WorkspaceDatabase['setSessionTranscript']>[1]
          usage?: Awaited<ReturnType<typeof runAgent>>['usage']
          metrics?: Awaited<ReturnType<typeof runAgent>>['metrics']
          stoppedReason?: string
        }
        pausedState?: Awaited<ReturnType<typeof runAgent>>['paused']
        pendingActions?: Awaited<ReturnType<typeof runAgent>>['pendingActions']
      }>(path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'agent_resume_context', {
        config: modelConfig,
        apiKey: activeModelApiKey(modelConfig, secrets),
        sessionId,
        turnId: paused.state.turnId,
        maxIterations: modelConfig.maxToolIterations,
        allowWrite: true,
        state: { mode: session.mode, projectId: project.id, input: '' },
        runtime: { knowledge: [] },
        resume: { state: paused.state, resolvedResults: paused.resolvedResults }
      }, 600000)
      if (!pyResumed?.result) throw new Error('Python Agent 续跑失败')
      if (pyResumed.result.stoppedReason === 'cancelled') throw new Error('已取消请求')
      if (pyResumed.pausedState) {
        result = {
          text: pyResumed.result.text,
          citations: paused.state.citations || [],
          usage: pyResumed.result.usage,
          metrics: pyResumed.result.metrics,
          paused: pyResumed.pausedState,
          pendingActions: pyResumed.pendingActions || []
        }
      } else {
        db.setSessionTranscript(sessionId, pyResumed.result.messages)
        result = {
          text: pyResumed.result.text,
          citations: paused.state.citations || [],
          usage: pyResumed.result.usage,
          metrics: pyResumed.result.metrics
        }
      }
      if (result.paused) {
        const items = persistPausedTurn(db, project.id, sessionId, result.paused, result.pendingActions || [])
        const text = `已暂停：有 ${items.length} 个 P0 操作等待确认。`
        db.addMessage(sessionId, 'assistant', text, session.mode, [], { requirementId: contextRequirementId || null, versionId: null })
        emit({ sessionId, type: 'done', text })
        return { pending: true }
      }
      db.clearPausedTurn(sessionId)
      const assistantText = result.text.trim() || '模型没有返回内容'
      db.addMessage(sessionId, 'assistant', assistantText, session.mode, result.citations || [], {
        requirementId: contextRequirementId || null,
        versionId: null
      })
      try {
        const versions = db.listVersions(project.id)
        const currentVersion = versions.find((version) => version.id === project.currentVersionId)
          || versions.find((version) => version.isCurrent)
          || versions[0]
        await refreshSessionMemorySafe(db, project.id, sessionId, {
          versionId: currentVersion?.id || null,
          businessUnitId: currentVersion?.businessUnitId || null
        })
      } catch (error) {
        console.error('Session memory refresh failed:', error)
      }
      const fullUsage = result.usage
      // Python/TS both return cumulative usage for a resumed turn, while the
      // first (paused) provider call was already aggregated into model_usage.
      // Record only the post-resume delta so session totals equal the sum of
      // per-request usage rows instead of counting the paused prefix twice.
      const priorUsage = paused.state.usage
      const usage = fullUsage ? {
        ...fullUsage,
        promptTokens: Math.max(0, fullUsage.promptTokens - (priorUsage.promptTokens || 0)),
        completionTokens: Math.max(0, fullUsage.completionTokens - (priorUsage.completionTokens || 0)),
        totalTokens: Math.max(0, fullUsage.totalTokens - (priorUsage.totalTokens || 0)),
        cachedPromptTokens: Math.max(0, (fullUsage.cachedPromptTokens || 0) - (priorUsage.cachedPromptTokens || 0)),
        cacheWriteTokens: Math.max(0, (fullUsage.cacheWriteTokens || 0) - (priorUsage.cacheWriteTokens || 0)),
        estimatedCost: Math.max(0, Number((fullUsage.estimatedCost - (priorUsage.estimatedCost || 0)).toFixed(6)))
      } : undefined
      if (usage && usage.totalTokens > 0) {
        const priorSteps = (paused.state.iterations || 0) + (paused.state.executedToolCalls || 0)
        db.recordModelUsage(
          project.id,
          sessionId,
          modelConfig.provider,
          modelConfig.model,
          usage.promptTokens,
          usage.completionTokens,
          usage.estimatedCost,
          {
            cachedPromptTokens: usage.cachedPromptTokens || 0,
            cacheWriteTokens: usage.cacheWriteTokens || 0,
            cacheReported: usage.cacheReported === true,
            steps: Math.max(0, (result.metrics?.steps || 0) - priorSteps),
            toolCalls: Math.max(0, (result.metrics?.toolCalls || 0) - (paused.state.executedToolCalls || 0)),
            durationMs: result.metrics?.durationMs || 0,
            contextTokens: usage.contextTokens || usage.promptTokens
          }
        )
        emit({ sessionId, type: 'usage', text: `${usage.totalTokens} tokens` })
      }
      emit({ sessionId, type: 'done', text: assistantText })
      return { pending: false }
    } catch (error) {
      const aborted = controller.signal.aborted
      const message = aborted ? '已停止生成' : error instanceof Error ? error.message : '续跑失败'
      // Python commits the completed tool batch before calling the model, so
      // after a failure the next user turn can continue from that safe boundary.
      db.clearPausedTurn(sessionId)
      db.addMessage(sessionId, 'assistant', aborted ? '已停止生成。' : '续跑失败：' + message, session.mode, [], {
        requirementId: contextRequirementId || null,
        versionId: null
      })
      emit({ sessionId, type: aborted ? 'done' : 'error', text: message })
      return { pending: false }
    } finally {
      activeControllers.delete(sessionId)
    }
  }

  ipcMain.handle('control:send', async (event, sessionId: string, text: string, selection?: AgentContextSelection): Promise<SendMessageResult> => {
    const clean = String(text || '').trim()
    if (!clean) return { status: 'error', message: '请输入内容' }
    if (activeControllers.has(sessionId)) return { status: 'error', message: '该会话正在生成中' }
    const db = manager.getDb()
    if (db.getPausedTurn(sessionId)) {
      return { status: 'error', code: 'TURN_AWAITING_CONFIRMATION', message: '当前会话有待确认的 P0 操作，请先确认或拒绝后再发送新消息' }
    }
    const secrets = manager.getSecrets()
    const session = db.getSession(sessionId)
    const modelConfig: ModelConfig = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
    if (modelConfig.provider !== 'demo' && modelConfig.provider !== 'ollama' && !modelConfig.hasApiKey) {
      return { status: 'needsModelConfig', message: '尚未配置模型 API Key / SK' }
    }
    const project = db.getProject()
    const allRequirements = db.listRequirements(project.id)
    const versions = db.listVersions(project.id)
    const selectedRequirement = selection?.requirementId
      ? allRequirements.find((requirement) => requirement.id === selection.requirementId)
      : undefined
    const selectedVersion = selection?.versionId
      ? versions.find((version) => version.id === selection.versionId)
      : undefined
    if (selection?.projectId && selection.projectId !== project.id) {
      return { status: 'error', message: '所选项目不是当前项目，请先切换当前项目' }
    }
    if (selection?.requirementId && !selectedRequirement) {
      return { status: 'error', message: '所选需求不存在或不属于当前项目' }
    }
    if (selection?.versionId && !selectedVersion) {
      return { status: 'error', message: '所选版本不存在或不属于当前项目' }
    }
    const effectiveVersion = selectedRequirement
      ? versions.find((version) => version.label === selectedRequirement.versionLabel)
      : selectedVersion
    const currentVersion = versions.find((version) => version.id === project.currentVersionId)
      || versions.find((version) => version.isCurrent)
      || versions[0]
    const memoryVersion = effectiveVersion || currentVersion
    const messageContext = {
      requirementId: selectedRequirement?.id || null,
      versionId: memoryVersion?.id || null
    }
    const requirements = selectedRequirement
      ? [selectedRequirement]
      : effectiveVersion
        ? allRequirements.filter((requirement) => requirement.versionLabel === effectiveVersion.label)
        : allRequirements
    const flowCards = db.listFlowCards(project.id)
    const sessionCompaction = db.getSessionCompaction(sessionId)
    const history = db.listSessionMessagesAfter(sessionId, sessionCompaction.throughMessageId)
    const storedTranscript = db.getSessionTranscript(sessionId)
    let skills = db.listSkills(project.id)
    const enabledDocs = db.listDocuments(project.id).filter((doc) => doc.enabled)
    if (enabledDocs.length && db.getKnowledgeStatus(project.id).chunkCount === 0) await reindexKnowledgeWithPython(db, project.id)
    const dbFilePath = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
    const pyKnowledge = await pythonRequest<{ hits: ReturnType<typeof searchKnowledge> }>(dbFilePath, 'search_knowledge', {
      projectId: project.id, query: clean
    })
    if (!pyKnowledge || !Array.isArray(pyKnowledge.hits)) throw new Error('Python 知识库检索服务不可用')
    const knowledge = pyKnowledge.hits
    const controller = new AbortController()
    const turnId = randomUUID()
    activeControllers.set(sessionId, controller)
    const emit = (payload: AgentStreamEvent): void => {
      if (!event.sender.isDestroyed()) event.sender.send('control:stream', payload)
    }
    db.updateSessionTitle(sessionId, clean)
    db.addMessage(sessionId, 'user', clean, session.mode, [], messageContext)
    let memoryLayers = { settings: '', project: '', version: '', session: '' }
    try {
      memoryLayers = db.buildMemoryLayers(project.id, sessionId, memoryVersion?.id || null, selectedRequirement?.id || null)
      const memoryQuery = [clean, selectedRequirement?.title, selectedRequirement?.summary].filter(Boolean).join('\n')
      const pyMemory = await pythonRequest<{
        layers: {
          project: Array<{ title: string; content: string; score: number }>
          version: Array<{ title: string; content: string; score: number }>
          session: Array<{ title: string; content: string; score: number }>
        }
      }>(dbFilePath, 'retrieve_memory', {
        projectId: project.id, sessionId, versionId: memoryVersion?.id || null, query: memoryQuery
      })
      if (pyMemory?.layers) {
        const format = (items: Array<{ title: string; content: string }>, limit: number): string =>
          items.slice(0, limit).map((item) => `## ${item.title}\n${item.content.slice(0, 1100)}`).join('\n\n')
        if (pyMemory.layers.project.length) memoryLayers.project = format(pyMemory.layers.project, 5)
        if (pyMemory.layers.version.length) {
          memoryLayers.version = [
            memoryVersion ? `版本：${memoryVersion.label}（${memoryVersion.releaseStatus}）` : '',
            format(pyMemory.layers.version, 5)
          ].filter(Boolean).join('\n\n')
        }
        if (pyMemory.layers.session.length) memoryLayers.session = format(pyMemory.layers.session, 2)
      }
    } catch (error) {
      console.error('Memory context build failed:', error)
    }
    // Memory self-evolution may have created or refreshed the auto-maintained
    // project convention skill; inject its latest version in this same turn.
    skills = db.listSkills(project.id)
    try {
      emit({ sessionId, type: 'status', text: '正在分析项目上下文…' })
      let result: Awaited<ReturnType<typeof runAgent>> | undefined
      const activeRequirement = selectedRequirement
        || requirements.find((item) => clean.includes(item.id) || clean.includes(item.title))
      const pyAgent = await pythonRequest<{
          result?: {
            text: string
            usage?: Awaited<ReturnType<typeof runAgent>>['usage']
            metrics?: Awaited<ReturnType<typeof runAgent>>['metrics']
            messages: Parameters<WorkspaceDatabase['setSessionTranscript']>[1]
            stoppedReason?: string
          }
          pausedState?: Awaited<ReturnType<typeof runAgent>>['paused']
          pendingActions?: Awaited<ReturnType<typeof runAgent>>['pendingActions']
        }>(dbFilePath, 'agent_run_context', {
          config: modelConfig,
          apiKey: activeModelApiKey(modelConfig, secrets),
          turnId,
          sessionId,
          maxIterations: modelConfig.maxToolIterations,
          allowWrite: session.mode === 'execute',
          flowCards,
          mcpTools: [
            ...((await pythonRequest<{ tools?: ReturnType<McpManager['listConnectedTools']> }>(
              dbFilePath, 'mcp_connected_tools', {}, 15000
            ))?.tools || [])
          ],
          state: {
            mode: session.mode,
            input: clean,
            projectId: project.id,
            projectName: project.name,
            projectSummary: project.summary,
            projectStage: project.stage,
            versionText: activeRequirement?.versionLabel || memoryVersion?.label || '',
            requirementText: activeRequirement
              ? `${activeRequirement.requirementNo ? `[${activeRequirement.requirementNo}] ` : ''}${activeRequirement.id} ${activeRequirement.title}`
              : '',
            flowText: ''
          },
          runtime: {
            skills,
            knowledge,
            memoryLayers,
            history,
            transcript: storedTranscript ?? [],
            contextRequirementId: selectedRequirement?.id,
            sessionSummary: sessionCompaction.summary
          }
      }, 600000)
      if (pyAgent?.result) {
        if (pyAgent.result.stoppedReason === 'cancelled') throw new Error('已取消请求')
        if (pyAgent.pausedState) {
          result = {
            text: pyAgent.result.text,
            citations: knowledge.map((hit) => hit.documentTitle),
            usage: pyAgent.result.usage,
            metrics: pyAgent.result.metrics,
            paused: pyAgent.pausedState,
            pendingActions: pyAgent.pendingActions || []
          }
        } else {
          db.setSessionTranscript(sessionId, pyAgent.result.messages)
          result = {
            text: pyAgent.result.text,
            citations: knowledge.map((hit) => hit.documentTitle),
            usage: pyAgent.result.usage,
            metrics: pyAgent.result.metrics
          }
        }
      }
      if (!result) {
        throw new Error('Python Agent 执行失败，请查看 sidecar 日志')
      }
      const sandboxItems = []
      if (result.paused) {
        sandboxItems.push(...persistPausedTurn(db, project.id, sessionId, result.paused, result.pendingActions || []))
      } else if (session.mode === 'execute' && result.sandboxItem) {
        sandboxItems.push(db.createSandboxItem(
          project.id,
          sessionId,
          result.sandboxItem.type,
          result.sandboxItem.title,
          result.sandboxItem.description
        ))
      }
      if (!result.paused) {
        for (const action of result.pendingActions || []) {
          sandboxItems.push(db.createSandboxItem(
            project.id,
            sessionId,
            'tool-action',
            action.title,
            action.description,
            action
          ))
        }
      }
      const assistantText = result.text.trim()
        || (result.paused
          ? `已暂停：有 ${sandboxItems.length} 个 P0 操作等待确认。`
          : sandboxItems.length ? `已生成 ${sandboxItems.length} 个待确认操作，请在沙箱中确认。` : '模型没有返回内容')
      const assistant = db.addMessage(sessionId, 'assistant', assistantText, session.mode, result.citations || [], messageContext)
      let qaArchived = false
      if (session.mode === 'qa' && selectedRequirement && shouldArchiveRequirementQa(clean, assistantText, result.citations || [])) {
        try {
          db.addRequirementQaRecord(project.id, {
            requirementId: selectedRequirement.id,
            versionId: memoryVersion?.id || null,
            sessionId,
            question: clean,
            answer: assistantText,
            citations: result.citations || []
          })
          qaArchived = true
        } catch (error) {
          console.error('Requirement QA archive failed:', error)
        }
      }
      await refreshSessionMemorySafe(db, project.id, sessionId, {
        versionId: memoryVersion?.id || null,
        businessUnitId: memoryVersion?.businessUnitId || null
      })
      const usage = result.usage
      if (usage && usage.totalTokens > 0) {
        db.recordModelUsage(
          project.id,
          sessionId,
          modelConfig.provider,
          modelConfig.model,
          usage.promptTokens,
          usage.completionTokens,
          usage.estimatedCost,
          {
            cachedPromptTokens: usage.cachedPromptTokens || 0,
            cacheWriteTokens: usage.cacheWriteTokens || 0,
            cacheReported: usage.cacheReported === true,
            steps: result.metrics?.steps || 0,
            toolCalls: result.metrics?.toolCalls || 0,
            durationMs: result.metrics?.durationMs || 0,
            contextTokens: usage.contextTokens || usage.promptTokens
          }
        )
        emit({ sessionId, type: 'usage', text: `${usage.totalTokens} tokens` })
      }
      emit({ sessionId, type: 'done', text: assistantText })
      return {
        status: 'ok',
        assistantMessage: assistant,
        session: db.getSession(sessionId),
        sandboxItem: sandboxItems[0],
        sandboxItems,
        usage,
        qaArchived
      }
    } catch (error) {
      const aborted = controller.signal.aborted
      const message = aborted ? '已停止生成' : error instanceof Error ? error.message : '模型调用失败'
      db.addMessage(sessionId, 'assistant', aborted ? '已停止生成。' : '调用失败：' + message, session.mode, [], messageContext)
      emit({ sessionId, type: aborted ? 'done' : 'error', text: message })
      return { status: 'error', message, session: db.getSession(sessionId) }
    } finally {
      activeControllers.delete(sessionId)
    }
  })

  ipcMain.handle('control:cancel', (_event, sessionId: string) => {
    const controller = activeControllers.get(sessionId)
    if (!controller) return false
    controller.abort()
    try {
      const db = manager.getDb()
      void pythonRequest(
        path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'agent_cancel', { sessionId }, 1500
      )
    } catch {
      // The TS runtime and non-Agent requests do not need the Python cancellation signal.
    }
    return true
  })

  ipcMain.handle('sandbox:setStatus', async (event, id: string, status: 'pending' | 'archived' | 'discarded') => {
    const db = manager.getDb()
    const project = db.getProject()
    const item = db.getSandboxItem(id)
    if (status === 'discarded' && item.status === 'pending') {
      const paused = item.sessionId ? db.getPausedTurn(item.sessionId) : null
      const pausedSessionId = item.sessionId
      if (paused && pausedSessionId && item.turnId && paused.state.turnId === item.turnId) {
        if (db.getSession(pausedSessionId).mode !== 'execute') throw new Error('当前会话已不是执行模式，不能处理待确认操作')
        if (activeControllers.has(pausedSessionId)) throw new Error('该会话正在生成中，请稍后处理待确认操作')
        const config = hydrateModelConfig(db.getModelConfigWithoutKey(), manager.getSecrets())
        if (config.provider !== 'demo' && config.provider !== 'ollama' && !config.hasApiKey) {
          throw new Error('尚未配置模型 API Key / SK，无法继续执行待确认操作')
        }
        if (!db.rejectSandboxItem(id)) return db.listSandboxItems(project.id)
        const action = item.payload as PendingAgentAction | undefined
        const content = JSON.stringify({ ok: false, error: '用户拒绝执行该 P0 操作', errorCode: 'USER_REJECTED' })
        db.appendMcpAudit(
          project.id,
          action?.kind === 'mcp' ? (action.serverId || 'mcp') : 'workbench',
          action?.kind === 'mcp' ? 'MCP（用户拒绝）' : 'AI 工作台',
          action?.kind === 'mcp' ? (action.toolName || action.name) : (action?.name || item.title),
          action?.args || {},
          content,
          {
            sessionId: item.sessionId,
            turnId: item.turnId,
            step: item.step,
            toolCallId: item.toolCallId,
            status: 'blocked',
            errorCode: 'USER_REJECTED'
          }
        )
        const resolved = resolvePausedResult(db, pausedSessionId, item, content)
        if (resolved.allResolved) {
          try {
            await continuePausedTurn(event, db, pausedSessionId)
          } catch (error) {
            console.error('Failed to resume after sandbox rejection:', error)
            db.clearPausedTurn(pausedSessionId)
          }
        }
        return db.listSandboxItems(project.id)
      }
    }
    db.setSandboxStatus(id, status)
    return db.listSandboxItems(project.id)
  })

  ipcMain.handle('sandbox:confirm', async (event, id: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const item = db.getSandboxItem(id)
    if (item.status !== 'pending') throw new Error('沙箱条目已处理或正在执行')
    const paused = item.sessionId ? db.getPausedTurn(item.sessionId) : null
    const resumablePaused = Boolean(paused && item.turnId && paused.state.turnId === item.turnId)
    if (resumablePaused && item.sessionId) {
      const session = db.getSession(item.sessionId)
      if (session.mode !== 'execute') throw new Error('当前会话已不是执行模式，不能执行待确认操作')
      if (activeControllers.has(item.sessionId)) throw new Error('该会话正在生成中，请稍后确认')
      const secrets = manager.getSecrets()
      const config = hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
      if (config.provider !== 'demo' && config.provider !== 'ollama' && !config.hasApiKey) {
        throw new Error('尚未配置模型 API Key / SK，无法继续执行待确认操作')
      }
    }
    const claimed = db.claimSandboxItem(id, localUserLabel())
    if (!claimed) throw new Error('沙箱条目已处理或正在执行')
    const action = item.payload as PendingAgentAction | undefined
    let result: unknown
    let status: 'archived' | 'failed' = 'archived'
    let errorCode = ''
    let content = ''
    let auditServerId = 'workbench'
    let auditServerName = 'AI 工作台'
    let auditToolName = action?.name || item.title
    try {
      if (item.type === 'tool-action' && action) {
        if (action.kind === 'workbench') {
          const pyResult = await pythonRequest<{ result?: unknown }>(
            path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'agent_tool_execute',
            { name: action.name, args: action.args, context: { requirementId: paused?.state.contextRequirementId || '' } },
            600000
          )
          if (!pyResult) throw new Error('Python 工具执行失败或超时')
          result = pyResult.result
          await reindexKnowledgeWithPython(db, project.id)
          content = JSON.stringify({ ok: true, status: 'done', result })
          auditToolName = action.name
        } else if (action.kind === 'mcp' && action.serverId && action.toolName) {
          const server = db.listMcpServers(project.id).find((itemServer) => itemServer.id === action.serverId)
          if (!server) throw new McpToolError('MCP_SERVER_UNAVAILABLE', 'MCP 配置不存在')
          auditServerId = action.serverId
          auditServerName = server.name
          auditToolName = action.toolName
          const dbFile = path.join(db.getWorkspacePath(), '.workbench', 'workbench.db')
          const pyStatuses = await pythonRequest<{ statuses?: ReturnType<McpManager['listStatuses']> }>(dbFile, 'mcp_statuses', { projectId: project.id }, 15000)
          if (!pyStatuses?.statuses) throw new McpToolError('MCP_SERVER_UNAVAILABLE', 'Python MCP 服务不可用', 'next_turn')
          const status = pyStatuses.statuses.find((item) => item.serverId === server.id)
          if (status?.status !== 'connected') {
            const connected = await pythonRequest<{ status?: ReturnType<McpManager['listStatuses']>[number] }>(dbFile, 'mcp_connect', { projectId: project.id, serverId: server.id }, 120000)
            if (connected?.status && connected.status.status !== 'connected') {
              throw new McpToolError('MCP_SERVER_UNAVAILABLE', connected.status.error || 'MCP 连接失败', 'next_turn')
            }
          }
          const pyCall = await pythonRequest<{ ok?: boolean; result?: string; error?: string; errorCode?: string; retryScope?: 'next_turn' }>(dbFile, 'mcp_call_tool', {
            serverId: action.serverId, toolName: action.toolName, args: action.args || {}
          }, 120000)
          if (!pyCall) throw new McpToolError('MCP_SERVER_UNAVAILABLE', 'Python MCP 服务不可用', 'next_turn')
          if (pyCall.ok) {
            result = pyCall.result || ''
          } else {
            const code = pyCall.errorCode === 'MCP_TOOL_TIMEOUT' || pyCall.errorCode === 'MCP_TOOL_NOT_ALLOWED' ? pyCall.errorCode : 'MCP_TOOL_CALL_FAILED'
            throw new McpToolError(code, pyCall.error || 'MCP 工具调用失败', pyCall.retryScope)
          }
          content = JSON.stringify({ ok: true, result: result ?? '' })
        } else {
          throw new Error('未知沙箱操作')
        }
      } else {
        result = { archived: true }
        content = JSON.stringify({ ok: true, status: 'done', result })
      }
    } catch (error) {
      status = 'failed'
      const message = error instanceof Error ? error.message : '工具执行失败'
      errorCode = error instanceof McpToolError ? error.code : 'SANDBOX_ACTION_FAILED'
      const retryScope = error instanceof McpToolError ? error.retryScope : undefined
      result = { ok: false, error: message, errorCode, ...(retryScope ? { retryScope } : {}) }
      content = JSON.stringify(result)
    }
    db.finishSandboxItem(id, status, result, errorCode)
    db.appendMcpAudit(
      project.id,
      auditServerId,
      auditServerName,
      auditToolName,
      action?.args || {},
      typeof result === 'string' ? result : JSON.stringify(result ?? null),
      {
        sessionId: item.sessionId,
        turnId: item.turnId,
        step: item.step,
        toolCallId: item.toolCallId,
        status: status === 'failed' ? 'error' : 'ok',
        errorCode
      }
    )
    if (resumablePaused && item.sessionId && item.toolCallId) {
      const resolved = resolvePausedResult(db, item.sessionId, item, content)
      if (resolved.allResolved) {
        try {
          await continuePausedTurn(event, db, item.sessionId)
        } catch (error) {
          console.error('Failed to resume after sandbox confirmation:', error)
          db.clearPausedTurn(item.sessionId)
        }
      }
    }
    return {
      item: db.getSandboxItem(id),
      result,
      sandboxItems: db.listSandboxItems(project.id)
    }
  })

  ipcMain.handle('model:getConfig', (): ModelConfig => {
    const db = manager.getDb()
    const secrets = manager.getSecrets()
    return hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
  })

  ipcMain.handle('model:test', async (_event, input: { provider: ModelProvider; baseUrl: string; model: string; apiKey?: string; credentialRef?: string }) => {
    const db = manager.getDb()
    const secrets = manager.getSecrets()
    const current = db.getModelConfigWithoutKey()
    const credentialRef = input.credentialRef || LEGACY_CREDENTIAL_REF
    const config: ModelConfig = {
      ...current,
      provider: input.provider,
      baseUrl: input.baseUrl.trim(),
      model: input.model.trim(),
      hasApiKey: Boolean(input.apiKey?.trim() || secrets.hasApiKey(credentialRef))
    }
    const apiKey = input.apiKey?.trim() || secrets.getApiKey(credentialRef)
    return testModelConnection(config, apiKey)
  })

  ipcMain.handle('model:listModels', async (_event, input: { provider: ModelProvider; baseUrl: string; model: string; apiKey?: string; credentialRef?: string }) => {
    const db = manager.getDb()
    const secrets = manager.getSecrets()
    const current = db.getModelConfigWithoutKey()
    const credentialRef = input.credentialRef || LEGACY_CREDENTIAL_REF
    return listModels({
      ...current,
      provider: input.provider,
      baseUrl: input.baseUrl.trim(),
      model: input.model.trim(),
      hasApiKey: Boolean(input.apiKey?.trim() || secrets.hasApiKey(credentialRef))
    }, input.apiKey?.trim() || secrets.getApiKey(credentialRef))
  })

  ipcMain.handle('model:saveConfig', (_event, input: SaveModelConfigInput): ModelConfig => {
    const db = manager.getDb()
    const secrets = manager.getSecrets()
    if (input.profiles?.length) {
      const previous = db.getModelConfigWithoutKey().profiles || []
      const profiles = input.profiles.map((profile) => {
        const { apiKey, clearApiKey, ...settings } = profile
        const credentialRef = settings.credentialRef || previous.find((item) => item.id === settings.id)?.credentialRef || settings.id
        if (apiKey?.trim()) secrets.setApiKey(apiKey.trim(), credentialRef)
        else if (clearApiKey) secrets.clearApiKey(credentialRef)
        return { ...settings, credentialRef }
      })
      const active = profiles.find((profile) => profile.id === (input.profileId || input.selectedModelId))
        || profiles.find((profile) => profile.provider === input.provider && profile.model === input.model)
        || profiles[0]
      const nextRefs = new Set(profiles.map((profile) => profile.credentialRef || profile.id))
      for (const old of previous) {
        const ref = old.credentialRef || old.id
        if (!nextRefs.has(ref)) secrets.clearApiKey(ref)
      }
      db.saveModelConfigWithoutKey({
        ...input,
        provider: active.provider,
        baseUrl: active.baseUrl,
        model: active.model,
        profileId: active.id,
        profiles
      })
      return hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
    }
    db.saveModelConfigWithoutKey({
      provider: input.provider,
      baseUrl: input.baseUrl.trim(),
      model: input.model.trim(),
      profileId: input.profileId || 'legacy-default',
      credentialRef: LEGACY_CREDENTIAL_REF,
      inputPricePer1M: input.inputPricePer1M ?? 0,
      outputPricePer1M: input.outputPricePer1M ?? 0,
      cacheHitInputPricePer1M: input.cacheHitInputPricePer1M,
      cacheWriteInputPricePer1M: input.cacheWriteInputPricePer1M,
      contextWindow: input.contextWindow ?? 128000,
      maxToolIterations: input.maxToolIterations ?? 32,
      models: input.models,
      selectedModelId: input.selectedModelId
    })
    if (input.clearApiKey) secrets.clearApiKey(LEGACY_CREDENTIAL_REF)
    else if (input.apiKey && input.apiKey.trim()) secrets.setApiKey(input.apiKey.trim(), LEGACY_CREDENTIAL_REF)
    return hydrateModelConfig(db.getModelConfigWithoutKey(), secrets)
  })

  ipcMain.handle('model:selectModel', (_event, modelId: string): ModelConfig => {
    const db = manager.getDb()
    db.selectModel(modelId)
    return hydrateModelConfig(db.getModelConfigWithoutKey(), manager.getSecrets())
  })

  // ---- Version delivery workspace: BRP → version prototype → PRD -----------
  const deliveryContext = (versionId?: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const versions = db.listVersions(project.id)
    const version = versions.find((item) => item.id === versionId) || versions.find((item) => item.isCurrent) || versions[0]
    if (!version) throw new Error('当前项目还没有版本')
    const config = hydrateModelConfig(db.getModelConfigWithoutKey(), manager.getSecrets())
    const configured = config.provider === 'demo' || config.provider === 'ollama' || config.hasApiKey
    return { db, project, version, config, configured }
  }
  const recordDeliveryUsage = (db: WorkspaceDatabase, projectId: string, config: ModelConfig, usage: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number; cacheWriteTokens?: number; cacheReported?: boolean }): void => {
    if (!usage || usage.promptTokens + usage.completionTokens <= 0) return
    db.recordModelUsage(projectId, null, config.provider, config.model, usage.promptTokens, usage.completionTokens, estimateUsageCost(usage as never, config), {
      cachedPromptTokens: usage.cachedPromptTokens || 0,
      cacheWriteTokens: usage.cacheWriteTokens || 0,
      cacheReported: usage.cacheReported === true
    })
  }
  ipcMain.handle('delivery:overview', async (_event, versionId?: string) => {
    const { db, project, version, config, configured } = deliveryContext(versionId)
    const py = await pythonRequest<{ overview?: ReturnType<typeof getDeliveryOverview>; handled?: boolean; error?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_overview',
      { projectId: project.id, versionId: version.id, config, configured }, 60000
    )
    if (py?.overview) return py.overview
    throw new Error('Python 交付中心服务不可用')
  })
  ipcMain.handle('delivery:setPrototypeAnnotations', async (_event, enabled: boolean, versionId?: string) => {
    const { db, project, version, config, configured } = deliveryContext(versionId)
    const py = await pythonRequest<{ ok?: boolean }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'set_prototype_annotations',
      { projectId: project.id, enabled }
    )
    if (!py?.ok) throw new Error('Python 交付中心服务不可用')
    const pyOverview = await pythonRequest<{ overview?: ReturnType<typeof getDeliveryOverview> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_overview',
      { projectId: project.id, versionId: version.id, config, configured }, 60000
    )
    if (pyOverview?.overview) return pyOverview.overview
    throw new Error('Python 交付中心服务不可用')
  })
  ipcMain.handle('delivery:listTemplates', async (): Promise<DeliveryTemplateLibrary> => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ library?: DeliveryTemplateLibrary }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_templates_list', { projectId }
    )
    if (py?.library) return py.library
    throw new Error('Python 交付模板服务不可用')
  })
  ipcMain.handle('delivery:importTemplate', async (_event, input: DeliveryTemplateImportInput) => {
    const db = manager.getDb()
    const workspace = manager.getCurrent()
    if (!workspace) throw new Error('尚未打开工作空间')
    const projectId = db.getProject().id
    const py = await pythonRequest<{ template?: DeliveryTemplateImportInput; library?: DeliveryTemplateLibrary }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_template_import',
      { projectId, input }, 120000
    )
    if (py?.template && py.library) return { template: py.template, library: py.library }
    throw new Error('Python 交付模板服务不可用或模板格式无效')
  })
  ipcMain.handle('delivery:activateTemplate', async (_event, templateId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ library?: DeliveryTemplateLibrary }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_template_activate',
      { projectId, templateId }, 30000
    )
    if (py?.library) return py.library
    throw new Error('Python 交付模板服务不可用')
  })
  ipcMain.handle('delivery:proposeTemplateOptimization', async (_event, templateId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ template?: unknown; library?: DeliveryTemplateLibrary }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_template_propose',
      { projectId, templateId }, 30000
    )
    if (py?.library) return { template: py.template, library: py.library }
    throw new Error('Python 交付模板服务不可用')
  })
  ipcMain.handle('delivery:acceptTemplateOptimization', async (_event, templateId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ library?: DeliveryTemplateLibrary }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_template_accept',
      { projectId, templateId }, 30000
    )
    if (py?.library) return py.library
    throw new Error('Python 交付模板服务不可用')
  })
  ipcMain.handle('delivery:dismissTemplateOptimization', async (_event, templateId: string) => {
    const db = manager.getDb()
    const projectId = db.getProject().id
    const py = await pythonRequest<{ template?: unknown; library?: DeliveryTemplateLibrary }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_template_dismiss',
      { projectId, templateId }, 30000
    )
    if (py?.library) return { template: py.template, library: py.library }
    throw new Error('Python 交付模板服务不可用')
  })
  ipcMain.handle('delivery:generateBrp', async (_event, versionId: string): Promise<DeliveryGenerationResult> => {
    const { db, project, version, config, configured } = deliveryContext(versionId)
    const py = await pythonRequest<{ result?: DeliveryGenerationResult; handled?: boolean; error?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_generate', {
        projectId: project.id, versionId: version.id, kind: 'brp', config, configured,
        apiKey: activeModelApiKey(config, manager.getSecrets())
      }, 600000
    )
    if (py?.handled) throw new Error(py.error || 'BRP 生成失败')
    if (py?.result) {
      await refreshProjectMemorySafe(db, project.id)
      await refreshVersionMemorySafe(db, project.id, version.id)
      return py.result
    }
    throw new Error('Python 交付生成服务不可用')
  })
  ipcMain.handle('delivery:generatePrd', async (_event, versionId: string): Promise<DeliveryGenerationResult> => {
    const { db, project, version, config, configured } = deliveryContext(versionId)
    const py = await pythonRequest<{ result?: DeliveryGenerationResult; handled?: boolean; error?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_generate', {
        projectId: project.id, versionId: version.id, kind: 'prd', config, configured,
        apiKey: activeModelApiKey(config, manager.getSecrets())
      }, 600000
    )
    if (py?.handled) throw new Error(py.error || 'PRD 生成失败')
    if (py?.result) {
      const workspace = manager.getCurrent()
      if (workspace) {
        try {
          await captureVersionPrdScreenshots(db, workspace.path, project.id, version.id)
        } catch (error) {
          console.error('PRD delivery screenshot capture failed:', error)
        }
      }
      await refreshProjectMemorySafe(db, project.id)
      await refreshVersionMemorySafe(db, project.id, version.id)
      return py.result
    }
    throw new Error('Python 交付生成服务不可用')
  })
  ipcMain.handle('delivery:confirm', async (_event, versionId: string, kind: 'brp' | 'prototype' | 'prd', acceptedWarningIds: string[] = []) => {
    const db = manager.getDb()
    const project = db.getProject()
    if (kind !== 'brp' && kind !== 'prototype' && kind !== 'prd') throw new Error('不支持的交付物类型')
    const pythonContext = deliveryContext(versionId)
    const py = await pythonRequest<{ overview?: ReturnType<typeof getDeliveryOverview>; handled?: boolean; error?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_confirm', {
        projectId: project.id, versionId: pythonContext.version.id, kind, acceptedWarningIds,
        config: pythonContext.config, configured: pythonContext.configured
      }, 60000
    )
    if (py?.overview) return py.overview
    if (py?.handled) throw new Error(py.error || '交付物确认失败')
    throw new Error('Python 交付中心服务不可用')
  })
  ipcMain.handle('delivery:reviewArtifact', async (_event, versionId: string, kind: 'brp' | 'prototype' | 'prd') => {
    const db = manager.getDb()
    const project = db.getProject()
    if (kind !== 'brp' && kind !== 'prd') throw new Error('模型语义审查仅用于 BRP / PRD；原型请使用结构、覆盖与交互校验。')
    const { version, config, configured } = deliveryContext(versionId)
    const py = await pythonRequest<{ overview?: ReturnType<typeof getDeliveryOverview>; handled?: boolean; error?: string }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_review', {
        projectId: project.id, versionId: version.id, kind, config, configured,
        apiKey: activeModelApiKey(config, manager.getSecrets())
      }, 600000
    )
    if (py?.handled) throw new Error(py.error || '语义审查失败')
    if (py?.overview) return py.overview
    if (!configured || config.provider === 'demo') throw new Error('语义审查需要配置可用模型；演示模式不调用模型，仅执行 deterministic 规则校验。')
    const current = getDeliveryOverview(db, project.id, version.id, deliveryModelSummary(config, configured))
    const artifact = current.artifacts.find((item) => item.kind === kind)
    if (!artifact?.exists) throw new Error('尚未生成该产物，无法运行语义审查')
    if (artifact.issues.some((item) => item.severity === 'block')) throw new Error('仍有确定性阻断项，请先修复后再运行语义审查。')
    const context = buildGenerationContext(db, project.id, version.id)
    const draft = kind === 'brp'
      ? db.getBrp(project.id, version.id)?.content || ''
      : JSON.stringify(db.getPrd(project.id, version.id)?.sections || [], null, 2)
    const template = kind === 'brp' ? getEffectiveBrpTemplate(db, project.id) : getActiveDeliveryTemplate(db, project.id, 'prd')
    const deterministicIssues = artifact.issues.filter((item) => item.severity === 'block').map((item) => item.message)
    const response = await chatCompletion(config, activeModelApiKey(config, manager.getSecrets()), buildSemanticReviewMessages(kind, context, draft, deterministicIssues, template) as never, [], { maxTokens: 3000 })
    recordDeliveryUsage(db, project.id, config, response.usage)
    const parsed = parseSemanticReviewResult(response.content)
    saveSemanticReview(db, project.id, version.id, kind, deliveryArtifactDigest(db, project.id, version.id, kind), String((config as { model?: string }).model || config.provider), parsed.issues)
    return getDeliveryOverview(db, project.id, version.id, deliveryModelSummary(config, configured))
  })
  ipcMain.handle('prototypes:generateVersion', async (_event, versionId: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const py = await pythonRequest<{ prototype?: ReturnType<WorkspaceDatabase['getVersionPrototype']> }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prototype_generate_version',
      { projectId: project.id, versionId }, 180000
    )
    if (py?.prototype) {
      const targetVersion = db.listVersions(project.id).find((item) => item.id === versionId)
      await refreshProjectMemorySafe(db, project.id)
      await refreshVersionMemorySafe(db, project.id, targetVersion?.id || versionId)
      return py.prototype
    }
    const versions = db.listVersions(project.id)
    const version = versions.find((item) => item.id === versionId) || versions.find((item) => item.isCurrent) || versions[0]
    if (!version) throw new Error('当前项目还没有版本')
    const requirements = requirementsForVersion(db, project.id, version)
    if (!requirements.length) throw new Error('当前版本还没有需求，无法生成原型')
    db.generateRequirementPrototype(requirements[0].id)
    const prototype = db.getVersionPrototype(version.id)
    await refreshProjectMemorySafe(db, project.id)
    await refreshVersionMemorySafe(db, project.id, version.id)
    return prototype
  })
  ipcMain.handle('prototypes:exportVersionHtml', async (event, versionId: string) => {
    const db = manager.getDb()
    const project = db.getProject()
    const version = db.listVersions(project.id).find((item) => item.id === versionId)
    if (!version) throw new Error('版本不存在')
    const prototype = db.getVersionPrototype(version.id)
    if (!prototype?.html) throw new Error('当前版本还没有可导出的原型')
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), safeFileName(`${project.name}-${version.label}-版本原型.html`))
    const automatedDir = process.env['WORKBENCH_EXPORT_DIR']?.trim()
    if (automatedDir) {
      await fs.mkdir(automatedDir, { recursive: true })
      const target = path.join(automatedDir, path.basename(defaultPath))
      await fs.writeFile(target, prototype.html, 'utf8')
      return { canceled: false, path: target }
    }
    const options = { title: '导出版本级 HTML 原型', defaultPath, filters: [{ name: 'HTML 原型', extensions: ['html'] }] }
    const save = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (save.canceled || !save.filePath) return { canceled: true }
    await fs.writeFile(save.filePath, prototype.html, 'utf8')
    return { canceled: false, path: save.filePath }
  })
  ipcMain.handle('delivery:export', async (event, input: { kind: 'brp' | 'prd'; versionId: string; format: DeliveryExportFormat }): Promise<DocumentExportResult> => {
    const db = manager.getDb()
    const project = db.getProject()
    const version = db.listVersions(project.id).find((item) => item.id === input.versionId)
    if (!version) throw new Error('版本不存在')
    if (input.kind !== 'brp' && input.kind !== 'prd') throw new Error('不支持的导出类型')
    if (!['docx', 'pdf', 'md'].includes(input.format)) throw new Error('不支持的导出格式')
    const workspace = manager.getCurrent()
    if (!workspace) throw new Error('尚未打开工作空间')
    const { config, configured } = deliveryContext(version.id)
    const current = getDeliveryOverview(db, project.id, version.id, deliveryModelSummary(config, configured))
    const artifactState = current.artifacts.find((artifact) => artifact.kind === input.kind)
    const exportStatus = artifactState?.confirmed ? '已确认基线' : artifactState?.stale ? '草稿（基线已变更）' : '草稿'
    const py = await pythonRequest<{ document?: {
      kind: 'brp' | 'prd'; title: string; projectName: string; unitName: string; versionLabel: string
      documentVersion: string; status: string; generatedAt: string; markdown: string; screenshotsMarkdown: string
      screenshots: Array<{ title: string; data: string; kind: 'jpg' | 'png' }>
    } }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'delivery_export_prepare', {
        projectId: project.id, versionId: version.id, kind: input.kind,
        statusOverride: exportStatus, workspacePath: workspace.path
      }, 120000
    )
    let content: ReturnType<typeof buildExportContent>
    if (py?.document) {
      content = {
        ...py.document,
        screenshots: py.document.screenshots.map((image) => ({
          title: image.title, data: Buffer.from(image.data, 'base64'), kind: image.kind
        }))
      }
    } else {
      const screenshots = input.kind === 'prd' ? await readPrdExportImages(db, workspace.path, project.id, version.id) : []
      content = buildExportContent(db, project.id, version.id, input.kind, screenshots, exportStatus)
    }
    const label = input.kind === 'brp' ? 'BRP' : 'PRD'
    const ext = input.format === 'md' ? 'md' : input.format
    const win = BrowserWindow.fromWebContents(event.sender)
    const defaultPath = path.join(app.getPath('documents'), safeFileName(`${project.name}-${version.label}-${label}-${content.documentVersion}.${ext}`))
    const filters = input.format === 'docx'
      ? [{ name: 'Word 文档', extensions: ['docx'] }]
      : input.format === 'pdf' ? [{ name: 'PDF 文档', extensions: ['pdf'] }] : [{ name: 'Markdown', extensions: ['md'] }]
    const automatedDir = process.env['WORKBENCH_EXPORT_DIR']?.trim()
    if (automatedDir) {
      await fs.mkdir(automatedDir, { recursive: true })
      const target = path.join(automatedDir, path.basename(defaultPath))
      return writeDocumentExport(content, input.format, target, printHtmlToPdfFile, fs)
    }
    const options = { title: `导出 ${label} · ${input.format.toUpperCase()}`, defaultPath, filters }
    const save = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (save.canceled || !save.filePath) return { canceled: true }
    return writeDocumentExport(content, input.format, save.filePath, printHtmlToPdfFile, fs)
  })
}

async function readPrdExportImages(db: WorkspaceDatabase, workspacePath: string, projectId: string, versionId: string): Promise<ExportImage[]> {
  const prd = db.getPrd(projectId, versionId)
  if (!prd) return []
  const root = path.resolve(workspacePath)
  const images: ExportImage[] = []
  for (const shot of prd.screenshots) {
    const absolutePath = path.resolve(root, shot.filePath)
    if (!absolutePath.startsWith(`${root}${path.sep}`)) continue
    try {
      const data = await fs.readFile(absolutePath)
      images.push({ title: `${shot.requirementTitle} · ${shot.screenTitle}`, data, kind: path.extname(absolutePath).toLowerCase() === '.png' ? 'png' : 'jpg' })
    } catch {
      // A removed screenshot must not break exporting the remaining document.
    }
  }
  return images
}

async function printHtmlToPdfFile(html: string, outputPath: string): Promise<void> {
  const tempDir = await fs.mkdtemp(path.join(app.getPath('temp'), 'ai-workbench-export-'))
  const htmlPath = path.join(tempDir, 'document.html')
  const win = new BrowserWindow({
    width: 900, height: 1100, show: false,
    webPreferences: { offscreen: true, sandbox: false, contextIsolation: true, backgroundThrottling: false }
  })
  try {
    await fs.writeFile(htmlPath, html, 'utf8')
    await win.loadFile(htmlPath)
    await new Promise<void>((resolve) => setTimeout(resolve, 350))
    const pdf = await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true })
    await fs.writeFile(outputPath, pdf)
  } finally {
    if (!win.isDestroyed()) win.destroy()
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

function safeFileName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_').trim() || 'document'
}

function passwordStrength(value: string): string {
  let score = 0
  if (value.length >= 8) score += 1
  if (value.length >= 12) score += 1
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1
  if (/\d/.test(value)) score += 1
  if (/[^A-Za-z0-9]/.test(value)) score += 1
  return score >= 4 ? '强' : score >= 2 ? '中' : '弱'
}
