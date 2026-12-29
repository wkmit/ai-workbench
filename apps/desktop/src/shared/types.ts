export type AgentMode = 'execute' | 'plan' | 'qa'

export const UNSCHEDULED_VERSION_ID = 'unscheduled'

export type ModelProvider =
  | 'demo'
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'qwen'
  | 'moonshot'
  | 'zhipu'
  | 'doubao'
  | 'hunyuan'
  | 'wenxin'
  | 'minimax'
  | 'xai'
  | 'mistral'
  | 'groq'
  | 'siliconflow'
  | 'openrouter'
  | 'ollama'
  | 'custom'

export interface ModelOption {
  id: string
  model: string
  label: string
  description?: string
}

export interface ModelProfile {
  id: string
  name: string
  provider: ModelProvider
  baseUrl: string
  model: string
  hasApiKey?: boolean
  inputPricePer1M?: number
  outputPricePer1M?: number
  cacheHitInputPricePer1M?: number
  cacheWriteInputPricePer1M?: number
  contextWindow?: number
  maxToolIterations?: number
  /** Secret-store slot for this profile. Omitted means the profile id itself. */
  credentialRef?: string
}

export interface ModelConfig {
  provider: ModelProvider
  baseUrl: string
  model: string
  hasApiKey: boolean
  inputPricePer1M?: number
  outputPricePer1M?: number
  /** Price for prompt tokens served from the provider cache. Omitted falls back to inputPricePer1M. */
  cacheHitInputPricePer1M?: number
  /** Price for prompt tokens written to the provider cache. Omitted falls back to inputPricePer1M. */
  cacheWriteInputPricePer1M?: number
  contextWindow?: number
  maxToolIterations?: number
  models?: ModelOption[]
  selectedModelId?: string
  /** Active profile plus all independently configured model profiles. */
  profileId?: string
  profileName?: string
  activeProfileId?: string
  credentialRef?: string
  profiles?: ModelProfile[]
}

export interface RecentWorkspace {
  path: string
  name: string
  lastOpenedAt: string
  projectCount: number
}

export interface WorkspaceSummary {
  name: string
  path: string
  schemaVersion: number
}

export type WorkspaceOpenStatus =
  | 'opened'
  | 'cancelled'
  | 'needsInit'
  | 'notFound'
  | 'blocked'
  | 'error'

export interface WorkspaceOpenResult {
  status: WorkspaceOpenStatus
  path?: string
  reason?: string
  workspace?: WorkspaceSummary
}

export interface ProjectSummary {
  id: string
  name: string
  short: string
  summary: string
  stage: string
  progress: number
  color: string
  currentVersionId?: string
}

export interface BusinessUnit {
  id: string
  projectId: string
  name: string
  description: string
  owner: string
  status: string
  versionCount: number
}

export interface VersionSummary {
  id: string
  projectId: string
  businessUnitId: string
  label: string
  date: string
  summary: string
  status: string
  releaseStatus: string
  isCurrent: boolean
}

export interface MemorySettings {
  persona: string
  boundaries: string
  rules: string
}

export interface MemoryContextLayers {
  settings: string
  project: string
  version: string
  session: string
}

export interface MemoryItem {
  id: string
  projectId: string
  layer: 'project' | 'version' | 'session'
  kind: string
  title: string
  content: string
  businessUnitId?: string | null
  versionId?: string | null
  sourceKind?: string | null
  sourceId?: string | null
  confidence: number
  status: string
  createdAt: string
  updatedAt: string
}

/** Design tokens extracted from a frontend repository so prototypes can reuse the real product style. */
export interface CodeDesignProfile {
  primaryColor?: string
  accentColor?: string
  backgroundColor?: string
  surfaceColor?: string
  textColor?: string
  mutedColor?: string
  borderColor?: string
  sidebarColor?: string
  fontFamily?: string
  borderRadius?: string
  layout?: 'sidebar' | 'topbar' | 'mixed'
  colorTokens?: string[]
}

export interface CodeIndexSummary {
  fileCount: number
  modules: string[]
  routes: string[]
  apis: string[]
  tables: string[]
  components: string[]
  readme: string
  packageName?: string
  description?: string
  framework?: string
  uiLibrary?: string
  primaryColor?: string
  stack?: string[]
  frontendConstraints?: string[]
  architecture?: string[]
  coreFlows?: string[]
  entryFiles?: string[]
  scripts?: string[]
  /** Frontend design baseline extracted from CSS tokens, layout and component conventions. */
  designProfile?: CodeDesignProfile
}

export interface ExistingFeatureMatch {
  kind: 'module' | 'component' | 'route' | 'api' | 'table' | 'flow' | 'requirement'
  label: string
  repositoryId?: string
  repositoryName: string
  detail?: string
  score: number
}

export interface ExistingFunctionalityRepository {
  id: string
  name: string
  module: string
  scope: string
  indexed: boolean
  framework?: string
  uiLibrary?: string
  description?: string
  routes: string[]
  apis: string[]
  tables: string[]
  components: string[]
  coreFlows: string[]
  frontendConstraints: string[]
  designProfile?: CodeDesignProfile
}

export interface ExistingFunctionalityRequirement {
  id: string
  title: string
  versionLabel: string
  designStatus: string
  designLogic: string
  designFlows: string[]
}

/** As-is logic baseline used by requirement decomposition, analysis, BRP/PRD and prototypes. */
export interface ExistingFunctionalitySnapshot {
  generatedAt: string
  summary: string
  repositories: ExistingFunctionalityRepository[]
  requirements: ExistingFunctionalityRequirement[]
  matches: ExistingFeatureMatch[]
}

export interface PrototypeSourceRepository {
  id: string
  name: string
  module: string
  framework?: string
  uiLibrary?: string
  primaryColor?: string
  fontFamily?: string
  borderRadius?: string
}

export interface PrototypeReferenceFeature {
  repositoryId: string
  repositoryName: string
  module: string
  score: number
  framework?: string
  uiLibrary?: string
  routes: string[]
  components: string[]
  flows: string[]
  labels: string[]
}

export interface PrototypeIterationRecord {
  pass: number
  score: number
  checks: string[]
  optimizations: string[]
}

export interface PrototypeDesignMeta {
  sourceRepositories: PrototypeSourceRepository[]
  appliedProfile: CodeDesignProfile
  references: PrototypeReferenceFeature[]
  iterations: PrototypeIterationRecord[]
  finalScore: number
  generatedAt: string
}

export interface PrototypeDesignContext {
  framework?: string
  uiLibrary?: string
  brandColor?: string
  profile?: CodeDesignProfile
  references?: PrototypeReferenceFeature[]
  sourceRepositories?: PrototypeSourceRepository[]
}

export interface MemoryEvolutionStats {
  repositories: number
  indexedRepositories: number
  frontendRepositories: number
  requirements: number
  confirmedRequirements: number
  documents: number
  routes: number
  apis: number
  tables: number
  components: number
}

export interface MemoryEvolutionSkillUpdate {
  skillId: string
  skillName: string
  key: string
  versionNo: number
}

export interface MemoryEvolutionRun {
  id: string
  projectId: string
  trigger: string
  iteration: number
  status: 'applied' | 'unchanged'
  summary: string
  changes: string[]
  evidenceFingerprint: string
  memoryContent: string
  skillInstructions: string
  skillId: string
  skillName: string
  skillVersionNo: number
  /** Built-in skills optimized by this iteration; custom skills are never modified. */
  skillUpdates: MemoryEvolutionSkillUpdate[]
  stats: MemoryEvolutionStats
  createdAt: string
}

export interface CodeRepository {
  id: string
  /** 兼容字段：仓库首次配置时的项目；仓库本身为工作空间级共享实体。 */
  projectId: string
  name: string
  path: string
  sourceType: 'local' | 'remote'
  remoteUrl: string
  /** 绑定到当前项目的首个业务单元，仅用于兼容旧调用；完整绑定见 bindings。 */
  businessUnitId: string | null
  /** 绑定到当前项目的业务单元（兼容字段，完整绑定见 bindings）。 */
  businessUnitIds: string[]
  /** 模块 / 用途，例如 前端、后端、App 端、订单模块。 */
  module: string
  /** 绑定到当前项目的首个分支（兼容字段，完整绑定见 bindings）。 */
  branch: string
  description: string
  enabled: boolean
  lastIndexedAt: string
  index?: CodeIndexSummary
  /** 工作空间级共享仓库的全部「项目 + 业务单元 + 分支 + 提交/索引」绑定。 */
  bindings: CodeRepositoryBinding[]
  createdAt: string
  updatedAt: string
}

export interface CodeRepositoryBinding {
  projectId: string
  businessUnitId: string
  branch: string
  commit: string
  index?: CodeIndexSummary
  lastIndexedAt: string
}

export interface CodeRepositoryBindingInput {
  projectId: string
  businessUnitId: string
  branch: string
}

export interface CodeRepositoryInput {
  name?: string
  path?: string
  sourceType?: 'local' | 'remote'
  remoteUrl?: string
  /** 兼容字段：当前项目的业务单元；新调用优先使用 bindings。 */
  businessUnitId?: string | null
  businessUnitIds?: string[]
  module?: string
  branch?: string
  /** 完整绑定集合：项目 + 业务单元 + 必填分支。 */
  bindings?: CodeRepositoryBindingInput[]
  description?: string
}

export interface CodeRepositoryUpdateInput extends CodeRepositoryInput {
  enabled?: boolean
}

export interface CodeMemoryChange {
  label: string
  before: string
  after: string
}

export interface CodeRepositoryUpdatePreview {
  repositoryId: string
  repositoryName: string
  unitName: string
  branch: string
  branches?: Array<{
    projectId: string
    businessUnitId: string
    unitName: string
    branch: string
    commit: string
  }>
  hasExistingMemory: boolean
  changed: boolean
  changes: CodeMemoryChange[]
}

export interface CodeRepositoryLoadJob {
  running: boolean
  currentRepositoryId: string
  queuedRepositoryIds: string[]
  completedRepositoryIds: string[]
  total: number
  error: string
  message: string
  startedAt: string
  finishedAt: string
}

export interface RiskItem {
  id: string
  projectId: string
  businessUnitId?: string | null
  versionId: string
  versionLabel?: string
  relatedVersionId: string
  relatedVersionLabel?: string
  requirementId: string
  requirementTitle?: string
  relatedRequirementId: string
  relatedRequirementTitle?: string
  riskType: string
  severity: '高' | '中' | '低'
  title: string
  detail: string
  suggestion: string
  status: string
  createdAt: string
  updatedAt: string
}

export interface RequirementSummary {
  id: string
  /** Human-entered business requirement number such as REQ-001. Empty falls back to the generated id. */
  requirementNo?: string
  projectId: string
  title: string
  summary: string
  versionId?: string
  versionLabel: string
  priority: string
  refineStatus: string
  deliveryStatus: string
  designStatus?: string
  pointVersionIds?: string[]
  pointCount?: number
}

export interface RequirementFocusTarget {
  key: number
  requirementId?: string
  versionId?: string
  businessUnitId?: string
}

export interface RequirementPoint {
  id: string
  requirementId: string
  title: string
  detail: string
  status: string
  position: number
  versionId?: string | null
  versionLabel?: string
  history?: Array<{
    at: string
    fromVersionId: string
    fromLabel: string
    toVersionId: string
    toLabel: string
  }>
}

export interface VersionSplitCandidate {
  requirementId: string
  requirementTitle: string
  requirementVersionLabel: string
  points: Array<{
    id: string
    title: string
    status: string
    versionLabel: string
  }>
}

export interface VersionSplitRecord {
  id: string
  projectId: string
  fromVersionId: string
  fromLabel: string
  toVersionId: string
  toLabel: string
  points: Array<{
    requirementId: string
    requirementTitle: string
    pointId: string
    pointTitle: string
  }>
  createdAt: string
}

export interface VersionSplitResult {
  version?: VersionSummary
  fromLabel: string
  toLabel: string
  moved: number
  record: VersionSplitRecord
}

export interface RequirementQaRecord {
  id: string
  requirementId: string
  versionId?: string | null
  sessionId?: string | null
  question: string
  answer: string
  citations: string[]
  createdAt: string
}

export interface RequirementPrototypePage {
  id: string
  title: string
  description: string
}

export interface RequirementHistory {
  id: string
  kind: string
  content: string
  createdAt: string
}

export interface RequirementDesignImpact {
  dimension: string
  detail: string
  status: string
}

export interface RequirementDetail extends RequirementSummary {
  businessUnitId: string
  designStatus: string
  points: RequirementPoint[]
  documentIds: string[]
  designFlow: string
  designNote: string
  designLogic: string
  designImpacts: RequirementDesignImpact[]
  designFlows: string[]
  prototypeDraft: string
  prototypePages: RequirementPrototypePage[]
  prototypeHtml: string
  prototypeGeneratedAt: string
  prototypeVersionLevel?: boolean
  /** How the prototype was iterated against the frontend codebase style and existing features. */
  prototypeDesign?: PrototypeDesignMeta
  effortHours: number
  actualHours: number
  dueDate: string
  deliveryNote: string
  history: RequirementHistory[]
}

export interface PrototypeSummary {
  id: string
  projectId: string
  projectName: string
  requirementTitle: string
  versionLabel: string
  generatedAt: string
  screenCount: number
  pointCount: number
}

export interface BoardCard {
  id: string
  columnId: string
  title: string
  tag: string
  owner: string
  note: string
}

export interface BoardColumn {
  id: string
  name: string
  cards: BoardCard[]
}

export interface FlowStep {
  id: string
  position: number
  label: string
  kind: string
  note: string
}

export interface FlowCard {
  id: string
  title: string
  summary: string
  steps: FlowStep[]
}

export interface ControlSession {
  id: string
  projectId: string
  title: string
  mode: AgentMode
  updatedAt: string
  messageCount: number
  preview: string
}

export interface ChatMessage {
  id: string
  sessionId: string
  role: 'user' | 'assistant'
  text: string
  mode: AgentMode
  citations: string[]
  createdAt: string
  requirementId?: string | null
  versionId?: string | null
}

export interface SandboxItem {
  id: string
  type: string
  title: string
  status: 'pending' | 'executing' | 'archived' | 'discarded' | 'failed' | 'unknown'
  description: string
  createdAt: string
  payload?: unknown
  result?: unknown
  sessionId?: string
  turnId?: string
  toolCallId?: string
  step?: number
  sideEffectClass?: string
  confirmedAt?: string
  finishedAt?: string
  localUserLabel?: string
  errorCode?: string
}

export interface DocumentSummary {
  id: string
  projectId: string
  title: string
  type: string
  status: string
  updatedAt: string
  size: string
  content: string
  folderId: string | null
  enabled: boolean
  filePath?: string
  mimeType?: string
  businessUnitId?: string | null
  versionId?: string | null
}

export interface DocumentFolder {
  id: string
  projectId: string
  parentId: string | null
  name: string
}

export interface DocumentRevision {
  id: string
  documentId: string
  versionNo: number
  title: string
  type: string
  status: string
  content: string
  source: string
  createdAt: string
}

export interface PrdSection {
  id: string
  title: string
  body: string
  sourceRefs?: string[]
  requirementPointIds?: string[]
  openQuestions?: string[]
}

export interface PrdScreenshot {
  id: string
  requirementId: string
  requirementTitle: string
  screenTitle: string
  filePath: string
  capturedAt: string
}

export interface PrdDocument {
  id: string
  projectId: string
  versionId: string
  title: string
  version: string
  updatedAt: string
  sections: PrdSection[]
  screenshots: PrdScreenshot[]
}

export interface PrdRevision {
  id: string
  versionId: string
  title: string
  version: string
  updatedAt: string
  source: string
  sections: PrdSection[]
}

export interface SkillDefinition {
  id: string
  projectId: string
  name: string
  description: string
  instructions: string
  enabled: boolean
  updatedAt: string
}

export interface WorkflowDefinition {
  id: string
  projectId: string
  name: string
  description: string
  steps: string[]
  enabled: boolean
  triggerType: 'manual' | 'daily'
  triggerTime: string
  lastRunAt: string
  updatedAt: string
}

export type McpTransport = 'stdio' | 'sse' | 'http'

export interface McpServer {
  id: string
  projectId: string
  name: string
  transport: McpTransport
  command: string
  args: string[]
  env: Record<string, string>
  allowedTools: string[]
  enabled: boolean
  updatedAt: string
}

export interface McpToolInfo {
  serverId: string
  serverName: string
  name: string
  description: string
  readOnly: boolean
  inputSchema: unknown
}

export interface McpServerStatus {
  serverId: string
  serverName: string
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  error?: string
  tools: McpToolInfo[]
}

export interface McpAuditRecord {
  id: string
  serverId: string
  serverName: string
  toolName: string
  args: unknown
  result: string
  createdAt: string
}

export interface McpAuditPage {
  items: McpAuditRecord[]
  total: number
  page: number
  pageSize: number
}

export interface KnowledgeSearchHit {
  documentId: string
  documentTitle: string
  chunkIndex: number
  content: string
  score: number
}

export interface KnowledgeIndexStatus {
  documentCount: number
  chunkCount: number
  indexedAt: string
}

export interface AgentUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  estimatedCost: number
  cachedPromptTokens?: number
  cacheWriteTokens?: number
  /** False/undefined when the provider did not report cache accounting for this usage. */
  cacheReported?: boolean
  contextTokens?: number
}

export interface UsageStats extends AgentUsage {
  requests: number
  cacheHitRate?: number
}

export interface SessionUsageStats {
  turns: number
  steps: number
  requests: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens: number
  cacheReportedRequests: number
  cacheHitRate: number
  estimatedCost: number
  tokensPerSecond: number
  contextTokens: number
}

export type ModelRequestKind = 'conversation' | 'compaction'

/** One provider call, recorded before aggregation into a turn's model_usage row. */
export interface ModelRequestUsageInput {
  provider: string
  model: string
  kind: ModelRequestKind
  mode?: AgentMode
  stepIndex: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedPromptTokens: number
  cacheWriteTokens: number
  cacheReported: boolean
  estimatedCost: number
  /** True for the request that follows a newly applied compaction. */
  compacted: boolean
  durationMs: number
  /** Wire-stable tool catalog identity used for this request, when append-only catalog freezing is active. */
  catalogHash?: string
  catalogFormatVersion?: number
}

export interface ModelRequestUsage extends ModelRequestUsageInput {
  id: string
  projectId: string
  sessionId: string | null
  createdAt: string
}

export interface WorkflowRunStep {
  step: string
  output: string
}

export interface WorkflowRun {
  id: string
  workflowId: string
  workflowName: string
  input: string
  output: string
  steps: WorkflowRunStep[]
  status: 'completed' | 'failed'
  createdAt: string
}

export interface CapabilityVersion {
  id: string
  entityType: 'skill' | 'workflow'
  entityId: string
  versionNo: number
  payload: Record<string, unknown>
  source: string
  createdAt: string
}

export interface GlobalSearchHit {
  id: string
  type: 'project' | 'requirement' | 'document' | 'prd' | 'skill' | 'workflow'
  title: string
  subtitle: string
  projectId?: string
  snippet?: string
  versionId?: string
}

export interface GlobalSearchResult {
  query: string
  hits: GlobalSearchHit[]
}

export interface AppInfo {
  name: string
  version: string
  electron: string
  node: string
  platform: string
  arch: string
}

export type AppUpdateStatus =
  | 'development'
  | 'checking'
  | 'upToDate'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export interface AppUpdateResult {
  status: AppUpdateStatus
  message: string
  version?: string
}

export interface AppUpdateEvent {
  status: 'checking' | 'upToDate' | 'available' | 'downloading' | 'downloaded' | 'error'
  message?: string
  version?: string
  percent?: number
  transferred?: number
  total?: number
}

export interface ProjectEnvironment {
  id: string
  projectId: string
  name: string
  kind: string
  baseUrl: string
  isCurrent: boolean
}

export const VAULT_ENTRY_TYPES = [
  'website',
  'mysql',
  'postgresql',
  'sqlserver',
  'oracle',
  'mongodb',
  'redis',
  'ssh',
  'other'
] as const

export type VaultEntryType = (typeof VAULT_ENTRY_TYPES)[number]

export const VAULT_ENTRY_TYPE_LABELS: Record<VaultEntryType, string> = {
  website: '网站',
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  sqlserver: 'SQL Server',
  oracle: 'Oracle',
  mongodb: 'MongoDB',
  redis: 'Redis',
  ssh: 'SSH',
  other: '其他'
}

/** Legacy rows (before the type column existed) and unknown values fall back to website. */
export function normalizeVaultEntryType(value: unknown): VaultEntryType {
  const text = String(value ?? '').trim().toLowerCase()
  return (VAULT_ENTRY_TYPES as readonly string[]).includes(text) ? (text as VaultEntryType) : 'website'
}

export interface VaultEntry {
  id: string
  projectId: string
  environmentId: string
  type: VaultEntryType
  site: string
  url: string
  username: string
  note: string
  strength: string
  hasPassword: boolean
  passwordUpdatedAt: string
  allowReveal: boolean
  allowCopy: boolean
  allowAutoFill: boolean
  allowedDomains: string[]
  updatedAt: string
}

export interface VaultAudit {
  id: string
  entryId: string
  action: string
  detail: string
  createdAt: string
}

export interface VaultAuditPage {
  items: VaultAudit[]
  total: number
  page: number
  pageSize: number
}

export interface VaultFillStatus {
  running: boolean
  port: number
  token: string
  url: string
  extensionPath: string
}

export interface VaultOpenResult {
  opened: boolean
  autoFill: boolean
  reason?: 'auto-fill-disabled' | 'fill-service-stopped' | 'fill-intent-failed' | 'intent-prepared'
  url: string
}

export interface BootstrapData {
  workspace: WorkspaceSummary
  project: ProjectSummary | null
  projects: ProjectSummary[]
  requirements: RequirementSummary[]
  boardColumns: BoardColumn[]
  businessUnits: BusinessUnit[]
  versions: VersionSummary[]
  documents: DocumentSummary[]
  documentFolders: DocumentFolder[]
  prd: PrdDocument | null
  sessions: ControlSession[]
  flowCards: FlowCard[]
  skills: SkillDefinition[]
  workflows: WorkflowDefinition[]
  mcpServers: McpServer[]
  environments: ProjectEnvironment[]
  vaultEntries: VaultEntry[]
  usageStats: UsageStats
  modelConfig: ModelConfig
  sandboxItems: SandboxItem[]
}

export interface SendMessageResult {
  status: 'ok' | 'needsModelConfig' | 'error'
  message?: string
  code?: string
  assistantMessage?: ChatMessage
  session?: ControlSession
  sandboxItem?: SandboxItem
  sandboxItems?: SandboxItem[]
  usage?: AgentUsage
  qaArchived?: boolean
}

export interface AgentStreamEvent {
  sessionId: string
  type: 'status' | 'token' | 'tool' | 'usage' | 'done' | 'error'
  text?: string
  toolName?: string
  toolStatus?: 'running' | 'done' | 'sandbox' | 'error'
}

export interface PendingAgentAction {
  kind: 'workbench' | 'mcp'
  name: string
  title: string
  description: string
  args: Record<string, unknown>
  serverId?: string
  toolName?: string
  risk?: 'P0'
  /** The provider tool_call this action belongs to. */
  toolCallId?: string
}

/** Structural copy of the model-visible transcript message used by persisted paused turns. */
export interface AgentTranscriptMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
  toolCallId?: string
  transcriptLayer?: string
}

export interface AgentToolCatalogSnapshot {
  formatVersion: number
  hash: string
  definitions: Array<{ name: string; description: string; parameters: Record<string, unknown> }>
  routes: Record<string, { serverId: string; serverName: string; toolName: string; readOnly: boolean }>
}

export interface AgentToolResultRecord {
  toolCallId: string
  name: string
  content: string
}

export interface AgentBlockedMcp {
  code: string
  message: string
  retryScope: 'next_turn'
}

/**
 * Everything needed to resume a turn paused at a P0 tool call. This is NOT an
 * extra chat message: the tool results are appended at the original boundary.
 */
export interface PausedTurnState {
  /** Runtime that produced this checkpoint; Python owns execute turns after migration. */
  runtime?: 'python' | 'typescript'
  turnId: string
  mode: AgentMode
  projectId: string
  messages: AgentTranscriptMessage[]
  toolOrder: string[]
  completedResults: AgentToolResultRecord[]
  iterations: number
  executedToolCalls: number
  usage: AgentUsage
  citations?: string[]
  runtimeContextLayers?: Array<{ key: string; content: string }>
  catalog?: AgentToolCatalogSnapshot
  contextRequirementId?: string
  mcpBlocked?: Array<{ key: string } & AgentBlockedMcp>
}

export interface PausedTurnRecord {
  state: PausedTurnState
  /** Results for paused tool calls resolved after confirmation or rejection. */
  resolvedResults: AgentToolResultRecord[]
  pendingActions: PendingAgentAction[]
  createdAt: string
  updatedAt: string
}

export interface AgentContextSelection {
  projectId?: string
  versionId?: string
  versionLabel?: string
  requirementId?: string
}

export interface RunAgentInput {
  mode: AgentMode
  text: string
  sessionId: string
  project: ProjectSummary
  requirements: RequirementSummary[]
  flowPath?: string
  context?: AgentContextSelection
  modelConfig: ModelConfig
  apiKey?: string
  turnId?: string
  resume?: {
    state: PausedTurnState
    resolvedResults: AgentToolResultRecord[]
  }
}

export interface RunAgentResult {
  text: string
  citations?: string[]
  sandboxItem?: {
    type: string
    title: string
    description: string
  }
  usage?: AgentUsage
  pendingActions?: PendingAgentAction[]
  paused?: PausedTurnState
  metrics?: {
    steps: number
    toolCalls: number
    modelCalls: number
    durationMs: number
  }
}

export type DeliveryArtifactKind = 'brp' | 'prototype' | 'prd'
export type DeliveryExportFormat = 'docx' | 'pdf' | 'md'

export interface DeliveryIssue {
  id: string
  severity: 'block' | 'warn'
  message: string
}

export interface DeliveryArtifactState {
  kind: DeliveryArtifactKind
  label: string
  exists: boolean
  ready: boolean
  confirmed: boolean
  confirmedAt: string
  stale: boolean
  review: DeliveryReviewState
  summary: string
  updatedAt: string
  issues: DeliveryIssue[]
  confirmation?: DeliveryConfirmationEvidence
}

export interface DeliveryConfirmationEvidence {
  digest: string
  confirmedAt: string
  localUserLabel: string
  acceptedDeterministicWarnings: Array<{ id: string; message: string }>
  acceptedReviewWarnings: DeliveryReviewIssue[]
  reviewModel: string
  reviewDigest: string
  reviewReviewedAt: string
}

export interface DeliveryReviewIssue {
  id: string
  ruleId: string
  severity: 'block' | 'warn'
  sectionTitle: string
  quote: string
  reason: string
  suggestion: string
}

export interface DeliveryReviewState {
  status: 'not_run' | 'stale' | 'issues' | 'passed'
  reviewedAt: string
  model: string
  digest: string
  issues: DeliveryReviewIssue[]
  blockCount: number
  warnCount: number
}

export interface DeliveryContextSource {
  key: string
  label: string
  count: number
  detail: string
  state: 'ready' | 'partial' | 'missing'
}

export interface DeliveryOverview {
  projectId: string
  projectName: string
  unitName: string
  versionId: string
  versionLabel: string
  versionGoal: string
  generatedAt: string
  sources: DeliveryContextSource[]
  artifacts: DeliveryArtifactState[]
  model: { provider: string; model: string; name: string; configured: boolean }
  prototypeAnnotationsEnabled: boolean
}

export interface DeliveryGenerationResult {
  kind: 'brp' | 'prd'
  mode: 'model' | 'local'
  title: string
  message: string
}

export interface MarkdownHeading {
  id: string
  text: string
  level: number
}

export interface DocumentExportResult {
  canceled: boolean
  path?: string
}

export type DeliveryTemplateKind = 'brp' | 'prd'

export interface DeliveryTemplateOutlineItem {
  level: number
  title: string
  required?: boolean
  label?: string
}

export interface DeliveryTemplateSection {
  title: string
  normalized: string
  level: number
  required?: boolean
}

export interface DeliveryTemplateOptimization {
  id: string
  summary: string
  basis: string
  proposedSections: DeliveryTemplateSection[]
  addedSections: string[]
  createdAt: string
}

export interface DeliveryTemplate {
  id: string
  projectId: string
  kind: DeliveryTemplateKind
  name: string
  version: number
  status: 'candidate' | 'active' | 'archived'
  sourceFileName: string
  sourceFormat: 'docx' | 'md' | 'builtin'
  sections: DeliveryTemplateSection[]
  outline?: DeliveryTemplateOutlineItem[]
  tableHeaders: string[][]
  terminology: string[]
  styleRefPath: string
  createdAt: string
  updatedAt: string
  optimization: DeliveryTemplateOptimization | null
}

export interface DeliveryTemplateLibrary {
  brp: DeliveryTemplate[]
  prd: DeliveryTemplate[]
}

export interface DeliveryTemplateImportInput {
  kind: DeliveryTemplateKind
  fileName: string
  base64: string
}
