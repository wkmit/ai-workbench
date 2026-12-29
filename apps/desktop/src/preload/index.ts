import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppInfo,
  AppUpdateEvent,
  AppUpdateResult,
  AgentMode,
  AgentStreamEvent,
  AgentContextSelection,
  AgentUsage,
  BootstrapData,
  CapabilityVersion,
  BusinessUnit,
  ChatMessage,
  ControlSession,
  DeliveryExportFormat,
  DeliveryGenerationResult,
  DeliveryOverview,
  DeliveryTemplateImportInput,
  DeliveryTemplateLibrary,
  DocumentExportResult,
  DocumentFolder,
  DocumentRevision,
  DocumentSummary,
  CodeRepository,
  CodeRepositoryInput,
  CodeRepositoryLoadJob,
  CodeRepositoryUpdateInput,
  CodeRepositoryUpdatePreview,
  GlobalSearchResult,
  KnowledgeIndexStatus,
  KnowledgeSearchHit,
  MemoryItem,
  MemoryEvolutionRun,
  MemorySettings,
  McpServer,
  McpAuditPage,
  McpServerStatus,
  McpTransport,
  ModelConfig,
  ModelOption,
  ModelProfile,
  ModelProvider,
  ModelRequestUsage,
  PrdDocument,
  PrdScreenshot,
  PrdRevision,
  ProjectEnvironment,
  ProjectSummary,
  PrototypeSummary,
  RecentWorkspace,
  RequirementDetail,
  RequirementQaRecord,
  RiskItem,
  SandboxItem,
  SendMessageResult,
  SessionUsageStats,
  SkillDefinition,
  VaultEntry,
  VaultAudit,
  VaultAuditPage,
  VaultFillStatus,
  VaultOpenResult,
  VaultEntryType,
  VersionSummary,
  VersionSplitCandidate,
  VersionSplitRecord,
  VersionSplitResult,
  WorkflowDefinition,
  WorkflowRun,
  WorkspaceOpenResult,
  WorkspaceSummary
} from '../shared/types'

const api = {
  workspace: {
    recent: (): Promise<RecentWorkspace[]> => ipcRenderer.invoke('workspace:recent'),
    chooseExisting: (): Promise<WorkspaceOpenResult> => ipcRenderer.invoke('workspace:chooseExisting'),
    chooseNew: (): Promise<WorkspaceOpenResult> => ipcRenderer.invoke('workspace:chooseNew'),
    openRecent: (workspacePath: string): Promise<WorkspaceOpenResult> => ipcRenderer.invoke('workspace:openRecent', workspacePath),
    initializeAt: (workspacePath: string): Promise<WorkspaceOpenResult> => ipcRenderer.invoke('workspace:initializeAt', workspacePath),
    current: (): Promise<WorkspaceSummary | null> => ipcRenderer.invoke('workspace:current'),
    close: (): Promise<boolean> => ipcRenderer.invoke('workspace:close'),
    backup: (): Promise<{ canceled: boolean; path?: string }> => ipcRenderer.invoke('workspace:backup'),
    restore: (): Promise<{ canceled: boolean; path?: string; result?: WorkspaceOpenResult }> => ipcRenderer.invoke('workspace:restore')
  },
  bootstrap: {
    get: (): Promise<BootstrapData> => ipcRenderer.invoke('bootstrap:get')
  },
  app: {
    info: (): Promise<AppInfo> => ipcRenderer.invoke('app:info'),
    checkUpdate: (): Promise<AppUpdateResult> => ipcRenderer.invoke('app:checkUpdate'),
    downloadUpdate: (): Promise<AppUpdateResult> => ipcRenderer.invoke('app:downloadUpdate'),
    installUpdate: (): Promise<AppUpdateResult> => ipcRenderer.invoke('app:installUpdate'),
    onUpdateEvent: (listener: (event: AppUpdateEvent) => void): (() => void) => {
      const wrapped = (_event: unknown, payload: AppUpdateEvent): void => listener(payload)
      ipcRenderer.on('app:update-event', wrapped)
      return () => ipcRenderer.removeListener('app:update-event', wrapped)
    }
  },
  search: {
    global: (query: string): Promise<GlobalSearchResult> => ipcRenderer.invoke('search:global', query)
  },
  projects: {
    list: (): Promise<ProjectSummary[]> => ipcRenderer.invoke('projects:list'),
    exportProject: (): Promise<{ canceled: boolean; path?: string; name?: string }> => ipcRenderer.invoke('projects:export'),
    importProject: (): Promise<{ canceled: boolean; project?: ProjectSummary }> => ipcRenderer.invoke('projects:import'),
    create: (input: { name: string; shortName?: string; summary?: string; stage?: string; color?: string }): Promise<{ project: ProjectSummary; projects: ProjectSummary[] }> =>
      ipcRenderer.invoke('projects:create', input),
    setCurrent: (projectId: string): Promise<{ project: ProjectSummary; projects: ProjectSummary[] }> =>
      ipcRenderer.invoke('projects:setCurrent', projectId),
    update: (projectId: string, input: { name?: string; shortName?: string; summary?: string; stage?: string; progress?: number; color?: string }): Promise<{ project: ProjectSummary; projects: ProjectSummary[] }> =>
      ipcRenderer.invoke('projects:update', projectId, input),
    remove: (projectId: string): Promise<{ project: ProjectSummary | null; projects: ProjectSummary[] }> =>
      ipcRenderer.invoke('projects:delete', projectId),
    versions: (projectId: string): Promise<VersionSummary[]> => ipcRenderer.invoke('projects:versions', projectId),
    businessUnits: (projectId: string): Promise<BusinessUnit[]> => ipcRenderer.invoke('projects:businessUnits', projectId),
    createUnit: (input: { name: string; description: string; owner: string; status: string }): Promise<BusinessUnit> =>
      ipcRenderer.invoke('projects:createUnit', input),
    updateUnit: (unitId: string, input: { name?: string; description?: string; owner?: string; status?: string }): Promise<BusinessUnit> =>
      ipcRenderer.invoke('projects:updateUnit', unitId, input),
    removeUnit: (unitId: string): Promise<boolean> => ipcRenderer.invoke('projects:deleteUnit', unitId),
    createVersion: (input: { label: string; summary: string; businessUnitId: string; releaseStatus?: string }): Promise<VersionSummary> =>
      ipcRenderer.invoke('projects:createVersion', input),
    setCurrentVersion: (versionId: string): Promise<VersionSummary[]> =>
      ipcRenderer.invoke('projects:setCurrentVersion', versionId),
    updateVersion: (versionId: string, input: { label?: string; summary?: string; status?: string; businessUnitId?: string; releaseStatus?: string }): Promise<VersionSummary> =>
      ipcRenderer.invoke('projects:updateVersion', versionId, input),
    removeVersion: (versionId: string): Promise<boolean> => ipcRenderer.invoke('projects:deleteVersion', versionId),
    splitCandidates: (versionId: string): Promise<VersionSplitCandidate[]> =>
      ipcRenderer.invoke('projects:splitCandidates', versionId),
    versionSplits: (): Promise<VersionSplitRecord[]> =>
      ipcRenderer.invoke('projects:versionSplits'),
    splitVersion: (input: { sourceVersionId: string; targetVersionId?: string; newVersionLabel?: string; pointIds: string[] }): Promise<VersionSplitResult> =>
      ipcRenderer.invoke('projects:splitVersion', input)
  },
  board: {
    createCard: (input: { columnId: string; title: string; tag: string; owner: string; note: string }): Promise<import('../shared/types').BoardColumn[]> =>
      ipcRenderer.invoke('board:createCard', input),
    updateCard: (cardId: string, input: { title?: string; tag?: string; owner?: string; note?: string }): Promise<import('../shared/types').BoardColumn[]> =>
      ipcRenderer.invoke('board:updateCard', cardId, input),
    removeCard: (cardId: string): Promise<import('../shared/types').BoardColumn[]> =>
      ipcRenderer.invoke('board:deleteCard', cardId),
    moveCard: (cardId: string, targetColumnId: string, targetIndex?: number): Promise<import('../shared/types').BoardColumn[]> =>
      ipcRenderer.invoke('board:moveCard', cardId, targetColumnId, targetIndex)
  },
  requirements: {
    get: (requirementId: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:get', requirementId),
    qaMessages: (requirementId: string): Promise<ChatMessage[]> =>
      ipcRenderer.invoke('requirements:qaMessages', requirementId),
    qaRecords: (requirementId: string): Promise<RequirementQaRecord[]> =>
      ipcRenderer.invoke('requirements:qaRecords', requirementId),
    create: (input: {
      title: string
      summary: string
      versionId: string
      businessUnitId: string
      priority: string
    }): Promise<RequirementDetail> => ipcRenderer.invoke('requirements:create', input),
    aiBatch: (input: { text: string; versionId?: string; priority?: string }): Promise<{ created: RequirementDetail[] }> =>
      ipcRenderer.invoke('requirements:aiBatch', input),
    addPoint: (requirementId: string, title: string, detail: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:addPoint', requirementId, title, detail),
    update: (requirementId: string, input: { title?: string; summary?: string; versionId?: string; businessUnitId?: string; priority?: string; refineStatus?: string; deliveryStatus?: string; designStatus?: string }): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:update', requirementId, input),
    remove: (requirementId: string): Promise<boolean> => ipcRenderer.invoke('requirements:delete', requirementId),
    updatePoint: (pointId: string, input: { title?: string; detail?: string; status?: string }): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:updatePoint', pointId, input),
    removePoint: (pointId: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:deletePoint', pointId),
    setDocument: (requirementId: string, documentId: string, linked: boolean): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:setDocument', requirementId, documentId, linked),
    saveDesign: (requirementId: string, input: {
      designFlow?: string
      designNote?: string
      designLogic?: string
      designImpacts?: Array<{ dimension: string; detail: string; status: string }>
      designFlows?: string[]
      designStatus?: string
    }): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:saveDesign', requirementId, input),
    analyzeDesign: (requirementId: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:analyzeDesign', requirementId),
    confirmDesign: (requirementId: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:confirmDesign', requirementId),
    savePlan: (requirementId: string, input: { effortHours: number; actualHours: number; dueDate: string; deliveryNote: string }): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:savePlan', requirementId, input),
    savePrototype: (requirementId: string, input: { draft: string; pages: Array<{ id?: string; title: string; description: string }> }): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:savePrototype', requirementId, input),
    addHistory: (requirementId: string, kind: string, content: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:addHistory', requirementId, kind, content),
    generatePrototype: (requirementId: string): Promise<RequirementDetail> =>
      ipcRenderer.invoke('requirements:generatePrototype', requirementId)
  },
  prototypes: {
    list: (projectId?: string, versionLabel?: string): Promise<PrototypeSummary[]> =>
      ipcRenderer.invoke('prototypes:list', projectId, versionLabel),
    exportHtml: (requirementId: string): Promise<{ canceled: boolean; path?: string }> =>
      ipcRenderer.invoke('prototypes:exportHtml', requirementId),
    exportJson: (requirementId: string): Promise<{ canceled: boolean; path?: string }> =>
      ipcRenderer.invoke('prototypes:exportJson', requirementId),
    generateVersion: (versionId: string): Promise<{ versionId: string; html: string; screens: string[]; generatedAt: string } | null> =>
      ipcRenderer.invoke('prototypes:generateVersion', versionId),
    exportVersionHtml: (versionId: string): Promise<{ canceled: boolean; path?: string }> =>
      ipcRenderer.invoke('prototypes:exportVersionHtml', versionId)
  },
  delivery: {
    overview: (versionId?: string): Promise<DeliveryOverview> => ipcRenderer.invoke('delivery:overview', versionId),
    setPrototypeAnnotations: (enabled: boolean, versionId?: string): Promise<DeliveryOverview> => ipcRenderer.invoke('delivery:setPrototypeAnnotations', enabled, versionId),
    generateBrp: (versionId: string): Promise<DeliveryGenerationResult> => ipcRenderer.invoke('delivery:generateBrp', versionId),
    generatePrd: (versionId: string): Promise<DeliveryGenerationResult> => ipcRenderer.invoke('delivery:generatePrd', versionId),
    confirm: (versionId: string, kind: 'brp' | 'prototype' | 'prd', acceptedWarningIds: string[] = []): Promise<DeliveryOverview> => ipcRenderer.invoke('delivery:confirm', versionId, kind, acceptedWarningIds),
    reviewArtifact: (versionId: string, kind: 'brp' | 'prd'): Promise<DeliveryOverview> => ipcRenderer.invoke('delivery:reviewArtifact', versionId, kind),
    listTemplates: (): Promise<DeliveryTemplateLibrary> => ipcRenderer.invoke('delivery:listTemplates'),
    importTemplate: (input: DeliveryTemplateImportInput): Promise<{ template: import('../shared/types').DeliveryTemplate; library: DeliveryTemplateLibrary }> => ipcRenderer.invoke('delivery:importTemplate', input),
    activateTemplate: (templateId: string): Promise<DeliveryTemplateLibrary> => ipcRenderer.invoke('delivery:activateTemplate', templateId),
    proposeTemplateOptimization: (templateId: string): Promise<{ template: import('../shared/types').DeliveryTemplate; library: DeliveryTemplateLibrary }> => ipcRenderer.invoke('delivery:proposeTemplateOptimization', templateId),
    acceptTemplateOptimization: (templateId: string): Promise<DeliveryTemplateLibrary> => ipcRenderer.invoke('delivery:acceptTemplateOptimization', templateId),
    dismissTemplateOptimization: (templateId: string): Promise<{ template: import('../shared/types').DeliveryTemplate; library: DeliveryTemplateLibrary }> => ipcRenderer.invoke('delivery:dismissTemplateOptimization', templateId),
    exportDocument: (input: { kind: 'brp' | 'prd'; versionId: string; format: DeliveryExportFormat }): Promise<DocumentExportResult> =>
      ipcRenderer.invoke('delivery:export', input)
  },
  prd: {
    get: (versionId: string): Promise<PrdDocument | null> => ipcRenderer.invoke('prd:get', versionId),
    generate: (versionId: string, template?: string): Promise<PrdDocument> => ipcRenderer.invoke('prd:generate', versionId, template),
    save: (versionId: string, input: { title?: string; version?: string; sections: Array<{ id?: string; title: string; body: string }> }): Promise<PrdDocument> =>
      ipcRenderer.invoke('prd:save', versionId, input),
    revisions: (versionId: string): Promise<PrdRevision[]> => ipcRenderer.invoke('prd:revisions', versionId),
    restore: (revisionId: string): Promise<PrdDocument> => ipcRenderer.invoke('prd:restore', revisionId),
    screenshots: (versionId: string): Promise<Array<PrdScreenshot & { dataUrl: string }>> => ipcRenderer.invoke('prd:screenshots', versionId),
    captureScreenshots: (versionId: string): Promise<PrdDocument> => ipcRenderer.invoke('prd:captureScreenshots', versionId)
  },
  brp: {
    get: (versionId: string): Promise<DocumentSummary | null> => ipcRenderer.invoke('brp:get', versionId),
    generate: (versionId?: string): Promise<DocumentSummary> => ipcRenderer.invoke('brp:generate', versionId),
    save: (versionId: string | undefined, input: { title?: string; content: string }): Promise<DocumentSummary> =>
      ipcRenderer.invoke('brp:save', versionId, input)
  },
  manual: {
    get: (versionId: string): Promise<DocumentSummary | null> => ipcRenderer.invoke('manual:get', versionId),
    generate: (versionId?: string): Promise<DocumentSummary> => ipcRenderer.invoke('manual:generate', versionId),
    save: (versionId: string | undefined, input: { title?: string; content: string }): Promise<DocumentSummary> =>
      ipcRenderer.invoke('manual:save', versionId, input)
  },
  documents: {
    create: (input: { title: string; type: string; content: string; folderId?: string | null; status?: string }): Promise<DocumentSummary> =>
      ipcRenderer.invoke('documents:create', input),
    update: (documentId: string, input: { title?: string; type?: string; status?: string; content?: string; folderId?: string | null; enabled?: boolean }): Promise<DocumentSummary> =>
      ipcRenderer.invoke('documents:update', documentId, input),
    remove: (documentId: string): Promise<boolean> => ipcRenderer.invoke('documents:delete', documentId),
    createFolder: (input: { name: string; parentId?: string | null }): Promise<DocumentFolder> =>
      ipcRenderer.invoke('documents:createFolder', input),
    updateFolder: (folderId: string, input: { name?: string; parentId?: string | null }): Promise<DocumentFolder> =>
      ipcRenderer.invoke('documents:updateFolder', folderId, input),
    removeFolder: (folderId: string): Promise<boolean> => ipcRenderer.invoke('documents:deleteFolder', folderId),
    moveFolder: (folderId: string, parentId: string | null, targetIndex?: number): Promise<DocumentFolder[]> =>
      ipcRenderer.invoke('documents:moveFolder', folderId, parentId, targetIndex),
    versions: (documentId: string): Promise<DocumentRevision[]> => ipcRenderer.invoke('documents:versions', documentId),
    restoreVersion: (revisionId: string): Promise<DocumentSummary> => ipcRenderer.invoke('documents:restoreVersion', revisionId),
    import: (input?: { folderId?: string | null; enabled?: boolean }): Promise<DocumentSummary[]> =>
      ipcRenderer.invoke('documents:import', input),
    readFile: (documentId: string): Promise<{ mimeType: string; dataUrl: string }> =>
      ipcRenderer.invoke('documents:readFile', documentId),
    export: (documentId: string): Promise<{ canceled: boolean; path?: string }> =>
      ipcRenderer.invoke('documents:export', documentId),
    exportAll: (): Promise<{ canceled: boolean; path?: string; count: number }> =>
      ipcRenderer.invoke('documents:exportAll')
  },
  skills: {
    create: (input: { name: string; description: string; instructions: string; enabled?: boolean }): Promise<SkillDefinition> =>
      ipcRenderer.invoke('skills:create', input),
    update: (id: string, input: { name?: string; description?: string; instructions?: string; enabled?: boolean }): Promise<SkillDefinition> =>
      ipcRenderer.invoke('skills:update', id, input),
    remove: (id: string): Promise<boolean> => ipcRenderer.invoke('skills:delete', id),
    versions: (id: string): Promise<CapabilityVersion[]> => ipcRenderer.invoke('skills:versions', id)
  },
  workflows: {
    create: (input: { name: string; description: string; steps: string[]; enabled?: boolean; triggerType?: 'manual' | 'daily'; triggerTime?: string }): Promise<WorkflowDefinition> =>
      ipcRenderer.invoke('workflows:create', input),
    update: (id: string, input: { name?: string; description?: string; steps?: string[]; enabled?: boolean; triggerType?: 'manual' | 'daily'; triggerTime?: string }): Promise<WorkflowDefinition> =>
      ipcRenderer.invoke('workflows:update', id, input),
    remove: (id: string): Promise<boolean> => ipcRenderer.invoke('workflows:delete', id),
    versions: (id: string): Promise<CapabilityVersion[]> => ipcRenderer.invoke('workflows:versions', id),
    run: (id: string, input: string): Promise<{ run: WorkflowRun; usage: AgentUsage }> =>
      ipcRenderer.invoke('workflows:run', id, input),
    listRuns: (workflowId?: string): Promise<WorkflowRun[]> =>
      ipcRenderer.invoke('workflows:runs', workflowId)
  },
  capabilities: {
    restoreVersion: (revisionId: string): Promise<{ type: 'skill' | 'workflow'; id: string }> => ipcRenderer.invoke('capabilities:restoreVersion', revisionId),
    exportTemplate: (entityType: 'skill' | 'workflow', entityId: string): Promise<{ canceled: boolean; path?: string }> =>
      ipcRenderer.invoke('capabilities:exportTemplate', entityType, entityId),
    importTemplate: (entityType: 'skill' | 'workflow'): Promise<{ canceled: boolean; type?: 'skill' | 'workflow'; entity?: unknown }> =>
      ipcRenderer.invoke('capabilities:importTemplate', entityType),
    uploadSkill: (): Promise<{ canceled: boolean; entity?: SkillDefinition }> =>
      ipcRenderer.invoke('capabilities:uploadSkill')
  },
  mcp: {
    create: (input: { name: string; transport: McpTransport; command: string; args: string[]; env?: Record<string, string>; allowedTools?: string[]; enabled?: boolean }): Promise<McpServer> =>
      ipcRenderer.invoke('mcp:create', input),
    update: (id: string, input: { name?: string; transport?: McpTransport; command?: string; args?: string[]; env?: Record<string, string>; allowedTools?: string[]; enabled?: boolean }): Promise<McpServer> =>
      ipcRenderer.invoke('mcp:update', id, input),
    remove: (id: string): Promise<boolean> => ipcRenderer.invoke('mcp:delete', id),
    statuses: (): Promise<McpServerStatus[]> => ipcRenderer.invoke('mcp:statuses'),
    connect: (id: string): Promise<McpServerStatus> => ipcRenderer.invoke('mcp:connect', id),
    disconnect: (id: string): Promise<McpServerStatus[]> => ipcRenderer.invoke('mcp:disconnect', id),
    callTool: (serverId: string, toolName: string, args: Record<string, unknown>): Promise<string> =>
      ipcRenderer.invoke('mcp:callTool', serverId, toolName, args),
    audit: (input?: { page?: number; pageSize?: number }): Promise<McpAuditPage> =>
      ipcRenderer.invoke('mcp:audit', input)
  },
  knowledge: {
    status: (): Promise<KnowledgeIndexStatus> => ipcRenderer.invoke('knowledge:status'),
    backendStatus: (): Promise<{
      mode: string; provider: string; model?: string; dimension?: number; fallback: boolean
      index?: string; knowledgeCount?: number; memoryCount?: number; modelCacheDir?: string; error?: string
    }> => ipcRenderer.invoke('knowledge:backendStatus'),
    getBackendConfig: (): Promise<Record<string, any>> => ipcRenderer.invoke('memory:backend:get'),
    saveBackendConfig: (input: Record<string, any>): Promise<Record<string, any>> =>
      ipcRenderer.invoke('memory:backend:save', input),
    reindex: (): Promise<KnowledgeIndexStatus> => ipcRenderer.invoke('knowledge:reindex'),
    search: (query: string): Promise<KnowledgeSearchHit[]> => ipcRenderer.invoke('knowledge:search', query)
  },
  memory: {
    settings: (): Promise<MemorySettings> => ipcRenderer.invoke('memory:settings:get'),
    saveSettings: (input: Partial<MemorySettings>): Promise<MemorySettings> => ipcRenderer.invoke('memory:settings:save', input),
    overview: (versionId?: string): Promise<{
      settings: MemorySettings
      projectItems: MemoryItem[]
      versionItems: MemoryItem[]
      sessionItems: MemoryItem[]
      repositories: CodeRepository[]
      risks: RiskItem[]
      evolutionRuns: MemoryEvolutionRun[]
    }> => ipcRenderer.invoke('memory:overview', versionId),
    rebuild: (versionId?: string): Promise<{
      settings: MemorySettings
      projectItems: MemoryItem[]
      versionItems: MemoryItem[]
      sessionItems: MemoryItem[]
      repositories: CodeRepository[]
      risks: RiskItem[]
      evolutionRuns: MemoryEvolutionRun[]
    }> => ipcRenderer.invoke('memory:rebuild', versionId),
    evolve: (trigger?: string): Promise<MemoryEvolutionRun> => ipcRenderer.invoke('memory:evolve', trigger),
    evolutionHistory: (): Promise<MemoryEvolutionRun[]> => ipcRenderer.invoke('memory:evolutionHistory'),
    listRepositories: (): Promise<CodeRepository[]> => ipcRenderer.invoke('repositories:list'),
    branches: (input: { sourceType: 'local' | 'remote'; source: string }): Promise<string[]> =>
      ipcRenderer.invoke('repositories:branches', input),
    createRepository: (input: CodeRepositoryInput & { enabled?: boolean }): Promise<CodeRepository> =>
      ipcRenderer.invoke('repositories:create', input),
    updateRepository: (repositoryId: string, input: CodeRepositoryUpdateInput): Promise<CodeRepository> =>
      ipcRenderer.invoke('repositories:update', repositoryId, input),
    removeRepository: (repositoryId: string): Promise<boolean> => ipcRenderer.invoke('repositories:remove', repositoryId),
    indexRepositories: (): Promise<{ repositories: CodeRepository[]; errors: string[] }> => ipcRenderer.invoke('repositories:index'),
    startRepositoryLoad: (repositoryIds?: string[]): Promise<CodeRepositoryLoadJob> => ipcRenderer.invoke('repositories:startLoad', repositoryIds),
    repositoryLoadStatus: (): Promise<CodeRepositoryLoadJob> => ipcRenderer.invoke('repositories:loadStatus'),
    previewRepositoryUpdate: (repositoryId: string): Promise<CodeRepositoryUpdatePreview> => ipcRenderer.invoke('repositories:updatePreview', repositoryId),
    applyRepositoryUpdate: (repositoryId: string): Promise<{ repositoryId: string; repositories: CodeRepository[]; documentTitle: string }> =>
      ipcRenderer.invoke('repositories:applyUpdate', repositoryId),
    discardRepositoryUpdate: (repositoryId: string): Promise<boolean> => ipcRenderer.invoke('repositories:discardUpdate', repositoryId),
    risks: (versionId: string): Promise<RiskItem[]> => ipcRenderer.invoke('memory:risks', versionId),
    generateRisks: (versionId: string): Promise<RiskItem[]> => ipcRenderer.invoke('memory:generateRisks', versionId)
  },
  environments: {
    create: (input: { name: string; kind: string; baseUrl: string; isCurrent?: boolean }): Promise<ProjectEnvironment> =>
      ipcRenderer.invoke('environments:create', input),
    update: (id: string, input: { name?: string; kind?: string; baseUrl?: string; isCurrent?: boolean }): Promise<ProjectEnvironment> =>
      ipcRenderer.invoke('environments:update', id, input),
    remove: (id: string): Promise<boolean> => ipcRenderer.invoke('environments:delete', id)
  },
  vault: {
    list: (): Promise<VaultEntry[]> => ipcRenderer.invoke('vault:list'),
    create: (input: { environmentId: string; type?: VaultEntryType; site: string; url: string; username: string; password: string; note: string; allowReveal?: boolean; allowCopy?: boolean; allowAutoFill?: boolean; allowedDomains?: string[] }): Promise<VaultEntry> =>
      ipcRenderer.invoke('vault:create', input),
    update: (id: string, input: { environmentId?: string; type?: VaultEntryType; site?: string; url?: string; username?: string; password?: string; note?: string; allowReveal?: boolean; allowCopy?: boolean; allowAutoFill?: boolean; allowedDomains?: string[] }): Promise<VaultEntry> =>
      ipcRenderer.invoke('vault:update', id, input),
    remove: (id: string): Promise<boolean> => ipcRenderer.invoke('vault:delete', id),
    reveal: (id: string): Promise<string> => ipcRenderer.invoke('vault:reveal', id),
    copyPassword: (id: string): Promise<boolean> => ipcRenderer.invoke('vault:copyPassword', id),
    openUrl: (id: string): Promise<VaultOpenResult> => ipcRenderer.invoke('vault:openUrl', id),
    audit: (input?: { page?: number; pageSize?: number }): Promise<VaultAuditPage> => ipcRenderer.invoke('vault:audit', input),
    exportVault: (): Promise<{ canceled: boolean; path?: string }> => ipcRenderer.invoke('vault:export'),
    importVault: (): Promise<{ canceled: boolean; environments?: number; entries?: number }> => ipcRenderer.invoke('vault:import')
  },
  vaultFill: {
    status: (): Promise<VaultFillStatus> => ipcRenderer.invoke('vaultFill:status'),
    start: (): Promise<VaultFillStatus> => ipcRenderer.invoke('vaultFill:start'),
    stop: (): Promise<VaultFillStatus> => ipcRenderer.invoke('vaultFill:stop')
  },
  clipboard: {
    write: (text: string): Promise<boolean> => ipcRenderer.invoke('clipboard:write', text)
  },
  control: {
    createSession: (mode: AgentMode): Promise<ControlSession> => ipcRenderer.invoke('control:createSession', mode),
    listSessions: (): Promise<ControlSession[]> => ipcRenderer.invoke('control:listSessions'),
    listMessages: (sessionId: string): Promise<ChatMessage[]> => ipcRenderer.invoke('control:listMessages', sessionId),
    sessionStats: (sessionId: string): Promise<SessionUsageStats> => ipcRenderer.invoke('control:sessionStats', sessionId),
    modelRequests: (sessionId: string, limit?: number): Promise<ModelRequestUsage[]> => ipcRenderer.invoke('control:modelRequests', sessionId, limit),
    setMode: (sessionId: string, mode: AgentMode): Promise<ControlSession> => ipcRenderer.invoke('control:setMode', sessionId, mode),
    send: (sessionId: string, text: string, context?: AgentContextSelection): Promise<SendMessageResult> =>
      ipcRenderer.invoke('control:send', sessionId, text, context),
    cancel: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('control:cancel', sessionId),
    onStream: (callback: (event: AgentStreamEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: AgentStreamEvent): void => callback(payload)
      ipcRenderer.on('control:stream', listener)
      return () => ipcRenderer.removeListener('control:stream', listener)
    }
  },
  sandbox: {
    setStatus: (id: string, status: 'pending' | 'archived' | 'discarded'): Promise<SandboxItem[]> =>
      ipcRenderer.invoke('sandbox:setStatus', id, status),
    confirm: (id: string): Promise<{ item: SandboxItem; result: unknown; sandboxItems: SandboxItem[] }> =>
      ipcRenderer.invoke('sandbox:confirm', id)
  },
  model: {
    getConfig: (): Promise<ModelConfig> => ipcRenderer.invoke('model:getConfig'),
    saveConfig: (input: {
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
      models?: ModelOption[]
      selectedModelId?: string
    }): Promise<ModelConfig> => ipcRenderer.invoke('model:saveConfig', input),
    selectModel: (modelId: string): Promise<ModelConfig> => ipcRenderer.invoke('model:selectModel', modelId),
    test: (input: { provider: ModelProvider; baseUrl: string; model: string; apiKey?: string; credentialRef?: string }): Promise<{ ok: boolean; models: string[]; latencyMs: number; error?: string }> =>
      ipcRenderer.invoke('model:test', input),
    listModels: (input: { provider: ModelProvider; baseUrl: string; model: string; apiKey?: string; credentialRef?: string }): Promise<string[]> =>
      ipcRenderer.invoke('model:listModels', input)
  }
}

contextBridge.exposeInMainWorld('workbench', api)

export type WorkbenchApi = typeof api
