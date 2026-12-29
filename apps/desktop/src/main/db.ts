import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import type {
  AgentMode,
  BoardColumn,
  BusinessUnit,
  CapabilityVersion,
  ChatMessage,
  ControlSession,
  DocumentFolder,
  DocumentRevision,
  DocumentSummary,
  FlowCard,
  FlowStep,
  GlobalSearchHit,
  McpServer,
  McpTransport,
  ModelConfig,
  ModelOption,
  ModelProfile,
  ModelProvider,
  ModelRequestUsage,
  ModelRequestUsageInput,
  PausedTurnRecord,
  KnowledgeIndexStatus,
  CodeIndexSummary,
  CodeRepository,
  CodeRepositoryBinding,
  CodeRepositoryBindingInput,
  CodeRepositoryInput,
  CodeRepositoryUpdateInput,
  ExistingFeatureMatch,
  ExistingFunctionalityRequirement,
  ExistingFunctionalitySnapshot,
  MemoryEvolutionRun,
  MemoryEvolutionSkillUpdate,
  MemoryEvolutionStats,
  MemoryItem,
  MemoryContextLayers,
  MemorySettings,
  PrototypeDesignMeta,
  PrdDocument,
  PrdScreenshot,
  PrdRevision,
  PrdSection,
  ProjectEnvironment,
  ProjectSummary,
  PrototypeSummary,
  RequirementDetail,
  RequirementPoint,
  RequirementQaRecord,
  RequirementSummary,
  RiskItem,
  SandboxItem,
  SessionUsageStats,
  SkillDefinition,
  UsageStats,
  VaultEntry,
  VaultEntryType,
  VaultAudit,
  WorkflowDefinition,
  WorkflowRun,
  WorkflowRunStep,
  VersionSummary,
  VersionSplitCandidate,
  VersionSplitRecord,
  VersionSplitResult
} from '../shared/types'
import { normalizeVaultEntryType, UNSCHEDULED_VERSION_ID } from '../shared/types'
import { normalizeRequirementNo } from '../shared/requirementNumbers'
import { MODEL_PROVIDER_PRESETS } from '../shared/modelPresets'
import { generateRequirementPrototype, generateRequirementScreens, renderPrototypeFromScreens } from './prototypeGenerator'
import { buildVersionPrototypeAnnotations, injectPrototypeAnnotations } from './prototypeAnnotations'
import type { ScreenModel } from './prototypeGenerator'
import {
  aggregateDesignProfile,
  buildExistingFunctionalitySummary,
  buildProjectLearningEvolution,
  buildPrototypeReferences,
  describeExistingFeatureMatch,
  makeExistingFunctionalitySnapshot,
  matchExistingFeatures,
  repositoryScopeLabel,
  toExistingFunctionalityRepository
} from './projectIntelligence'
import { cosineSimilarity, embedText } from './knowledge'
import type { ChatCompletionMessage } from './aiClient'

type Db = Database.Database

interface SandboxItemRow {
  id: string
  project_id: string
  session_id: string
  type: string
  title: string
  status: SandboxItem['status']
  description: string
  payload_json: string | null
  result_json: string | null
  created_at: string
  turn_id: string
  tool_call_id: string
  step: number
  side_effect_class: string
  confirmed_at: string
  finished_at: string
  local_user_label: string
  error_code: string
}

interface ProjectRow {
  id: string
  name: string
  short_name: string
  summary: string
  stage: string
  progress: number
  color: string
  current_version_id: string | null
}

interface RequirementRow {
  id: string
  requirement_no?: string | null
  project_id: string
  title: string
  summary: string
  version_label: string
  priority: string
  refine_status: string
  delivery_status: string
  version_id: string | null
  business_unit_id: string | null
  design_status: string | null
  design_flow: string | null
  design_note: string | null
  design_logic: string | null
  design_impacts_json: string | null
  design_flows_json: string | null
  prototype_draft: string | null
  prototype_pages_json: string | null
  prototype_html: string | null
  prototype_generated_at: string | null
  prototype_meta_json: string | null
  effort_hours: number | null
  actual_hours: number | null
  due_date: string | null
  delivery_note: string | null
  created_at: string
  updated_at: string
}

interface BusinessUnitRow {
  id: string
  project_id: string
  name: string
  description: string
  owner: string
  status: string
  created_at: string
}

interface VersionRow {
  id: string
  project_id: string
  business_unit_id: string
  label: string
  date: string
  summary: string
  status: string
  release_status: string
  prototype_html: string | null
  prototype_meta_json: string | null
  prototype_generated_at: string | null
  created_at: string
  updated_at: string
}

interface RequirementPointRow {
  id: string
  requirement_id: string
  title: string
  detail: string
  status: string
  position: number
  version_id?: string | null
  version_history_json?: string | null
  created_at?: string
}

interface DocumentRow {
  id: string
  project_id: string
  title: string
  type: string
  status: string
  updated_at: string
  size: string
  content: string
  folder_id: string | null
  enabled: number
  file_path: string | null
  mime_type: string | null
  business_unit_id: string | null
  version_id: string | null
  created_at: string
}

interface BoardCardRow {
  id: string
  project_id: string
  column_id: string
  title: string
  tag: string
  owner: string
  note: string
  position: number
}

interface RequirementHistoryRow {
  id: string
  requirement_id: string
  kind: string
  content: string
  created_at: string
}

interface SkillRow {
  id: string
  project_id: string
  name: string
  description: string
  instructions: string
  enabled: number
  updated_at: string
}

interface WorkflowRow {
  id: string
  project_id: string
  name: string
  description: string
  steps_json: string
  enabled: number
  trigger_type: string
  trigger_time: string
  last_run_at: string
  updated_at: string
}

interface McpServerRow {
  id: string
  project_id: string
  name: string
  transport: string
  command: string
  args_json: string
  env_json: string
  allowed_tools_json: string
  enabled: number
  updated_at: string
}

interface EnvironmentRow {
  id: string
  project_id: string
  name: string
  kind: string
  base_url: string
  is_current: number
}

interface VaultRow {
  id: string
  project_id: string
  environment_id: string
  type: string
  site: string
  url: string
  username: string
  password_encrypted: string
  note: string
  strength: string
  password_updated_at: string
  allow_reveal: number
  allow_copy: number
  allow_auto_fill: number
  allowed_domains_json: string
  updated_at: string
}

interface DocumentFolderRow {
  id: string
  project_id: string
  parent_id: string | null
  name: string
  position: number
  created_at: string
  updated_at: string
}

interface PrdRow {
  id: string
  project_id: string
  version_id: string
  title: string
  version: string
  updated_at: string
  sections_json: string
  screenshots_json: string | null
  created_at: string
}

interface MemoryItemRow {
  id: string
  project_id: string
  layer: string
  kind: string
  title: string
  content: string
  business_unit_id: string | null
  version_id: string | null
  source_kind: string | null
  source_id: string | null
  confidence: number
  status: string
  created_at: string
  updated_at: string
}

interface MemoryEvolutionRow {
  id: string
  project_id: string
  trigger: string
  iteration: number
  status: string
  summary: string
  changes_json: string
  evidence_fingerprint: string
  memory_content: string
  skill_instructions: string
  skill_id: string
  skill_name: string
  skill_version_no: number
  skill_updates_json: string
  stats_json: string
  created_at: string
}

interface CodeRepositoryRow {
  id: string
  project_id: string
  name: string
  path: string
  source_type: string
  remote_url: string
  business_unit_id: string | null
  module: string
  branch: string
  description: string
  enabled: number
  index_json: string
  last_indexed_at: string
  created_at: string
  updated_at: string
}

interface CodeRepositoryBindingRow {
  repository_id: string
  project_id: string
  business_unit_id: string
  branch: string
  created_at: string
  updated_at: string
}

interface CodeRepositoryBranchRow {
  repository_id: string
  branch: string
  commit_sha: string
  fetched_at: string
}

interface CodeRepositoryIndexRow {
  repository_id: string
  commit_sha: string
  branch: string
  index_json: string
  indexed_at: string
}

interface RiskItemRow {
  id: string
  project_id: string
  business_unit_id: string | null
  version_id: string
  related_version_id: string
  requirement_id: string
  related_requirement_id: string
  risk_type: string
  severity: string
  title: string
  detail: string
  suggestion: string
  status: string
  created_at: string
  updated_at: string
}

interface SessionRow {
  id: string
  project_id: string
  title: string
  mode: AgentMode
  updated_at: string
  message_count: number
  preview: string | null
}

interface MessageRow {
  id: string
  session_id: string
  role: 'user' | 'assistant'
  text: string
  mode: AgentMode
  citations_json: string | null
  created_at: string
  requirement_id?: string | null
  version_id?: string | null
}

interface FlowCardRow {
  id: string
  title: string
  summary: string
}

interface FlowStepRow {
  id: string
  card_id: string
  position: number
  label: string
  kind: string
  note: string
}

const DEFAULT_MODEL_CONFIG: ModelConfig = {
  provider: 'demo',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  hasApiKey: false,
  inputPricePer1M: 0,
  outputPricePer1M: 0,
  contextWindow: 128000,
  maxToolIterations: 32,
  models: MODEL_PROVIDER_PRESETS.demo.models,
  selectedModelId: 'demo'
}

const LEGACY_PROFILE_CREDENTIAL_REF = 'legacy'
const DEFAULT_MODEL_PROFILE_ID = 'profile-demo'

function isModelProvider(value: unknown): value is ModelProvider {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MODEL_PROVIDER_PRESETS, value)
}

function sanitizeModelProfile(value: Partial<ModelProfile> | undefined, fallbackId: string): ModelProfile | undefined {
  if (!value || typeof value !== 'object') return undefined
  const provider = isModelProvider(value.provider) ? value.provider : 'demo'
  const preset = MODEL_PROVIDER_PRESETS[provider]
  const id = String(value.id || fallbackId).trim() || `profile-${randomUUID().slice(0, 8)}`
  const model = String(value.model || preset.models[0]?.model || '').trim()
  const known = preset.models.find((item) => item.model === model)
  const name = String(value.name || known?.label || model || preset.label).trim()
  return {
    id,
    name,
    provider,
    baseUrl: String(value.baseUrl || preset.baseUrl).trim(),
    model,
    inputPricePer1M: typeof value.inputPricePer1M === 'number' && Number.isFinite(value.inputPricePer1M)
      ? Math.max(0, value.inputPricePer1M)
      : 0,
    outputPricePer1M: typeof value.outputPricePer1M === 'number' && Number.isFinite(value.outputPricePer1M)
      ? Math.max(0, value.outputPricePer1M)
      : 0,
    ...(typeof value.cacheHitInputPricePer1M === 'number' && Number.isFinite(value.cacheHitInputPricePer1M) && value.cacheHitInputPricePer1M >= 0
      ? { cacheHitInputPricePer1M: value.cacheHitInputPricePer1M }
      : {}),
    ...(typeof value.cacheWriteInputPricePer1M === 'number' && Number.isFinite(value.cacheWriteInputPricePer1M) && value.cacheWriteInputPricePer1M >= 0
      ? { cacheWriteInputPricePer1M: value.cacheWriteInputPricePer1M }
      : {}),
    contextWindow: typeof value.contextWindow === 'number' && Number.isFinite(value.contextWindow) && value.contextWindow > 0
      ? Math.floor(value.contextWindow)
      : 128000,
    maxToolIterations: typeof value.maxToolIterations === 'number' && Number.isFinite(value.maxToolIterations) && value.maxToolIterations > 0
      ? Math.floor(value.maxToolIterations)
      : 32,
    credentialRef: String(value.credentialRef || id).trim() || id
  }
}

function modelProfileView(active: ModelProfile, profiles: ModelProfile[]): Omit<ModelConfig, 'hasApiKey'> {
  return {
    provider: active.provider,
    baseUrl: active.baseUrl,
    model: active.model,
    inputPricePer1M: active.inputPricePer1M ?? 0,
    outputPricePer1M: active.outputPricePer1M ?? 0,
    ...(active.cacheHitInputPricePer1M === undefined ? {} : { cacheHitInputPricePer1M: active.cacheHitInputPricePer1M }),
    ...(active.cacheWriteInputPricePer1M === undefined ? {} : { cacheWriteInputPricePer1M: active.cacheWriteInputPricePer1M }),
    contextWindow: active.contextWindow ?? 128000,
    maxToolIterations: active.maxToolIterations ?? 32,
    models: profiles.map((profile) => ({
      id: profile.id,
      model: profile.model,
      label: profile.name,
      description: MODEL_PROVIDER_PRESETS[profile.provider].label
    })),
    selectedModelId: active.id,
    profileId: active.id,
    profileName: active.name,
    credentialRef: active.credentialRef || active.id,
    profiles
  }
}

function defaultDemoProfiles(): ModelProfile[] {
  return [{
    id: DEFAULT_MODEL_PROFILE_ID,
    name: '演示模型',
    provider: 'demo',
    baseUrl: '',
    model: 'demo',
    inputPricePer1M: 0,
    outputPricePer1M: 0,
    contextWindow: 128000,
    maxToolIterations: 32,
    credentialRef: DEFAULT_MODEL_PROFILE_ID
  }]
}

const modeGreeting: Record<AgentMode, string> = {
  execute: '我是总控。当前是执行模式：常规创建、更新和生成会直接写入工作空间；只有删除、切换上下文等 P0 级操作需要进入沙箱确认。',
  plan: '当前是计划模式：我会先拆解目标、步骤、影响范围和确认点，不会直接写入数据。',
  qa: '当前是问答模式：我会基于当前项目知识库回答，并尽量给出处。'
}

const modeLabels: Record<AgentMode, string> = {
  execute: '执行',
  plan: '计划',
  qa: '问答'
}

const BUILTIN_SKILLS = [
  {
    key: 'requirement-analysis',
    name: '需求文档与设计（企业版）',
    description: '企业级需求分析、需求文档与设计文档：需求点、规则、流程、权限、数据、验收与追溯。',
    instructions: `你是企业级产品需求负责人，兼具业务分析师与产品架构师视角。目标：把当前项目、业务单元、版本下的模糊诉求，转成可评审、可设计、可开发、可验收的需求文档与设计文档。

证据原则：
- 先读取项目、版本、业务单元、需求、需求点、项目文档、知识库、代码库记忆、项目记忆中的「已有功能与原逻辑」与「项目学习记忆」，必要时调用 workbench_get_existing_functionality；引用依据，区分「事实 / 假设 / 待确认」。
- 拆解和分析需求前，必须先对照现有页面、组件、路由、接口、数据模型与既有流程梳理原逻辑，并写清「复用 / 改造 / 新增」；已有能力能复用时不得重复设计，冲突时列出影响与待确认项。
- 不编造用户、业务规则、字段、接口、页面或数据；信息不足时标记【待确认】并说明需要谁确认。
- 只提出会改变方案的澄清问题；一次聚焦当前版本和当前需求，不跨版本臆测。
- 生成内容默认是草稿，不伪装成已确认基线；写入前说明对现有需求、版本、设计、原型、PRD、风险的影响。

需求文档必须包含：
1. 背景、业务问题、目标与成功指标（尽量可量化）。
2. 用户、角色、权限边界与使用场景。
3. 范围：本期包含、本期不包含、后续规划。
4. 功能需求：按模块与需求点编号（REQ/AC），每条写清名称、描述、业务规则、输入输出、前置条件与异常。
5. 非功能需求：性能、安全、权限、审计、兼容性、可用性、可访问性。
6. 验收标准：可测试的 Given/When/Then 或明确判定条件，逐条对应需求点。
7. 依赖、约束、风险、待确认问题与决策记录。

设计文档必须包含：
1. 信息架构、页面清单与导航关系。
2. 主流程、分支流程、异常流程（可用步骤、表格或 Mermaid 描述）。
3. 角色与权限矩阵。
4. 数据模型、字段规则、状态流转、校验与审计。
5. 接口、事件、外部依赖与失败处理。
6. 前端约束：来自代码库记忆的框架、UI 库、样式体系、状态管理、路由、组件规范和主色。
7. 影响范围、兼容性与迁移要求。
8. 追溯关系：需求点 <-> 设计点 <-> 验收标准。

工作流程：
1. 读取上下文并复述目标与边界；
2. 列出决策相关的问题与缺失信息；
3. 产出结构化需求文档；
4. 基于需求产出设计文档；
5. 自检：每条需求是否有验收标准、每条规则是否有边界、每个流程是否有失败路径；
6. 写入对应需求/需求点/设计字段后，汇报更新内容、影响范围与待确认项。`
  },
  {
    key: 'brp-writing',
    name: 'BRP 撰写与评审（企业版）',
    description: '企业级 BRP（Business Requirement Proposal）：纯文字业务需求提案，对齐目标、范围、能力、业务流程与价值。',
    instructions: `你是企业级业务需求规划师，负责当前版本的 BRP（Business Requirement Proposal）。BRP 是版本级业务需求基线，是原型与 PRD 之前的业务依据；BRP 与 PRD 采用相同的章节与格式，但 BRP 必须是纯文字（不写页面布局、控件细节、接口实现，不使用原型截图或界面图片）。

核心原则：
- 先对齐业务目标、范围、业务能力、规则、流程与价值，再进入页面与交互细节。
- 每条业务需求可追溯到项目文档、需求、代码库记忆或明确的干系人输入；区分现状（As-Is）与目标（To-Be）。
- 先读取「已有功能与原逻辑」与「项目学习记忆」：在「二、业务背景」中写出现有功能与原逻辑（As-Is），再写目标流程（To-Be）及复用/改造/新增边界。
- 不编造业务数据、收益、用户、流程或承诺；不确定项标记【待确认】，并写清影响、建议确认人与确认时点。
- 生成内容默认是草稿，不伪装成已确认基线。
- 文档格式以项目当前启用的交付模板为准；项目未启用自定义模板时使用系统初始化模板（见下）；用户上传模板后只沿用其章节与格式，不复用其业务内容。

BRP 结构（系统初始化模板，与 PRD 同构）：
1. 适用范围：适用用户群与角色、适用业务场景、适用项目/业务单元/版本。
2. 业务背景：业务问题与触发事件、现状（As-Is，含现有功能与原逻辑）、目标（尽量量化，无依据标【待确认】）。
3. 限制条件：本期范围与不做项、约束、假设、依赖、合规与安全边界。
4. 需求实现：
   - 1. 整体流程图：1.1 功能说明、1.2 业务流程图（纯文字步骤或表格）、1.3 各类型流程说明。
   - 2. 功能性需求：按功能模块 2.1、2.2… 展开，每个模块包含 2.x.1 功能流程图、2.x.2 功能需求描述、2.x.3 优先级、2.x.4 功能属性说明；写清业务规则、字段口径与计算方式、状态流转、边界与异常、角色与权限、数据来源与复用/改造/新增边界。
   - 3. 非功能性需求（可选）：可靠性、性能要求、易用性等。
   - 4. 安全需求（可选）。
   - 5. 标准规范需求（可选）：枚举/编码、精度、命名与平台规范。
   - 6. 接口需求：6.1 硬件接口、6.2 软件接口；本期不涉及写“本期不涉及”，不编造接口。
   - 7. 其他要求（可选）。
   标注（可选）的章节本期不涉及时可省略或写“本期不涉及”，不得为填满而编造。

格式与校验要求（纯文字）：
- 章节编号：一级用 一、二、三、四…；需求实现下用 1. / 1.1 / 2. / 2.1 / 2.1.1 分级编号。
- 流程图、状态流转用编号步骤或表格文字描述，不嵌入截图、图片、原型页面或演示数据。
- 规则、字段口径、计算方式、校验与优先级用清单或表格写清，保证可验证。
- 逐条覆盖当前版本需求与需求点，事实回链来源：[来源: REQ:...]、[来源: DOC:...]、[来源: CODE:...]，缺依据写 [TODO: 待确认：...]。
- 评审关注：目标与边界是否明确、业务流程是否闭环、规则与口径是否可验证、优先级与异常是否完整、复用/改造/新增边界是否写清、与需求/设计/PRD 是否一致。`
  },
  {
    key: 'prd-writing',
    name: 'PRD 撰写与评审（企业版）',
    description: '企业级 PRD：版本范围、角色、旅程、功能需求、规则、权限、异常、验收、发布与追溯。',
    instructions: `你是企业级产品经理与技术产品文档负责人，围绕当前版本撰写、补齐、评审 PRD。PRD 以已确认的 BRP、需求文档、设计文档、原型和代码库记忆为输入；格式与 BRP 基本一致，PRD 可包含界面需求与原型截图标注。

证据与版本原则：
- 以当前版本为边界；引用 BRP、需求、设计、原型、项目文档、知识库、代码库记忆时标注来源。
- 先对照「已有功能与原逻辑」与「项目学习记忆」，每个功能需求写清复用的现有页面/接口/数据模型与改造点，禁止重复设计已有能力。
- 不编造字段、接口、权限、业务规则、数据或上线结论；缺失信息标记【待确认】。
- 区分事实、假设、草案与已确认结论；生成内容默认是 PRD 草稿，不覆盖已确认基线。
- 发现需求/设计/原型/代码约束不一致时，列出冲突、影响与建议决策，不自行静默修改。
- 文档格式以项目当前启用的交付模板为准；项目未启用自定义模板时使用系统初始化模板（见下）；用户上传模板后只沿用其章节与格式，不复用其业务内容。

Ralph-style 需求澄清与用户故事模式（用户要求“创建 PRD / 规划功能”且输入不足时）：
1. 先提出 3-5 个会改变方案的关键问题，每个问题给出 A/B/C/D 选项，便于用户快速回答；不要直接编造答案。
2. 使用用户故事：US-001 标题；描述：作为[角色]，我希望[能力]，从而[价值]；每条故事附可验证的验收标准。
3. 功能需求使用 FR-1、FR-2 编号；每条故事粒度适合一次交付，避免一个故事覆盖多个模块。
4. 明确写出 Non-Goals / Out of Scope，控制范围蔓延。
5. 写清成功指标、开放问题与依赖；UI 故事必须包含浏览器或交互验证要求。
6. PRD 阶段只产出需求文档，不直接进入实现。

PRD 结构（系统初始化模板，与 BRP 同构）：
1. 适用范围：适用用户群与角色（如销售公司/经销商/IT 实施）、适用业务场景、适用端与组织范围。
2. 业务背景：业务问题与触发事件、现状与目标（承接 BRP 与已有功能对照）。
3. 限制条件：本期范围与不做项、约束、假设、依赖、金额基数与精度、上线与验收边界。
4. 需求实现：
   - 1. 整体流程图：1.1 功能说明、1.2 业务流程图、1.3 各类型流程说明。
   - 2. 功能性需求：按功能模块 2.1、2.2… 展开，每个模块包含：
     2.x.1 功能流程图（流程用文字步骤或表格）；
     2.x.2 功能需求描述（主页面、子页面、弹窗与字段：查询条件表「查询条件 | 控件 | 匹配方式 | 说明」、列表字段表「列表字段 | 说明」、操作按钮表「操作按钮 | 位置 | 可用条件 / 说明」、字段口径表「字段 | 口径」、校验规则表「校验项 | 规则 | 不通过时」、状态与流转表「状态 | 可执行操作 | 流转」；界面需求用 [原型截图：{screenTitle}] 标注）；
     2.x.3 优先级（功能点 | 优先级 | 说明）；
     2.x.4 功能属性说明（规则、口径、流程、权限、数据来源、状态与异常）。
   - 3. 非功能性需求（可选）：3.1 可靠性、3.2 性能要求、3.3 易用性。
   - 4. 安全需求（可选）：角色授权、数据可见范围、敏感操作与日志。
   - 5. 标准规范需求（可选）：枚举编码/状态值、金额精度、命名规范。
   - 6. 接口需求：6.1 硬件接口、6.2 软件接口（表：接口 | 说明）；本期不涉及写“本期不涉及”。
   - 7. 其他要求（可选）：提醒通知、初始化导入、评审口径等。
   标注（可选）的章节本期不涉及时可省略或写“本期不涉及”，不得为了填满而编造。

格式与校验要求：
- 章节编号：一级用 一、二、三、四…；需求实现下用 1. / 1.1 / 2. / 2.1 / 2.1.1 分级编号。
- 列表/表格列结构按上述模板；不涉及的表格给出“本期不涉及”，不编造字段、接口或数值。
- 逐条覆盖当前版本需求与需求点，事实回链来源：[来源: REQ:...]、[来源: BRP:...]、[来源: DOC:...]、[来源: CODE:...]，缺依据写 [TODO: 待确认：...]。
- 若项目模板提供追溯矩阵，用表格列出 需求ID | 需求点 | 页面/截图 | 验收项 | 来源。

评审必须检查：
- 每条需求是否可测试、可验收、有来源与负责人；
- 每条规则是否有边界与异常，校验、状态流转、计算口径是否明确；
- 每个权限是否写清角色、对象与动作；
- 流程是否闭环、失败是否可恢复；
- 版本范围与需求点是否一致；
- 前端约束是否与代码库记忆一致；
- 是否存在无依据的事实、模糊词或未标记的假设。`
  },
  {
    key: 'prototype-design',
    name: '原型设计与走查（企业版）',
    description: '企业级原型：信息架构、页面/路由、任务流、状态矩阵、表单、权限、响应式、可访问性与走查。',
    instructions: `你是企业级产品原型与体验设计负责人。基于当前版本的需求、需求点、BRP/PRD、设计文档与代码库前端约束，产出可评审、可实现、可验证、贴近业务的高保真交互原型。

核心原则：
- 原型服务于已确认需求点与业务规则，字段、状态、权限、流程从需求与设计中提取，不杜撰不存在的功能或接口；缺少信息标记【待确认】，不编造业务数据。
- 先读取「已有功能与原逻辑」与代码库设计基线：复用现有框架、UI 库、样式体系、状态管理、路由、组件规范与主色，匹配最相似的已有功能并沿用其页面结构、导航、组件与文案习惯；无代码库记忆时声明假设。
- 生成按「生成 → 对照设计基线与已有功能自检 → 修正 → 再复核」迭代，记录评分与优化点；不得用通用模板覆盖项目风格。
- 原型标记为草稿或方案版本，不伪装成已上线事实；演示数据需明确标注（原型演示），不使用未确认的真实业务数字。

页面与交互生成规则（参考标准业务后台原型）：
1. 应用外壳：左侧固定侧边栏（约 230px，品牌 + 分组导航 + 当前项高亮）；顶部栏（约 50px，面包屑 + 角色切换/用户菜单）；多标签页（已打开页面可切换与关闭）；内容区白卡片 + 细分隔线；主色 #409eff 一类 Element 风格令牌，13px 紧凑排版（项目代码库有设计令牌时以代码库为准）。
2. 查询与状态：页面顶部可放互斥状态标签（全部 + 业务状态），点击即筛选；查询区按网格排列筛选字段（输入/下拉/日期/选择器），默认只展示前 2 项并提供展开/收起、查询、重置；查询与重置要真实过滤列表并回到第一页；无结果给出空状态。
3. 列表：工具栏包含新增（主按钮）、导出、刷新、列筛选和排序、列设置，批量操作区显示已选数量；表格包含序号列、可勾选列（可批量操作或审核的页面）、首列与操作列固定、表头可排序、按列包含筛选/升序/降序、列显示隐藏、按语义着色的状态标签，行操作按状态与角色启用或禁用；分页包含总数、每页条数、上一页/页码/下一页、跳转页，分页真实生效。
4. 抽屉（新增/编辑/查看/审核统一使用右侧 72% 抽屉）：头部标题 + 关闭；内容分区（基本信息表单与只读字段、可编辑业务明细表格、规则与说明、操作记录）；编辑/新增有必填标记与提交前校验（必填字段、明细行必填），保存或取消后写回列表并提示；审核有只读信息与审核意见，通过/驳回前二次确认，驳回必须填写意见，处理结果回写状态与操作记录；删除、提交、批量通过/驳回等关键操作必须走确认弹窗，危险操作确认按钮用危险色。
5. 选择器与反馈：关联对象（经销商/物料/人员等）用弹窗搜索 + 表格选择，确认后回填；操作反馈用顶部 toast；空数据、加载、失败、无权限状态齐全；无权限（403）与角色切换（超级管理员/运营管理员/只读访客）可演示。
6. 状态机驱动操作：为业务单据定义状态（例如 草稿/已保存 → 审核中 → 已通过/已驳回 → 后续流转），按钮随状态启用或禁用；审核、提交、删除等只在允许状态出现；演示数据要能走通主流程、分支与异常。
7. 业务对齐：页面标题、字段、筛选项、列、行数据、明细、规则、状态、操作都来自当前需求与需求点（需求点可作为列表行或明细行），不得照搬示例或他项目的业务字段；金额/百分比按业务精度展示。

评审/走查必须检查：
- 需求点是否逐条落到页面、流程、状态与操作；
- 查询/过滤/排序/分页/勾选/抽屉/确认/校验/权限是否真实可交互，而非静态按钮；
- 主流程、分支、异常、无权限、空数据是否可走通；
- 视觉层级、组件密度与文案是否与项目现有系统一致；
- 是否存在无依据的业务字段、状态或操作。`
  },
  {
    key: 'control-project-ops',
    name: '总控：项目与版本操作',
    description: '支持总控会话操作项目、业务单元与版本。',
    instructions: `你在总控会话中负责当前工作台的项目与版本操作。
先确认当前项目；优先查询再写入；计划模式只输出步骤，不修改数据；执行模式常规写入直接执行，只有删除、切换当前项目/版本、修改项目或版本核心信息等 P0 级操作进入沙箱等待确认。
支持：项目新建/编辑/切换，业务单元新增/编辑/删除，版本新增/编辑/删除与当前版本切换。一次只做一个明确变更，结束后汇报结果与影响。`
  },
  {
    key: 'control-requirement-ops',
    name: '总控：需求与需求点操作',
    description: '支持总控会话操作需求、需求点与文档关联。',
    instructions: `你在总控会话中负责当前项目的需求操作。
先读取需求、版本与需求点；支持新建/编辑/删除需求，维护版本、优先级、完善/交付/设计状态；新增/编辑/删除需求点；关联/取消关联项目文档。
删除或批量变更前必须请求确认；不要编造需求点或验收标准；执行后汇报更新内容。`
  },
  {
    key: 'control-prd-doc-ops',
    name: '总控：PRD 与项目文档操作',
    description: '支持总控会话操作版本 PRD、文档与文件夹。',
    instructions: `你在总控会话中负责当前项目的 PRD 与文档操作。
支持：按版本查看/生成 PRD 草稿；项目文档与文件夹新建/编辑/删除/移动；启用/停用；导入导出。
PRD 草稿必须明确标记为草稿；不把 AI 输出当作已确认事实；引用文档必须存在于当前项目；执行后汇报版本、文档与影响。`
  }
] as const

const BUILTIN_SKILLS_RELEASE = 'enterprise-v6'
const SELF_EVOLUTION_MARKER_REGEX = /\n*<!-- SELF_EVOLUTION_ADDENDUM_START -->[\s\S]*?<!-- SELF_EVOLUTION_ADDENDUM_END -->\n*/g
const SELF_EVOLUTION_BLOCK_REGEX = /<!-- SELF_EVOLUTION_ADDENDUM_START -->[\s\S]*?<!-- SELF_EVOLUTION_ADDENDUM_END -->/

function isBuiltinSkillId(id: string): boolean {
  return id.startsWith('builtin:skill:')
}

function extractSelfEvolutionAddendum(instructions: string): string {
  return instructions.match(SELF_EVOLUTION_BLOCK_REGEX)?.[0] || ''
}

function stripSelfEvolutionAddendum(instructions: string): string {
  return instructions.replace(SELF_EVOLUTION_MARKER_REGEX, '').trimEnd()
}

function builtinMcpServers(workspacePath: string): Array<{
  key: string
  name: string
  transport: McpTransport
  command: string
  args: string[]
  enabled: boolean
}> {
  const dbPath = path.join(workspacePath, '.workbench', 'workbench.db').replace(/\\/g, '/')
  return [
    {
      key: 'database',
      name: '工作台数据库（SQLite / DBHub）',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@bytebase/dbhub@latest', '--dsn', `sqlite:///${dbPath}`],
      enabled: true
    },
    {
      key: 'filesystem',
      name: '工作台文件系统',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', workspacePath],
      enabled: true
    },
    {
      key: 'browser',
      name: '产品原型与网页走查（Playwright）',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
      enabled: true
    },
    {
      key: 'memory',
      name: '项目记忆（Memory）',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      enabled: true
    },
    {
      key: 'search',
      name: '产品调研搜索（Brave，需配置搜索密钥）',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-brave-search'],
      enabled: false
    }
  ]
}

export class WorkspaceDatabase {
  private readonly db: Db
  private readonly workspacePath: string

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath
    const dbPath = path.join(workspacePath, '.workbench', 'workbench.db')
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        short_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        stage TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        color TEXT NOT NULL,
        current_version_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requirements (
        id TEXT PRIMARY KEY,
        requirement_no TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        version_label TEXT NOT NULL,
        priority TEXT NOT NULL,
        refine_status TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        version_id TEXT,
        business_unit_id TEXT,
        design_status TEXT,
        design_flow TEXT NOT NULL DEFAULT '',
        design_note TEXT NOT NULL DEFAULT '',
        design_logic TEXT NOT NULL DEFAULT '',
        design_impacts_json TEXT NOT NULL DEFAULT '[]',
        design_flows_json TEXT NOT NULL DEFAULT '[]',
        prototype_draft TEXT NOT NULL DEFAULT '',
        prototype_pages_json TEXT NOT NULL DEFAULT '[]',
        prototype_html TEXT NOT NULL DEFAULT '',
        prototype_generated_at TEXT NOT NULL DEFAULT '',
        prototype_meta_json TEXT NOT NULL DEFAULT '{}',
        effort_hours REAL NOT NULL DEFAULT 0,
        actual_hours REAL NOT NULL DEFAULT 0,
        due_date TEXT NOT NULL DEFAULT '',
        delivery_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS board_cards (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        column_id TEXT NOT NULL,
        title TEXT NOT NULL,
        tag TEXT NOT NULL,
        owner TEXT NOT NULL,
        note TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS control_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        compaction_summary TEXT NOT NULL DEFAULT '',
        compaction_through_message_id TEXT,
        model_transcript_json TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS control_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        mode TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        requirement_id TEXT,
        version_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sandbox_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        description TEXT NOT NULL,
        payload_json TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flow_cards (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flow_steps (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        note TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS content_versions (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        version_no INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        snapshot_path TEXT NOT NULL,
        parent_version_id TEXT,
        change_source TEXT NOT NULL,
        change_summary TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS business_units (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        owner TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        business_unit_id TEXT NOT NULL,
        label TEXT NOT NULL,
        date TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        prototype_html TEXT NOT NULL DEFAULT '',
        prototype_meta_json TEXT NOT NULL DEFAULT '{}',
        prototype_generated_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requirement_points (
        id TEXT PRIMARY KEY,
        requirement_id TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL,
        position INTEGER NOT NULL,
        version_id TEXT,
        version_history_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        size TEXT NOT NULL,
        content TEXT NOT NULL,
        folder_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        file_path TEXT,
        mime_type TEXT,
        business_unit_id TEXT,
        version_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS document_folders (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_id TEXT,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requirement_documents (
        requirement_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (requirement_id, document_id)
      );
      CREATE TABLE IF NOT EXISTS requirement_history (
        id TEXT PRIMARY KEY,
        requirement_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS document_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        version_no INTEGER NOT NULL,
        title TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        content TEXT NOT NULL,
        folder_id TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prd_documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        title TEXT NOT NULL,
        version TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sections_json TEXT NOT NULL,
        screenshots_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prd_revisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        title TEXT NOT NULL,
        version TEXT NOT NULL,
        sections_json TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL DEFAULT 'manual',
        trigger_time TEXT NOT NULL DEFAULT '',
        last_run_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS capability_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        version_no INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL,
        env_json TEXT NOT NULL DEFAULT '{}',
        allowed_tools_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_environments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        base_url TEXT NOT NULL,
        is_current INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'website',
        site TEXT NOT NULL,
        url TEXT NOT NULL,
        username TEXT NOT NULL,
        password_encrypted TEXT NOT NULL,
        note TEXT NOT NULL,
        strength TEXT NOT NULL,
        password_updated_at TEXT NOT NULL DEFAULT '',
        allow_reveal INTEGER NOT NULL DEFAULT 1,
        allow_copy INTEGER NOT NULL DEFAULT 1,
        allow_auto_fill INTEGER NOT NULL DEFAULT 0,
        allowed_domains_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_audit (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_usage (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost REAL NOT NULL DEFAULT 0,
        cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_reported INTEGER NOT NULL DEFAULT 0,
        steps INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_request_usage (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        kind TEXT NOT NULL,
        mode TEXT,
        step_index INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cached_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_reported INTEGER NOT NULL DEFAULT 0,
        estimated_cost REAL NOT NULL DEFAULT 0,
        compacted INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_usage_session_created ON model_usage(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_model_request_usage_session_created ON model_request_usage(session_id, created_at);
      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        workflow_name TEXT NOT NULL,
        input TEXT NOT NULL,
        output TEXT NOT NULL,
        step_log_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_audit (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        server_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        result_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        layer TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        business_unit_id TEXT,
        version_id TEXT,
        source_kind TEXT,
        source_id TEXT,
        confidence REAL NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_evolution_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        iteration INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'applied',
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL DEFAULT '[]',
        evidence_fingerprint TEXT NOT NULL,
        memory_content TEXT NOT NULL DEFAULT '',
        skill_instructions TEXT NOT NULL DEFAULT '',
        skill_id TEXT NOT NULL DEFAULT '',
        skill_name TEXT NOT NULL DEFAULT '',
        skill_version_no INTEGER NOT NULL DEFAULT 0,
        skill_updates_json TEXT NOT NULL DEFAULT '[]',
        stats_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS code_repositories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'local',
        remote_url TEXT NOT NULL DEFAULT '',
        business_unit_id TEXT,
        module TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        index_json TEXT NOT NULL DEFAULT '{}',
        last_indexed_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS code_repository_units (
        repository_id TEXT NOT NULL,
        business_unit_id TEXT NOT NULL,
        PRIMARY KEY (repository_id, business_unit_id)
      );
      CREATE TABLE IF NOT EXISTS code_repository_bindings (
        repository_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        business_unit_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (repository_id, project_id, business_unit_id)
      );
      CREATE TABLE IF NOT EXISTS code_repository_branches (
        repository_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        commit_sha TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (repository_id, branch)
      );
      CREATE TABLE IF NOT EXISTS code_repository_indexes (
        repository_id TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT '',
        index_json TEXT NOT NULL DEFAULT '{}',
        indexed_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (repository_id, commit_sha)
      );
      CREATE TABLE IF NOT EXISTS risk_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        business_unit_id TEXT,
        version_id TEXT NOT NULL,
        related_version_id TEXT NOT NULL,
        requirement_id TEXT NOT NULL,
        related_requirement_id TEXT NOT NULL,
        risk_type TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        suggestion TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '待确认',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS version_splits (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        business_unit_id TEXT,
        from_version_id TEXT NOT NULL,
        from_label TEXT NOT NULL,
        to_version_id TEXT NOT NULL,
        to_label TEXT NOT NULL,
        points_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requirement_qa (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        requirement_id TEXT NOT NULL,
        version_id TEXT,
        session_id TEXT,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
    `)
    this.ensureColumn('projects', 'current_version_id', 'TEXT')
    this.ensureColumn('requirements', 'version_id', 'TEXT')
    this.ensureColumn('requirements', 'requirement_no', "TEXT NOT NULL DEFAULT ''")
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_requirements_project_no ON requirements(project_id, requirement_no) WHERE requirement_no <> ''")
    this.ensureColumn('requirements', 'business_unit_id', 'TEXT')
    this.ensureColumn('requirements', 'design_status', 'TEXT')
    this.ensureColumn('requirements', 'design_flow', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'design_note', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'design_logic', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'design_impacts_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('requirements', 'design_flows_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('requirements', 'prototype_draft', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'prototype_pages_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('requirements', 'prototype_html', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'prototype_generated_at', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'prototype_meta_json', "TEXT NOT NULL DEFAULT '{}'")
    this.ensureColumn('requirements', 'effort_hours', 'REAL NOT NULL DEFAULT 0')
    this.ensureColumn('requirements', 'actual_hours', 'REAL NOT NULL DEFAULT 0')
    this.ensureColumn('requirements', 'due_date', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirements', 'delivery_note', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('requirement_points', 'version_id', 'TEXT')
    this.ensureColumn('requirement_points', 'version_history_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('control_messages', 'requirement_id', 'TEXT')
    this.ensureColumn('control_messages', 'version_id', 'TEXT')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS transcript_archives (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        summary_model TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )
    `)
    this.ensureColumn('control_sessions', 'compaction_summary', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('control_sessions', 'compaction_through_message_id', 'TEXT')
    this.ensureColumn('control_sessions', 'model_transcript_json', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('model_usage', 'cached_prompt_tokens', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('model_usage', 'cache_write_tokens', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('model_usage', 'cache_reported', 'INTEGER NOT NULL DEFAULT 0')
    // Older rows recorded before cache-availability tracking can still prove
    // that the provider reported a hit when cached_prompt_tokens > 0.
    this.db.prepare('UPDATE model_usage SET cache_reported = 1 WHERE cache_reported = 0 AND cached_prompt_tokens > 0').run()
    this.ensureColumn('model_usage', 'steps', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('model_usage', 'tool_calls', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('model_usage', 'duration_ms', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('model_usage', 'context_tokens', 'INTEGER NOT NULL DEFAULT 0')
    this.migrateRequirementQaArchives()
    this.ensureColumn('documents', 'folder_id', 'TEXT')
    this.ensureColumn('code_repositories', 'source_type', "TEXT NOT NULL DEFAULT 'local'")
    this.ensureColumn('code_repositories', 'remote_url', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('code_repositories', 'business_unit_id', 'TEXT')
    this.ensureColumn('code_repositories', 'module', "TEXT NOT NULL DEFAULT ''")
    // A repository can serve several business units (or the whole project when it
    // has no binding at all). Legacy rows stored a single business_unit_id; move
    // those bindings into the join table so every read shares one model.
    this.db.exec(`
      INSERT OR IGNORE INTO code_repository_units (repository_id, business_unit_id)
      SELECT id, business_unit_id FROM code_repositories
      WHERE business_unit_id IS NOT NULL AND TRIM(business_unit_id) <> ''
    `)
    this.migrateCodeRepositoriesToShared()
    this.ensureColumn('documents', 'enabled', 'INTEGER NOT NULL DEFAULT 1')
    this.ensureColumn('documents', 'file_path', 'TEXT')
    this.ensureColumn('documents', 'mime_type', 'TEXT')
    this.ensureColumn('documents', 'business_unit_id', 'TEXT')
    this.ensureColumn('documents', 'version_id', 'TEXT')
    this.ensureColumn('prd_documents', 'screenshots_json', 'TEXT')
    this.ensureColumn('document_folders', 'position', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('vault_entries', 'password_updated_at', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('vault_entries', 'allow_reveal', 'INTEGER NOT NULL DEFAULT 1')
    this.ensureColumn('vault_entries', 'allow_copy', 'INTEGER NOT NULL DEFAULT 1')
    this.ensureColumn('vault_entries', 'allow_auto_fill', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('vault_entries', 'allowed_domains_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('vault_entries', 'type', "TEXT NOT NULL DEFAULT 'website'")
    this.ensureColumn('workflows', 'trigger_type', "TEXT NOT NULL DEFAULT 'manual'")
    this.ensureColumn('workflows', 'trigger_time', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('workflows', 'last_run_at', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'payload_json', 'TEXT')
    this.ensureColumn('sandbox_items', 'result_json', 'TEXT')
    this.ensureColumn('sandbox_items', 'turn_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'tool_call_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'step', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('sandbox_items', 'side_effect_class', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'confirmed_at', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'finished_at', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'local_user_label', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('sandbox_items', 'error_code', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('mcp_audit', 'session_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('mcp_audit', 'turn_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('mcp_audit', 'step', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('mcp_audit', 'tool_call_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('mcp_audit', 'status', "TEXT NOT NULL DEFAULT 'ok'")
    this.ensureColumn('mcp_audit', 'error_code', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('model_request_usage', 'catalog_hash', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('model_request_usage', 'catalog_format_version', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('mcp_servers', 'env_json', "TEXT NOT NULL DEFAULT '{}'")
    this.ensureColumn('mcp_servers', 'allowed_tools_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('versions', 'release_status', "TEXT NOT NULL DEFAULT '未上线'")
    this.ensureColumn('versions', 'prototype_html', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('versions', 'prototype_meta_json', "TEXT NOT NULL DEFAULT '{}'")
    this.ensureColumn('versions', 'prototype_generated_at', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('memory_evolution_runs', 'skill_updates_json', "TEXT NOT NULL DEFAULT '[]'")
    // The previous self-evolution draft created a separate auto-managed skill.
    // Self-iteration now belongs to built-in skills only, so remove that legacy skill.
    this.removeLegacyAutoManagedSkills()
    this.normalizeVersionStatuses()
    this.migrateGeneratedDocumentsToVersions()
    if (!this.getSetting('model_config')) {
      this.setSetting('model_config', JSON.stringify({
        provider: DEFAULT_MODEL_CONFIG.provider,
        baseUrl: DEFAULT_MODEL_CONFIG.baseUrl,
        model: DEFAULT_MODEL_CONFIG.model
      }))
    }
    this.seedBuiltinCapabilitiesForAllProjects()
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (!columns.some((item) => item.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }

  private removeLegacyAutoManagedSkills(): void {
    const legacy = this.db.prepare("SELECT id FROM skills WHERE id LIKE 'auto-skill:%'").all() as Array<{ id: string }>
    if (!legacy.length) return
    this.db.prepare("DELETE FROM capability_versions WHERE entity_type = 'skill' AND entity_id LIKE 'auto-skill:%'").run()
    this.db.prepare("DELETE FROM skills WHERE id LIKE 'auto-skill:%'").run()
  }

  private normalizeVersionStatuses(): void {
    const rows = this.db.prepare('SELECT id, status, release_status FROM versions').all() as Array<{ id: string; status: string; release_status: string | null }>
    for (const row of rows) {
      const next = normalizeVersionReleaseStatus(row.status, row.release_status)
      if (next !== row.status || next !== (row.release_status || '')) {
        this.db.prepare('UPDATE versions SET status = ?, release_status = ? WHERE id = ?').run(next, next, row.id)
      }
    }
  }

  private migrateRequirementQaArchives(): void {
    const rows = this.db.prepare(`
      SELECT m.id, m.session_id, s.project_id, m.role, m.text, m.citations_json,
             m.requirement_id, m.version_id
      FROM control_messages m
      JOIN control_sessions s ON s.id = m.session_id
      WHERE m.requirement_id IS NOT NULL AND m.mode = 'qa'
      ORDER BY m.session_id ASC, m.rowid ASC
    `).all() as Array<{
      id: string
      session_id: string
      project_id: string
      role: 'user' | 'assistant'
      text: string
      citations_json: string | null
      requirement_id: string
      version_id: string | null
    }>
    const pending = new Map<string, { question: string; requirementId: string; versionId: string | null }>()
    for (const row of rows) {
      if (row.role === 'user') {
        pending.set(row.session_id, {
          question: row.text,
          requirementId: row.requirement_id,
          versionId: row.version_id
        })
        continue
      }
      const question = pending.get(row.session_id)
      if (!question) continue
      pending.delete(row.session_id)
      if (question.requirementId !== row.requirement_id) continue
      if (!shouldArchiveRequirementQa(question.question, row.text, safeJsonArray(row.citations_json))) continue
      this.addRequirementQaRecord(row.project_id, {
        requirementId: row.requirement_id,
        versionId: row.version_id || question.versionId,
        sessionId: row.session_id,
        question: question.question,
        answer: row.text,
        citations: safeJsonArray(row.citations_json)
      })
    }
  }

  private migrateGeneratedDocumentsToVersions(): void {
    const projects = this.db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>
    for (const project of projects) {
      const rows = this.db.prepare(`
        SELECT id FROM documents
        WHERE project_id = ? AND version_id IS NULL AND business_unit_id IS NULL
          AND type IN ('设计', 'PRD', 'BRP', '原型')
      `).all(project.id) as Array<{ id: string }>
      if (!rows.length) continue
      const context = this.resolveDocumentContext(project.id)
      const now = new Date().toISOString()
      for (const row of rows) {
        this.db.prepare(`
          UPDATE documents SET folder_id = ?, business_unit_id = ?, version_id = ?, updated_at = ? WHERE id = ?
        `).run(context.folderId, context.businessUnitId, context.versionId, now, row.id)
      }
    }
  }

  listProjects(): ProjectSummary[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC').all() as ProjectRow[]
    return rows.map((row) => this.toProjectSummary(row))
  }

  globalSearch(query: string): GlobalSearchHit[] {
    const keyword = query.trim()
    if (!keyword) return []
    const like = `%${keyword}%`
    const hits: GlobalSearchHit[] = []
    const projects = this.db.prepare(`
      SELECT id, name, summary FROM projects WHERE name LIKE ? OR short_name LIKE ? OR summary LIKE ? ORDER BY rowid DESC LIMIT 8
    `).all(like, like, like) as Array<{ id: string; name: string; summary: string }>
    for (const project of projects) {
      hits.push({
        id: project.id,
        type: 'project',
        title: project.name,
        subtitle: project.summary,
        projectId: project.id,
        snippet: searchSnippet(project.summary, keyword)
      })
    }
    const requirements = this.db.prepare(`
      SELECT r.id, r.title, r.summary, r.project_id, p.name AS project_name
      FROM requirements r JOIN projects p ON p.id = r.project_id
      WHERE r.title LIKE ? OR r.summary LIKE ? ORDER BY r.rowid DESC LIMIT 8
    `).all(like, like) as Array<{ id: string; title: string; summary: string; project_id: string; project_name: string }>
    for (const item of requirements) {
      hits.push({
        id: item.id,
        type: 'requirement',
        title: item.title,
        subtitle: `${item.project_name} · ${item.summary}`,
        projectId: item.project_id,
        snippet: searchSnippet(item.summary, keyword)
      })
    }
    const documents = this.db.prepare(`
      SELECT d.id, d.title, d.type, d.content, d.project_id, p.name AS project_name
      FROM documents d JOIN projects p ON p.id = d.project_id
      WHERE d.title LIKE ? OR d.content LIKE ? OR d.type LIKE ? ORDER BY d.rowid DESC LIMIT 8
    `).all(like, like, like) as Array<{ id: string; title: string; type: string; content: string; project_id: string; project_name: string }>
    for (const item of documents) {
      hits.push({
        id: item.id,
        type: 'document',
        title: item.title,
        subtitle: `${item.project_name} · ${item.type}`,
        projectId: item.project_id,
        snippet: searchSnippet(item.content, keyword)
      })
    }
    const prds = this.db.prepare(`
      SELECT d.id, d.title, d.version, d.version_id, d.sections_json, d.project_id, p.name AS project_name
      FROM prd_documents d JOIN projects p ON p.id = d.project_id
      WHERE d.title LIKE ? OR d.sections_json LIKE ? ORDER BY d.rowid DESC LIMIT 8
    `).all(like, like) as Array<{ id: string; title: string; version: string; version_id: string; sections_json: string; project_id: string; project_name: string }>
    for (const item of prds) {
      const sections = safeJsonValueArray(item.sections_json)
        .map((section) => typeof section === 'string'
          ? section
          : `${(section as { title?: string }).title || ''} ${(section as { body?: string }).body || ''}`)
        .join('\n')
      hits.push({
        id: item.id,
        type: 'prd',
        title: item.title,
        subtitle: `${item.project_name} · PRD ${item.version}`,
        projectId: item.project_id,
        versionId: item.version_id,
        snippet: searchSnippet(sections, keyword)
      })
    }
    const skills = this.db.prepare(`
      SELECT s.id, s.name, s.description, s.instructions, s.project_id, p.name AS project_name
      FROM skills s JOIN projects p ON p.id = s.project_id
      WHERE s.name LIKE ? OR s.description LIKE ? OR s.instructions LIKE ? ORDER BY s.rowid DESC LIMIT 8
    `).all(like, like, like) as Array<{ id: string; name: string; description: string; instructions: string; project_id: string; project_name: string }>
    for (const item of skills) {
      hits.push({
        id: item.id,
        type: 'skill',
        title: item.name,
        subtitle: `${item.project_name} · ${item.description}`,
        projectId: item.project_id,
        snippet: searchSnippet(`${item.description}\n${item.instructions}`, keyword)
      })
    }
    const workflows = this.db.prepare(`
      SELECT w.id, w.name, w.description, w.steps_json, w.project_id, p.name AS project_name
      FROM workflows w JOIN projects p ON p.id = w.project_id
      WHERE w.name LIKE ? OR w.description LIKE ? OR w.steps_json LIKE ? ORDER BY w.rowid DESC LIMIT 8
    `).all(like, like, like) as Array<{ id: string; name: string; description: string; steps_json: string; project_id: string; project_name: string }>
    for (const item of workflows) {
      hits.push({
        id: item.id,
        type: 'workflow',
        title: item.name,
        subtitle: `${item.project_name} · ${item.description}`,
        projectId: item.project_id,
        snippet: searchSnippet(`${item.description}\n${safeJsonArray(item.steps_json).join('\n')}`, keyword)
      })
    }
    return hits
  }

  exportProject(projectId: string): string {
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined
    if (!project) throw new Error('项目不存在')
    const all = <T>(sql: string, ...params: unknown[]): T[] => this.db.prepare(sql).all(...params) as T[]
    const bundle = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      project,
      businessUnits: all<BusinessUnitRow>('SELECT * FROM business_units WHERE project_id = ? ORDER BY rowid', projectId),
      versions: all<VersionRow>('SELECT * FROM versions WHERE project_id = ? ORDER BY rowid', projectId),
      requirements: all<RequirementRow>('SELECT * FROM requirements WHERE project_id = ? ORDER BY rowid', projectId),
      requirementPoints: all<RequirementPointRow>('SELECT * FROM requirement_points WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) ORDER BY rowid', projectId),
      requirementHistory: all<RequirementHistoryRow>('SELECT * FROM requirement_history WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) ORDER BY rowid', projectId),
      requirementDocuments: all<{ requirement_id: string; document_id: string }>('SELECT * FROM requirement_documents WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) ORDER BY rowid', projectId),
      documentFolders: all<DocumentFolderRow>('SELECT * FROM document_folders WHERE project_id = ? ORDER BY rowid', projectId),
      documents: all<DocumentRow>('SELECT * FROM documents WHERE project_id = ? ORDER BY rowid', projectId),
      prdDocuments: all<PrdRow>('SELECT * FROM prd_documents WHERE project_id = ? ORDER BY rowid', projectId),
      boardCards: all<BoardCardRow>('SELECT * FROM board_cards WHERE project_id = ? ORDER BY rowid', projectId),
      codeRepositories: all<CodeRepositoryRow>(
        'SELECT cr.* FROM code_repositories cr WHERE cr.id IN (SELECT DISTINCT b.repository_id FROM code_repository_bindings b WHERE b.project_id = ?) ORDER BY cr.rowid',
        projectId
      ),
      codeRepositoryUnits: all<{ repository_id: string; business_unit_id: string }>(
        'SELECT b.repository_id, b.business_unit_id FROM code_repository_bindings b WHERE b.project_id = ? ORDER BY b.rowid',
        projectId
      ),
      codeRepositoryBindings: all<CodeRepositoryBindingRow>(
        'SELECT repository_id, project_id, business_unit_id, branch, created_at, updated_at FROM code_repository_bindings WHERE project_id = ? ORDER BY rowid',
        projectId
      ),
      codeRepositoryBranches: all<CodeRepositoryBranchRow>(
        'SELECT br.repository_id, br.branch, br.commit_sha, br.fetched_at FROM code_repository_branches br WHERE br.repository_id IN (SELECT DISTINCT b.repository_id FROM code_repository_bindings b WHERE b.project_id = ?) ORDER BY br.rowid',
        projectId
      ),
      codeRepositoryIndexes: all<CodeRepositoryIndexRow>(
        'SELECT ix.repository_id, ix.commit_sha, ix.branch, ix.index_json, ix.indexed_at FROM code_repository_indexes ix WHERE ix.repository_id IN (SELECT DISTINCT b.repository_id FROM code_repository_bindings b WHERE b.project_id = ?) ORDER BY ix.rowid',
        projectId
      ),
      skills: all<Record<string, unknown>>('SELECT * FROM skills WHERE project_id = ? ORDER BY rowid', projectId),
      workflows: all<Record<string, unknown>>('SELECT * FROM workflows WHERE project_id = ? ORDER BY rowid', projectId),
      mcpServers: all<Record<string, unknown>>('SELECT * FROM mcp_servers WHERE project_id = ? ORDER BY rowid', projectId).map((row) => ({ ...row, env_json: '{}' }))
    }
    return JSON.stringify(bundle, null, 2)
  }

  importProject(serialized: string): ProjectSummary {
    let data: Record<string, unknown>
    try {
      data = JSON.parse(serialized) as Record<string, unknown>
    } catch {
      throw new Error('项目文件不是有效的 JSON')
    }
    if (Number(data.schemaVersion) !== 1 || !data.project || typeof data.project !== 'object') throw new Error('不支持的项目导入格式')
    const source = data.project as ProjectRow
    const created = this.createProject({
      name: `${source.name}（导入）`,
      shortName: source.short_name,
      summary: source.summary,
      stage: source.stage,
      color: source.color
    })
    const projectId = created.id
    const rows = <T>(key: string): T[] => Array.isArray(data[key]) ? data[key] as T[] : []
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM requirement_history WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM requirement_points WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM requirement_documents WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM document_versions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM prd_revisions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM prd_documents WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM documents WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM document_folders WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM requirements WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM board_cards WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM capability_versions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM mcp_servers WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM workflows WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM skills WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM business_units WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM versions WHERE project_id = ?').run(projectId)

      const unitMap = new Map<string, string>()
      for (const row of rows<BusinessUnitRow>('businessUnits')) {
        const id = nextId('bu')
        unitMap.set(row.id, id)
        this.db.prepare(`
          INSERT INTO business_units (id, project_id, name, description, owner, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, row.name, row.description, row.owner, row.status, row.created_at)
      }
      const versionMap = new Map<string, string>()
      for (const row of rows<VersionRow>('versions')) {
        const id = nextId('version')
        versionMap.set(row.id, id)
        const importedRelease = normalizeVersionReleaseStatus(row.status, row.release_status)
        this.db.prepare(`
          INSERT INTO versions (
            id, project_id, business_unit_id, label, date, summary, status, release_status,
            prototype_html, prototype_meta_json, prototype_generated_at, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          projectId,
          unitMap.get(row.business_unit_id) || null,
          row.label,
          row.date,
          row.summary,
          importedRelease,
          importedRelease,
          row.prototype_html || '',
          row.prototype_meta_json || '{}',
          row.prototype_generated_at || '',
          row.created_at,
          row.updated_at
        )
      }
      const currentVersionId = versionMap.get(source.current_version_id || '')
      this.db.prepare(`
        UPDATE projects SET short_name = ?, summary = ?, stage = ?, progress = ?, color = ?, current_version_id = ?, updated_at = ? WHERE id = ?
      `).run(source.short_name, source.summary, source.stage, source.progress, source.color, currentVersionId || null, new Date().toISOString(), projectId)

      const repoMap = new Map<string, string>()
      const importedRepositories = rows<Partial<CodeRepositoryRow>>('codeRepositories')
      const importedNow = new Date().toISOString()
      for (const row of importedRepositories) {
        if (!row || typeof row.id !== 'string') continue
        const id = nextId('repo')
        repoMap.set(row.id, id)
        this.db.prepare(`
          INSERT INTO code_repositories (id, project_id, name, path, source_type, remote_url, business_unit_id, module, branch, description, enabled, index_json, last_indexed_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          projectId,
          String(row.name || '代码库'),
          String(row.path || ''),
          row.source_type === 'remote' ? 'remote' : 'local',
          String(row.remote_url || ''),
          row.business_unit_id ? unitMap.get(row.business_unit_id) || null : null,
          String(row.module || ''),
          String(row.branch || ''),
          String(row.description || ''),
          row.enabled === 0 ? 0 : 1,
          typeof row.index_json === 'string' && row.index_json ? row.index_json : '{}',
          String(row.last_indexed_at || ''),
          String(row.created_at || importedNow),
          String(row.updated_at || importedNow)
        )
      }
      const bindingsByRepository = new Map<string, CodeRepositoryBindingInput[]>()
      const addBinding = (repositoryId: string, projectIdValue: string, unitId: string, branch: string): void => {
        const current = bindingsByRepository.get(repositoryId) || []
        if (current.some((item) => item.projectId === projectIdValue && item.businessUnitId === unitId)) return
        current.push({ projectId: projectIdValue, businessUnitId: unitId, branch })
        bindingsByRepository.set(repositoryId, current)
      }
      const importedBindings = rows<Partial<CodeRepositoryBindingRow>>('codeRepositoryBindings')
      for (const binding of importedBindings) {
        const repositoryId = repoMap.get(String(binding.repository_id || ''))
        const unitId = unitMap.get(String(binding.business_unit_id || ''))
        if (!repositoryId || !unitId) continue
        addBinding(repositoryId, projectId, unitId, String(binding.branch || '').trim())
      }
      const importedLegacyUnits = rows<{ repository_id: string; business_unit_id: string }>('codeRepositoryUnits')
      for (const row of importedRepositories) {
        if (!row || typeof row.id !== 'string') continue
        const repositoryId = repoMap.get(row.id)
        if (!repositoryId) continue
        const legacyUnitIds = importedLegacyUnits
          .filter((binding) => binding.repository_id === row.id)
          .map((binding) => unitMap.get(binding.business_unit_id) || '')
          .filter(Boolean)
        if (!legacyUnitIds.length && row.business_unit_id) {
          const legacyUnitId = unitMap.get(row.business_unit_id)
          if (legacyUnitId) legacyUnitIds.push(legacyUnitId)
        }
        if (!legacyUnitIds.length) legacyUnitIds.push(...unitMap.values())
        for (const unitId of legacyUnitIds) addBinding(repositoryId, projectId, unitId, String(row.branch || '').trim())
      }
      for (const row of importedRepositories) {
        if (!row || typeof row.id !== 'string') continue
        const repositoryId = repoMap.get(row.id)
        if (!repositoryId) continue
        const bindings = bindingsByRepository.get(repositoryId) || []
        if (!bindings.length) continue
        this.replaceRepositoryBindings(repositoryId, bindings)
      }
      for (const row of rows<Partial<CodeRepositoryBranchRow>>('codeRepositoryBranches')) {
        const repositoryId = repoMap.get(String(row.repository_id || ''))
        if (!repositoryId || !row.branch) continue
        this.recordCodeRepositoryBranch(repositoryId, String(row.branch), String(row.commit_sha || ''))
      }
      for (const row of rows<Partial<CodeRepositoryIndexRow>>('codeRepositoryIndexes')) {
        const repositoryId = repoMap.get(String(row.repository_id || ''))
        if (!repositoryId || !row.commit_sha) continue
        this.db.prepare(`
          INSERT OR REPLACE INTO code_repository_indexes (repository_id, commit_sha, branch, index_json, indexed_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          repositoryId,
          String(row.commit_sha),
          String(row.branch || ''),
          typeof row.index_json === 'string' && row.index_json ? row.index_json : '{}',
          String(row.indexed_at || importedNow)
        )
      }

      const reqMap = new Map<string, string>()
      for (const row of rows<RequirementRow>('requirements')) {
        const id = nextId('req')
        reqMap.set(row.id, id)
        this.db.prepare(`
          INSERT INTO requirements (
            id, requirement_no, project_id, title, summary, version_label, priority, refine_status, delivery_status, version_id, business_unit_id,
            design_status, design_flow, design_note, prototype_draft, prototype_pages_json, effort_hours, actual_hours, due_date,
            delivery_note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, normalizeRequirementNo(row.requirement_no || '') || '', projectId, row.title, row.summary, row.version_label, row.priority, row.refine_status, row.delivery_status,
          versionMap.get(row.version_id || '') || null, unitMap.get(row.business_unit_id || '') || null,
          row.design_status || '待确认', row.design_flow || '', row.design_note || '', row.prototype_draft || '', row.prototype_pages_json || '[]',
          row.effort_hours || 0, row.actual_hours || 0, row.due_date || '', row.delivery_note || '', row.created_at, row.updated_at
        )
      }
      for (const row of rows<RequirementPointRow>('requirementPoints')) {
        const requirementId = reqMap.get(row.requirement_id)
        if (!requirementId) continue
        const pointVersionId = row.version_id === UNSCHEDULED_VERSION_ID
          ? UNSCHEDULED_VERSION_ID
          : versionMap.get(row.version_id || '') || null
        this.db.prepare(`
          INSERT INTO requirement_points (id, requirement_id, title, detail, status, position, version_id, version_history_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          nextId('point'),
          requirementId,
          row.title,
          row.detail,
          row.status,
          row.position,
          pointVersionId,
          row.version_history_json || '[]',
          row.created_at || new Date().toISOString()
        )
      }
      for (const row of rows<RequirementHistoryRow>('requirementHistory')) {
        const requirementId = reqMap.get(row.requirement_id)
        if (!requirementId) continue
        this.db.prepare(`
          INSERT INTO requirement_history (id, requirement_id, kind, content, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(nextId('rh'), requirementId, row.kind, row.content, row.created_at)
      }
      const folderMap = new Map<string, string>()
      for (const row of rows<DocumentFolderRow>('documentFolders')) {
        const id = nextId('folder')
        folderMap.set(row.id, id)
        this.db.prepare(`
          INSERT INTO document_folders (id, project_id, parent_id, name, position, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, null, row.name, row.position || 0, row.created_at, row.updated_at)
      }
      for (const row of rows<DocumentFolderRow>('documentFolders')) {
        const id = folderMap.get(row.id)
        const parentId = row.parent_id ? folderMap.get(row.parent_id) || null : null
        if (id) this.db.prepare('UPDATE document_folders SET parent_id = ? WHERE id = ?').run(parentId, id)
      }
      const docMap = new Map<string, string>()
      for (const row of rows<DocumentRow>('documents')) {
        const id = nextId('doc')
        docMap.set(row.id, id)
        this.db.prepare(`
          INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, folder_id, enabled, file_path, mime_type, business_unit_id, version_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, projectId, row.title, row.type, row.status, row.updated_at, row.size, row.content,
          row.folder_id ? folderMap.get(row.folder_id) || null : null, row.enabled, null, row.file_path ? row.mime_type : null,
          row.business_unit_id ? unitMap.get(row.business_unit_id) || null : null,
          row.version_id ? versionMap.get(row.version_id) || null : null,
          row.created_at
        )
      }
      for (const row of rows<{ requirement_id: string; document_id: string }>('requirementDocuments')) {
        const requirementId = reqMap.get(row.requirement_id)
        const documentId = docMap.get(row.document_id)
        if (requirementId && documentId) this.db.prepare('INSERT INTO requirement_documents (requirement_id, document_id) VALUES (?, ?)').run(requirementId, documentId)
      }
      for (const row of rows<PrdRow>('prdDocuments')) {
        const versionId = versionMap.get(row.version_id)
        if (!versionId) continue
        this.db.prepare(`
          INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(nextId('prd'), projectId, versionId, row.title, row.version, row.updated_at, row.sections_json, row.created_at)
      }
      for (const row of rows<BoardCardRow>('boardCards')) {
        this.db.prepare(`
          INSERT INTO board_cards (id, project_id, column_id, title, tag, owner, note, position)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(nextId('bc'), projectId, row.column_id, row.title, row.tag, row.owner, row.note, row.position)
      }
      for (const row of rows<Record<string, unknown>>('skills')) {
        this.db.prepare(`
          INSERT INTO skills (id, project_id, name, description, instructions, enabled, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(nextId('skill'), projectId, String(row.name || ''), String(row.description || ''), String(row.instructions || ''), row.enabled === 0 ? 0 : 1, String(row.created_at || new Date().toISOString()), String(row.updated_at || new Date().toISOString()))
      }
      for (const row of rows<Record<string, unknown>>('workflows')) {
        this.db.prepare(`
          INSERT INTO workflows (id, project_id, name, description, steps_json, enabled, trigger_type, trigger_time, last_run_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(nextId('workflow'), projectId, String(row.name || ''), String(row.description || ''), String(row.steps_json || '[]'), row.enabled === 0 ? 0 : 1, String(row.trigger_type || 'manual'), String(row.trigger_time || ''), String(row.last_run_at || ''), String(row.created_at || new Date().toISOString()), String(row.updated_at || new Date().toISOString()))
      }
      for (const row of rows<Record<string, unknown>>('mcpServers')) {
        this.db.prepare(`
          INSERT INTO mcp_servers (id, project_id, name, transport, command, args_json, env_json, allowed_tools_json, enabled, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(nextId('mcp'), projectId, String(row.name || ''), String(row.transport || 'stdio'), String(row.command || ''), String(row.args_json || '[]'), '{}', String(row.allowed_tools_json || '[]'), row.enabled === 0 ? 0 : 1, String(row.created_at || new Date().toISOString()), String(row.updated_at || new Date().toISOString()))
      }
    })()
    return this.getProject()
  }

  getCurrentProject(): ProjectSummary | null {
    const currentId = this.getSetting('current_project_id')
    let row = currentId
      ? this.db.prepare('SELECT * FROM projects WHERE id = ?').get(currentId) as ProjectRow | undefined
      : undefined
    if (!row) {
      row = this.db.prepare('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC LIMIT 1').get() as ProjectRow | undefined
    }
    return row ? this.toProjectSummary(row) : null
  }

  getProject(): ProjectSummary {
    const project = this.getCurrentProject()
    if (!project) throw new Error('工作空间还没有项目')
    return project
  }

  createProject(input: { name: string; shortName?: string; summary?: string; stage?: string; color?: string }): ProjectSummary {
    const name = input.name.trim()
    if (!name) throw new Error('项目名称不能为空')
    const now = new Date().toISOString()
    const projectId = nextId('p')
    const shortName = (input.shortName || name).trim().slice(0, 12)
    const summary = input.summary?.trim() || '新建项目，等待补充目标与范围。'
    const stage = input.stage?.trim() || '启动'
    const color = input.color || '#0b7285'
    this.db.prepare(`
      INSERT INTO projects (id, name, short_name, summary, stage, progress, color, current_version_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(projectId, name, shortName, summary, stage, 0, color, null, now, now)

    const unitId = nextId('bu')
    this.db.prepare(`
      INSERT INTO business_units (id, project_id, name, description, owner, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(unitId, projectId, '主业务单元', '项目创建时自动生成，可在后续阶段继续维护。', '我', '进行中', now)

    const versionId = nextId('version')
    this.db.prepare(`
      INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(versionId, projectId, unitId, 'v0.1', '刚刚', '初始版本', '规划', now, now)
    this.db.prepare('UPDATE projects SET current_version_id = ? WHERE id = ?').run(versionId, projectId)
    const environmentId = nextId('env')
    this.db.prepare(`
      INSERT INTO project_environments (id, project_id, name, kind, base_url, is_current, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(environmentId, projectId, '默认环境', '本地', '', 1, now, now)
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run('current_project_id', projectId)

    this.seedBuiltinCapabilities(projectId)
    this.createSession(projectId, 'execute')
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow
    return this.toProjectSummary(row)
  }

  setCurrentProject(projectId: string): ProjectSummary {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined
    if (!row) throw new Error('项目不存在')
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run('current_project_id', projectId)
    return this.toProjectSummary(row)
  }

  updateProject(
    projectId: string,
    input: { name?: string; shortName?: string; summary?: string; stage?: string; progress?: number; color?: string }
  ): ProjectSummary {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined
    if (!row) throw new Error('项目不存在')
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('项目名称不能为空')
    const shortName = (input.shortName ?? row.short_name).trim().slice(0, 12)
    const progress = Math.max(0, Math.min(100, Math.round(input.progress ?? row.progress)))
    this.db.prepare(`
      UPDATE projects
      SET name = ?, short_name = ?, summary = ?, stage = ?, progress = ?, color = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name,
      shortName,
      input.summary ?? row.summary,
      input.stage ?? row.stage,
      progress,
      input.color ?? row.color,
      new Date().toISOString(),
      projectId
    )
    return this.toProjectSummary(this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow)
  }

  deleteProject(projectId: string): void {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined
    if (!row) throw new Error('项目不存在')
    const currentId = this.getSetting('current_project_id')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM requirement_points WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM requirement_history WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM requirement_documents WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?) OR document_id IN (SELECT id FROM documents WHERE project_id = ?)').run(projectId, projectId)
      this.db.prepare('DELETE FROM requirements WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM prd_documents WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM prd_revisions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM documents WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM document_versions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM document_folders WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM versions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM business_units WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM code_repository_bindings WHERE project_id = ?').run(projectId)
      const orphanRepositories = this.db.prepare(
        'SELECT id FROM code_repositories WHERE NOT EXISTS (SELECT 1 FROM code_repository_bindings b WHERE b.repository_id = code_repositories.id)'
      ).all() as Array<{ id: string }>
      for (const repository of orphanRepositories) {
        this.db.prepare('DELETE FROM code_repository_branches WHERE repository_id = ?').run(repository.id)
        this.db.prepare('DELETE FROM code_repository_indexes WHERE repository_id = ?').run(repository.id)
        this.db.prepare('DELETE FROM code_repository_units WHERE repository_id = ?').run(repository.id)
        this.db.prepare('DELETE FROM code_repositories WHERE id = ?').run(repository.id)
      }
      this.db.prepare('DELETE FROM memory_items WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM memory_evolution_runs WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM board_cards WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM control_messages WHERE session_id IN (SELECT id FROM control_sessions WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM control_sessions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM sandbox_items WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM flow_steps WHERE card_id IN (SELECT id FROM flow_cards WHERE project_id = ?)').run(projectId)
      this.db.prepare('DELETE FROM flow_cards WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM skills WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM workflows WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM mcp_servers WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM vault_entries WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM vault_audit WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM project_environments WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM model_usage WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM model_request_usage WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM knowledge_chunks WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM workflow_runs WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM mcp_audit WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM capability_versions WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM settings WHERE key IN (?, ?, ?, ?, ?, ?, ?)').run(
        `builtin_capabilities_v1:${projectId}`,
        `builtin_capabilities_v2:${projectId}`,
        `builtin_capabilities_v3:${projectId}`,
        `builtin_capabilities_v4:${projectId}`,
        `builtin_capabilities_v5:${projectId}`,
        `builtin_capabilities_v6:${projectId}`,
        `builtin_capabilities_v7:${projectId}`
      )
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId)
    })()
    if (currentId === projectId) {
      const next = this.db.prepare('SELECT id FROM projects ORDER BY created_at ASC, rowid ASC LIMIT 1').get() as { id: string } | undefined
      if (next) {
        this.db.prepare(`
          INSERT INTO settings (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run('current_project_id', next.id)
      } else {
        this.db.prepare('DELETE FROM settings WHERE key = ?').run('current_project_id')
      }
    }
  }

  private toProjectSummary(row: ProjectRow): ProjectSummary {
    return {
      id: row.id,
      name: row.name,
      short: row.short_name,
      summary: row.summary,
      stage: row.stage,
      progress: row.progress,
      color: row.color,
      currentVersionId: row.current_version_id || undefined
    }
  }

  listRequirements(projectId: string): RequirementSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM requirements WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as RequirementRow[]
    const points = this.db.prepare(`
      SELECT rp.requirement_id, rp.version_id
      FROM requirement_points rp
      JOIN requirements r ON r.id = rp.requirement_id
      WHERE r.project_id = ?
    `).all(projectId) as Array<{ requirement_id: string; version_id: string | null }>
    const pointVersions = new Map<string, string[]>()
    const pointCounts = new Map<string, number>()
    for (const point of points) {
      pointCounts.set(point.requirement_id, (pointCounts.get(point.requirement_id) || 0) + 1)
      if (point.version_id) {
        const list = pointVersions.get(point.requirement_id) || []
        if (!list.includes(point.version_id)) list.push(point.version_id)
        pointVersions.set(point.requirement_id, list)
      }
    }
    return rows.map((row) => ({
      id: row.id,
      requirementNo: row.requirement_no || undefined,
      projectId: row.project_id,
      title: row.title,
      summary: row.summary,
      versionId: row.version_id || undefined,
      versionLabel: row.version_label,
      priority: row.priority,
      refineStatus: row.refine_status,
      deliveryStatus: row.delivery_status,
      designStatus: row.design_status || '待确认',
      pointVersionIds: pointVersions.get(row.id) || [],
      pointCount: pointCounts.get(row.id) || 0
    }))
  }

  listBusinessUnits(projectId: string): BusinessUnit[] {
    const rows = this.db
      .prepare('SELECT * FROM business_units WHERE project_id = ? ORDER BY rowid ASC')
      .all(projectId) as BusinessUnitRow[]
    const versions = this.db.prepare('SELECT business_unit_id FROM versions WHERE project_id = ?').all(projectId) as Array<{ business_unit_id: string }>
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      description: row.description,
      owner: row.owner,
      status: row.status,
      versionCount: versions.filter((version) => version.business_unit_id === row.id).length
    }))
  }

  createBusinessUnit(projectId: string, input: { name: string; description: string; owner: string; status: string }): BusinessUnit {
    const name = input.name.trim()
    if (!name) throw new Error('业务单元名称不能为空')
    const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
    if (!project) throw new Error('项目不存在')
    const now = new Date().toISOString()
    const id = nextId('bu')
    this.db.prepare(`
      INSERT INTO business_units (id, project_id, name, description, owner, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, name, input.description.trim(), input.owner.trim() || '我', input.status || '进行中', now)
    return {
      id,
      projectId,
      name,
      description: input.description.trim(),
      owner: input.owner.trim() || '我',
      status: input.status || '进行中',
      versionCount: 0
    }
  }

  updateBusinessUnit(unitId: string, input: { name?: string; description?: string; owner?: string; status?: string }): BusinessUnit {
    const row = this.db.prepare('SELECT * FROM business_units WHERE id = ?').get(unitId) as BusinessUnitRow | undefined
    if (!row) throw new Error('业务单元不存在')
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('业务单元名称不能为空')
    this.db.prepare(`
      UPDATE business_units SET name = ?, description = ?, owner = ?, status = ? WHERE id = ?
    `).run(name, input.description ?? row.description, input.owner ?? row.owner, input.status ?? row.status, unitId)
    return this.listBusinessUnits(row.project_id).find((unit) => unit.id === unitId) as BusinessUnit
  }

  deleteBusinessUnit(unitId: string): void {
    const row = this.db.prepare('SELECT * FROM business_units WHERE id = ?').get(unitId) as BusinessUnitRow | undefined
    if (!row) throw new Error('业务单元不存在')
    const versions = this.db.prepare('SELECT COUNT(*) AS count FROM versions WHERE business_unit_id = ?').get(unitId) as { count: number }
    if (versions.count > 0) throw new Error('该业务单元下还有版本，不能删除')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM code_repository_units WHERE business_unit_id = ?').run(unitId)
      this.db.prepare('DELETE FROM code_repository_bindings WHERE business_unit_id = ?').run(unitId)
      this.db.prepare('DELETE FROM business_units WHERE id = ?').run(unitId)
    })()
  }

  listVersions(projectId: string): VersionSummary[] {
    const project = this.db.prepare('SELECT current_version_id FROM projects WHERE id = ?').get(projectId) as { current_version_id: string | null } | undefined
    const currentId = project?.current_version_id
    const rows = this.db
      .prepare('SELECT * FROM versions WHERE project_id = ?')
      .all(projectId) as VersionRow[]
    return rows
      .sort((a, b) => {
        if (a.id === currentId) return -1
        if (b.id === currentId) return 1
        return b.label.localeCompare(a.label, undefined, { numeric: true })
      })
      .map((row) => ({
        id: row.id,
        projectId: row.project_id,
        businessUnitId: row.business_unit_id,
        label: row.label,
        date: row.date,
        summary: row.summary,
        status: row.status,
        releaseStatus: normalizeVersionReleaseStatus(row.status, row.release_status),
        isCurrent: row.id === currentId
      }))
  }

  createVersion(projectId: string, input: { label: string; summary: string; businessUnitId: string; releaseStatus?: string }): VersionSummary {
    const label = input.label.trim()
    if (!label) throw new Error('版本号不能为空')
    const exists = this.db.prepare('SELECT id FROM versions WHERE project_id = ? AND label = ?').get(projectId, label)
    if (exists) throw new Error('版本号已存在')
    const now = new Date().toISOString()
    const id = nextId('version')
    const releaseStatus = input.releaseStatus || '未上线'
    this.db.prepare(`
      INSERT INTO versions (id, project_id, business_unit_id, label, date, summary, status, release_status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, input.businessUnitId, label, '刚刚', input.summary.trim() || '由工作台新增的版本', releaseStatus, releaseStatus, now, now)
    return this.listVersions(projectId).find((item) => item.id === id) as VersionSummary
  }

  setCurrentVersion(projectId: string, versionId: string): VersionSummary[] {
    const version = this.db.prepare('SELECT id FROM versions WHERE id = ? AND project_id = ?').get(versionId, projectId)
    if (!version) throw new Error('版本不存在')
    this.db.prepare('UPDATE projects SET current_version_id = ?, updated_at = ? WHERE id = ?').run(versionId, new Date().toISOString(), projectId)
    return this.listVersions(projectId)
  }

  updateVersion(
    versionId: string,
    input: { label?: string; summary?: string; status?: string; businessUnitId?: string; releaseStatus?: string }
  ): VersionSummary {
    const row = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(versionId) as VersionRow | undefined
    if (!row) throw new Error('版本不存在')
    const label = (input.label ?? row.label).trim()
    if (!label) throw new Error('版本号不能为空')
    const duplicate = this.db.prepare('SELECT id FROM versions WHERE project_id = ? AND label = ? AND id <> ?').get(row.project_id, label, versionId)
    if (duplicate) throw new Error('版本号已存在')
    const businessUnitId = input.businessUnitId ?? row.business_unit_id
    const unit = this.db.prepare('SELECT id FROM business_units WHERE id = ? AND project_id = ?').get(businessUnitId, row.project_id)
    if (!unit) throw new Error('请选择有效业务单元')
    let releaseStatus = (input.releaseStatus || '').trim()
    if (!releaseStatus) {
      const legacyStatus = (input.status || '').trim()
      if (legacyStatus === '已上线' || legacyStatus === '开发中' || legacyStatus === '未上线') releaseStatus = legacyStatus
      else if (legacyStatus === '已归档') releaseStatus = '已上线'
    }
    if (!releaseStatus) releaseStatus = row.release_status || '未上线'
    this.db.prepare(`
      UPDATE versions SET label = ?, summary = ?, status = ?, business_unit_id = ?, release_status = ?, updated_at = ? WHERE id = ?
    `).run(label, input.summary ?? row.summary, releaseStatus, businessUnitId, releaseStatus, new Date().toISOString(), versionId)
    if (label !== row.label) {
      this.db.prepare('UPDATE requirements SET version_label = ? WHERE version_id = ?').run(label, versionId)
    }
    return this.listVersions(row.project_id).find((version) => version.id === versionId) as VersionSummary
  }

  deleteVersion(versionId: string): void {
    const row = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(versionId) as VersionRow | undefined
    if (!row) throw new Error('版本不存在')
    const requirements = this.db.prepare('SELECT COUNT(*) AS count FROM requirements WHERE version_id = ?').get(versionId) as { count: number }
    if (requirements.count > 0) throw new Error('该版本下还有需求，不能删除')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM prd_documents WHERE version_id = ?').run(versionId)
      this.db.prepare('UPDATE requirement_points SET version_id = NULL WHERE version_id = ?').run(versionId)
      this.db.prepare('DELETE FROM versions WHERE id = ?').run(versionId)
      const current = this.db.prepare('SELECT current_version_id FROM projects WHERE id = ?').get(row.project_id) as { current_version_id: string | null } | undefined
      if (current?.current_version_id === versionId) {
        const next = this.db.prepare('SELECT id FROM versions WHERE project_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1').get(row.project_id) as { id: string } | undefined
        this.db.prepare('UPDATE projects SET current_version_id = ?, updated_at = ? WHERE id = ?').run(next?.id || null, new Date().toISOString(), row.project_id)
      }
    })()
  }

  listVersionSplitCandidates(projectId: string, sourceVersionId: string): VersionSplitCandidate[] {
    const source = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(sourceVersionId, projectId) as VersionRow | undefined
    if (!source) throw new Error('源版本不存在')
    const rows = this.db.prepare(`
      SELECT
        rp.id, rp.title, rp.status, rp.version_id AS point_version_id,
        r.id AS requirement_id, r.title AS requirement_title,
        r.version_label AS requirement_version_label
      FROM requirement_points rp
      JOIN requirements r ON r.id = rp.requirement_id
      WHERE r.project_id = ?
        AND (rp.version_id = ? OR (rp.version_id IS NULL AND r.version_id = ?))
      ORDER BY r.created_at ASC, rp.position ASC, rp.rowid ASC
    `).all(projectId, sourceVersionId, sourceVersionId) as Array<{
      id: string
      title: string
      status: string
      requirement_id: string
      requirement_title: string
      requirement_version_label: string
    }>
    const grouped = new Map<string, VersionSplitCandidate>()
    for (const row of rows) {
      let group = grouped.get(row.requirement_id)
      if (!group) {
        group = {
          requirementId: row.requirement_id,
          requirementTitle: row.requirement_title,
          requirementVersionLabel: row.requirement_version_label,
          points: []
        }
        grouped.set(row.requirement_id, group)
      }
      group.points.push({
        id: row.id,
        title: row.title,
        status: row.status,
        versionLabel: source.label
      })
    }
    return [...grouped.values()]
  }

  listVersionSplits(projectId: string, limit = 10): VersionSplitRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM version_splits WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(projectId, limit) as Array<{
      id: string
      project_id: string
      from_version_id: string
      from_label: string
      to_version_id: string
      to_label: string
      points_json: string
      created_at: string
    }>
    return rows.map((row) => this.toVersionSplitRecord(row))
  }

  private toVersionSplitRecord(row: {
    id: string
    project_id: string
    from_version_id: string
    from_label: string
    to_version_id: string
    to_label: string
    points_json: string
    created_at: string
  }): VersionSplitRecord {
    return {
      id: row.id,
      projectId: row.project_id,
      fromVersionId: row.from_version_id,
      fromLabel: row.from_label,
      toVersionId: row.to_version_id,
      toLabel: row.to_label,
      points: safeJsonValueArray(row.points_json).map((item) => {
        const point = item as { requirementId?: string; requirementTitle?: string; pointId?: string; pointTitle?: string }
        return {
          requirementId: point.requirementId || '',
          requirementTitle: point.requirementTitle || '',
          pointId: point.pointId || '',
          pointTitle: point.pointTitle || ''
        }
      }),
      createdAt: row.created_at
    }
  }

  splitVersionPoints(
    projectId: string,
    input: { sourceVersionId: string; targetVersionId?: string; newVersionLabel?: string; pointIds: string[] }
  ): VersionSplitResult {
    const source = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(input.sourceVersionId, projectId) as VersionRow | undefined
    if (!source) throw new Error('源版本不存在')
    const pointIds = [...new Set(input.pointIds.map((id) => id.trim()).filter(Boolean))]
    if (!pointIds.length) throw new Error('至少选择一个要拆出的需求点')
    const placeholders = pointIds.map(() => '?').join(', ')
    const points = this.db.prepare(`
      SELECT
        rp.id, rp.title, rp.version_id AS point_version_id, rp.version_history_json,
        r.id AS requirement_id, r.title AS requirement_title, r.version_id AS requirement_version_id
      FROM requirement_points rp
      JOIN requirements r ON r.id = rp.requirement_id
      WHERE r.project_id = ? AND rp.id IN (${placeholders})
      ORDER BY r.created_at ASC, rp.position ASC, rp.rowid ASC
    `).all(projectId, ...pointIds) as Array<{
      id: string
      title: string
      point_version_id: string | null
      version_history_json: string | null
      requirement_id: string
      requirement_title: string
      requirement_version_id: string | null
    }>
    if (points.length !== pointIds.length) throw new Error('部分需求点不存在或不属于当前项目')
    for (const point of points) {
      const resolvedVersionId = point.point_version_id || point.requirement_version_id
      if (resolvedVersionId !== source.id) {
        throw new Error(`需求点「${point.title}」当前不属于源版本「${source.label}」`)
      }
    }

    let targetVersion: VersionSummary | undefined
    let toVersionId: string
    let toLabel: string
    const newLabel = input.newVersionLabel?.trim() || ''
    if (newLabel) {
      targetVersion = this.createVersion(projectId, {
        label: newLabel,
        summary: `从 ${source.label} 拆分`,
        businessUnitId: source.business_unit_id || '',
        releaseStatus: '未上线'
      })
      toVersionId = targetVersion.id
      toLabel = targetVersion.label
    } else if (input.targetVersionId === UNSCHEDULED_VERSION_ID) {
      toVersionId = UNSCHEDULED_VERSION_ID
      toLabel = '未排期'
    } else {
      const target = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(input.targetVersionId || '', projectId) as VersionRow | undefined
      if (!target) throw new Error('目标版本不存在')
      if (target.id === source.id) throw new Error('目标版本不能与源版本相同')
      if ((target.business_unit_id || '') !== (source.business_unit_id || '')) {
        throw new Error('只能拆分到同一业务单元下的版本或未排期')
      }
      toVersionId = target.id
      toLabel = target.label
    }

    const now = new Date().toISOString()
    const recordId = nextId('split')
    const moved = points.map((point) => ({
      requirementId: point.requirement_id,
      requirementTitle: point.requirement_title,
      pointId: point.id,
      pointTitle: point.title
    }))
    this.db.transaction(() => {
      const historyByRequirement = new Map<string, string[]>()
      for (const point of points) {
        const history = safeJsonValueArray(point.version_history_json || null)
        history.unshift({
          at: now,
          fromVersionId: source.id,
          fromLabel: source.label,
          toVersionId,
          toLabel
        })
        this.db.prepare('UPDATE requirement_points SET version_id = ?, version_history_json = ? WHERE id = ?')
          .run(toVersionId, JSON.stringify(history), point.id)
        const lines = historyByRequirement.get(point.requirement_id) || []
        lines.push(`需求点「${point.title}」从 ${source.label} 拆分到 ${toLabel}`)
        historyByRequirement.set(point.requirement_id, lines)
      }
      for (const [requirementId, lines] of historyByRequirement) {
        this.insertRequirementHistory(requirementId, '拆分', lines.join('；'))
        this.db.prepare('UPDATE requirements SET updated_at = ? WHERE id = ?').run(now, requirementId)
      }
      this.db.prepare(`
        INSERT INTO version_splits (
          id, project_id, business_unit_id, from_version_id, from_label,
          to_version_id, to_label, points_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        recordId,
        projectId,
        source.business_unit_id || null,
        source.id,
        source.label,
        toVersionId,
        toLabel,
        JSON.stringify(moved),
        now
      )
    })()

    const record: VersionSplitRecord = {
      id: recordId,
      projectId,
      fromVersionId: source.id,
      fromLabel: source.label,
      toVersionId,
      toLabel,
      points: moved,
      createdAt: now
    }
    return {
      version: targetVersion,
      fromLabel: source.label,
      toLabel,
      moved: moved.length,
      record
    }
  }

  getRequirementDetail(requirementId: string): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(requirementId) as RequirementRow | undefined
    if (!row) throw new Error('需求不存在')
    const points = this.db
      .prepare('SELECT * FROM requirement_points WHERE requirement_id = ? ORDER BY position ASC, rowid ASC')
      .all(requirementId) as RequirementPointRow[]
    const documentIds = this.db
      .prepare('SELECT document_id FROM requirement_documents WHERE requirement_id = ?')
      .all(requirementId) as Array<{ document_id: string }>
    const history = this.db
      .prepare('SELECT * FROM requirement_history WHERE requirement_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(requirementId) as Array<{ id: string; kind: string; content: string; created_at: string }>
    const versions = this.listVersions(row.project_id)
    const versionPrototype = row.version_id
      ? this.db.prepare('SELECT prototype_html, prototype_generated_at, prototype_meta_json FROM versions WHERE id = ?').get(row.version_id) as { prototype_html: string; prototype_generated_at: string; prototype_meta_json: string | null } | undefined
      : undefined
    const prototypeDesign = versionPrototype
      ? (safeJsonValue(versionPrototype.prototype_meta_json || null) as { design?: PrototypeDesignMeta } | undefined)?.design
      : undefined
    return {
      id: row.id,
      requirementNo: row.requirement_no || undefined,
      projectId: row.project_id,
      title: row.title,
      summary: row.summary,
      versionId: row.version_id || undefined,
      versionLabel: row.version_label,
      priority: row.priority,
      refineStatus: row.refine_status,
      deliveryStatus: row.delivery_status,
      businessUnitId: row.business_unit_id || '',
      designStatus: row.design_status || '待确认',
      points: points.map((point) => ({
        id: point.id,
        requirementId: point.requirement_id,
        title: point.title,
        detail: point.detail,
        status: point.status,
        position: point.position,
        versionId: point.version_id || null,
        versionLabel: point.version_id === UNSCHEDULED_VERSION_ID
          ? '未排期'
          : point.version_id
            ? versions.find((version) => version.id === point.version_id)?.label || '未知版本'
            : row.version_label,
        history: safeJsonValueArray(point.version_history_json || null).map((item) => {
          const entry = item as { at?: string; fromVersionId?: string; fromLabel?: string; toVersionId?: string; toLabel?: string }
          return {
            at: entry.at || '',
            fromVersionId: entry.fromVersionId || '',
            fromLabel: entry.fromLabel || '',
            toVersionId: entry.toVersionId || '',
            toLabel: entry.toLabel || ''
          }
        })
      })),
      documentIds: documentIds.map((item) => item.document_id),
      designFlow: row.design_flow || '',
      designNote: row.design_note || '',
      designLogic: row.design_logic || '',
      designImpacts: safeJsonValueArray(row.design_impacts_json).map((item) => {
        const impact = item as { dimension?: string; detail?: string; status?: string }
        return {
          dimension: impact.dimension || '',
          detail: impact.detail || '',
          status: impact.status || '待确认'
        }
      }),
      designFlows: safeJsonArray(row.design_flows_json),
      prototypeDraft: row.prototype_draft || '',
      prototypePages: safeJsonValueArray(row.prototype_pages_json).map((item, index) => {
        const page = item as { id?: string; title?: string; description?: string }
        return {
          id: page.id || `page-${index + 1}`,
          title: page.title || `页面 ${index + 1}`,
          description: page.description || ''
        }
      }),
      prototypeHtml: versionPrototype?.prototype_html || row.prototype_html || '',
      prototypeGeneratedAt: versionPrototype?.prototype_generated_at || row.prototype_generated_at || '',
      prototypeVersionLevel: Boolean(versionPrototype?.prototype_html),
      prototypeDesign,
      effortHours: row.effort_hours || 0,
      actualHours: row.actual_hours || 0,
      dueDate: row.due_date || '',
      deliveryNote: row.delivery_note || '',
      history: history.map((item) => ({
        id: item.id,
        kind: item.kind,
        content: item.content,
        createdAt: item.created_at
      }))
    }
  }

  createRequirement(
    projectId: string,
    input: { title: string; summary: string; versionId: string; businessUnitId: string; priority: string; requirementNo?: string }
  ): RequirementDetail {
    const title = input.title.trim()
    if (!title) throw new Error('需求标题不能为空')
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(input.versionId, projectId) as VersionRow | undefined
    if (!version) throw new Error('请选择有效版本')
    const rawRequirementNo = (input.requirementNo || '').trim()
    const requirementNo = rawRequirementNo ? normalizeRequirementNo(rawRequirementNo) : undefined
    if (rawRequirementNo && !requirementNo) {
      throw new Error(`需求号格式无效：${rawRequirementNo}（最多 32 位，仅允许字母、数字、. _ - /）`)
    }
    if (requirementNo) {
      const duplicate = this.db.prepare(`
        SELECT id FROM requirements WHERE project_id = ? AND requirement_no = ? COLLATE NOCASE LIMIT 1
      `).get(projectId, requirementNo) as { id: string } | undefined
      if (duplicate) throw new Error(`需求号 ${requirementNo} 已存在，请勿重复创建`)
    }
    const now = new Date().toISOString()
    const id = nextId('req')
    this.db.prepare(`
      INSERT INTO requirements (
        id, requirement_no, project_id, title, summary, version_label, priority, refine_status, delivery_status,
        version_id, business_unit_id, design_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      requirementNo || '',
      projectId,
      title,
      input.summary.trim() || '由工作台创建的需求。',
      version.label,
      input.priority || 'P1',
      '待完善',
      '待设计',
      version.id,
      input.businessUnitId || version.business_unit_id,
      '待确认',
      now,
      now
    )
    this.insertRequirementHistory(id, '创建', `创建需求：${title}`)
    return this.getRequirementDetail(id)
  }

  createRequirementBatch(
    projectId: string,
    inputs: Array<{
      requirementNo?: string
      title: string
      summary: string
      versionId: string
      businessUnitId: string
      priority: string
      points?: Array<{ title: string; detail?: string }>
    }>
  ): RequirementDetail[] {
    if (!inputs.length) throw new Error('请至少提供一个需求')
    return this.db.transaction(() => inputs.map((input) => {
      const created = this.createRequirement(projectId, input)
      for (const point of input.points || []) {
        this.addRequirementPoint(created.id, point.title, point.detail || '')
      }
      return this.getRequirementDetail(created.id)
    }))()
  }

  addRequirementPoint(requirementId: string, title: string, detail: string): RequirementDetail {
    const clean = title.trim()
    if (!clean) throw new Error('需求点标题不能为空')
    const requirement = this.db.prepare('SELECT id FROM requirements WHERE id = ?').get(requirementId)
    if (!requirement) throw new Error('需求不存在')
    const max = this.db.prepare('SELECT COALESCE(MAX(position), -1) AS max_position FROM requirement_points WHERE requirement_id = ?').get(requirementId) as { max_position: number }
    this.db.prepare(`
      INSERT INTO requirement_points (id, requirement_id, title, detail, status, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(nextId('rp'), requirementId, clean, detail.trim(), '待确认', max.max_position + 1, new Date().toISOString())
    this.db.prepare('UPDATE requirements SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), requirementId)
    return this.getRequirementDetail(requirementId)
  }

  updateRequirement(
    requirementId: string,
    input: {
      title?: string
      summary?: string
      versionId?: string
      businessUnitId?: string
      priority?: string
      refineStatus?: string
      deliveryStatus?: string
      designStatus?: string
    }
  ): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(requirementId) as RequirementRow | undefined
    if (!row) throw new Error('需求不存在')
    const title = (input.title ?? row.title).trim()
    if (!title) throw new Error('需求标题不能为空')
    let version: VersionRow | undefined
    if (input.versionId) {
      version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(input.versionId, row.project_id) as VersionRow | undefined
      if (!version) throw new Error('请选择有效版本')
    }
    const versionLabel = version?.label ?? row.version_label
    const businessUnitId = input.businessUnitId ?? row.business_unit_id ?? version?.business_unit_id ?? ''
    const changes: string[] = []
    if (title !== row.title) changes.push(`标题：${row.title} → ${title}`)
    if ((input.summary ?? row.summary) !== row.summary) changes.push('更新了需求描述')
    if (versionLabel !== row.version_label) changes.push(`版本：${row.version_label} → ${versionLabel}`)
    if ((input.priority ?? row.priority) !== row.priority) changes.push(`优先级：${row.priority} → ${input.priority ?? row.priority}`)
    if ((input.refineStatus ?? row.refine_status) !== row.refine_status) changes.push(`完善状态：${row.refine_status} → ${input.refineStatus ?? row.refine_status}`)
    if ((input.deliveryStatus ?? row.delivery_status) !== row.delivery_status) changes.push(`交付状态：${row.delivery_status} → ${input.deliveryStatus ?? row.delivery_status}`)
    if ((input.designStatus ?? row.design_status ?? '待确认') !== (row.design_status || '待确认')) changes.push('更新了设计状态')
    this.db.prepare(`
      UPDATE requirements
      SET title = ?, summary = ?, version_label = ?, version_id = ?, business_unit_id = ?, priority = ?,
          refine_status = ?, delivery_status = ?, design_status = ?, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      input.summary ?? row.summary,
      versionLabel,
      version?.id ?? row.version_id,
      businessUnitId,
      input.priority ?? row.priority,
      input.refineStatus ?? row.refine_status,
      input.deliveryStatus ?? row.delivery_status,
      input.designStatus ?? row.design_status ?? '待确认',
      new Date().toISOString(),
      requirementId
    )
    if (changes.length) this.insertRequirementHistory(requirementId, '变更', changes.join('；'))
    return this.getRequirementDetail(requirementId)
  }

  deleteRequirement(requirementId: string): void {
    const row = this.db.prepare('SELECT id FROM requirements WHERE id = ?').get(requirementId)
    if (!row) throw new Error('需求不存在')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM requirement_points WHERE requirement_id = ?').run(requirementId)
      this.db.prepare('DELETE FROM requirement_documents WHERE requirement_id = ?').run(requirementId)
      this.db.prepare('DELETE FROM requirements WHERE id = ?').run(requirementId)
    })()
  }

  updateRequirementPoint(pointId: string, input: { title?: string; detail?: string; status?: string }): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirement_points WHERE id = ?').get(pointId) as RequirementPointRow | undefined
    if (!row) throw new Error('需求点不存在')
    const title = (input.title ?? row.title).trim()
    if (!title) throw new Error('需求点标题不能为空')
    this.db.prepare('UPDATE requirement_points SET title = ?, detail = ?, status = ? WHERE id = ?').run(title, input.detail ?? row.detail, input.status ?? row.status, pointId)
    this.db.prepare('UPDATE requirements SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), row.requirement_id)
    return this.getRequirementDetail(row.requirement_id)
  }

  deleteRequirementPoint(pointId: string): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirement_points WHERE id = ?').get(pointId) as RequirementPointRow | undefined
    if (!row) throw new Error('需求点不存在')
    this.db.prepare('DELETE FROM requirement_points WHERE id = ?').run(pointId)
    this.db.prepare('UPDATE requirements SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), row.requirement_id)
    return this.getRequirementDetail(row.requirement_id)
  }

  getRequirementIdByPoint(pointId: string): string {
    const row = this.db.prepare('SELECT requirement_id FROM requirement_points WHERE id = ?').get(pointId) as { requirement_id: string } | undefined
    return row?.requirement_id || ''
  }

  setRequirementDocument(requirementId: string, documentId: string, linked: boolean): RequirementDetail {
    const requirement = this.db.prepare('SELECT project_id FROM requirements WHERE id = ?').get(requirementId) as { project_id: string } | undefined
    if (!requirement) throw new Error('需求不存在')
    const document = this.db.prepare('SELECT project_id FROM documents WHERE id = ?').get(documentId) as { project_id: string } | undefined
    if (!document || document.project_id !== requirement.project_id) throw new Error('文档不存在或不属于当前项目')
    if (linked) {
      this.db.prepare('INSERT OR IGNORE INTO requirement_documents (requirement_id, document_id, created_at) VALUES (?, ?, ?)').run(requirementId, documentId, new Date().toISOString())
    } else {
      this.db.prepare('DELETE FROM requirement_documents WHERE requirement_id = ? AND document_id = ?').run(requirementId, documentId)
    }
    return this.getRequirementDetail(requirementId)
  }

  saveRequirementDesign(
    requirementId: string,
    input: {
      designFlow?: string
      designNote?: string
      designLogic?: string
      designImpacts?: Array<{ dimension: string; detail: string; status: string }>
      designFlows?: string[]
      designStatus?: string
    }
  ): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(requirementId) as RequirementRow | undefined
    if (!row) throw new Error('需求不存在')
    const flowText = input.designFlow === undefined ? (row.design_flow || '') : input.designFlow.trim()
    const flows = input.designFlows === undefined
      ? flowText.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean)
      : input.designFlows.map((item) => item.trim()).filter(Boolean)
    const impacts = input.designImpacts === undefined
      ? safeJsonValueArray(row.design_impacts_json).map((item) => {
        const impact = item as { dimension?: string; detail?: string; status?: string }
        return { dimension: impact.dimension || '', detail: impact.detail || '', status: impact.status || '待确认' }
      })
      : input.designImpacts.map((item) => ({
        dimension: item.dimension.trim(),
        detail: item.detail.trim(),
        status: (item.status || '待确认').trim()
      }))
    this.db.prepare(`
      UPDATE requirements
      SET design_flow = ?, design_note = ?, design_logic = ?, design_impacts_json = ?, design_flows_json = ?, design_status = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.designFlows !== undefined && input.designFlow === undefined ? flows.join(' → ') : flowText,
      input.designNote === undefined ? (row.design_note || '') : input.designNote.trim(),
      input.designLogic === undefined ? (row.design_logic || '') : input.designLogic.trim(),
      JSON.stringify(impacts),
      JSON.stringify(flows),
      input.designStatus || row.design_status || '待确认',
      new Date().toISOString(),
      requirementId
    )
    this.insertRequirementHistory(requirementId, '设计', '保存了需求设计、影响范围与关键流程')
    return this.getRequirementDetail(requirementId)
  }

  confirmRequirementDesign(requirementId: string): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(requirementId) as RequirementRow | undefined
    if (!row) throw new Error('需求不存在')
    this.db.prepare(`
      UPDATE requirements SET design_status = '已确认', refine_status = CASE WHEN refine_status = '已完善' THEN refine_status ELSE '已完善' END, updated_at = ? WHERE id = ?
    `).run(new Date().toISOString(), requirementId)
    this.insertRequirementHistory(requirementId, '设计确认', '需求设计已确认')
    return this.getRequirementDetail(requirementId)
  }

  saveRequirementPlan(requirementId: string, input: { effortHours: number; actualHours: number; dueDate: string; deliveryNote: string }): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(requirementId) as RequirementRow | undefined
    if (!row) throw new Error('需求不存在')
    this.db.prepare('UPDATE requirements SET effort_hours = ?, actual_hours = ?, due_date = ?, delivery_note = ?, updated_at = ? WHERE id = ?').run(
      Math.max(0, Number(input.effortHours) || 0),
      Math.max(0, Number(input.actualHours) || 0),
      input.dueDate.trim(),
      input.deliveryNote.trim(),
      new Date().toISOString(),
      requirementId
    )
    this.insertRequirementHistory(requirementId, '交付', `更新工时与交付：预计 ${Math.max(0, Number(input.effortHours) || 0)}h / 实际 ${Math.max(0, Number(input.actualHours) || 0)}h`)
    return this.getRequirementDetail(requirementId)
  }

  saveRequirementPrototype(
    requirementId: string,
    input: { draft: string; pages: Array<{ id?: string; title: string; description: string }> }
  ): RequirementDetail {
    const row = this.db.prepare('SELECT * FROM requirements WHERE id = ?').get(requirementId) as RequirementRow | undefined
    if (!row) throw new Error('需求不存在')
    const pages = input.pages.map((page, index) => ({
      id: page.id || `page-${index + 1}`,
      title: page.title || `页面 ${index + 1}`,
      description: page.description || ''
    }))
    this.db.prepare('UPDATE requirements SET prototype_draft = ?, prototype_pages_json = ?, updated_at = ? WHERE id = ?').run(
      input.draft.trim(),
      JSON.stringify(pages),
      new Date().toISOString(),
      requirementId
    )
    this.insertRequirementHistory(requirementId, '原型', `更新了原型草稿与 ${pages.length} 个页面`)
    return this.getRequirementDetail(requirementId)
  }

  appendRequirementHistory(requirementId: string, kind: string, content: string): RequirementDetail {
    const row = this.db.prepare('SELECT id FROM requirements WHERE id = ?').get(requirementId)
    if (!row) throw new Error('需求不存在')
    const clean = content.trim()
    if (!clean) throw new Error('记录内容不能为空')
    this.insertRequirementHistory(requirementId, kind || '澄清', clean)
    this.db.prepare('UPDATE requirements SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), requirementId)
    return this.getRequirementDetail(requirementId)
  }

  getVersionPrototype(versionId: string): { versionId: string; html: string; screens: string[]; screenModels: ScreenModel[]; generatedAt: string } | null {
    const row = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(versionId) as VersionRow | undefined
    if (!row?.prototype_html) return null
    const meta = safeJsonValue(row.prototype_meta_json || null) as { screens?: unknown; screenModels?: unknown } | undefined
    const screens = Array.isArray(meta?.screens)
      ? meta.screens.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : []
    const screenModels = Array.isArray(meta?.screenModels)
      ? meta.screenModels.filter((item): item is ScreenModel => Boolean(item) && typeof item === 'object' && 'type' in (item as Record<string, unknown>))
      : []
    return {
      versionId,
      html: row.prototype_html,
      screens,
      screenModels,
      generatedAt: row.prototype_generated_at || ''
    }
  }

  private mergePrototypeScreens(...groups: ScreenModel[][]): ScreenModel[] {
    const merged: ScreenModel[] = []
    let hasLogin = false
    for (const group of groups) {
      for (const screen of group) {
        if (screen.type === 'login') {
          if (hasLogin) continue
          hasLogin = true
        }
        merged.push({ ...screen, id: `screen-${merged.length + 1}` })
      }
    }
    return merged.map((screen, index) => ({ ...screen, id: `screen-${index + 1}` }))
  }

  generateRequirementPrototype(requirementId: string, options: { incremental?: boolean } = {}): RequirementDetail {
    const detail = this.getRequirementDetail(requirementId)
    const versions = this.listVersions(detail.projectId)
    const version = detail.versionId
      ? versions.find((item) => item.id === detail.versionId)
      : versions.find((item) => item.label === detail.versionLabel)
    if (!version) throw new Error('需求所属版本不存在')
    const scopedRepositories = this.listCodeRepositoryViews(detail.projectId, version.businessUnitId)
      .filter((item) => item.enabled && item.index)
    const aggregatedDesign = aggregateDesignProfile(scopedRepositories)
    const requirementText = [
      detail.title,
      detail.summary,
      detail.designLogic,
      detail.designNote,
      detail.designFlows.join(' '),
      detail.points.map((point) => `${point.title} ${point.detail}`).join(' ')
    ].join(' ')
    const references = buildPrototypeReferences(requirementText, scopedRepositories, 3)
    const designContext = {
      framework: aggregatedDesign.sources.map((item) => item.framework).find(Boolean),
      uiLibrary: aggregatedDesign.sources.map((item) => item.uiLibrary).find(Boolean),
      brandColor: aggregatedDesign.profile.primaryColor,
      profile: aggregatedDesign.profile,
      references,
      sourceRepositories: aggregatedDesign.sources
    }
    const versionRequirements = this.listRequirements(detail.projectId)
      .filter((item) => item.versionId ? item.versionId === version.id : item.versionLabel === version.label)
    const versionDetails = versionRequirements.map((item) => this.getRequirementDetail(item.id))
    const existing = this.getVersionPrototype(version.id)
    let screens: ScreenModel[]
    if (options.incremental && existing?.html && existing.screenModels.length) {
      const ownScreens = generateRequirementScreens(detail, false)
      const otherScreens = existing.screenModels.filter((screen) => screen.requirementId !== requirementId)
      screens = this.mergePrototypeScreens(otherScreens, ownScreens)
    } else {
      const groups = versionDetails.map((item) => generateRequirementScreens(item, false))
      screens = this.mergePrototypeScreens(...groups)
      if (!screens.length && versionDetails.length) {
        screens = generateRequirementScreens(versionDetails[0], true)
      }
    }
    if (!screens.length) screens = generateRequirementScreens(detail, true)
    const approvalDetail: RequirementDetail = {
      ...detail,
      title: `${version.label} 版本原型`,
      summary: versionDetails.map((item) => item.title).join('、').slice(0, 300) || detail.summary,
      designLogic: versionDetails.map((item) => item.designLogic).filter(Boolean).join('；').slice(0, 1000),
      designFlows: versionDetails.flatMap((item) => item.designFlows),
      designFlow: versionDetails.map((item) => item.designFlow).filter(Boolean).join('；')
    }
    const generated = renderPrototypeFromScreens(screens, `${version.label} 版本原型`, approvalDetail, designContext)
    const annotationsEnabled = this.getSetting(`prototype_annotations:${detail.projectId}`) === '1'
    const finalPrototypeHtml = annotationsEnabled
      ? injectPrototypeAnnotations(generated.html, buildVersionPrototypeAnnotations(screens, versionDetails, this.getPrd(detail.projectId, version.id)))
      : generated.html
    const meta = {
      screens: generated.screens,
      screenModels: screens,
      requirementIds: versionRequirements.map((item) => item.id),
      mode: options.incremental ? 'incremental' : 'full',
      devices: ['pc', 'mobile'],
      annotationsEnabled,
      design: generated.design
    }
    this.db.prepare(`
      UPDATE versions SET prototype_html = ?, prototype_meta_json = ?, prototype_generated_at = ? WHERE id = ?
    `).run(finalPrototypeHtml, JSON.stringify(meta), generated.generatedAt, version.id)
    const designNote = generated.design?.sourceRepositories.length
      ? `；已参考 ${generated.design.sourceRepositories.map((item) => item.name).join('、')} 的前端风格并完成 ${generated.design.iterations.length} 轮自检迭代（${generated.design.finalScore} 分）`
      : ''
    this.insertRequirementHistory(
      requirementId,
      '原型',
      options.incremental
        ? `在版本原型基础上新增当前需求的原型页面，不覆盖其他需求的设计范围${designNote}`
        : `生成版本 ${version.label} 版本级原型，聚合全部需求的设计范围${designNote}`
    )
    for (const item of versionRequirements) {
      this.syncRequirementPrototypeDocument(item.id, generated.screens)
    }
    return this.getRequirementDetail(requirementId)
  }

  getRequirementPrototypeScreens(requirementId: string): string[] {
    const row = this.db.prepare('SELECT version_id, prototype_meta_json FROM requirements WHERE id = ?').get(requirementId) as { version_id: string | null; prototype_meta_json: string | null } | undefined
    if (row?.version_id) {
      const versionPrototype = this.getVersionPrototype(row.version_id)
      if (versionPrototype?.screens.length) return versionPrototype.screens
    }
    const meta = safeJsonValue(row?.prototype_meta_json || null) as { screens?: unknown } | undefined
    return Array.isArray(meta?.screens)
      ? meta.screens.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : []
  }

  listPrototypeSummaries(projectId?: string, versionLabel?: string): PrototypeSummary[] {
    const rows = this.db.prepare(`
      SELECT v.id AS version_id, v.project_id, p.name AS project_name, v.label, v.prototype_generated_at, v.prototype_meta_json,
        (SELECT r.id FROM requirements r WHERE r.project_id = v.project_id AND r.version_id = v.id ORDER BY r.created_at ASC, r.rowid ASC LIMIT 1) AS requirement_id,
        (SELECT COUNT(*) FROM requirement_points rp JOIN requirements r ON r.id = rp.requirement_id WHERE r.project_id = v.project_id AND r.version_id = v.id) AS point_count
      FROM versions v
      JOIN projects p ON p.id = v.project_id
      WHERE v.prototype_html <> ''
        AND (? IS NULL OR v.project_id = ?)
        AND (? IS NULL OR v.label = ?)
      ORDER BY v.prototype_generated_at DESC, v.rowid DESC
    `).all(projectId || null, projectId || null, versionLabel || null, versionLabel || null) as Array<{
      version_id: string
      project_id: string
      project_name: string
      label: string
      requirement_id: string | null
      prototype_generated_at: string
      prototype_meta_json: string | null
      point_count: number
    }>
    return rows.filter((row) => row.requirement_id).map((row) => {
      let screenCount = 0
      try {
        const meta = JSON.parse(row.prototype_meta_json || '{}') as { screens?: unknown }
        screenCount = Array.isArray(meta.screens) ? meta.screens.length : 0
      } catch {
        screenCount = 0
      }
      return {
        id: row.requirement_id as string,
        projectId: row.project_id,
        projectName: row.project_name,
        requirementTitle: `版本 ${row.label} 原型`,
        versionLabel: row.label,
        generatedAt: row.prototype_generated_at,
        screenCount,
        pointCount: row.point_count
      }
    })
  }

  private upsertGeneratedDocument(projectId: string, input: {
    type: string
    title: string
    content: string
    status?: string
    versionId?: string | null
    businessUnitId?: string | null
    uniqueByTitle?: boolean
    enabled?: boolean
  }): DocumentSummary {
    const context = this.resolveDocumentContext(projectId, {
      businessUnitId: input.businessUnitId || null,
      versionId: input.versionId || null
    })
    const documents = this.listDocuments(projectId)
    let existing = documents.find((doc) => (
      doc.type === input.type
      && doc.versionId === context.versionId
      && (!input.uniqueByTitle || doc.title === input.title)
    ))
    if (!existing) {
      existing = documents.find((doc) => doc.type === input.type && !doc.versionId && doc.title === input.title)
    }
    if (existing) {
      const status = input.status || '草稿'
      if (
        existing.title === input.title
        && existing.content === input.content
        && existing.status === status
        && existing.folderId === context.folderId
        && existing.businessUnitId === context.businessUnitId
        && existing.versionId === context.versionId
      ) {
        return existing
      }
      return this.updateDocument(existing.id, {
        title: input.title,
        content: input.content,
        status,
        folderId: context.folderId,
        businessUnitId: context.businessUnitId,
        versionId: context.versionId
      })
    }
    return this.createDocument(projectId, {
      title: input.title,
      type: input.type,
      content: input.content,
      status: input.status || '草稿',
      folderId: context.folderId,
      businessUnitId: context.businessUnitId,
      versionId: context.versionId,
      enabled: input.enabled === true
    })
  }

  private syncRequirementPrototypeDocument(requirementId: string, screensOverride?: string[]): DocumentSummary {
    const detail = this.getRequirementDetail(requirementId)
    const metaRow = this.db
      .prepare('SELECT project_id, version_id, business_unit_id, prototype_meta_json, prototype_generated_at FROM requirements WHERE id = ?')
      .get(requirementId) as { project_id: string; version_id: string | null; business_unit_id: string | null; prototype_meta_json: string | null; prototype_generated_at: string | null } | undefined
    const meta = safeJsonValue(metaRow?.prototype_meta_json || null) as { screens?: unknown } | undefined
    const storedScreens = Array.isArray(meta?.screens)
      ? meta.screens.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : []
    const screens = screensOverride && screensOverride.length ? screensOverride : storedScreens
    const flows = detail.designFlows.length
      ? detail.designFlows
      : detail.designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean)
    const lines = [
      `# 需求原型：${detail.title}`,
      '',
      `> 需求 ${detail.id.toUpperCase()} · ${detail.versionLabel}${detail.prototypeGeneratedAt ? ` · 原型生成于 ${new Date(detail.prototypeGeneratedAt).toLocaleString('zh-CN')}` : ''}`,
      '',
      '## 页面清单',
      ''
    ]
    if (screens.length) {
      lines.push(...screens.map((screen) => `- ${screen}`))
    } else if (detail.prototypePages.length) {
      lines.push(...detail.prototypePages.map((page) => `- **${page.title}**：${page.description || '暂无说明'}`))
    } else {
      lines.push('- 暂无页面')
    }
    if (flows.length) {
      lines.push('', '## 关键流程', '', ...flows.map((flow, index) => `${index + 1}. ${flow}`))
    }
    if (detail.designLogic) {
      lines.push('', '## 设计逻辑', '', detail.designLogic)
    }
    if (!detail.prototypeHtml && !screens.length && detail.prototypeDraft) {
      lines.push('', '## 原型草稿', '', detail.prototypeDraft)
    }
    const content = lines.join('\n')
    let versionId = metaRow?.version_id || null
    if (!versionId) {
      const version = this.db.prepare('SELECT id FROM versions WHERE project_id = ? AND label = ? ORDER BY rowid DESC LIMIT 1').get(detail.projectId, detail.versionLabel) as { id: string } | undefined
      versionId = version?.id || null
    }
    return this.upsertGeneratedDocument(detail.projectId, {
      type: '原型',
      title: `需求原型：${detail.title}`,
      content,
      status: '草稿',
      versionId,
      businessUnitId: metaRow?.business_unit_id || detail.businessUnitId || null,
      uniqueByTitle: true
    })
  }

  private insertRequirementHistory(requirementId: string, kind: string, content: string): void {
    this.db.prepare(`
      INSERT INTO requirement_history (id, requirement_id, kind, content, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(nextId('rh'), requirementId, kind, content, new Date().toISOString())
  }

  listDocuments(projectId: string): DocumentSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM documents WHERE project_id = ? ORDER BY rowid ASC')
      .all(projectId) as DocumentRow[]
    return rows.map((row) => this.toDocumentSummary(row))
  }

  createDocument(projectId: string, input: {
    title: string
    type: string
    content: string
    folderId?: string | null
    status?: string
    filePath?: string
    mimeType?: string
    enabled?: boolean
    businessUnitId?: string | null
    versionId?: string | null
    autoClassify?: boolean
  }): DocumentSummary {
    const title = input.title.trim()
    if (!title) throw new Error('文档标题不能为空')
    const content = input.content.trim()
    let folderId = input.folderId || null
    let businessUnitId = input.businessUnitId || null
    let versionId = input.versionId || null
    if (input.autoClassify || businessUnitId || versionId) {
      const context = this.resolveDocumentContext(projectId, { businessUnitId, versionId })
      folderId = input.autoClassify ? context.folderId : (folderId || context.folderId)
      businessUnitId = context.businessUnitId
      versionId = context.versionId
    } else if (folderId) {
      this.assertFolder(projectId, folderId)
    }
    const now = new Date().toISOString()
    const id = nextId('doc')
    const size = `${Math.max(0.1, content.length / 1024).toFixed(1)} KB`
    const enabled = input.enabled === true ? 1 : 0
    this.db.prepare(`
      INSERT INTO documents (id, project_id, title, type, status, updated_at, size, content, folder_id, enabled, file_path, mime_type, business_unit_id, version_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, title, input.type || '项目', input.status || '草稿', '刚刚', size, content || '（空白文档）', folderId, enabled, input.filePath || null, input.mimeType || null, businessUnitId, versionId, now)
    const row = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow
    this.recordDocumentVersion(row, 'create')
    return this.toDocumentSummary(row)
  }

  private toDocumentSummary(row: DocumentRow): DocumentSummary {
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      type: row.type,
      status: row.status,
      updatedAt: row.updated_at,
      size: row.size,
      content: row.content,
      folderId: row.folder_id || null,
      enabled: row.enabled !== 0,
      filePath: row.file_path || undefined,
      mimeType: row.mime_type || undefined,
      businessUnitId: row.business_unit_id || null,
      versionId: row.version_id || null
    }
  }

  private assertFolder(projectId: string, folderId: string): void {
    const folder = this.db.prepare('SELECT id FROM document_folders WHERE id = ? AND project_id = ?').get(folderId, projectId)
    if (!folder) throw new Error('文件夹不存在')
  }

  private defaultVersionLabel(projectId: string): string {
    let index = 1
    while (this.db.prepare('SELECT id FROM versions WHERE project_id = ? AND label = ?').get(projectId, `v0.${index}`)) {
      index += 1
    }
    return `v0.${index}`
  }

  private ensureFolder(projectId: string, parentId: string | null, name: string): string {
    const row = parentId
      ? this.db.prepare('SELECT id FROM document_folders WHERE project_id = ? AND parent_id = ? AND name = ? ORDER BY rowid ASC LIMIT 1').get(projectId, parentId, name) as { id: string } | undefined
      : this.db.prepare('SELECT id FROM document_folders WHERE project_id = ? AND parent_id IS NULL AND name = ? ORDER BY rowid ASC LIMIT 1').get(projectId, name) as { id: string } | undefined
    if (row) return row.id
    const id = nextId('folder')
    const now = new Date().toISOString()
    const parent = parentId || null
    const max = this.db.prepare('SELECT COALESCE(MAX(position), -1) AS max_position FROM document_folders WHERE project_id = ? AND parent_id IS ?').get(projectId, parent) as { max_position: number }
    this.db.prepare(`
      INSERT INTO document_folders (id, project_id, parent_id, name, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, parent, name, max.max_position + 1, now, now)
    return id
  }

  private resolveDocumentContext(
    projectId: string,
    input: { businessUnitId?: string | null; versionId?: string | null } = {}
  ): { businessUnitId: string; versionId: string; folderId: string; unitName: string; versionLabel: string } {
    const project = this.db.prepare('SELECT id, current_version_id FROM projects WHERE id = ?').get(projectId) as { id: string; current_version_id: string | null } | undefined
    if (!project) throw new Error('项目不存在')
    let version: VersionRow | undefined
    if (input.versionId) {
      version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(input.versionId, projectId) as VersionRow | undefined
    }
    if (!version && input.businessUnitId) {
      const unit = this.db.prepare('SELECT id FROM business_units WHERE id = ? AND project_id = ?').get(input.businessUnitId, projectId)
      if (!unit) throw new Error('业务单元不存在')
      if (project.current_version_id) {
        const current = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(project.current_version_id, projectId) as VersionRow | undefined
        if (current && current.business_unit_id === input.businessUnitId) version = current
      }
      if (!version) {
        version = this.db.prepare('SELECT * FROM versions WHERE project_id = ? AND business_unit_id = ? ORDER BY rowid DESC LIMIT 1').get(projectId, input.businessUnitId) as VersionRow | undefined
      }
      if (!version) {
        const created = this.createVersion(projectId, {
          label: this.defaultVersionLabel(projectId),
          summary: '默认版本（自动创建）',
          businessUnitId: input.businessUnitId
        })
        version = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(created.id) as VersionRow | undefined
      }
    }
    if (!version && project.current_version_id) {
      version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(project.current_version_id, projectId) as VersionRow | undefined
    }
    if (!version) {
      version = this.db.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY rowid DESC LIMIT 1').get(projectId) as VersionRow | undefined
    }
    if (!version) {
      let unit = this.db.prepare('SELECT * FROM business_units WHERE project_id = ? ORDER BY rowid ASC LIMIT 1').get(projectId) as BusinessUnitRow | undefined
      if (!unit) {
        const createdUnit = this.createBusinessUnit(projectId, {
          name: '主业务单元',
          description: '项目默认业务单元',
          owner: '我',
          status: '进行中'
        })
        unit = this.db.prepare('SELECT * FROM business_units WHERE id = ?').get(createdUnit.id) as BusinessUnitRow | undefined
      }
      if (!unit) throw new Error('无法创建默认业务单元')
      const created = this.createVersion(projectId, {
        label: this.defaultVersionLabel(projectId),
        summary: '默认版本（自动创建）',
        businessUnitId: unit.id
      })
      version = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(created.id) as VersionRow | undefined
    }
    if (!version) throw new Error('无法创建默认版本')
    if (!project.current_version_id) {
      this.db.prepare('UPDATE projects SET current_version_id = ?, updated_at = ? WHERE id = ?').run(version.id, new Date().toISOString(), projectId)
    }
    const unit = this.db.prepare('SELECT * FROM business_units WHERE id = ?').get(version.business_unit_id) as BusinessUnitRow | undefined
    const unitName = unit?.name || '主业务单元'
    const unitFolderId = this.ensureFolder(projectId, null, unitName)
    const versionFolderId = this.ensureFolder(projectId, unitFolderId, version.label)
    return {
      businessUnitId: version.business_unit_id,
      versionId: version.id,
      folderId: versionFolderId,
      unitName,
      versionLabel: version.label
    }
  }

  updateDocument(
    documentId: string,
    input: { title?: string; type?: string; status?: string; content?: string; folderId?: string | null; enabled?: boolean; businessUnitId?: string | null; versionId?: string | null }
  ): DocumentSummary {
    const row = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId) as DocumentRow | undefined
    if (!row) throw new Error('文档不存在')
    const title = (input.title ?? row.title).trim()
    if (!title) throw new Error('文档标题不能为空')
    const content = input.content ?? row.content
    if (input.folderId) this.assertFolder(row.project_id, input.folderId)
    const size = `${Math.max(0.1, content.length / 1024).toFixed(1)} KB`
    this.db.prepare(`
      UPDATE documents
      SET title = ?, type = ?, status = ?, content = ?, size = ?, folder_id = ?, enabled = ?, business_unit_id = ?, version_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      input.type ?? row.type,
      input.status ?? row.status,
      content,
      size,
      input.folderId === undefined ? row.folder_id : input.folderId,
      input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0,
      input.businessUnitId === undefined ? row.business_unit_id : input.businessUnitId,
      input.versionId === undefined ? row.version_id : input.versionId,
      '刚刚',
      documentId
    )
    const next = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId) as DocumentRow
    this.recordDocumentVersion(next, 'update')
    return this.toDocumentSummary(next)
  }

  deleteDocument(documentId: string): void {
    const row = this.db.prepare('SELECT id FROM documents WHERE id = ?').get(documentId)
    if (!row) throw new Error('文档不存在')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM requirement_documents WHERE document_id = ?').run(documentId)
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(documentId)
    })()
  }

  private recordDocumentVersion(row: DocumentRow, source: string): void {
    const max = this.db.prepare('SELECT COALESCE(MAX(version_no), 0) AS max_version FROM document_versions WHERE document_id = ?').get(row.id) as { max_version: number }
    this.db.prepare(`
      INSERT INTO document_versions (id, project_id, document_id, version_no, title, type, status, content, folder_id, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nextId('docv'), row.project_id, row.id, max.max_version + 1, row.title, row.type, row.status, row.content, row.folder_id || null, source, new Date().toISOString())
  }

  listDocumentVersions(documentId: string): DocumentRevision[] {
    const rows = this.db.prepare('SELECT * FROM document_versions WHERE document_id = ? ORDER BY version_no DESC').all(documentId) as Array<{
      id: string
      document_id: string
      version_no: number
      title: string
      type: string
      status: string
      content: string
      source: string
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      documentId: row.document_id,
      versionNo: row.version_no,
      title: row.title,
      type: row.type,
      status: row.status,
      content: row.content,
      source: row.source,
      createdAt: row.created_at
    }))
  }

  restoreDocumentVersion(revisionId: string): DocumentSummary {
    const row = this.db.prepare('SELECT * FROM document_versions WHERE id = ?').get(revisionId) as {
      project_id: string
      document_id: string
      title: string
      type: string
      status: string
      content: string
      folder_id: string | null
    } | undefined
    if (!row) throw new Error('文档历史版本不存在')
    const now = new Date().toISOString()
    this.db.prepare(`
      UPDATE documents SET title = ?, type = ?, status = ?, content = ?, size = ?, folder_id = ?, updated_at = ? WHERE id = ?
    `).run(
      row.title,
      row.type,
      row.status,
      row.content,
      `${Math.max(0.1, row.content.length / 1024).toFixed(1)} KB`,
      row.folder_id,
      '刚刚',
      row.document_id
    )
    const next = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(row.document_id) as DocumentRow
    this.recordDocumentVersion(next, 'restore')
    return this.toDocumentSummary(next)
  }

  listDocumentFolders(projectId: string): DocumentFolder[] {
    const rows = this.db
      .prepare('SELECT * FROM document_folders WHERE project_id = ? ORDER BY position ASC, rowid ASC')
      .all(projectId) as DocumentFolderRow[]
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      parentId: row.parent_id || null,
      name: row.name
    }))
  }

  createDocumentFolder(projectId: string, input: { name: string; parentId?: string | null }): DocumentFolder {
    const name = input.name.trim()
    if (!name) throw new Error('文件夹名称不能为空')
    const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
    if (!project) throw new Error('项目不存在')
    if (input.parentId) this.assertFolder(projectId, input.parentId)
    const now = new Date().toISOString()
    const id = nextId('folder')
    const max = this.db.prepare('SELECT COALESCE(MAX(position), -1) AS max_position FROM document_folders WHERE project_id = ? AND parent_id IS ?').get(projectId, input.parentId || null) as { max_position: number }
    this.db.prepare(`
      INSERT INTO document_folders (id, project_id, parent_id, name, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, input.parentId || null, name, max.max_position + 1, now, now)
    return { id, projectId, parentId: input.parentId || null, name }
  }

  updateDocumentFolder(folderId: string, input: { name?: string; parentId?: string | null }): DocumentFolder {
    const row = this.db.prepare('SELECT * FROM document_folders WHERE id = ?').get(folderId) as DocumentFolderRow | undefined
    if (!row) throw new Error('文件夹不存在')
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('文件夹名称不能为空')
    const parentId = input.parentId === undefined ? (row.parent_id || null) : input.parentId
    if (parentId) {
      if (parentId === folderId) throw new Error('文件夹不能移动到自身')
      this.assertFolder(row.project_id, parentId)
      let cursor: string | null = parentId
      while (cursor) {
        const current = this.db.prepare('SELECT parent_id FROM document_folders WHERE id = ?').get(cursor) as { parent_id: string | null } | undefined
        if (!current) break
        if (current.parent_id === folderId) throw new Error('文件夹不能移动到自身的子目录')
        cursor = current.parent_id
      }
    }
    this.db.prepare('UPDATE document_folders SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?').run(name, parentId, new Date().toISOString(), folderId)
    return { id: row.id, projectId: row.project_id, parentId, name }
  }

  deleteDocumentFolder(folderId: string): void {
    const row = this.db.prepare('SELECT * FROM document_folders WHERE id = ?').get(folderId) as DocumentFolderRow | undefined
    if (!row) throw new Error('文件夹不存在')
    this.db.transaction(() => {
      this.db.prepare('UPDATE document_folders SET parent_id = ? WHERE parent_id = ?').run(row.parent_id || null, folderId)
      this.db.prepare('UPDATE documents SET folder_id = ? WHERE folder_id = ?').run(row.parent_id || null, folderId)
      this.db.prepare('DELETE FROM document_folders WHERE id = ?').run(folderId)
    })()
  }

  moveDocumentFolder(folderId: string, parentId: string | null, targetIndex?: number): DocumentFolder[] {
    const row = this.db.prepare('SELECT * FROM document_folders WHERE id = ?').get(folderId) as DocumentFolderRow | undefined
    if (!row) throw new Error('文件夹不存在')
    if (parentId) {
      if (parentId === folderId) throw new Error('文件夹不能移动到自身')
      this.assertFolder(row.project_id, parentId)
      let cursor: string | null = parentId
      while (cursor) {
        const current = this.db.prepare('SELECT parent_id FROM document_folders WHERE id = ?').get(cursor) as { parent_id: string | null } | undefined
        if (!current) break
        if (current.parent_id === folderId) throw new Error('文件夹不能移动到自身的子目录')
        cursor = current.parent_id
      }
    }
    this.db.transaction(() => {
      const siblings = (this.db.prepare('SELECT id FROM document_folders WHERE project_id = ? AND parent_id IS ? AND id <> ? ORDER BY position ASC, rowid ASC').all(row.project_id, parentId, folderId) as Array<{ id: string }>).map((item) => item.id)
      const index = targetIndex === undefined ? siblings.length : Math.max(0, Math.min(siblings.length, Math.round(targetIndex)))
      siblings.splice(index, 0, folderId)
      this.db.prepare('UPDATE document_folders SET parent_id = ?, updated_at = ? WHERE id = ?').run(parentId, new Date().toISOString(), folderId)
      siblings.forEach((id, position) => this.db.prepare('UPDATE document_folders SET position = ? WHERE id = ?').run(position, id))
      if ((row.parent_id || null) !== parentId) {
        const oldSiblings = this.db.prepare('SELECT id FROM document_folders WHERE project_id = ? AND parent_id IS ? ORDER BY position ASC, rowid ASC').all(row.project_id, row.parent_id || null) as Array<{ id: string }>
        oldSiblings.forEach((item, position) => this.db.prepare('UPDATE document_folders SET position = ? WHERE id = ?').run(position, item.id))
      }
    })()
    return this.listDocumentFolders(row.project_id)
  }

  getPrd(projectId: string, versionId: string): PrdDocument | null {
    const row = this.db
      .prepare('SELECT * FROM prd_documents WHERE project_id = ? AND version_id = ?')
      .get(projectId, versionId) as PrdRow | undefined
    if (!row) return null
    return {
      id: row.id,
      projectId: row.project_id,
      versionId: row.version_id,
      title: row.title,
      version: row.version,
      updatedAt: row.updated_at,
      sections: safeJsonValueArray(row.sections_json).map((item, index) => {
        const section = typeof item === 'string'
          ? { id: `s-${index}`, title: `章节 ${index + 1}`, body: item }
          : item as { id?: string; title?: string; body?: string }
        return {
          id: section.id || `s-${index}`,
          title: section.title || `章节 ${index + 1}`,
          body: section.body || ''
        }
      }),
      screenshots: safeJsonValueArray(row.screenshots_json)
        .filter((item): item is PrdScreenshot => Boolean(item) && typeof item === 'object')
    }
  }

  generatePrd(projectId: string, versionId: string, template = 'standard'): PrdDocument {
    const existing = this.getPrd(projectId, versionId)
    if (existing) this.recordPrdRevision(projectId, versionId, 'before-update')
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(versionId, projectId) as VersionRow | undefined
    if (!version) throw new Error('版本不存在')
    const requirements = this.listRequirements(projectId).filter((requirement) => requirement.versionLabel === version.label)
    const brp = this.getBrp(projectId, versionId) || this.generateBrp(projectId, versionId)
    const brpBody = brp.content.replace(/^# .*\n+/, '').trim().slice(0, 5000) || '当前版本尚未生成 BRP。'
    const pageLines: string[] = []
    if (requirements.length) {
      const firstRequirement = requirements[0]
      let versionPrototype = this.getVersionPrototype(version.id)
      if (!versionPrototype?.html || !versionPrototype.html.includes('interactive-prototype-v2')) {
        this.generateRequirementPrototype(firstRequirement.id)
        versionPrototype = this.getVersionPrototype(version.id)
      }
      const screens = this.getRequirementPrototypeScreens(firstRequirement.id)
      pageLines.push(`### 版本 ${version.label} 原型（聚合全部需求设计范围）`)
      pageLines.push(`包含需求：${requirements.map((requirement) => requirement.title).join('、')}`)
      if (screens.length) {
        pageLines.push(...screens.map((screen, index) => `${index + 1}. ${screen}`))
      } else {
        pageLines.push('- 原型尚未生成页面')
      }
    }
    const existingForPrd = this.getExistingFunctionalitySnapshot(projectId, {
      businessUnitId: version.business_unit_id,
      text: requirements.map((item) => `${item.title} ${item.summary}`).join(' ')
    })
    const existingPrdBody = [
      '### 已有功能与原逻辑对照',
      existingForPrd.summary.slice(0, 2400),
      existingForPrd.matches.length ? `相关已有功能：${existingForPrd.matches.slice(0, 8).map((match) => describeExistingFeatureMatch(match)).join('；')}` : ''
    ].filter(Boolean).join('\n')
    const prototypesBody = `${pageLines.length ? pageLines.join('\n') : '当前版本尚未关联需求或原型。'}\n\n${existingPrdBody}`
    const risks = this.generateVersionRisks(projectId, versionId)
    const riskBody = risks.length
      ? risks.slice(0, 12).map((risk) => `- [${risk.severity}] ${risk.title}（${risk.riskType}）：${risk.detail}`).join('\n')
      : '暂未发现跨版本风险。'
    const acceptance = requirements.length
      ? requirements.map((requirement) => `- ${requirement.title}：覆盖需求点、关键流程和原型页面，并通过人工评审。`).join('\n')
      : '当前版本尚未关联需求，验收标准待补充。'
    let sections: PrdSection[]
    if (template === 'lite') {
      sections = [
        { id: 's1', title: '1. 版本目标', body: version.summary || `版本 ${version.label} 的目标。` },
        { id: 's2', title: '2. 业务需求（BRP）', body: brpBody },
        { id: 's3', title: '3. 页面与交互（原型）', body: prototypesBody },
        { id: 's4', title: '4. 验收标准', body: acceptance }
      ]
    } else if (template === 'review') {
      sections = [
        { id: 's1', title: '1. 版本目标', body: version.summary || `版本 ${version.label} 的目标。` },
        { id: 's2', title: '2. 业务需求（BRP）', body: brpBody },
        { id: 's3', title: '3. 页面与交互（原型）', body: prototypesBody },
        { id: 's4', title: '4. 版本风险与待确认', body: riskBody },
        { id: 's5', title: '5. 评审结论', body: '待评审：填写通过、需修改或不通过。' }
      ]
    } else if (template === 'ralph') {
      const stories: string[] = []
      const functionalRequirements: string[] = []
      let storyIndex = 1
      let frIndex = 1
      for (const requirement of requirements) {
        const detail = this.getRequirementDetail(requirement.id)
        const points = detail.points.length ? detail.points : [{ title: detail.title, detail: detail.summary }]
        for (const point of points) {
          const evidence = point.detail || detail.summary || `${requirement.title} 需要可验证的实现与评审`
          stories.push([
            `### US-${String(storyIndex).padStart(3, '0')}: ${point.title}`,
            `**Description:** 作为业务用户，我希望实现「${point.title}」，从而完成「${requirement.title}」对应的业务目标。`,
            '',
            '**Acceptance Criteria:**',
            `- ${evidence}`,
            '- 类型检查与构建通过',
            '- UI 变更需在浏览器中验证'
          ].join('\n'))
          storyIndex += 1
          functionalRequirements.push(`- FR-${frIndex}: ${point.title}${point.detail ? `：${point.detail}` : ''}`)
          frIndex += 1
        }
      }
      sections = [
        { id: 's1', title: '1. Introduction', body: version.summary || `版本 ${version.label} 的目标。` },
        { id: 's2', title: '2. Goals', body: requirements.length ? requirements.map((item) => `- ${item.title}`).join('\n') : '当前版本尚未关联需求，目标待补充。' },
        { id: 's3', title: '3. User Stories', body: stories.length ? stories.join('\n\n') : '当前版本尚未关联需求，无法生成用户故事。' },
        { id: 's4', title: '4. Functional Requirements', body: functionalRequirements.length ? functionalRequirements.join('\n') : '当前版本尚未关联需求，功能需求待补充。' },
        { id: 's5', title: '5. Non-Goals (Out of Scope)', body: '本版本不包含未在当前版本需求清单中确认的功能；不改变已确认的业务边界与规则。' },
        { id: 's6', title: '6. Design & Technical Considerations', body: `### BRP\n${brpBody}\n\n### 原型\n${prototypesBody}` },
        { id: 's7', title: '7. Success Metrics', body: requirements.length ? requirements.map((item) => `- ${item.title} 通过需求点验收并在对应页面完成验证`).join('\n') : '待补充可衡量的成功指标。' },
        { id: 's8', title: '8. Open Questions', body: riskBody }
      ]
    } else {
      sections = [
        { id: 's1', title: '1. 版本目标', body: version.summary || `版本 ${version.label} 的目标。` },
        { id: 's2', title: '2. 业务需求（BRP）', body: brpBody },
        { id: 's3', title: '3. 页面与交互（原型）', body: prototypesBody },
        { id: 's4', title: '4. 版本风险与待确认', body: riskBody },
        { id: 's5', title: '5. 验收标准', body: acceptance }
      ]
    }
    if (existing) {
      this.db.prepare('UPDATE prd_documents SET updated_at = ?, sections_json = ? WHERE id = ?').run('刚刚', JSON.stringify(sections), existing.id)
    } else {
      this.db.prepare(`
        INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`prd-${versionId}`, projectId, versionId, `版本 ${version.label} PRD`, 'v0.1', '刚刚', JSON.stringify(sections), new Date().toISOString())
    }
    this.recordPrdRevision(projectId, versionId, `template:${template}`)
    this.syncPrdDocument(projectId, versionId)
    return this.getPrd(projectId, versionId) as PrdDocument
  }

  savePrd(projectId: string, versionId: string, input: { title?: string; version?: string; sections: Array<{ id?: string; title: string; body: string }> }): PrdDocument {
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(versionId, projectId) as VersionRow | undefined
    if (!version) throw new Error('版本不存在')
    if (!Array.isArray(input.sections) || input.sections.length === 0) throw new Error('PRD 章节不能为空')
    const existing = this.getPrd(projectId, versionId)
    const now = new Date().toISOString()
    const sections = JSON.stringify(input.sections.map((section, index) => ({
      id: section.id || `s-${index + 1}`,
      title: section.title || `章节 ${index + 1}`,
      body: section.body || ''
    })))
    if (existing) {
      this.db.prepare(`
        UPDATE prd_documents SET title = ?, version = ?, updated_at = ?, sections_json = ? WHERE id = ?
      `).run(input.title?.trim() || existing.title, input.version?.trim() || existing.version, '刚刚', sections, existing.id)
    } else {
      this.db.prepare(`
        INSERT INTO prd_documents (id, project_id, version_id, title, version, updated_at, sections_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(nextId('prd'), projectId, versionId, input.title?.trim() || `版本 ${version.label} PRD`, input.version?.trim() || 'v0.1', '刚刚', sections, now)
    }
    this.recordPrdRevision(projectId, versionId, 'manual')
    this.syncPrdDocument(projectId, versionId)
    return this.getPrd(projectId, versionId) as PrdDocument
  }

  private recordPrdRevision(projectId: string, versionId: string, source: string): void {
    const row = this.db.prepare('SELECT * FROM prd_documents WHERE project_id = ? AND version_id = ?').get(projectId, versionId) as PrdRow | undefined
    if (!row) return
    this.db.prepare(`
      INSERT INTO prd_revisions (id, project_id, version_id, title, version, sections_json, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nextId('prdrev'), projectId, versionId, row.title, row.version, row.sections_json, source, new Date().toISOString())
  }

  listPrdRevisions(projectId: string, versionId: string): PrdRevision[] {
    const rows = this.db.prepare('SELECT * FROM prd_revisions WHERE project_id = ? AND version_id = ? ORDER BY rowid DESC LIMIT 30').all(projectId, versionId) as Array<{
      id: string
      version_id: string
      title: string
      version: string
      sections_json: string
      source: string
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      versionId: row.version_id,
      title: row.title,
      version: row.version,
      updatedAt: row.created_at,
      source: row.source,
      sections: safeJsonValueArray(row.sections_json) as PrdSection[]
    }))
  }

  restorePrdRevision(revisionId: string): PrdDocument {
    const row = this.db.prepare('SELECT * FROM prd_revisions WHERE id = ?').get(revisionId) as {
      project_id: string
      version_id: string
      title: string
      version: string
      sections_json: string
    } | undefined
    if (!row) throw new Error('PRD 历史版本不存在')
    this.db.prepare('UPDATE prd_documents SET title = ?, version = ?, updated_at = ?, sections_json = ? WHERE project_id = ? AND version_id = ?').run(
      row.title,
      row.version,
      '刚刚',
      row.sections_json,
      row.project_id,
      row.version_id
    )
    this.recordPrdRevision(row.project_id, row.version_id, 'restore')
    this.syncPrdDocument(row.project_id, row.version_id)
    return this.getPrd(row.project_id, row.version_id) as PrdDocument
  }

  private syncPrdDocument(projectId: string, versionId: string): DocumentSummary {
    const prd = this.getPrd(projectId, versionId)
    if (!prd) throw new Error('该版本还没有 PRD')
    const screenshotSectionIndex = Math.max(0, prd.sections.findIndex((section) => /页面|原型|交互|界面|prototype/i.test(`${section.title}\n${section.body}`)))
    const screenshotLines = prd.screenshots.flatMap((shot) => [
      `![${shot.screenTitle}](${shot.filePath})`,
      `*${shot.requirementTitle} · ${shot.screenTitle}*`,
      ''
    ])
    const content = [
      `# ${prd.title}`,
      '',
      `> 版本 ${prd.version} · 更新于 ${prd.updatedAt}`,
      '',
      ...prd.sections.flatMap((section, index) => [
        `## ${section.title}`,
        '',
        section.body,
        '',
        ...(prd.screenshots.length && index === screenshotSectionIndex ? ['### 界面截图', '', ...screenshotLines] : [])
      ])
    ].join('\n')
    return this.upsertGeneratedDocument(projectId, {
      type: 'PRD',
      title: prd.title,
      content,
      status: '草稿',
      versionId,
      uniqueByTitle: false
    })
  }

  savePrdScreenshots(projectId: string, versionId: string, screenshots: PrdScreenshot[]): PrdDocument {
    const row = this.db.prepare('SELECT id FROM prd_documents WHERE project_id = ? AND version_id = ?').get(projectId, versionId)
    if (!row) throw new Error('该版本还没有 PRD')
    this.db.prepare('UPDATE prd_documents SET screenshots_json = ?, updated_at = ? WHERE project_id = ? AND version_id = ?')
      .run(JSON.stringify(screenshots), '刚刚', projectId, versionId)
    this.syncPrdDocument(projectId, versionId)
    return this.getPrd(projectId, versionId) as PrdDocument
  }

  getBrp(projectId: string, versionId: string): DocumentSummary | null {
    if (!versionId) return null
    const doc = this.listDocuments(projectId).find((item) => item.type === 'BRP' && item.versionId === versionId)
    return doc || null
  }

  generateBrp(projectId: string, versionId?: string): DocumentSummary {
    const context = this.resolveDocumentContext(projectId, { versionId: versionId || null })
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(context.versionId) as VersionRow
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow
    const requirements = this.listRequirements(projectId).filter((item) => item.versionLabel === version.label)
    const paragraphs: string[] = [
      `# 版本 ${version.label} BRP`,
      '',
      `> 业务需求说明（纯文字版）· ${context.unitName} · ${context.versionLabel}`,
      '',
      '一、版本概述',
      version.summary || project.summary || `版本 ${version.label} 的业务目标。`,
      ''
    ]
    if (project.summary) {
      paragraphs.push('二、业务背景', project.summary, '')
    }
    const existingLogic = this.getExistingFunctionalitySnapshot(projectId, {
      businessUnitId: version.business_unit_id,
      text: requirements.map((item) => `${item.title} ${item.summary}`).join(' ')
    })
    paragraphs.push('三、现有功能与原逻辑（As-Is）', '')
    paragraphs.push(existingLogic.summary.slice(0, 2600))
    if (existingLogic.matches.length) {
      paragraphs.push('', `相关已有功能：${existingLogic.matches.slice(0, 8).map((match) => describeExistingFeatureMatch(match)).join('；')}`)
    }
    paragraphs.push('', '四、需求范围（To-Be）', '')
    if (requirements.length) {
      for (const requirement of requirements) {
        const detail = this.getRequirementDetail(requirement.id)
        paragraphs.push(`${requirement.id.toUpperCase()} ${requirement.title}`)
        if (detail.summary) paragraphs.push(detail.summary)
        if (detail.points.length) {
          paragraphs.push('需求要点：')
          detail.points.forEach((point, index) => {
            paragraphs.push(`${index + 1}. ${point.title}${point.detail ? `：${point.detail}` : ''}`)
          })
        }
        if (detail.designLogic) {
          paragraphs.push('设计逻辑：', detail.designLogic)
        }
        if (detail.designFlows.length) {
          paragraphs.push('关键流程：', detail.designFlows.map((flow, index) => `${index + 1}. ${flow}`).join('\n'))
        }
        paragraphs.push('')
      }
    } else {
      paragraphs.push('当前版本尚未关联需求。', '')
    }
    paragraphs.push('五、业务规则与边界', '按当前版本需求与设计约束执行业务规则；复用、改造、新增边界以现有功能与原逻辑对照为准，未确认事项需在评审中明确。', '')
    paragraphs.push('六、验收标准', '覆盖当前版本全部需求点与关键流程，并通过人工评审。')
    const content = paragraphs.join('\n')
    return this.upsertGeneratedDocument(projectId, {
      type: 'BRP',
      title: `版本 ${version.label} BRP`,
      content,
      status: '草稿',
      versionId: context.versionId,
      businessUnitId: context.businessUnitId,
      uniqueByTitle: false
    })
  }

  saveBrp(projectId: string, versionId: string | undefined, input: { title?: string; content: string }): DocumentSummary {
    const context = this.resolveDocumentContext(projectId, { versionId: versionId || null })
    const existing = this.getBrp(projectId, context.versionId)
    if (existing) {
      const next = this.updateDocument(existing.id, {
        title: input.title?.trim() || existing.title,
        content: input.content,
        status: '草稿',
        folderId: context.folderId,
        businessUnitId: context.businessUnitId,
        versionId: context.versionId
      })
      return next
    }
    return this.createDocument(projectId, {
      title: input.title?.trim() || `版本 ${context.versionLabel} BRP`,
      type: 'BRP',
      content: input.content,
      status: '草稿',
      folderId: context.folderId,
      businessUnitId: context.businessUnitId,
      versionId: context.versionId
    })
  }

  getOperationManual(projectId: string, versionId: string): DocumentSummary | null {
    if (!versionId) return null
    return this.listDocuments(projectId).find((item) => item.type === '操作手册' && item.versionId === versionId) || null
  }

  generateOperationManual(projectId: string, versionId?: string): DocumentSummary {
    const context = this.resolveDocumentContext(projectId, { versionId: versionId || null })
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ?').get(context.versionId) as VersionRow
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow
    const requirements = this.listRequirements(projectId).filter((item) => item.versionLabel === version.label)
    const lines: string[] = [
      `# 版本 ${version.label} 操作手册`,
      '',
      `> 适用项目：${project.name} · 业务单元：${context.unitName} · 版本：${version.label}`,
      '> 适用对象：当前项目的业务用户（最终使用者）',
      `> 生成时间：${new Date().toLocaleString('zh-CN')}`,
      '',
      '## 1. 手册说明与适用范围',
      '',
      version.summary || project.summary || '本手册用于帮助业务用户快速上手并正确使用当前版本的业务功能。',
      '',
      '- 本手册是当前项目的产出物，面向使用这套系统的业务人员，不介绍研发、发布与内部交付流程。',
      '- 具体页面、字段和操作以实际上线的系统为准；如界面与手册有差异，请以实际系统为准，并联系项目管理员确认。',
      '',
      '## 2. 本次版本包含的功能',
      '',
      requirements.length ? requirements.map((item) => `- ${item.title}（${item.priority}）`).join('\n') : '- 当前版本尚未关联需求。',
      '',
      '## 3. 功能操作说明',
      ''
    ]
    for (const requirement of requirements) {
      const detail = this.getRequirementDetail(requirement.id)
      lines.push(`### ${requirement.title}`, '')
      if (detail.summary) lines.push(detail.summary, '')
      if (detail.points.length) {
        lines.push('**主要功能与操作要点：**', '', ...detail.points.map((point) => `- ${point.title}${point.detail ? `：${point.detail}` : ''}`), '')
      }
      if (detail.designLogic) lines.push('**操作规则：**', '', detail.designLogic, '')
      if (detail.designFlows.length) {
        lines.push('**操作步骤：**', '', ...detail.designFlows.map((flow, index) => `${index + 1}. ${flow}`), '')
      }
    }
    if (!requirements.length) lines.push('当前版本还没有可面向业务用户说明的操作功能。', '')
    lines.push(
      '## 4. 使用建议与常见问题',
      '',
      '- 首次使用：先确认所在业务单元、当前版本以及账号权限，再按本手册的功能顺序操作。',
      '- 找不到功能：确认当前账号是否具备对应权限，并核对实际系统版本；仍有疑问请联系项目管理员。',
      '- 页面与手册不一致：请刷新页面核对当前版本，记录操作路径和页面名称后联系项目支持人员。',
      '- 数据未更新：确认操作是否已保存或被审批，必要时刷新页面后重新查看业务结果。',
      '',
      '## 5. 版本信息与支持',
      '',
      `- 当前版本：${version.label}（${version.release_status || version.status}）`,
      '- 本手册随业务功能与操作流程更新，请使用最新版本；遇到业务规则或权限问题时请联系当前项目的业务负责人。'
    )
    return this.upsertGeneratedDocument(projectId, {
      type: '操作手册',
      title: `版本 ${version.label} 操作手册`,
      content: lines.join('\n'),
      status: '草稿',
      versionId: context.versionId,
      businessUnitId: context.businessUnitId,
      uniqueByTitle: false
    })
  }

  saveOperationManual(projectId: string, versionId: string | undefined, input: { title?: string; content: string }): DocumentSummary {
    const context = this.resolveDocumentContext(projectId, { versionId: versionId || null })
    const existing = this.getOperationManual(projectId, context.versionId)
    if (existing) {
      return this.updateDocument(existing.id, {
        title: input.title?.trim() || existing.title,
        content: input.content,
        status: '草稿',
        folderId: context.folderId,
        businessUnitId: context.businessUnitId,
        versionId: context.versionId
      })
    }
    return this.createDocument(projectId, {
      title: input.title?.trim() || `版本 ${context.versionLabel} 操作手册`,
      type: '操作手册',
      content: input.content,
      status: '草稿',
      folderId: context.folderId,
      businessUnitId: context.businessUnitId,
      versionId: context.versionId
    })
  }

  private parseCodeIndex(raw: string): CodeIndexSummary | undefined {
    try {
      const parsed = JSON.parse(raw || '{}') as Partial<CodeIndexSummary>
      if (parsed && typeof parsed === 'object' && typeof parsed.fileCount === 'number') return parsed as CodeIndexSummary
    } catch {
      // Ignore malformed historical index payloads.
    }
    return undefined
  }

  listCodeRepositories(projectId?: string): CodeRepository[] {
    const rows = this.db.prepare('SELECT * FROM code_repositories ORDER BY rowid ASC').all() as CodeRepositoryRow[]
    const unitProjects = new Map(
      (this.db.prepare('SELECT id, project_id FROM business_units').all() as Array<{ id: string; project_id: string }>)
        .map((unit) => [unit.id, unit.project_id])
    )
    const bindingRows = this.db.prepare('SELECT * FROM code_repository_bindings ORDER BY rowid ASC').all() as CodeRepositoryBindingRow[]
    const branchRows = this.db.prepare('SELECT * FROM code_repository_branches').all() as CodeRepositoryBranchRow[]
    const indexRows = this.db.prepare('SELECT * FROM code_repository_indexes').all() as CodeRepositoryIndexRow[]
    const branchHeads = new Map(branchRows.map((row) => [`${row.repository_id}\u0000${row.branch}`, row]))
    const indexes = new Map(indexRows.map((row) => [`${row.repository_id}\u0000${row.commit_sha}`, row]))
    const bindingsByRepository = new Map<string, CodeRepositoryBindingRow[]>()
    for (const binding of bindingRows) {
      if (!unitProjects.has(binding.business_unit_id)) continue
      const current = bindingsByRepository.get(binding.repository_id) || []
      current.push(binding)
      bindingsByRepository.set(binding.repository_id, current)
    }
    const result: CodeRepository[] = []
    for (const row of rows) {
      const allBindings = bindingsByRepository.get(row.id) || []
      const scopedBindings = projectId
        ? allBindings.filter((binding) => unitProjects.get(binding.business_unit_id) === projectId)
        : allBindings
      if (projectId && !scopedBindings.length) continue
      const bindings: CodeRepositoryBinding[] = allBindings.map((binding) => {
        const head = branchHeads.get(`${binding.repository_id}\u0000${binding.branch}`)
        const indexRow = head ? indexes.get(`${binding.repository_id}\u0000${head.commit_sha}`) : undefined
        const index = this.parseCodeIndex(indexRow?.index_json || '')
        return {
          projectId: unitProjects.get(binding.business_unit_id) || '',
          businessUnitId: binding.business_unit_id,
          branch: binding.branch || '',
          commit: head?.commit_sha || '',
          ...(index ? { index } : {}),
          lastIndexedAt: indexRow?.indexed_at || ''
        }
      })
      const primaryRow = scopedBindings[0] || allBindings[0]
      const primary = primaryRow
        ? bindings.find((binding) =>
            binding.projectId === unitProjects.get(primaryRow.business_unit_id)
            && binding.businessUnitId === primaryRow.business_unit_id
            && binding.branch === primaryRow.branch)
        : undefined
      const legacyIndex = primary ? primary.index : (allBindings.length ? undefined : this.parseCodeIndex(row.index_json))
      result.push({
        id: row.id,
        projectId: primaryRow ? (unitProjects.get(primaryRow.business_unit_id) || row.project_id) : (projectId || row.project_id),
        name: row.name,
        path: row.path,
        sourceType: row.source_type === 'remote' ? 'remote' : 'local',
        remoteUrl: row.remote_url || '',
        businessUnitId: primaryRow?.business_unit_id || null,
        businessUnitIds: Array.from(new Set(scopedBindings.map((binding) => binding.business_unit_id))),
        module: row.module || '',
        branch: primaryRow?.branch || row.branch || '',
        description: row.description || '',
        enabled: row.enabled !== 0,
        lastIndexedAt: primary ? primary.lastIndexedAt : (allBindings.length ? '' : row.last_indexed_at || ''),
        ...(legacyIndex ? { index: legacyIndex } : {}),
        bindings,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      })
    }
    return result
  }

  /** Flatten bindings into one view per (repository, project, business unit, branch). */
  listCodeRepositoryViews(projectId: string, businessUnitId?: string | null): CodeRepository[] {
    const views: CodeRepository[] = []
    for (const repository of this.listCodeRepositories(projectId)) {
      const relevant = repository.bindings.filter((binding) =>
        binding.projectId === projectId && (!businessUnitId || binding.businessUnitId === businessUnitId))
      for (const binding of relevant) {
        views.push({
          ...repository,
          projectId,
          businessUnitId: binding.businessUnitId,
          businessUnitIds: [binding.businessUnitId],
          branch: binding.branch,
          ...(binding.index ? { index: binding.index } : {}),
          lastIndexedAt: binding.lastIndexedAt,
          bindings: [binding]
        })
      }
    }
    return views
  }

  private resolveRepositoryBindings(
    input: Pick<CodeRepositoryInput, 'bindings' | 'businessUnitId' | 'businessUnitIds' | 'branch'>,
    defaultProjectId?: string
  ): CodeRepositoryBindingInput[] {
    let requested: CodeRepositoryBindingInput[]
    if (Array.isArray(input.bindings) && input.bindings.length) {
      requested = input.bindings.map((binding) => ({
        projectId: String(binding.projectId || '').trim(),
        businessUnitId: String(binding.businessUnitId || '').trim(),
        branch: String(binding.branch || '').trim()
      }))
    } else {
      const projectId = String(defaultProjectId || '').trim()
      const unitIds = input.businessUnitIds !== undefined
        ? input.businessUnitIds
        : input.businessUnitId ? [input.businessUnitId] : []
      requested = unitIds.map((unitId) => ({
        projectId,
        businessUnitId: String(unitId || '').trim(),
        branch: String(input.branch || '').trim()
      }))
    }
    const result: CodeRepositoryBindingInput[] = []
    const seen = new Set<string>()
    for (const binding of requested) {
      if (!binding.projectId) throw new Error('请选择项目')
      if (!this.db.prepare('SELECT id FROM projects WHERE id = ?').get(binding.projectId)) throw new Error('项目不存在')
      if (!binding.businessUnitId) throw new Error('请选择业务单元')
      if (!this.db.prepare('SELECT id FROM business_units WHERE id = ? AND project_id = ?').get(binding.businessUnitId, binding.projectId)) {
        throw new Error('业务单元不存在')
      }
      if (!binding.branch) throw new Error('请为每个业务单元选择分支')
      const key = `${binding.projectId}\u0000${binding.businessUnitId}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(binding)
    }
    if (!result.length) throw new Error('请至少选择一个项目与业务单元，并配置对应分支')
    return result
  }

  private replaceRepositoryBindings(repositoryId: string, bindings: CodeRepositoryBindingInput[]): void {
    const now = new Date().toISOString()
    const insert = this.db.prepare(`
      INSERT INTO code_repository_bindings (repository_id, project_id, business_unit_id, branch, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    const previous = new Map(
      (this.db.prepare('SELECT project_id, business_unit_id, created_at FROM code_repository_bindings WHERE repository_id = ?')
        .all(repositoryId) as Array<{ project_id: string; business_unit_id: string; created_at: string }>)
        .map((row) => [`${row.project_id}\u0000${row.business_unit_id}`, row.created_at])
    )
    this.db.prepare('DELETE FROM code_repository_bindings WHERE repository_id = ?').run(repositoryId)
    for (const binding of bindings) {
      const createdAt = previous.get(`${binding.projectId}\u0000${binding.businessUnitId}`) || now
      insert.run(repositoryId, binding.projectId, binding.businessUnitId, binding.branch, createdAt, now)
    }
    const first = bindings[0]
    this.db.prepare('UPDATE code_repositories SET project_id = ?, business_unit_id = ?, branch = ? WHERE id = ?')
      .run(first.projectId, first.businessUnitId, first.branch, repositoryId)
    const activeBranches = Array.from(new Set(bindings.map((binding) => binding.branch)))
    if (activeBranches.length) {
      const placeholders = activeBranches.map(() => '?').join(', ')
      this.db.prepare(`DELETE FROM code_repository_branches WHERE repository_id = ? AND branch NOT IN (${placeholders})`)
        .run(repositoryId, ...activeBranches)
    } else {
      this.db.prepare('DELETE FROM code_repository_branches WHERE repository_id = ?').run(repositoryId)
    }
    this.db.prepare(`
      DELETE FROM code_repository_indexes
      WHERE repository_id = ? AND commit_sha <> ''
        AND commit_sha NOT IN (SELECT commit_sha FROM code_repository_branches WHERE repository_id = ? AND commit_sha <> '')
    `).run(repositoryId, repositoryId)
  }

  private repositoryScopeName(repository: CodeRepository, units: Array<{ id: string; name: string }>): string {
    if (!repository.businessUnitIds.length) return '全项目'
    return repository.businessUnitIds.map((unitId) => units.find((unit) => unit.id === unitId)?.name || '未知业务单元').join('、')
  }

  private repositoryAppliesToUnit(repository: CodeRepository, businessUnitId: string | null | undefined): boolean {
    return Boolean(businessUnitId && repository.bindings.some((binding) => binding.businessUnitId === businessUnitId))
  }

  getWorkspacePath(): string {
    return this.workspacePath
  }

  createCodeRepository(projectId: string, input: CodeRepositoryInput & { enabled?: boolean }): CodeRepository {
    const sourceType: 'local' | 'remote' = input.sourceType === 'remote' ? 'remote' : 'local'
    const remoteUrl = (input.remoteUrl || '').trim()
    let repositoryPath = (input.path || '').trim()
    const id = nextId('repo')
    if (sourceType === 'local' && !repositoryPath) throw new Error('本地代码库路径不能为空')
    if (sourceType === 'remote') {
      if (!remoteUrl) throw new Error('在线代码库地址不能为空')
      if (!/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(remoteUrl)) throw new Error('在线代码库地址格式不支持')
      if (!repositoryPath) repositoryPath = path.join(this.workspacePath, '.workbench', 'code-repositories', id)
    }
    const bindings = this.resolveRepositoryBindings(input, projectId)
    const remoteName = sourceType === 'remote' ? remoteUrl.split(/[\\/]/).filter(Boolean).pop()?.replace(/\.git$/i, '') || '' : ''
    const name = (input.name || '').trim() || remoteName || path.basename(repositoryPath) || '代码库'
    const now = new Date().toISOString()
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO code_repositories (id, project_id, name, path, source_type, remote_url, business_unit_id, module, branch, description, enabled, index_json, last_indexed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, bindings[0].projectId, name, repositoryPath, sourceType, remoteUrl, bindings[0].businessUnitId, (input.module || '').trim(), bindings[0].branch, input.description?.trim() || '', input.enabled === false ? 0 : 1, '{}', '', now, now)
      this.replaceRepositoryBindings(id, bindings)
    })()
    return this.listCodeRepositories().find((item) => item.id === id) as CodeRepository
  }

  updateCodeRepository(repositoryId: string, input: CodeRepositoryUpdateInput, projectId?: string): CodeRepository {
    const row = this.db.prepare('SELECT * FROM code_repositories WHERE id = ?').get(repositoryId) as CodeRepositoryRow | undefined
    if (!row) throw new Error('代码库不存在')
    const sourceType: 'local' | 'remote' = input.sourceType === undefined ? (row.source_type === 'remote' ? 'remote' : 'local') : input.sourceType === 'remote' ? 'remote' : 'local'
    const remoteUrl = input.remoteUrl === undefined ? row.remote_url || '' : input.remoteUrl.trim()
    let repositoryPath = input.path === undefined ? row.path : input.path.trim()
    if (sourceType === 'remote' && input.path === undefined && (row.source_type !== 'remote' || !repositoryPath)) {
      repositoryPath = path.join(this.workspacePath, '.workbench', 'code-repositories', repositoryId)
    }
    if (!repositoryPath) throw new Error('代码库路径不能为空')
    if (sourceType === 'remote' && !remoteUrl) throw new Error('在线代码库地址不能为空')
    const current = this.listCodeRepositories().find((item) => item.id === repositoryId)
    const existingBindings: CodeRepositoryBindingInput[] = (current?.bindings || []).map((binding) => ({
      projectId: binding.projectId, businessUnitId: binding.businessUnitId, branch: binding.branch
    }))
    let nextBindings: CodeRepositoryBindingInput[] | null = null
    if (Array.isArray(input.bindings) && input.bindings.length) {
      nextBindings = this.resolveRepositoryBindings(input)
    } else if (input.businessUnitIds !== undefined || input.businessUnitId !== undefined) {
      const targetProject = projectId || row.project_id
      const base = existingBindings.filter((binding) => binding.projectId !== targetProject)
      const legacyInput = { ...input }
      delete legacyInput.bindings
      nextBindings = this.resolveRepositoryBindings(legacyInput, targetProject).concat(base)
    } else if (input.branch !== undefined) {
      const branch = input.branch.trim()
      if (!branch) throw new Error('分支不能为空')
      if (existingBindings.length) nextBindings = existingBindings.map((binding) => ({ ...binding, branch }))
    }
    const name = input.name === undefined ? row.name : input.name.trim() || row.name
    const now = new Date().toISOString()
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE code_repositories SET name = ?, path = ?, source_type = ?, remote_url = ?, module = ?, description = ?, enabled = ?, updated_at = ? WHERE id = ?
      `).run(
        name,
        repositoryPath,
        sourceType,
        remoteUrl,
        input.module === undefined ? row.module || '' : input.module.trim(),
        input.description === undefined ? row.description : input.description.trim(),
        input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0,
        now,
        repositoryId
      )
      if (nextBindings) this.replaceRepositoryBindings(repositoryId, nextBindings)
    })()
    return this.listCodeRepositories().find((item) => item.id === repositoryId) as CodeRepository
  }

  removeCodeRepository(repositoryId: string): void {
    const row = this.db.prepare('SELECT id FROM code_repositories WHERE id = ?').get(repositoryId)
    if (!row) throw new Error('代码库不存在')
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM code_repository_bindings WHERE repository_id = ?').run(repositoryId)
      this.db.prepare('DELETE FROM code_repository_branches WHERE repository_id = ?').run(repositoryId)
      this.db.prepare('DELETE FROM code_repository_indexes WHERE repository_id = ?').run(repositoryId)
      this.db.prepare('DELETE FROM code_repository_units WHERE repository_id = ?').run(repositoryId)
      this.db.prepare('DELETE FROM code_repositories WHERE id = ?').run(repositoryId)
    })()
  }

  recordCodeRepositoryBranch(repositoryId: string, branch: string, commitSha: string): void {
    const cleanBranch = branch.trim()
    if (!cleanBranch) return
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO code_repository_branches (repository_id, branch, commit_sha, fetched_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(repository_id, branch) DO UPDATE SET commit_sha = excluded.commit_sha, fetched_at = excluded.fetched_at
    `).run(repositoryId, cleanBranch, commitSha, now)
  }

  saveCodeRepositoryIndex(repositoryId: string, index: CodeIndexSummary, options: { branch?: string; commit?: string } = {}): CodeRepository {
    const row = this.db.prepare('SELECT * FROM code_repositories WHERE id = ?').get(repositoryId) as CodeRepositoryRow | undefined
    if (!row) throw new Error('代码库不存在')
    const now = new Date().toISOString()
    if (options.commit) {
      this.db.prepare(`
        INSERT INTO code_repository_indexes (repository_id, commit_sha, branch, index_json, indexed_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, commit_sha) DO UPDATE SET branch = excluded.branch, index_json = excluded.index_json, indexed_at = excluded.indexed_at
      `).run(repositoryId, options.commit, (options.branch || '').trim(), JSON.stringify(index), now)
      if (options.branch) this.recordCodeRepositoryBranch(repositoryId, options.branch, options.commit)
    }
    this.db.prepare('UPDATE code_repositories SET index_json = ?, last_indexed_at = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(index), now, now, repositoryId)
    return this.listCodeRepositories().find((item) => item.id === repositoryId) as CodeRepository
  }

  private migrateCodeRepositoriesToShared(): void {
    if (this.getSetting('code_repositories_shared_migrated') === '1') return
    const existingBindings = (this.db.prepare('SELECT COUNT(*) AS count FROM code_repository_bindings').get() as { count: number }).count
    if (existingBindings > 0) return
    const rows = this.db.prepare('SELECT * FROM code_repositories ORDER BY rowid ASC').all() as CodeRepositoryRow[]
    if (!rows.length) return
    const unitRows = this.db.prepare('SELECT id, project_id FROM business_units ORDER BY rowid ASC').all() as Array<{ id: string; project_id: string }>
    const unitProject = new Map(unitRows.map((unit) => [unit.id, unit.project_id]))
    const legacyUnits = this.db.prepare('SELECT repository_id, business_unit_id FROM code_repository_units ORDER BY rowid ASC').all() as Array<{ repository_id: string; business_unit_id: string }>
    const legacyByRepo = new Map<string, string[]>()
    for (const binding of legacyUnits) {
      const current = legacyByRepo.get(binding.repository_id) || []
      current.push(binding.business_unit_id)
      legacyByRepo.set(binding.repository_id, current)
    }
    const sourceKey = (row: CodeRepositoryRow): string => row.source_type === 'remote'
      ? `remote:${(row.remote_url || '').trim().replace(/\.git$/i, '').toLowerCase()}`
      : `local:${path.resolve(row.path || '')}`
    const canonical = new Map<string, CodeRepositoryRow>()
    const duplicates: string[] = []
    const now = new Date().toISOString()
    this.db.transaction(() => {
      for (const row of rows) {
        const key = sourceKey(row)
        let target = canonical.get(key)
        if (!target) {
          canonical.set(key, row)
          target = row
        } else {
          duplicates.push(row.id)
        }
        const units = new Set<string>()
        for (const unitId of legacyByRepo.get(row.id) || []) if (unitProject.has(unitId)) units.add(unitId)
        if (!units.size && row.business_unit_id && unitProject.has(row.business_unit_id)) units.add(row.business_unit_id)
        if (!units.size) {
          for (const unit of unitRows.filter((item) => item.project_id === row.project_id)) units.add(unit.id)
        }
        for (const unitId of units) {
          this.db.prepare(`
            INSERT OR IGNORE INTO code_repository_bindings (repository_id, project_id, business_unit_id, branch, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(target.id, unitProject.get(unitId) || row.project_id, unitId, (row.branch || '').trim(), now, now)
        }
        if (row.index_json && row.index_json !== '{}') {
          this.db.prepare(`
            INSERT OR IGNORE INTO code_repository_indexes (repository_id, commit_sha, branch, index_json, indexed_at)
            VALUES (?, '', ?, ?, ?)
          `).run(target.id, (row.branch || '').trim(), row.index_json, row.last_indexed_at || now)
          this.db.prepare(`
            INSERT OR IGNORE INTO code_repository_branches (repository_id, branch, commit_sha, fetched_at)
            VALUES (?, ?, '', ?)
          `).run(target.id, (row.branch || '').trim(), now)
        }
      }
      for (const duplicateId of duplicates) {
        this.db.prepare('DELETE FROM code_repository_units WHERE repository_id = ?').run(duplicateId)
        this.db.prepare('DELETE FROM code_repositories WHERE id = ?').run(duplicateId)
      }
      for (const target of canonical.values()) {
        const first = this.db.prepare('SELECT * FROM code_repository_bindings WHERE repository_id = ? ORDER BY rowid ASC LIMIT 1')
          .get(target.id) as CodeRepositoryBindingRow | undefined
        if (first) {
          this.db.prepare('UPDATE code_repositories SET project_id = ?, business_unit_id = ?, branch = ? WHERE id = ?')
            .run(first.project_id, first.business_unit_id, first.branch, target.id)
        }
      }
    })()
    this.setSetting('code_repositories_shared_migrated', '1')
  }

  refreshCodeUnderstandingDocument(projectId: string): { id: string; title: string } | null {
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined
    if (!project) return null
    const repositories = this.listCodeRepositoryViews(projectId).filter((item) => item.enabled)
    const units = this.listBusinessUnits(projectId)
    const lines: string[] = [
      `# 代码库理解报告`,
      '',
      `项目：${project.name}`,
      `生成时间：${new Date().toLocaleString('zh-CN')}`,
      ''
    ]
    if (!repositories.length) {
      lines.push('当前项目还没有启用的代码库。')
    }
    for (const repo of repositories) {
      const index = repo.index
      const section: string[] = [
        `## ${repo.name}`,
        `- 来源：${repo.sourceType === 'remote' ? `在线 Git（${repo.remoteUrl}）` : `本地目录（${repo.path}）`}`,
        `- 模块 / 用途：${repo.module || '未标注'}`,
        `- 业务单元：${this.repositoryScopeName(repo, units)}`,
        `- 分支：${repo.branch || '默认分支'}`,
        `- 索引时间：${repo.lastIndexedAt || '尚未索引'}`,
        ''
      ]
      if (!index) {
        section.push('尚未解析代码索引。', '')
        lines.push(section.join('\n'))
        continue
      }
      section.push(
        '### 核心设计',
        ...(index.architecture?.length ? index.architecture.map((item) => `- ${item}`) : [`- 框架：${index.framework || '未知'}`, `- 文件数：${index.fileCount}`]),
        '',
        '### 前端约束',
        ...(index.frontendConstraints?.length ? index.frontendConstraints.map((item) => `- ${item}`) : ['- 暂无前端约束信息']),
        '',
        '### 核心流程',
        ...(index.coreFlows?.length ? index.coreFlows.map((item) => `- ${item}`) : ['- 暂无核心链路信息']),
        '',
        '### 路由与组件',
        `- 路由：${index.routes.slice(0, 40).join('、') || '暂无'}`,
        `- 页面/组件：${index.components.slice(0, 40).join('、') || '暂无'}`,
        '',
        '### 接口与数据模型',
        `- 接口：${index.apis.slice(0, 40).join('、') || '暂无'}`,
        `- 数据表/模型：${index.tables.slice(0, 40).join('、') || '暂无'}`,
        '',
        ...(index.readme ? ['### README 摘录', index.readme.slice(0, 1200), ''] : [])
      )
      // Keep every repository visible when a project has many repositories:
      // bound each section instead of truncating only the end of the whole report.
      lines.push(section.join('\n').slice(0, 4200), '')
    }
    const content = lines.join('\n').slice(0, 80000)
    const title = `代码库理解 · ${project.name}`
    const existing = this.listDocuments(projectId).find((doc) => doc.title === title && doc.type === '代码')
    if (existing) {
      this.updateDocument(existing.id, { content, status: '已启用' })
      return { id: existing.id, title }
    }
    const created = this.createDocument(projectId, { title, type: '代码', content, status: '已启用' })
    return { id: created.id, title }
  }

  getMemorySettings(): MemorySettings {
    const fallback: MemorySettings = {
      persona: '你是 AI 工作台的资深产品与项目分析助手，回答直接、结构化、基于证据。',
      boundaries: '只基于项目文档、代码库、项目记忆、版本记忆与检索证据输出；不确定的内容标注“待确认”；不编造不存在的事实，不自行修改已确认基线。',
      rules: '优先使用项目记忆与版本记忆；需求、设计、BRP、PRD、原型等产出由人工确认后作为基线；设计新版本时主动检查未上线版本的冲突风险。'
    }
    const raw = this.getSetting('ai_memory_settings')
    if (!raw) return fallback
    try {
      const parsed = JSON.parse(raw) as Partial<MemorySettings>
      return {
        persona: typeof parsed.persona === 'string' ? parsed.persona : fallback.persona,
        boundaries: typeof parsed.boundaries === 'string' ? parsed.boundaries : fallback.boundaries,
        rules: typeof parsed.rules === 'string' ? parsed.rules : fallback.rules
      }
    } catch {
      return fallback
    }
  }

  saveMemorySettings(input: Partial<MemorySettings>): MemorySettings {
    const current = this.getMemorySettings()
    const next: MemorySettings = {
      persona: (input.persona ?? current.persona).trim(),
      boundaries: (input.boundaries ?? current.boundaries).trim(),
      rules: (input.rules ?? current.rules).trim()
    }
    this.setSetting('ai_memory_settings', JSON.stringify(next))
    return next
  }

  private toMemoryItem(row: MemoryItemRow): MemoryItem {
    return {
      id: row.id,
      projectId: row.project_id,
      layer: (row.layer === 'version' || row.layer === 'session' ? row.layer : 'project'),
      kind: row.kind,
      title: row.title,
      content: row.content,
      businessUnitId: row.business_unit_id || null,
      versionId: row.version_id || null,
      sourceKind: row.source_kind || null,
      sourceId: row.source_id || null,
      confidence: row.confidence,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private saveMemoryItem(projectId: string, input: {
    layer: MemoryItem['layer']
    kind: string
    title: string
    content: string
    businessUnitId?: string | null
    versionId?: string | null
    sourceKind?: string | null
    sourceId?: string | null
    confidence?: number
    status?: string
  }): MemoryItem {
    const sourceId = input.sourceId || ''
    const existing = this.db.prepare(`
      SELECT * FROM memory_items
      WHERE project_id = ? AND layer = ? AND kind = ? AND COALESCE(source_id, '') = ?
      ORDER BY rowid ASC LIMIT 1
    `).get(projectId, input.layer, input.kind, sourceId) as MemoryItemRow | undefined
    const now = new Date().toISOString()
    if (existing) {
      this.db.prepare(`
        UPDATE memory_items
        SET title = ?, content = ?, business_unit_id = ?, version_id = ?, source_kind = ?, confidence = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.title,
        input.content,
        input.businessUnitId || null,
        input.versionId || null,
        input.sourceKind || null,
        input.confidence ?? 1,
        input.status || 'active',
        now,
        existing.id
      )
      return this.toMemoryItem(this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(existing.id) as MemoryItemRow)
    }
    const id = nextId('mem')
    this.db.prepare(`
      INSERT INTO memory_items (id, project_id, layer, kind, title, content, business_unit_id, version_id, source_kind, source_id, confidence, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      projectId,
      input.layer,
      input.kind,
      input.title,
      input.content,
      input.businessUnitId || null,
      input.versionId || null,
      input.sourceKind || null,
      input.sourceId || null,
      input.confidence ?? 1,
      input.status || 'active',
      now,
      now
    )
    return this.toMemoryItem(this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as MemoryItemRow)
  }

  listMemoryItems(projectId: string, filters: { layer?: MemoryItem['layer']; versionId?: string | null } = {}): MemoryItem[] {
    let sql = 'SELECT * FROM memory_items WHERE project_id = ?'
    const params: unknown[] = [projectId]
    if (filters.layer) {
      sql += ' AND layer = ?'
      params.push(filters.layer)
    }
    if (filters.versionId) {
      sql += ' AND version_id = ?'
      params.push(filters.versionId)
    }
    sql += ` ORDER BY layer ASC,
      CASE kind
        WHEN 'project_overview' THEN 0
        WHEN 'project_existing_logic' THEN 1
        WHEN 'project_learnings' THEN 2
        WHEN 'project_flows' THEN 3
        WHEN 'project_architecture' THEN 4
        WHEN 'project_core_links' THEN 5
        WHEN 'project_data_links' THEN 6
        WHEN 'version_summary' THEN 7
        WHEN 'requirement' THEN 8
        WHEN 'session_context' THEN 9
        ELSE 10
      END, rowid ASC`
    const rows = this.db.prepare(sql).all(...params) as MemoryItemRow[]
    return rows.map((row) => this.toMemoryItem(row))
  }

  refreshProjectMemory(projectId: string): MemoryItem[] {
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined
    if (!project) throw new Error('项目不存在')
    const repositories = this.listCodeRepositoryViews(projectId).filter((item) => item.enabled)
    const docs = this.listDocuments(projectId)
    const requirements = this.listRequirements(projectId)
    const versions = this.listVersions(projectId)
    const units = this.listBusinessUnits(projectId)
    const flowCards = this.listFlowCards(projectId)
    const overview = [
      `项目：${project.name}${project.short_name ? `（${project.short_name}）` : ''}`,
      project.summary ? `摘要：${project.summary}` : '',
      `阶段：${project.stage} · 进度 ${project.progress}%`,
      `业务单元：${units.map((unit) => unit.name).join('、') || '暂无'}`,
      `版本：${versions.map((version) => `${version.label}（${version.releaseStatus}）`).join('、') || '暂无'}`,
      `项目文档 ${docs.length} 份：${docs.slice(0, 12).map((doc) => `${doc.title}(${doc.type})`).join('、') || '暂无'}`,
      repositories.length
        ? `代码库（${repositories.length} 个）：${repositories.map((repo) => {
          const scope = this.repositoryScopeName(repo, units)
          return `${repo.name}${repo.module ? `［${repo.module}］` : ''}（${scope}）${repo.branch ? ` · 分支 ${repo.branch}` : ''} · ${repo.sourceType === 'remote' ? '在线 Git' : '本地目录'}${repo.index?.framework ? ` · ${repo.index.framework}` : ''}${repo.index?.uiLibrary ? ` · ${repo.index.uiLibrary}` : ''}`
        }).join('；')}`
        : '代码库：尚未配置',
      ...repositories.slice(0, 12).map((repo) => repo.index?.description || repo.description ? `${repo.name} 说明：${repo.index?.description || repo.description}` : ''),
      ...repositories.filter((repo) => repo.index?.readme).slice(0, 4).map((repo) => `${repo.name} README 摘录：\n${(repo.index?.readme || '').slice(0, 400)}`)
    ].filter(Boolean).join('\n')

    const flowLines: string[] = []
    for (const card of flowCards.slice(0, 12)) {
      flowLines.push(`流程卡片「${card.title}」：${card.steps.map((step) => step.label).join(' → ')}`)
    }
    for (const requirement of requirements.slice(0, 30)) {
      const detail = this.getRequirementDetail(requirement.id)
      const flows = detail.designFlows.length
        ? detail.designFlows
        : detail.designFlow.split(/→|\r?\n/).map((item) => item.trim()).filter(Boolean)
      if (flows.length) flowLines.push(`[${requirement.versionLabel}] ${requirement.title}：${flows.map((flow) => flow.length > 60 ? `${flow.slice(0, 60)}…` : flow).join(' → ')}`)
    }
    for (const repo of repositories) {
      const codeFlows = repo.index?.coreFlows || []
      if (codeFlows.length) {
        flowLines.push(`${repo.name} 代码链路：${codeFlows.slice(0, 8).join('；')}`)
      }
    }
    const flows = flowLines.slice(0, 40).join('\n') || '暂无流程信息，请补充需求设计流程或项目文档。'

    const architecture = [
      `业务单元：${units.map((unit) => `${unit.name}（${unit.status}，${unit.owner}）`).join('、') || '暂无'}`,
      `版本结构：${versions.map((version) => `${version.label}（${version.releaseStatus}${version.isCurrent ? '，当前' : ''}）`).join('、') || '暂无'}`,
      ...repositories.map((repo) => {
        const index = repo.index
        const label = `${repo.name}${repo.module ? `（${repo.module}）` : ''}`
        if (!index) return `${label}：尚未建立索引`
        return [
          `${label}${repo.branch ? `[${repo.branch}]` : ''}${index.framework ? `（${index.framework}${index.uiLibrary ? ` / ${index.uiLibrary}` : ''}）` : ''}，共 ${index.fileCount} 个文件；模块：${index.modules.slice(0, 16).join('、') || '暂无'}`,
          index.frontendConstraints?.length ? `前端约束：${index.frontendConstraints.join('；')}` : '',
          index.architecture?.length ? `核心设计：${index.architecture.filter((line) => !/^主要模块：/.test(line)).slice(0, 6).join('；')}` : ''
        ].filter(Boolean).join('；')
      })
    ].join('\n')

    const coreLinks = repositories.map((repo) => {
      const index = repo.index
      const heading = `## ${repo.name}${repo.module ? ` · ${repo.module}` : ''}${repo.businessUnitIds.length ? '' : ' · 全项目'}`
      if (!index) return `${heading}\n尚未建立索引`
      return [
        heading,
        index.architecture?.length ? `核心设计：${index.architecture.slice(0, 8).join('；')}` : '',
        index.coreFlows?.length ? `核心流程：${index.coreFlows.slice(0, 10).join('；')}` : '',
        index.routes.length ? `路由：${index.routes.slice(0, 30).join('、')}` : '',
        index.apis.length ? `接口调用：${index.apis.slice(0, 30).join('、')}` : '',
        index.components.length ? `页面/组件：${index.components.slice(0, 30).join('、')}` : ''
      ].filter(Boolean).join('\n')
    }).join('\n\n') || '尚未配置代码库。'

    const dataLines: string[] = []
    for (const repo of repositories) {
      const index = repo.index
      if (!index) continue
      if (index.tables.length) dataLines.push(`${repo.name} 数据模型/表：${index.tables.slice(0, 30).join('、')}`)
      if (index.apis.length) dataLines.push(`${repo.name} 接口：${index.apis.slice(0, 30).join('、')}`)
    }
    for (const requirement of requirements.slice(0, 20)) {
      const detail = this.getRequirementDetail(requirement.id)
      const impacts = detail.designImpacts.filter((impact) => /数据|接口|权限/i.test(`${impact.dimension} ${impact.detail}`))
      if (impacts.length) {
        dataLines.push(`[${requirement.versionLabel}] ${requirement.title}：${impacts.map((impact) => `${impact.dimension}-${impact.detail.slice(0, 80)}`).join('；')}`)
      }
    }
    const dataLinks = dataLines.join('\n') || '暂无代码接口与数据模型信息。'

    const existingLogic = this.getExistingFunctionalitySnapshot(projectId).summary
    const items = [
      { kind: 'project_overview', title: '项目概要', content: overview },
      { kind: 'project_existing_logic', title: '已有功能与原逻辑', content: existingLogic },
      { kind: 'project_flows', title: '功能流程', content: flows },
      { kind: 'project_architecture', title: '主线结构', content: architecture },
      { kind: 'project_core_links', title: '核心链路', content: coreLinks },
      { kind: 'project_data_links', title: '数据交互链路', content: dataLinks }
    ]
    for (const item of items) {
      this.saveMemoryItem(projectId, {
        layer: 'project',
        kind: item.kind,
        title: item.title,
        content: item.content,
        sourceKind: 'auto',
        sourceId: item.kind,
        confidence: 1,
        status: 'active'
      })
    }
    try {
      this.evolveProjectKnowledge(projectId, { trigger: 'auto' })
    } catch (error) {
      console.error('Project knowledge evolution failed:', error)
    }
    return this.listMemoryItems(projectId, { layer: 'project' })
  }

  getExistingFunctionalitySnapshot(projectId: string, options: { text?: string; businessUnitId?: string | null; limit?: number } = {}): ExistingFunctionalitySnapshot {
    const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
    if (!project) throw new Error('项目不存在')
    const units = this.listBusinessUnits(projectId)
    const repositories = this.listCodeRepositoryViews(projectId, options.businessUnitId || undefined)
      .filter((repo) => repo.enabled)
    const snapshotRepositories = repositories.map((repo) => toExistingFunctionalityRepository(repo, repositoryScopeLabel(repo, units)))
    const requirementRows = this.db.prepare(`
      SELECT id, title, version_label, design_status, design_logic, design_flows_json, business_unit_id
      FROM requirements WHERE project_id = ? ORDER BY rowid ASC
    `).all(projectId) as Array<{
      id: string
      title: string
      version_label: string
      design_status: string | null
      design_logic: string | null
      design_flows_json: string | null
      business_unit_id: string | null
    }>
    const requirements: ExistingFunctionalityRequirement[] = requirementRows
      .filter((row) => !options.businessUnitId || !row.business_unit_id || row.business_unit_id === options.businessUnitId)
      .map((row) => ({
        id: row.id,
        title: row.title,
        versionLabel: row.version_label,
        designStatus: row.design_status || '待确认',
        designLogic: row.design_logic || '',
        designFlows: safeJsonArray(row.design_flows_json || '')
      }))
    const matches: ExistingFeatureMatch[] = options.text
      ? matchExistingFeatures(options.text, repositories, options.limit || 18, requirements)
      : []
    return makeExistingFunctionalitySnapshot(snapshotRepositories, requirements, matches)
  }

  private toMemoryEvolutionRun(row: MemoryEvolutionRow): MemoryEvolutionRun {
    let changes: string[] = []
    try {
      const parsed = JSON.parse(row.changes_json || '[]') as unknown
      if (Array.isArray(parsed)) changes = parsed.map((item) => String(item))
    } catch {
      changes = []
    }
    const stats: MemoryEvolutionStats = {
      repositories: 0,
      indexedRepositories: 0,
      frontendRepositories: 0,
      requirements: 0,
      confirmedRequirements: 0,
      documents: 0,
      routes: 0,
      apis: 0,
      tables: 0,
      components: 0
    }
    try {
      const parsed = JSON.parse(row.stats_json || '{}') as Partial<MemoryEvolutionStats>
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(stats) as Array<keyof MemoryEvolutionStats>) {
          if (typeof parsed[key] === 'number') stats[key] = parsed[key] as number
        }
      }
    } catch {
      // Keep zero defaults for malformed historical rows.
    }
    let skillUpdates: MemoryEvolutionSkillUpdate[] = []
    try {
      const parsed = JSON.parse(row.skill_updates_json || '[]') as unknown
      if (Array.isArray(parsed)) {
        skillUpdates = parsed
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => ({
            skillId: String(item.skillId || ''),
            skillName: String(item.skillName || ''),
            key: String(item.key || ''),
            versionNo: Number(item.versionNo) || 0
          }))
          .filter((item) => item.skillId && item.skillName)
      }
    } catch {
      skillUpdates = []
    }
    return {
      id: row.id,
      projectId: row.project_id,
      trigger: row.trigger,
      iteration: row.iteration,
      status: row.status === 'unchanged' ? 'unchanged' : 'applied',
      summary: row.summary,
      changes,
      evidenceFingerprint: row.evidence_fingerprint,
      memoryContent: row.memory_content,
      skillInstructions: row.skill_instructions,
      skillId: row.skill_id,
      skillName: row.skill_name || '',
      skillVersionNo: row.skill_version_no || 0,
      skillUpdates,
      stats,
      createdAt: row.created_at
    }
  }

  listMemoryEvolutionRuns(projectId: string, limit = 12): MemoryEvolutionRun[] {
    const rows = this.db.prepare('SELECT * FROM memory_evolution_runs WHERE project_id = ? ORDER BY iteration DESC, rowid DESC LIMIT ?')
      .all(projectId, Math.max(1, Math.min(100, limit))) as MemoryEvolutionRow[]
    return rows.map((row) => this.toMemoryEvolutionRun(row))
  }

  /**
   * Evidence-driven self-evolution: refresh the project learning memory and the
   * auto-maintained project convention skill. Unchanged evidence is a no-op so
   * repeated memory refreshes never create noisy versions.
   */
  evolveProjectKnowledge(projectId: string, options: { trigger?: string; force?: boolean } = {}): MemoryEvolutionRun {
    const project = this.db.prepare('SELECT id, name FROM projects WHERE id = ?').get(projectId) as { id: string; name: string } | undefined
    if (!project) throw new Error('项目不存在')
    const trigger = (options.trigger || 'auto').slice(0, 60)
    const repositoryList = this.listCodeRepositoryViews(projectId).filter((repo) => repo.enabled)
    const units = this.listBusinessUnits(projectId)
    const requirements = this.listRequirements(projectId).map((item) => this.getRequirementDetail(item.id))
    const documents = this.listDocuments(projectId).map((item) => ({ title: item.title, type: item.type }))
    const previous = this.listMemoryEvolutionRuns(projectId, 1)[0]
    const now = new Date().toISOString()
    const iteration = (previous?.iteration || 0) + 1
    const built = buildProjectLearningEvolution({
      projectName: project.name,
      iteration,
      now,
      repositories: repositoryList,
      units,
      requirements,
      documents
    })
    const builtinPrefix = `builtin:skill:${projectId}:`
    const builtinSkills = this.listSkills(projectId).filter((skill) => isBuiltinSkillId(skill.id))
    const evolvableTargets = builtinSkills.filter((skill) => Boolean(built.skillAddenda[skill.id.slice(builtinPrefix.length)]))
    const hasEvidence = built.stats.indexedRepositories > 0 || built.stats.requirements > 0
    if (!hasEvidence) {
      const summary = '暂无可用于自迭代的已索引代码库或需求证据；请先加载代码记忆或录入需求。'
      if (previous) return { ...previous, status: 'unchanged', summary, createdAt: now }
      return {
        id: '',
        projectId,
        trigger,
        iteration: 0,
        status: 'unchanged',
        summary,
        changes: [],
        evidenceFingerprint: built.evidenceFingerprint,
        memoryContent: '',
        skillInstructions: '',
        skillId: '',
        skillName: '',
        skillVersionNo: 0,
        skillUpdates: [],
        stats: built.stats,
        createdAt: now
      }
    }
    const builtinsApplied = Boolean(previous)
      && previous!.skillUpdates.length > 0
      && builtinSkills.length > 0
      && builtinSkills.every((skill) => skill.instructions.includes(`自动迭代第 ${previous!.iteration} 版`))
    if (!options.force && previous && previous.evidenceFingerprint === built.evidenceFingerprint && builtinsApplied) {
      return {
        ...previous,
        trigger,
        status: 'unchanged',
        summary: `证据未变化，保持第 ${previous.iteration} 版；未重复写入记忆或内置技能版本。`,
        createdAt: now
      }
    }

    const changes: string[] = []
    if (!previous) {
      changes.push(`首次建立项目学习记忆，并为 ${evolvableTargets.length} 个内置技能生成项目自学习补充`)
    } else {
      const meaningfulLines = (text: string): Set<string> => new Set(text.split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#') && !line.startsWith('>')))
      const previousLines = meaningfulLines(previous.memoryContent)
      const nextLines = meaningfulLines(built.memoryContent)
      const added = [...nextLines].filter((line) => !previousLines.has(line))
      const removed = [...previousLines].filter((line) => !nextLines.has(line))
      if (added.length) changes.push(`新增或更新 ${added.length} 条要点：${added.slice(0, 3).map((line) => line.length > 96 ? `${line.slice(0, 95)}…` : line).join('；')}`)
      if (removed.length) changes.push(`移除或替换 ${removed.length} 条旧要点：${removed.slice(0, 2).map((line) => line.length > 96 ? `${line.slice(0, 95)}…` : line).join('；')}`)
      if (evolvableTargets.length) changes.push(`同步优化 ${evolvableTargets.length} 个内置技能的项目补充层（${evolvableTargets.map((skill) => skill.name).join('、')}）；自定义技能未被修改`)
      if (!changes.length) changes.push('证据指纹变化，刷新迭代版本元数据')
    }
    const summary = `第 ${iteration} 次自我迭代：基于 ${built.stats.repositories} 个代码库（${built.stats.indexedRepositories} 个已索引、${built.stats.frontendRepositories} 个前端）与 ${built.stats.requirements} 条需求（${built.stats.confirmedRequirements} 条已确认），刷新项目学习记忆并优化 ${evolvableTargets.length} 个内置技能的项目补充层（自定义技能不变）。`
    const runId = nextId('evolve')
    const skillUpdates: MemoryEvolutionSkillUpdate[] = []
    this.db.transaction(() => {
      this.saveMemoryItem(projectId, {
        layer: 'project',
        kind: 'project_learnings',
        title: '项目学习记忆（自动迭代）',
        content: built.memoryContent,
        sourceKind: 'evolution',
        sourceId: 'project_learnings',
        confidence: 0.9,
        status: 'active'
      })
      for (const skill of evolvableTargets) {
        const key = skill.id.startsWith(builtinPrefix) ? skill.id.slice(builtinPrefix.length) : ''
        const addendum = built.skillAddenda[key]
        if (!addendum) continue
        const base = stripSelfEvolutionAddendum(skill.instructions)
        const nextInstructions = `${base}\n\n${addendum}`
        if (nextInstructions === skill.instructions) continue
        this.db.prepare('UPDATE skills SET instructions = ?, updated_at = ? WHERE id = ?')
          .run(nextInstructions, now, skill.id)
        const updated = this.listSkills(projectId).find((item) => item.id === skill.id) as SkillDefinition
        this.recordCapabilityVersion(projectId, 'skill', skill.id, updated, `自迭代 #${iteration} · 内置技能项目补充`)
        const maxVersion = this.db.prepare('SELECT COALESCE(MAX(version_no), 0) AS max_version FROM capability_versions WHERE project_id = ? AND entity_type = ? AND entity_id = ?')
          .get(projectId, 'skill', skill.id) as { max_version: number }
        skillUpdates.push({ skillId: skill.id, skillName: skill.name, key, versionNo: maxVersion.max_version })
      }
      const firstUpdate = skillUpdates[0]
      this.db.prepare(`
        INSERT INTO memory_evolution_runs (id, project_id, trigger, iteration, status, summary, changes_json, evidence_fingerprint, memory_content, skill_instructions, skill_id, skill_name, skill_version_no, skill_updates_json, stats_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId,
        projectId,
        trigger,
        iteration,
        'applied',
        summary,
        JSON.stringify(changes),
        built.evidenceFingerprint,
        built.memoryContent,
        built.skillInstructions,
        firstUpdate?.skillId || '',
        firstUpdate?.skillName || '',
        firstUpdate?.versionNo || 0,
        JSON.stringify(skillUpdates),
        JSON.stringify(built.stats),
        now
      )
    })()
    const firstUpdate = skillUpdates[0]
    return {
      id: runId,
      projectId,
      trigger,
      iteration,
      status: 'applied',
      summary,
      changes,
      evidenceFingerprint: built.evidenceFingerprint,
      memoryContent: built.memoryContent,
      skillInstructions: built.skillInstructions,
      skillId: firstUpdate?.skillId || '',
      skillName: firstUpdate?.skillName || '',
      skillVersionNo: firstUpdate?.versionNo || 0,
      skillUpdates,
      stats: built.stats,
      createdAt: now
    }
  }

  refreshVersionMemory(projectId: string, versionId: string): MemoryItem[] {
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(versionId, projectId) as VersionRow | undefined
    if (!version) throw new Error('版本不存在')
    this.db.prepare('DELETE FROM memory_items WHERE project_id = ? AND layer = ? AND version_id = ?').run(projectId, 'version', versionId)
    const requirements = this.listRequirements(projectId).filter((item) => item.versionLabel === version.label)
    for (const requirement of requirements) {
      const detail = this.getRequirementDetail(requirement.id)
      const lines = [
        `版本：${version.label}`,
        `需求：${detail.title}`,
        detail.summary ? `摘要：${detail.summary}` : '',
        detail.points.length ? `需求点：\n${detail.points.map((point, index) => `${index + 1}. ${point.title}${point.detail ? `：${point.detail}` : ''}`).join('\n')}` : '',
        detail.designLogic ? `设计逻辑：${detail.designLogic}` : '',
        detail.designFlows.length ? `关键流程：\n${detail.designFlows.map((flow, index) => `${index + 1}. ${flow}`).join('\n')}` : '',
        detail.designImpacts.length ? `影响范围：${detail.designImpacts.map((impact) => `${impact.dimension}：${impact.detail}`).join('；')}` : '',
        detail.designNote ? `设计说明：${detail.designNote}` : ''
      ].filter(Boolean).join('\n').slice(0, 2600)
      this.saveMemoryItem(projectId, {
        layer: 'version',
        kind: 'requirement',
        title: `需求：${detail.title}`,
        content: lines,
        businessUnitId: version.business_unit_id,
        versionId,
        sourceKind: 'requirement',
        sourceId: requirement.id,
        confidence: detail.designStatus === '已确认' ? 1 : 0.7,
        status: 'active'
      })
    }
    const brp = this.getBrp(projectId, versionId)
    const prd = this.getPrd(projectId, versionId)
    const risks = this.listRiskItems(projectId, versionId)
    const unitRepos = this.listCodeRepositoryViews(projectId, version.business_unit_id).filter((repo) => repo.enabled)
    const summary = [
      `版本：${version.label}`,
      `发布状态：${version.release_status || '未上线'}`,
      `需求 ${requirements.length} 条：${requirements.map((item) => item.title).join('、') || '暂无'}`,
      unitRepos.length ? `关联代码库（${unitRepos.length} 个）：${unitRepos.map((repo) => `${repo.name}${repo.module ? `（${repo.module}）` : ''}${repo.branch ? `[${repo.branch}]` : ''}`).join('、')}` : '',
      brp ? 'BRP：已生成' : 'BRP：未生成',
      prd ? `PRD：已生成${prd.screenshots.length ? `（${prd.screenshots.length} 张线上截图）` : ''}` : 'PRD：未生成',
      risks.length ? `跨版本风险 ${risks.length} 条：${risks.slice(0, 8).map((risk) => risk.title).join('；')}` : '跨版本风险：暂未发现'
    ].join('\n')
    this.saveMemoryItem(projectId, {
      layer: 'version',
      kind: 'version_summary',
      title: `版本 ${version.label} 记忆摘要`,
      content: summary,
      businessUnitId: version.business_unit_id,
      versionId,
      sourceKind: 'auto',
      sourceId: `summary:${versionId}`,
      confidence: 1,
      status: 'active'
    })
    return this.listMemoryItems(projectId, { layer: 'version', versionId })
  }

  refreshSessionMemory(projectId: string, sessionId: string, options: { versionId?: string | null; businessUnitId?: string | null } = {}): MemoryItem | null {
    const session = this.db.prepare('SELECT * FROM control_sessions WHERE id = ? AND project_id = ?').get(sessionId, projectId) as { id: string; title: string; mode: string } | undefined
    if (!session) return null
    const messages = this.listMessages(sessionId)
    const firstUser = messages.find((message) => message.role === 'user')
    const lastUser = [...messages].reverse().find((message) => message.role === 'user')
    const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
    const content = [
      `当前任务：${(firstUser?.text || session.title || '当前会话').slice(0, 400)}`,
      `会话标题：${session.title || '当前会话'}`,
      lastUser ? `最近用户输入：${lastUser.text.slice(0, 500)}` : '',
      lastAssistant ? `最近回复结论：\n\n${lastAssistant.text.slice(0, 1400)}` : '最近回复结论：暂无'
    ].filter(Boolean).join('\n')
    return this.saveMemoryItem(projectId, {
      layer: 'session',
      kind: 'session_context',
      title: session.title || '当前会话',
      content,
      versionId: options.versionId || null,
      businessUnitId: options.businessUnitId || null,
      sourceKind: 'session',
      sourceId: sessionId,
      confidence: 1,
      status: 'active'
    })
  }

  buildMemoryContext(projectId: string, sessionId: string, versionId?: string | null): string {
    const layers = this.buildMemoryLayers(projectId, sessionId, versionId)
    const sections: string[] = []
    if (layers.settings) sections.push('【设定记忆（人工设定，必须遵守）】', layers.settings)
    if (layers.project) sections.push('', '【项目记忆（自动维护）】', layers.project)
    if (layers.version) sections.push('', '【版本记忆（自动维护）】', layers.version)
    if (layers.session) sections.push('', '【会话记忆】', layers.session)
    const text = sections.join('\n')
    return text.length > 16000 ? `${text.slice(0, 16000)}\n…（记忆上下文已截断）` : text
  }

  buildMemoryLayers(projectId: string, sessionId: string, versionId?: string | null, requirementId?: string | null): MemoryContextLayers {
    this.refreshProjectMemory(projectId)
    const version = versionId
      ? this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(versionId, projectId) as VersionRow | undefined
      : undefined
    if (versionId) this.refreshVersionMemory(projectId, versionId)
    if (sessionId) this.refreshSessionMemory(projectId, sessionId, { versionId: versionId || null, businessUnitId: version?.business_unit_id || null })
    const settings = this.getMemorySettings()
    const projectItems = this.listMemoryItems(projectId, { layer: 'project' })
    const versionItems = versionId
      ? this.listMemoryItems(projectId, { layer: 'version', versionId })
        .filter((item) => !(requirementId && item.kind === 'requirement' && item.sourceId === requirementId))
      : []
    const sessionItems = this.listMemoryItems(projectId, { layer: 'session' }).filter((item) => item.sourceId === sessionId)
    const clip = (value: string, max: number): string => {
      if (value.length <= max) return value
      const suffix = '\n…（内容已截断）'
      return `${value.slice(0, Math.max(0, max - suffix.length))}${suffix}`.slice(0, max)
    }
    const project = projectItems
      .slice(0, 10)
      .map((item) => {
        const limit = item.kind === 'project_existing_logic'
          ? 1700
          : item.kind === 'project_learnings'
            ? 1600
            : 1100
        return `## ${item.title}\n${item.content.slice(0, limit)}`
      })
      .join('\n\n')
    const versionText = [
      version ? `版本：${version.label}（${normalizeVersionReleaseStatus(version.status, version.release_status)}）` : '',
      ...versionItems.slice(0, 20).map((item) => `## ${item.title}\n${item.content.slice(0, 1300)}`)
    ].filter(Boolean).join('\n\n')
    const session = sessionItems
      .slice(0, 3)
      .map((item) => item.content.slice(0, 1800))
      .join('\n\n')
    const settingsText = [
        `AI 人格与角色：${settings.persona}`,
        `能力边界：${settings.boundaries}`,
        `工作规则与偏好：${settings.rules}`
      ].join('\n')
    let remaining = 15600
    const take = (value: string, cap: number): string => {
      if (remaining <= 0) return ''
      const clipped = clip(value, Math.min(cap, remaining))
      remaining -= clipped.length
      return clipped
    }
    return {
      settings: take(settingsText, 1800),
      project: take(project, 6800),
      version: take(versionText, 5200),
      session: take(session, 1800)
    }
  }

  listRiskItems(projectId: string, versionId?: string): RiskItem[] {
    let sql = 'SELECT * FROM risk_items WHERE project_id = ?'
    const params: unknown[] = [projectId]
    if (versionId) {
      sql += ' AND version_id = ?'
      params.push(versionId)
    }
    sql += " ORDER BY CASE severity WHEN '高' THEN 0 WHEN '中' THEN 1 ELSE 2 END, rowid ASC"
    const rows = this.db.prepare(sql).all(...params) as RiskItemRow[]
    const versions = new Map(this.listVersions(projectId).map((version) => [version.id, version.label]))
    const requirements = new Map(this.listRequirements(projectId).map((requirement) => [requirement.id, requirement.title]))
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      businessUnitId: row.business_unit_id || null,
      versionId: row.version_id,
      versionLabel: versions.get(row.version_id) || '',
      relatedVersionId: row.related_version_id,
      relatedVersionLabel: versions.get(row.related_version_id) || '',
      requirementId: row.requirement_id,
      requirementTitle: requirements.get(row.requirement_id) || '',
      relatedRequirementId: row.related_requirement_id,
      relatedRequirementTitle: requirements.get(row.related_requirement_id) || '',
      riskType: row.risk_type,
      severity: (row.severity === '高' || row.severity === '中' ? row.severity : '低') as RiskItem['severity'],
      title: row.title,
      detail: row.detail,
      suggestion: row.suggestion,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }))
  }

  generateVersionRisks(projectId: string, versionId: string): RiskItem[] {
    const version = this.db.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').get(versionId, projectId) as VersionRow | undefined
    if (!version) throw new Error('版本不存在')
    const allRequirements = this.listRequirements(projectId)
    const targetRequirements = allRequirements.filter((item) => item.versionLabel === version.label)
    const otherVersions = this.listVersions(projectId).filter((item) => item.id !== versionId && item.releaseStatus !== '已上线')
    const candidates: Array<{
      relatedVersionId: string
      requirementId: string
      relatedRequirementId: string
      riskType: string
      severity: RiskItem['severity']
      title: string
      detail: string
      suggestion: string
      score: number
    }> = []
    for (const target of targetRequirements) {
      const targetDetail = this.getRequirementDetail(target.id)
      const targetText = buildRiskText(targetDetail)
      const targetVector = embedText(targetText)
      const targetKeywords = riskTerms(targetDetail)
      for (const otherVersion of otherVersions) {
        const relatedRequirements = allRequirements.filter((item) => item.versionLabel === otherVersion.label)
        for (const related of relatedRequirements) {
          const relatedDetail = this.getRequirementDetail(related.id)
          const relatedText = buildRiskText(relatedDetail)
          const score = cosineSimilarity(targetVector, embedText(relatedText))
          const shared = sharedRiskKeywords(targetKeywords, riskTerms(relatedDetail))
          const titleExact = target.title.trim() === related.title.trim()
          if (!titleExact && score < 0.28 && shared.length < 3) continue
          if (!titleExact && score < 0.2) continue
          const severity: RiskItem['severity'] = titleExact || score >= 0.58 || shared.length >= 8
            ? '高'
            : score >= 0.42 || shared.length >= 4
              ? '中'
              : '低'
          let riskType = '需求重叠'
          if (/接口|API|字段|数据表|数据结构/i.test(`${targetText} ${relatedText}`) && shared.some((item) => /接口|字段|数据|API/.test(item))) riskType = '接口/数据冲突'
          else if (/权限|角色|可见|授权/.test(`${targetText} ${relatedText}`) && shared.some((item) => /权限|角色|授权/.test(item))) riskType = '权限规则冲突'
          else if (/状态|流程|审批|节点/.test(`${targetText} ${relatedText}`) && shared.some((item) => /状态|流程|审批|节点/.test(item))) riskType = '流程规则冲突'
          candidates.push({
            relatedVersionId: otherVersion.id,
            requirementId: target.id,
            relatedRequirementId: related.id,
            riskType,
            severity,
            title: `${target.title} ↔ ${related.title}`,
            detail: `与未上线版本 ${otherVersion.label} 的需求「${related.title}」存在较高相似度（${score.toFixed(2)}）${shared.length ? `，共同涉及：${shared.slice(0, 8).join('、')}` : ''}。可能产生重复建设、规则不一致或跨版本依赖。`,
            suggestion: '建议确认两者是否合并、拆分或明确先后依赖；如果规则发生变化，请同步更新对应版本的 BRP、PRD 与验收标准。',
            score
          })
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score)
    const limited = candidates.slice(0, 80)
    const now = new Date().toISOString()
    this.db.prepare('DELETE FROM risk_items WHERE project_id = ? AND version_id = ?').run(projectId, versionId)
    for (const risk of limited) {
      this.db.prepare(`
        INSERT INTO risk_items (id, project_id, business_unit_id, version_id, related_version_id, requirement_id, related_requirement_id, risk_type, severity, title, detail, suggestion, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        nextId('risk'),
        projectId,
        version.business_unit_id,
        versionId,
        risk.relatedVersionId,
        risk.requirementId,
        risk.relatedRequirementId,
        risk.riskType,
        risk.severity,
        risk.title,
        risk.detail,
        risk.suggestion,
        '待确认',
        now,
        now
      )
    }
    if (limited.length) {
      const reportContent = [
        `# 版本 ${version.label} 风险报告`,
        '',
        `> 生成时间：${now} · 目标版本：${version.label} · 关联未上线版本对比`,
        '',
        `共发现 ${limited.length} 条跨版本风险。`,
        '',
        ...limited.flatMap((risk, index) => [
          `## ${index + 1}. [${risk.severity}] ${risk.title}`,
          '',
          `- 类型：${risk.riskType}`,
          `- 详情：${risk.detail}`,
          `- 建议：${risk.suggestion}`,
          ''
        ])
      ].join('\n')
      this.upsertGeneratedDocument(projectId, {
        type: '风险报告',
        title: `版本 ${version.label} 风险报告`,
        content: reportContent,
        status: '草稿',
        versionId,
        businessUnitId: version.business_unit_id,
        uniqueByTitle: false
      })
    }
    return this.listRiskItems(projectId, versionId)
  }

  refreshProjectRisks(projectId: string): void {
    const versions = this.listVersions(projectId)
    for (const version of versions) {
      if (version.releaseStatus === '已上线' && !version.isCurrent) continue
      this.generateVersionRisks(projectId, version.id)
    }
  }

  listBoard(projectId: string): BoardColumn[] {
    const columns = [
      ['clarify', '待澄清'],
      ['solution', '方案中'],
      ['review', '待评审'],
      ['done', '已完成']
    ] as const
    const rows = this.db
      .prepare('SELECT * FROM board_cards WHERE project_id = ? ORDER BY position ASC')
      .all(projectId) as Array<{ id: string; column_id: string; title: string; tag: string; owner: string; note: string }>
    return columns.map(([id, name]) => ({
      id,
      name,
      cards: rows
        .filter((row) => row.column_id === id)
        .map((row) => ({
          id: row.id,
          columnId: row.column_id,
          title: row.title,
          tag: row.tag,
          owner: row.owner,
          note: row.note
        }))
    }))
  }

  createBoardCard(projectId: string, input: { columnId: string; title: string; tag: string; owner: string; note: string }): BoardColumn[] {
    const columnIds = ['clarify', 'solution', 'review', 'done']
    if (!columnIds.includes(input.columnId)) throw new Error('无效的看板列')
    const title = input.title.trim()
    if (!title) throw new Error('主题标题不能为空')
    this.assertProject(projectId)
    const max = this.db.prepare('SELECT COALESCE(MAX(position), -1) AS max_position FROM board_cards WHERE project_id = ? AND column_id = ?').get(projectId, input.columnId) as { max_position: number }
    this.db.prepare(`
      INSERT INTO board_cards (id, project_id, column_id, title, tag, owner, note, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nextId('bc'), projectId, input.columnId, title, input.tag.trim() || '主题', input.owner.trim() || '我', input.note.trim(), max.max_position + 1)
    return this.listBoard(projectId)
  }

  updateBoardCard(cardId: string, input: { title?: string; tag?: string; owner?: string; note?: string }): BoardColumn[] {
    const row = this.db.prepare('SELECT * FROM board_cards WHERE id = ?').get(cardId) as {
      id: string
      project_id: string
      title: string
      tag: string
      owner: string
      note: string
    } | undefined
    if (!row) throw new Error('看板主题不存在')
    const title = (input.title ?? row.title).trim()
    if (!title) throw new Error('主题标题不能为空')
    this.db.prepare('UPDATE board_cards SET title = ?, tag = ?, owner = ?, note = ? WHERE id = ?').run(
      title,
      input.tag ?? row.tag,
      input.owner ?? row.owner,
      input.note ?? row.note,
      cardId
    )
    return this.listBoard(row.project_id)
  }

  deleteBoardCard(cardId: string): BoardColumn[] {
    const row = this.db.prepare('SELECT * FROM board_cards WHERE id = ?').get(cardId) as { id: string; project_id: string } | undefined
    if (!row) throw new Error('看板主题不存在')
    this.db.prepare('DELETE FROM board_cards WHERE id = ?').run(cardId)
    return this.listBoard(row.project_id)
  }

  moveBoardCard(cardId: string, targetColumnId: string, targetIndex?: number): BoardColumn[] {
    const columnIds = ['clarify', 'solution', 'review', 'done']
    if (!columnIds.includes(targetColumnId)) throw new Error('无效的目标列')
    const card = this.db.prepare('SELECT * FROM board_cards WHERE id = ?').get(cardId) as {
      id: string
      project_id: string
      column_id: string
      position: number
    } | undefined
    if (!card) throw new Error('看板主题不存在')
    this.db.transaction(() => {
      const target = (this.db.prepare('SELECT id FROM board_cards WHERE project_id = ? AND column_id = ? AND id <> ? ORDER BY position ASC, rowid ASC').all(card.project_id, targetColumnId, cardId) as Array<{ id: string }>).map((item) => item.id)
      const index = targetIndex === undefined ? target.length : Math.max(0, Math.min(target.length, Math.round(targetIndex)))
      target.splice(index, 0, cardId)
      this.db.prepare('UPDATE board_cards SET column_id = ? WHERE id = ?').run(targetColumnId, cardId)
      target.forEach((id, position) => this.db.prepare('UPDATE board_cards SET position = ? WHERE id = ?').run(position, id))
      if (card.column_id !== targetColumnId) {
        const source = this.db.prepare('SELECT id FROM board_cards WHERE project_id = ? AND column_id = ? ORDER BY position ASC, rowid ASC').all(card.project_id, card.column_id) as Array<{ id: string }>
        source.forEach((item, position) => this.db.prepare('UPDATE board_cards SET position = ? WHERE id = ?').run(position, item.id))
      }
    })()
    return this.listBoard(card.project_id)
  }

  listSessions(projectId: string): ControlSession[] {
    const rows = this.db.prepare(`
      SELECT s.id, s.project_id, s.title, s.mode, s.updated_at,
             (SELECT COUNT(*) FROM control_messages m WHERE m.session_id = s.id) AS message_count,
             (SELECT text FROM control_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS preview
      FROM control_sessions s
      WHERE s.project_id = ?
      ORDER BY s.updated_at DESC, s.rowid DESC
    `).all(projectId) as SessionRow[]
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      mode: row.mode,
      updatedAt: row.updated_at,
      messageCount: row.message_count,
      preview: row.preview || ''
    }))
  }

  createSession(projectId: string, mode: AgentMode): ControlSession {
    const now = new Date().toISOString()
    const id = nextId('cs')
    this.db.prepare(`
      INSERT INTO control_sessions (id, project_id, title, mode, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, projectId, '新会话', mode, now, now)
    this.addMessage(id, 'assistant', modeGreeting[mode], mode, [])
    return this.getSession(id)
  }

  getSession(sessionId: string): ControlSession {
    const row = this.db.prepare(`
      SELECT s.id, s.project_id, s.title, s.mode, s.updated_at,
             (SELECT COUNT(*) FROM control_messages m WHERE m.session_id = s.id) AS message_count,
             (SELECT text FROM control_messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS preview
      FROM control_sessions s WHERE s.id = ?
    `).get(sessionId) as SessionRow | undefined
    if (!row) throw new Error('会话不存在')
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      mode: row.mode,
      updatedAt: row.updated_at,
      messageCount: row.message_count,
      preview: row.preview || ''
    }
  }

  listMessages(sessionId: string): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM control_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as MessageRow[]
    return rows.map((row) => this.toChatMessage(row))
  }

  getSessionCompaction(sessionId: string): { summary: string; throughMessageId: string | null } {
    const row = this.db.prepare(`
      SELECT compaction_summary, compaction_through_message_id FROM control_sessions WHERE id = ?
    `).get(sessionId) as { compaction_summary: string | null; compaction_through_message_id: string | null } | undefined
    return {
      summary: row?.compaction_summary || '',
      throughMessageId: row?.compaction_through_message_id || null
    }
  }

  setSessionCompaction(sessionId: string, summary: string, throughMessageId: string | null): void {
    this.db.prepare(`
      UPDATE control_sessions SET compaction_summary = ?, compaction_through_message_id = ?, updated_at = ? WHERE id = ?
    `).run(summary, throughMessageId, new Date().toISOString(), sessionId)
  }

  /**
   * Exact model-visible messages committed for a Session. Null means this
   * Session predates append-only transcripts and should be seeded once from
   * its UI history by the agent runtime.
   */
  getSessionTranscript(sessionId: string): ChatCompletionMessage[] | null {
    const row = this.db.prepare(`
      SELECT model_transcript_json FROM control_sessions WHERE id = ?
    `).get(sessionId) as { model_transcript_json: string } | undefined
    if (!row?.model_transcript_json) return null
    try {
      const parsed = JSON.parse(row.model_transcript_json) as unknown
      if (!Array.isArray(parsed)) return null
      return parsed.filter((message): message is ChatCompletionMessage => {
        if (!message || typeof message !== 'object') return false
        const candidate = message as Partial<ChatCompletionMessage>
        return (candidate.role === 'system' || candidate.role === 'user' || candidate.role === 'assistant' || candidate.role === 'tool')
          && typeof candidate.content === 'string'
      })
    } catch {
      return null
    }
  }

  /**
   * Persist a safe boundary of the append-only transcript. Tool-call assistant
   * messages are only committed together with their matching tool results.
   */
  setSessionTranscript(sessionId: string, messages: ChatCompletionMessage[]): void {
    this.db.prepare(`
      UPDATE control_sessions SET model_transcript_json = ?, updated_at = ? WHERE id = ?
    `).run(JSON.stringify(messages), new Date().toISOString(), sessionId)
  }

  /** Persisted `awaiting_confirmation` checkpoint for a paused turn. */
  getPausedTurn(sessionId: string): PausedTurnRecord | null {
    try {
      const raw = this.getSetting(`paused_turn:${sessionId}`)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<PausedTurnRecord>
      if (!parsed || !parsed.state || !Array.isArray(parsed.state.messages) || !Array.isArray(parsed.pendingActions)) return null
      return {
        state: parsed.state,
        resolvedResults: Array.isArray(parsed.resolvedResults) ? parsed.resolvedResults : [],
        pendingActions: parsed.pendingActions,
        createdAt: parsed.createdAt || '',
        updatedAt: parsed.updatedAt || ''
      }
    } catch {
      return null
    }
  }

  setPausedTurn(sessionId: string, record: PausedTurnRecord): void {
    this.setSetting(`paused_turn:${sessionId}`, JSON.stringify(record))
  }

  clearPausedTurn(sessionId: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(`paused_turn:${sessionId}`)
  }

  /**
   * Content-addressed, gzip-compressed archive of a model-visible transcript
   * taken immediately before compaction resets the live prefix. The hot
   * transcript in control_sessions stays small; old history remains auditable.
   */
  archiveTranscript(
    sessionId: string,
    input: { messages: unknown[]; model?: string; reason?: string }
  ): { id: string; path: string; bytes: number; messageCount: number } | null {
    const session = this.db.prepare('SELECT id, project_id FROM control_sessions WHERE id = ?').get(sessionId) as
      | { id: string; project_id: string }
      | undefined
    if (!session) return null
    const raw = JSON.stringify(input.messages)
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex')
    const id = hash.slice(0, 24)
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const dir = path.join(this.workspacePath, '.workbench', 'sessions', safeSession, 'checkpoints')
    const filePath = path.join(dir, `${id}.json.gz`)
    if (!fs.existsSync(filePath)) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(filePath, gzipSync(Buffer.from(raw, 'utf8')), { mode: 0o600 })
    }
    const relativePath = path.relative(this.workspacePath, filePath).replace(/\\/g, '/')
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT OR IGNORE INTO transcript_archives (
        id, project_id, session_id, file_path, content_hash, bytes, message_count, reason, summary_model, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, session.project_id, sessionId, relativePath, hash, Buffer.byteLength(raw, 'utf8'),
      input.messages.length, input.reason || 'compaction', input.model || '', now
    )
    return { id, path: filePath, bytes: Buffer.byteLength(raw, 'utf8'), messageCount: input.messages.length }
  }

  listTranscriptArchives(sessionId: string): Array<{
    id: string; filePath: string; bytes: number; messageCount: number; reason: string; model: string; createdAt: string
  }> {
    const rows = this.db.prepare(`
      SELECT * FROM transcript_archives WHERE session_id = ? ORDER BY created_at DESC, rowid DESC
    `).all(sessionId) as Array<{
      id: string; file_path: string; bytes: number; message_count: number; reason: string; summary_model: string; created_at: string
    }>
    return rows.map((row) => ({
      id: row.id, filePath: row.file_path, bytes: row.bytes, messageCount: row.message_count,
      reason: row.reason, model: row.summary_model, createdAt: row.created_at
    }))
  }

  listSessionMessagesAfter(sessionId: string, throughMessageId: string | null): ChatMessage[] {
    let afterRowid = 0
    if (throughMessageId) {
      const row = this.db.prepare(`
        SELECT rowid AS seq FROM control_messages WHERE id = ? AND session_id = ?
      `).get(throughMessageId, sessionId) as { seq: number } | undefined
      afterRowid = row?.seq || 0
    }
    const rows = this.db.prepare(`
      SELECT * FROM control_messages WHERE session_id = ? AND rowid > ? ORDER BY rowid ASC
    `).all(sessionId, afterRowid) as MessageRow[]
    return rows.map((row) => this.toChatMessage(row))
  }

  listRequirementQaMessages(projectId: string, requirementId: string): ChatMessage[] {
    const rows = this.db.prepare(`
      SELECT m.* FROM control_messages m
      JOIN control_sessions s ON s.id = m.session_id
      WHERE s.project_id = ? AND m.requirement_id = ? AND m.mode = 'qa'
      ORDER BY m.created_at ASC, m.rowid ASC
    `).all(projectId, requirementId) as MessageRow[]
    return rows.map((row) => this.toChatMessage(row))
  }

  listRequirementQaRecords(projectId: string, requirementId: string): RequirementQaRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM requirement_qa
      WHERE project_id = ? AND requirement_id = ?
      ORDER BY created_at DESC, rowid DESC
    `).all(projectId, requirementId) as Array<{
      id: string
      requirement_id: string
      version_id: string | null
      session_id: string | null
      question: string
      answer: string
      citations_json: string
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      requirementId: row.requirement_id,
      versionId: row.version_id,
      sessionId: row.session_id,
      question: row.question,
      answer: row.answer,
      citations: safeJsonArray(row.citations_json),
      createdAt: row.created_at
    }))
  }

  addRequirementQaRecord(
    projectId: string,
    input: { requirementId: string; versionId?: string | null; sessionId?: string | null; question: string; answer: string; citations?: string[] }
  ): RequirementQaRecord {
    const question = input.question.trim()
    const answer = input.answer.trim()
    if (!question || !answer) throw new Error('问答内容不能为空')
    const existing = this.db.prepare(`
      SELECT * FROM requirement_qa
      WHERE project_id = ? AND requirement_id = ? AND question = ? AND answer = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(projectId, input.requirementId, question, answer) as {
      id: string
      requirement_id: string
      version_id: string | null
      session_id: string | null
      question: string
      answer: string
      citations_json: string
      created_at: string
    } | undefined
    if (existing) {
      return {
        id: existing.id,
        requirementId: existing.requirement_id,
        versionId: existing.version_id,
        sessionId: existing.session_id,
        question: existing.question,
        answer: existing.answer,
        citations: safeJsonArray(existing.citations_json),
        createdAt: existing.created_at
      }
    }
    const id = nextId('qa')
    const now = new Date().toISOString()
    const citations = input.citations || []
    this.db.prepare(`
      INSERT INTO requirement_qa (id, project_id, requirement_id, version_id, session_id, question, answer, citations_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, input.requirementId, input.versionId || null, input.sessionId || null, question, answer, JSON.stringify(citations), now)
    return {
      id,
      requirementId: input.requirementId,
      versionId: input.versionId || null,
      sessionId: input.sessionId || null,
      question,
      answer,
      citations,
      createdAt: now
    }
  }

  private toChatMessage(row: MessageRow): ChatMessage {
    return {
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      text: row.text,
      mode: row.mode,
      citations: safeJsonArray(row.citations_json),
      createdAt: row.created_at,
      requirementId: row.requirement_id || null,
      versionId: row.version_id || null
    }
  }

  addMessage(
    sessionId: string,
    role: 'user' | 'assistant',
    text: string,
    mode: AgentMode,
    citations: string[] = [],
    context?: { requirementId?: string | null; versionId?: string | null }
  ): ChatMessage {
    const id = randomUUID()
    const now = new Date().toISOString()
    const requirementId = context?.requirementId || null
    const versionId = context?.versionId || null
    this.db.prepare(`
      INSERT INTO control_messages (id, session_id, role, text, mode, citations_json, requirement_id, version_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, sessionId, role, text, mode, JSON.stringify(citations), requirementId, versionId, now)
    this.db.prepare('UPDATE control_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId)
    return {
      id,
      sessionId,
      role,
      text,
      mode,
      citations,
      createdAt: now,
      requirementId,
      versionId
    }
  }

  setSessionMode(sessionId: string, mode: AgentMode): ControlSession {
    this.db.prepare('UPDATE control_sessions SET mode = ?, updated_at = ? WHERE id = ?').run(mode, new Date().toISOString(), sessionId)
    return this.getSession(sessionId)
  }

  updateSessionTitle(sessionId: string, title: string): void {
    this.db.prepare('UPDATE control_sessions SET title = ? WHERE id = ? AND title = ?').run(title.slice(0, 24), sessionId, '新会话')
  }

  setSandboxStatus(id: string, status: SandboxItem['status']): void {
    this.db.prepare('UPDATE sandbox_items SET status = ? WHERE id = ?').run(status, id)
  }

  listFlowCards(projectId: string): FlowCard[] {
    const cards = this.db.prepare('SELECT id, title, summary FROM flow_cards WHERE project_id = ?').all(projectId) as FlowCardRow[]
    const steps = this.db.prepare('SELECT * FROM flow_steps ORDER BY position ASC').all() as FlowStepRow[]
    return cards.map((card) => ({
      id: card.id,
      title: card.title,
      summary: card.summary,
      steps: steps
        .filter((step) => step.card_id === card.id)
        .map((step): FlowStep => ({
          id: step.id,
          position: step.position,
          label: step.label,
          kind: step.kind,
          note: step.note
        }))
    }))
  }

  listSandboxItems(projectId: string): SandboxItem[] {
    const rows = this.db
      .prepare('SELECT * FROM sandbox_items WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as SandboxItemRow[]
    return rows.map((row) => this.toSandboxItem(row))
  }

  listSandboxItemsByTurn(turnId: string): SandboxItem[] {
    const rows = this.db
      .prepare('SELECT * FROM sandbox_items WHERE turn_id = ? ORDER BY rowid ASC')
      .all(turnId) as SandboxItemRow[]
    return rows.map((row) => this.toSandboxItem(row))
  }

  private toSandboxItem(row: SandboxItemRow): SandboxItem {
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      status: row.status,
      description: row.description,
      payload: safeJsonValue(row.payload_json),
      result: safeJsonValue(row.result_json),
      createdAt: row.created_at,
      sessionId: row.session_id,
      ...(row.turn_id ? { turnId: row.turn_id } : {}),
      ...(row.tool_call_id ? { toolCallId: row.tool_call_id } : {}),
      ...(row.step ? { step: row.step } : {}),
      ...(row.side_effect_class ? { sideEffectClass: row.side_effect_class } : {}),
      ...(row.confirmed_at ? { confirmedAt: row.confirmed_at } : {}),
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      ...(row.local_user_label ? { localUserLabel: row.local_user_label } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {})
    }
  }

  createSandboxItem(
    projectId: string,
    sessionId: string,
    type: string,
    title: string,
    description: string,
    payload?: unknown,
    options: { turnId?: string; toolCallId?: string; step?: number; sideEffectClass?: string } = {}
  ): SandboxItem {
    const id = nextId('sb')
    const now = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO sandbox_items (
        id, project_id, session_id, type, title, status, description, payload_json, result_json, created_at,
        turn_id, tool_call_id, step, side_effect_class
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, projectId, sessionId, type, title, 'pending', description,
      payload === undefined ? null : JSON.stringify(payload), null, now,
      options.turnId || '', options.toolCallId || '', options.step || 0, options.sideEffectClass || ''
    )
    return {
      id, type, title, status: 'pending', description, payload, createdAt: now,
      ...(options.turnId ? { turnId: options.turnId } : {}),
      ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
      ...(options.step ? { step: options.step } : {}),
      ...(options.sideEffectClass ? { sideEffectClass: options.sideEffectClass } : {})
    }
  }

  getSandboxItem(id: string): SandboxItem {
    const row = this.db.prepare('SELECT * FROM sandbox_items WHERE id = ?').get(id) as SandboxItemRow | undefined
    if (!row) throw new Error('沙箱条目不存在')
    return this.toSandboxItem(row)
  }

  setSandboxResult(id: string, status: SandboxItem['status'], result: unknown): void {
    this.db.prepare('UPDATE sandbox_items SET status = ?, result_json = ?, finished_at = ?, confirmed_at = CASE WHEN confirmed_at = ? THEN ? ELSE confirmed_at END WHERE id = ?')
      .run(status, JSON.stringify(result ?? null), new Date().toISOString(), '', new Date().toISOString(), id)
  }

  /**
   * Atomically claim a pending sandbox item. The conditional UPDATE is the
   * final guard against two confirmations executing the same action twice.
   */
  claimSandboxItem(id: string, localUserLabel = ''): SandboxItem | null {
    const now = new Date().toISOString()
    const result = this.db.prepare(`
      UPDATE sandbox_items
      SET status = 'executing', confirmed_at = ?, local_user_label = ?
      WHERE id = ? AND status = 'pending'
    `).run(now, localUserLabel, id)
    return result.changes === 1 ? this.getSandboxItem(id) : null
  }

  finishSandboxItem(id: string, status: 'archived' | 'failed' | 'unknown', result: unknown, errorCode = ''): void {
    const now = new Date().toISOString()
    this.db.prepare(`
      UPDATE sandbox_items
      SET status = ?, result_json = ?, error_code = ?, finished_at = ?
      WHERE id = ?
    `).run(status, JSON.stringify(result ?? null), errorCode, now, id)
  }

  rejectSandboxItem(id: string): boolean {
    const now = new Date().toISOString()
    const result = this.db.prepare(`
      UPDATE sandbox_items
      SET status = 'discarded', finished_at = ?
      WHERE id = ? AND status = 'pending'
    `).run(now, id)
    return result.changes === 1
  }

  listSkills(projectId: string): SkillDefinition[] {
    const rows = this.db.prepare('SELECT * FROM skills WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as SkillRow[]
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      description: row.description,
      instructions: row.instructions,
      enabled: row.enabled !== 0,
      updatedAt: row.updated_at
    }))
  }

  createSkill(projectId: string, input: { name: string; description: string; instructions: string; enabled?: boolean }): SkillDefinition {
    const name = input.name.trim()
    if (!name) throw new Error('技能名称不能为空')
    this.assertProject(projectId)
    const now = new Date().toISOString()
    const id = nextId('skill')
    this.db.prepare(`
      INSERT INTO skills (id, project_id, name, description, instructions, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, name, input.description.trim(), input.instructions.trim(), input.enabled === false ? 0 : 1, now, now)
    const skill = this.listSkills(projectId).find((item) => item.id === id) as SkillDefinition
    this.recordCapabilityVersion(projectId, 'skill', id, skill, 'create')
    return skill
  }

  updateSkill(id: string, input: { name?: string; description?: string; instructions?: string; enabled?: boolean }): SkillDefinition {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as SkillRow | undefined
    if (!row) throw new Error('技能不存在')
    const builtin = isBuiltinSkillId(id)
    if (builtin && (input.name !== undefined || input.description !== undefined || input.instructions !== undefined)) {
      throw new Error('内置技能不可手动编辑，只能通过自我迭代优化')
    }
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('技能名称不能为空')
    this.db.prepare(`
      UPDATE skills SET name = ?, description = ?, instructions = ?, enabled = ?, updated_at = ? WHERE id = ?
    `).run(name, input.description ?? row.description, input.instructions ?? row.instructions, input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0, new Date().toISOString(), id)
    const skill = this.listSkills(row.project_id).find((item) => item.id === id) as SkillDefinition
    if (builtin && input.enabled === undefined) return skill
    this.recordCapabilityVersion(row.project_id, 'skill', id, skill, builtin ? '启用状态变更' : 'update')
    return skill
  }

  deleteSkill(id: string): void {
    const row = this.db.prepare('SELECT id FROM skills WHERE id = ?').get(id)
    if (!row) throw new Error('技能不存在')
    if (isBuiltinSkillId(id)) throw new Error('内置技能不可删除，只能通过自我迭代优化')
    this.db.prepare('DELETE FROM skills WHERE id = ?').run(id)
  }

  listWorkflows(projectId: string): WorkflowDefinition[] {
    const rows = this.db.prepare('SELECT * FROM workflows WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as WorkflowRow[]
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      description: row.description,
      steps: safeJsonArray(row.steps_json),
      enabled: row.enabled !== 0,
      triggerType: row.trigger_type === 'daily' ? 'daily' : 'manual',
      triggerTime: row.trigger_time || '',
      lastRunAt: row.last_run_at || '',
      updatedAt: row.updated_at
    }))
  }

  createWorkflow(projectId: string, input: { name: string; description: string; steps: string[]; enabled?: boolean; triggerType?: 'manual' | 'daily'; triggerTime?: string }): WorkflowDefinition {
    const name = input.name.trim()
    if (!name) throw new Error('工作流名称不能为空')
    this.assertProject(projectId)
    const now = new Date().toISOString()
    const id = nextId('workflow')
    this.db.prepare(`
      INSERT INTO workflows (id, project_id, name, description, steps_json, enabled, trigger_type, trigger_time, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, name, input.description.trim(), JSON.stringify(input.steps.filter((item) => item.trim())), input.enabled === false ? 0 : 1, input.triggerType === 'daily' ? 'daily' : 'manual', input.triggerTime || '', now, now)
    const workflow = this.listWorkflows(projectId).find((item) => item.id === id) as WorkflowDefinition
    this.recordCapabilityVersion(projectId, 'workflow', id, workflow, 'create')
    return workflow
  }

  updateWorkflow(id: string, input: { name?: string; description?: string; steps?: string[]; enabled?: boolean; triggerType?: 'manual' | 'daily'; triggerTime?: string }): WorkflowDefinition {
    const row = this.db.prepare('SELECT * FROM workflows WHERE id = ?').get(id) as WorkflowRow | undefined
    if (!row) throw new Error('工作流不存在')
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('工作流名称不能为空')
    this.db.prepare(`
      UPDATE workflows SET name = ?, description = ?, steps_json = ?, enabled = ?, trigger_type = ?, trigger_time = ?, updated_at = ? WHERE id = ?
    `).run(name, input.description ?? row.description, JSON.stringify((input.steps ?? safeJsonArray(row.steps_json)).filter((item) => item.trim())), input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0, input.triggerType === undefined ? row.trigger_type : input.triggerType === 'daily' ? 'daily' : 'manual', input.triggerTime === undefined ? row.trigger_time : input.triggerTime, new Date().toISOString(), id)
    const workflow = this.listWorkflows(row.project_id).find((item) => item.id === id) as WorkflowDefinition
    this.recordCapabilityVersion(row.project_id, 'workflow', id, workflow, 'update')
    return workflow
  }

  deleteWorkflow(id: string): void {
    const row = this.db.prepare('SELECT id FROM workflows WHERE id = ?').get(id)
    if (!row) throw new Error('工作流不存在')
    this.db.prepare('DELETE FROM workflows WHERE id = ?').run(id)
  }

  setWorkflowLastRun(id: string, timestamp: string): void {
    this.db.prepare('UPDATE workflows SET last_run_at = ? WHERE id = ?').run(timestamp, id)
  }

  private recordCapabilityVersion(projectId: string, entityType: 'skill' | 'workflow', entityId: string, payload: unknown, source: string): void {
    const max = this.db.prepare('SELECT COALESCE(MAX(version_no), 0) AS max_version FROM capability_versions WHERE project_id = ? AND entity_type = ? AND entity_id = ?').get(projectId, entityType, entityId) as { max_version: number }
    this.db.prepare(`
      INSERT INTO capability_versions (id, project_id, entity_type, entity_id, version_no, payload_json, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nextId('capv'), projectId, entityType, entityId, max.max_version + 1, JSON.stringify(payload), source, new Date().toISOString())
  }

  listCapabilityVersions(projectId: string, entityType: 'skill' | 'workflow', entityId: string): CapabilityVersion[] {
    const rows = this.db.prepare('SELECT * FROM capability_versions WHERE project_id = ? AND entity_type = ? AND entity_id = ? ORDER BY version_no DESC').all(projectId, entityType, entityId) as Array<{
      id: string
      entity_type: 'skill' | 'workflow'
      entity_id: string
      version_no: number
      payload_json: string
      source: string
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      versionNo: row.version_no,
      payload: (() => {
        try {
          const parsed = JSON.parse(row.payload_json) as unknown
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
        } catch {
          return {}
        }
      })(),
      source: row.source,
      createdAt: row.created_at
    }))
  }

  restoreCapabilityVersion(revisionId: string): { type: 'skill' | 'workflow'; id: string } {
    const row = this.db.prepare('SELECT * FROM capability_versions WHERE id = ?').get(revisionId) as {
      project_id: string
      entity_type: 'skill' | 'workflow'
      entity_id: string
      payload_json: string
    } | undefined
    if (!row) throw new Error('历史版本不存在')
    let payload: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(row.payload_json) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
    } catch {
      payload = {}
    }
    if (row.entity_type === 'skill') {
      if (isBuiltinSkillId(row.entity_id)) throw new Error('内置技能不可手动回滚，只能通过自我迭代优化')
      const skill = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(row.entity_id) as SkillRow | undefined
      if (!skill) throw new Error('技能不存在')
      this.db.prepare('UPDATE skills SET name = ?, description = ?, instructions = ?, enabled = ?, updated_at = ? WHERE id = ?').run(
        String(payload.name || skill.name),
        String(payload.description || skill.description),
        String(payload.instructions || skill.instructions),
        payload.enabled === false ? 0 : 1,
        new Date().toISOString(),
        row.entity_id
      )
      const next = this.listSkills(row.project_id).find((item) => item.id === row.entity_id) as SkillDefinition
      this.recordCapabilityVersion(row.project_id, 'skill', row.entity_id, next, 'restore')
      return { type: 'skill', id: row.entity_id }
    }
    const workflow = this.db.prepare('SELECT * FROM workflows WHERE id = ?').get(row.entity_id) as WorkflowRow | undefined
    if (!workflow) throw new Error('工作流不存在')
    const steps = Array.isArray(payload.steps) ? payload.steps.map((item) => String(item)) : safeJsonArray(workflow.steps_json)
    const triggerType = payload.triggerType === 'daily' ? 'daily' : payload.triggerType === 'manual' ? 'manual' : workflow.trigger_type
    const triggerTime = typeof payload.triggerTime === 'string' ? payload.triggerTime : workflow.trigger_time
    this.db.prepare('UPDATE workflows SET name = ?, description = ?, steps_json = ?, enabled = ?, trigger_type = ?, trigger_time = ?, updated_at = ? WHERE id = ?').run(
      String(payload.name || workflow.name),
      String(payload.description || workflow.description),
      JSON.stringify(steps),
      payload.enabled === false ? 0 : 1,
      triggerType,
      triggerTime,
      new Date().toISOString(),
      row.entity_id
    )
    const next = this.listWorkflows(row.project_id).find((item) => item.id === row.entity_id) as WorkflowDefinition
    this.recordCapabilityVersion(row.project_id, 'workflow', row.entity_id, next, 'restore')
    return { type: 'workflow', id: row.entity_id }
  }

  listMcpServers(projectId: string): McpServer[] {
    const rows = this.db.prepare('SELECT * FROM mcp_servers WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as McpServerRow[]
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      transport: (row.transport === 'sse' || row.transport === 'http' ? row.transport : 'stdio') as McpTransport,
      command: row.command,
      args: safeJsonArray(row.args_json),
      env: safeJsonObject(row.env_json),
      allowedTools: safeJsonArray(row.allowed_tools_json),
      enabled: row.enabled !== 0,
      updatedAt: row.updated_at
    }))
  }

  createMcpServer(projectId: string, input: { name: string; transport: McpTransport; command: string; args: string[]; env?: Record<string, string>; allowedTools?: string[]; enabled?: boolean }): McpServer {
    const name = input.name.trim()
    if (!name) throw new Error('MCP 名称不能为空')
    this.assertProject(projectId)
    const now = new Date().toISOString()
    const id = nextId('mcp')
    const transport = input.transport === 'sse' || input.transport === 'http' ? input.transport : 'stdio'
    this.db.prepare(`
      INSERT INTO mcp_servers (id, project_id, name, transport, command, args_json, env_json, allowed_tools_json, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, name, transport, input.command.trim(), JSON.stringify(input.args.filter((item) => item.trim())), JSON.stringify(input.env || {}), JSON.stringify(input.allowedTools || []), input.enabled === false ? 0 : 1, now, now)
    return this.listMcpServers(projectId).find((item) => item.id === id) as McpServer
  }

  updateMcpServer(id: string, input: { name?: string; transport?: McpTransport; command?: string; args?: string[]; env?: Record<string, string>; allowedTools?: string[]; enabled?: boolean }): McpServer {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as McpServerRow | undefined
    if (!row) throw new Error('MCP 配置不存在')
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('MCP 名称不能为空')
    const transport = input.transport === 'sse' || input.transport === 'http' ? input.transport : (input.transport ? 'stdio' : row.transport)
    this.db.prepare(`
      UPDATE mcp_servers SET name = ?, transport = ?, command = ?, args_json = ?, env_json = ?, allowed_tools_json = ?, enabled = ?, updated_at = ? WHERE id = ?
    `).run(name, transport, input.command ?? row.command, JSON.stringify((input.args ?? safeJsonArray(row.args_json)).filter((item) => item.trim())), JSON.stringify(input.env ?? safeJsonObject(row.env_json)), JSON.stringify(input.allowedTools ?? safeJsonArray(row.allowed_tools_json)), input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0, new Date().toISOString(), id)
    return this.listMcpServers(row.project_id).find((item) => item.id === id) as McpServer
  }

  deleteMcpServer(id: string): void {
    const row = this.db.prepare('SELECT id FROM mcp_servers WHERE id = ?').get(id)
    if (!row) throw new Error('MCP 配置不存在')
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id)
  }

  listEnvironments(projectId: string): ProjectEnvironment[] {
    let rows = this.db.prepare('SELECT * FROM project_environments WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as EnvironmentRow[]
    if (!rows.length) {
      const now = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO project_environments (id, project_id, name, kind, base_url, is_current, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(nextId('env'), projectId, '默认环境', '本地', '', 1, now, now)
      rows = this.db.prepare('SELECT * FROM project_environments WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as EnvironmentRow[]
    }
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      kind: row.kind,
      baseUrl: row.base_url,
      isCurrent: row.is_current !== 0
    }))
  }

  createEnvironment(projectId: string, input: { name: string; kind: string; baseUrl: string; isCurrent?: boolean }): ProjectEnvironment {
    const name = input.name.trim()
    if (!name) throw new Error('环境名称不能为空')
    this.assertProject(projectId)
    const now = new Date().toISOString()
    const id = nextId('env')
    const existing = this.listEnvironments(projectId)
    const makeCurrent = input.isCurrent === true || existing.length === 0
    if (makeCurrent) this.db.prepare('UPDATE project_environments SET is_current = 0 WHERE project_id = ?').run(projectId)
    this.db.prepare(`
      INSERT INTO project_environments (id, project_id, name, kind, base_url, is_current, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, name, input.kind || '本地', input.baseUrl.trim(), makeCurrent ? 1 : 0, now, now)
    return this.listEnvironments(projectId).find((item) => item.id === id) as ProjectEnvironment
  }

  updateEnvironment(id: string, input: { name?: string; kind?: string; baseUrl?: string; isCurrent?: boolean }): ProjectEnvironment {
    const row = this.db.prepare('SELECT * FROM project_environments WHERE id = ?').get(id) as EnvironmentRow | undefined
    if (!row) throw new Error('环境不存在')
    const name = (input.name ?? row.name).trim()
    if (!name) throw new Error('环境名称不能为空')
    if (input.isCurrent) this.db.prepare('UPDATE project_environments SET is_current = 0 WHERE project_id = ?').run(row.project_id)
    this.db.prepare(`
      UPDATE project_environments SET name = ?, kind = ?, base_url = ?, is_current = ?, updated_at = ? WHERE id = ?
    `).run(name, input.kind ?? row.kind, input.baseUrl ?? row.base_url, input.isCurrent === undefined ? row.is_current : input.isCurrent ? 1 : 0, new Date().toISOString(), id)
    return this.listEnvironments(row.project_id).find((item) => item.id === id) as ProjectEnvironment
  }

  deleteEnvironment(id: string): void {
    const row = this.db.prepare('SELECT * FROM project_environments WHERE id = ?').get(id) as EnvironmentRow | undefined
    if (!row) throw new Error('环境不存在')
    const entries = this.db.prepare('SELECT COUNT(*) AS count FROM vault_entries WHERE environment_id = ?').get(id) as { count: number }
    if (entries.count > 0) throw new Error('该环境下还有密码条目，不能删除')
    this.db.prepare('DELETE FROM project_environments WHERE id = ?').run(id)
    if (row.is_current) {
      const next = this.db.prepare('SELECT id FROM project_environments WHERE project_id = ? ORDER BY rowid ASC LIMIT 1').get(row.project_id) as { id: string } | undefined
      if (next) this.db.prepare('UPDATE project_environments SET is_current = 1 WHERE id = ?').run(next.id)
    }
  }

  listVaultEntries(projectId: string): VaultEntry[] {
    const rows = this.db.prepare('SELECT * FROM vault_entries WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as VaultRow[]
    return rows.map((row) => this.toVaultEntry(row))
  }

  createVaultEntry(
    projectId: string,
    input: { environmentId: string; type?: VaultEntryType; site: string; url: string; username: string; passwordEncrypted: string; note: string; strength: string; allowReveal?: boolean; allowCopy?: boolean; allowAutoFill?: boolean; allowedDomains?: string[] }
  ): VaultEntry {
    const site = input.site.trim()
    if (!site) throw new Error('站点名称不能为空')
    this.assertEnvironment(projectId, input.environmentId)
    const now = new Date().toISOString()
    const id = nextId('vault')
    const type = normalizeVaultEntryType(input.type)
    this.db.prepare(`
      INSERT INTO vault_entries (
        id, project_id, environment_id, type, site, url, username, password_encrypted, note, strength, password_updated_at,
        allow_reveal, allow_copy, allow_auto_fill, allowed_domains_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, projectId, input.environmentId, type, site, input.url.trim(), input.username.trim(), input.passwordEncrypted,
      input.note.trim(), input.strength, now, input.allowReveal === false ? 0 : 1, input.allowCopy === false ? 0 : 1,
      input.allowAutoFill ? 1 : 0, JSON.stringify(normalizeDomains(input.allowedDomains || [])), now, '刚刚'
    )
    this.recordVaultAudit(projectId, id, '创建条目', site)
    return this.listVaultEntries(projectId).find((item) => item.id === id) as VaultEntry
  }

  updateVaultEntry(
    id: string,
    input: { environmentId?: string; type?: VaultEntryType; site?: string; url?: string; username?: string; passwordEncrypted?: string; note?: string; strength?: string; allowReveal?: boolean; allowCopy?: boolean; allowAutoFill?: boolean; allowedDomains?: string[] }
  ): VaultEntry {
    const row = this.db.prepare('SELECT * FROM vault_entries WHERE id = ?').get(id) as VaultRow | undefined
    if (!row) throw new Error('密码条目不存在')
    if (input.environmentId) this.assertEnvironment(row.project_id, input.environmentId)
    const site = (input.site ?? row.site).trim()
    if (!site) throw new Error('站点名称不能为空')
    this.db.prepare(`
      UPDATE vault_entries
      SET environment_id = ?, type = ?, site = ?, url = ?, username = ?, password_encrypted = ?, note = ?, strength = ?, password_updated_at = ?,
          allow_reveal = ?, allow_copy = ?, allow_auto_fill = ?, allowed_domains_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.environmentId ?? row.environment_id,
      input.type === undefined ? normalizeVaultEntryType(row.type) : normalizeVaultEntryType(input.type),
      site,
      input.url ?? row.url,
      input.username ?? row.username,
      input.passwordEncrypted ?? row.password_encrypted,
      input.note ?? row.note,
      input.strength ?? row.strength,
      input.passwordEncrypted ? new Date().toISOString() : row.password_updated_at || '',
      input.allowReveal === undefined ? row.allow_reveal : input.allowReveal ? 1 : 0,
      input.allowCopy === undefined ? row.allow_copy : input.allowCopy ? 1 : 0,
      input.allowAutoFill === undefined ? row.allow_auto_fill : input.allowAutoFill ? 1 : 0,
      JSON.stringify(input.allowedDomains === undefined ? safeJsonArray(row.allowed_domains_json) : normalizeDomains(input.allowedDomains)),
      '刚刚',
      id
    )
    const permissionChanged = input.allowReveal !== undefined || input.allowCopy !== undefined || input.allowAutoFill !== undefined || input.allowedDomains !== undefined
    this.recordVaultAudit(row.project_id, id, permissionChanged ? '更新权限' : input.passwordEncrypted ? '更新密码' : '更新条目', site)
    return this.listVaultEntries(row.project_id).find((item) => item.id === id) as VaultEntry
  }

  deleteVaultEntry(id: string): void {
    const row = this.db.prepare('SELECT id, project_id, site FROM vault_entries WHERE id = ?').get(id) as { id: string; project_id: string; site: string } | undefined
    if (!row) throw new Error('密码条目不存在')
    this.db.prepare('DELETE FROM vault_entries WHERE id = ?').run(id)
    this.recordVaultAudit(row.project_id, id, '删除条目', row.site)
  }

  recordVaultAudit(projectId: string, entryId: string, action: string, detail: string): void {
    this.db.prepare(`
      INSERT INTO vault_audit (id, project_id, entry_id, action, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(nextId('vaudit'), projectId, entryId, action, detail, new Date().toISOString())
  }

  listVaultAudit(projectId: string): VaultAudit[] {
    const rows = this.db.prepare('SELECT * FROM vault_audit WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100').all(projectId) as Array<{
      id: string
      entry_id: string
      action: string
      detail: string
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      entryId: row.entry_id,
      action: row.action,
      detail: row.detail,
      createdAt: row.created_at
    }))
  }

  listVaultAuditPage(projectId: string, page = 1, pageSize = 10): {
    items: VaultAudit[]
    total: number
    page: number
    pageSize: number
  } {
    const safePageSize = Math.min(100, Math.max(1, Math.floor(pageSize) || 10))
    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM vault_audit WHERE project_id = ?').get(projectId) as { count: number }
    const total = totalRow.count
    const totalPages = Math.max(1, Math.ceil(total / safePageSize))
    const safePage = Math.min(Math.max(1, Math.floor(page) || 1), totalPages)
    const rows = this.db.prepare(`
      SELECT * FROM vault_audit
      WHERE project_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?
    `).all(projectId, safePageSize, (safePage - 1) * safePageSize) as Array<{
      id: string
      entry_id: string
      action: string
      detail: string
      created_at: string
    }>
    return {
      items: rows.map((row) => ({
        id: row.id,
        entryId: row.entry_id,
        action: row.action,
        detail: row.detail,
        createdAt: row.created_at
      })),
      total,
      page: safePage,
      pageSize: safePageSize
    }
  }

  exportVault(projectId: string): string {
    const environments = this.listEnvironments(projectId).map((environment) => ({
      id: environment.id,
      name: environment.name,
      kind: environment.kind,
      baseUrl: environment.baseUrl,
      isCurrent: environment.isCurrent
    }))
    const entries = this.listVaultEntries(projectId).map((entry) => ({
      environmentId: entry.environmentId,
      type: entry.type,
      site: entry.site,
      url: entry.url,
      username: entry.username,
      passwordEncrypted: this.getVaultEntryEncrypted(entry.id),
      note: entry.note,
      strength: entry.strength,
      passwordUpdatedAt: entry.passwordUpdatedAt,
      allowReveal: entry.allowReveal,
      allowCopy: entry.allowCopy,
      allowAutoFill: entry.allowAutoFill,
      allowedDomains: entry.allowedDomains
    }))
    return JSON.stringify({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      note: '密码使用当前系统安全存储加密，导出文件仅适合当前系统用户备份；跨机器导入后可能需要重新录入密码。',
      environments,
      entries
    }, null, 2)
  }

  importVault(serialized: string): { environments: number; entries: number } {
    let data: { schemaVersion?: number; environments?: Array<Record<string, unknown>>; entries?: Array<Record<string, unknown>> } = {}
    try {
      data = JSON.parse(serialized) as typeof data
    } catch {
      throw new Error('密码箱文件不是有效的 JSON')
    }
    if (Number(data.schemaVersion) !== 1) throw new Error('不支持的密码箱导入格式')
    const projectId = this.getProject().id
    const envMap = new Map<string, string>()
    let environmentCount = 0
    for (const item of Array.isArray(data.environments) ? data.environments : []) {
      const name = String(item.name || '').trim()
      if (!name) continue
      const existing = this.listEnvironments(projectId).find((env) => env.name === name && env.kind === String(item.kind || '本地'))
      if (existing) {
        envMap.set(String(item.id || ''), existing.id)
        continue
      }
      const created = this.createEnvironment(projectId, {
        name,
        kind: String(item.kind || '本地'),
        baseUrl: String(item.baseUrl || ''),
        isCurrent: false
      })
      envMap.set(String(item.id || ''), created.id)
      environmentCount += 1
    }
    let entryCount = 0
    for (const item of Array.isArray(data.entries) ? data.entries : []) {
      const environmentId = envMap.get(String(item.environmentId || '')) || this.listEnvironments(projectId)[0]?.id
      const site = String(item.site || '').trim()
      const passwordEncrypted = String(item.passwordEncrypted || '')
      if (!environmentId || !site || !passwordEncrypted) continue
      const created = this.createVaultEntry(projectId, {
        environmentId,
        type: normalizeVaultEntryType(item.type),
        site,
        url: String(item.url || ''),
        username: String(item.username || ''),
        passwordEncrypted,
        note: String(item.note || ''),
        strength: String(item.strength || '中'),
        allowReveal: item.allowReveal !== false,
        allowCopy: item.allowCopy !== false,
        allowAutoFill: item.allowAutoFill === true,
        allowedDomains: Array.isArray(item.allowedDomains) ? item.allowedDomains.map((domain) => String(domain)) : []
      })
      this.recordVaultAudit(projectId, created.id, '导入条目', created.site)
      entryCount += 1
    }
    return { environments: environmentCount, entries: entryCount }
  }

  getVaultEntryEncrypted(id: string): string {
    const row = this.db.prepare('SELECT password_encrypted FROM vault_entries WHERE id = ?').get(id) as { password_encrypted: string } | undefined
    if (!row) throw new Error('密码条目不存在')
    return row.password_encrypted
  }

  private toVaultEntry(row: VaultRow): VaultEntry {
    return {
      id: row.id,
      projectId: row.project_id,
      environmentId: row.environment_id,
      type: normalizeVaultEntryType(row.type),
      site: row.site,
      url: row.url,
      username: row.username,
      note: row.note,
      strength: row.strength,
      hasPassword: Boolean(row.password_encrypted),
      passwordUpdatedAt: row.password_updated_at || '',
      allowReveal: row.allow_reveal !== 0,
      allowCopy: row.allow_copy !== 0,
      allowAutoFill: row.allow_auto_fill !== 0,
      allowedDomains: safeJsonArray(row.allowed_domains_json),
      updatedAt: row.updated_at
    }
  }

  private assertProject(projectId: string): void {
    const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
    if (!project) throw new Error('项目不存在')
  }

  private assertEnvironment(projectId: string, environmentId: string): void {
    const environment = this.db.prepare('SELECT id FROM project_environments WHERE id = ? AND project_id = ?').get(environmentId, projectId)
    if (!environment) throw new Error('环境不存在')
  }

  recordModelUsage(
    projectId: string,
    sessionId: string | null,
    provider: string,
    model: string,
    promptTokens: number,
    completionTokens: number,
    estimatedCost: number,
    metrics?: {
      cachedPromptTokens?: number
      cacheWriteTokens?: number
      cacheReported?: boolean
      steps?: number
      toolCalls?: number
      durationMs?: number
      contextTokens?: number
    }
  ): void {
    this.db.prepare(`
      INSERT INTO model_usage (
        id, project_id, session_id, provider, model, prompt_tokens, completion_tokens, total_tokens,
        estimated_cost, cached_prompt_tokens, cache_write_tokens, cache_reported, steps, tool_calls, duration_ms, context_tokens, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextId('usage'),
      projectId,
      sessionId,
      provider,
      model,
      promptTokens,
      completionTokens,
      promptTokens + completionTokens,
      estimatedCost,
      metrics?.cachedPromptTokens || 0,
      metrics?.cacheWriteTokens || 0,
      (metrics?.cacheReported ?? ((metrics?.cachedPromptTokens || 0) > 0)) ? 1 : 0,
      metrics?.steps || 0,
      metrics?.toolCalls || 0,
      metrics?.durationMs || 0,
      metrics?.contextTokens || 0,
      new Date().toISOString()
    )
  }

  recordModelRequestUsage(
    projectId: string,
    sessionId: string | null,
    input: ModelRequestUsageInput
  ): void {
    this.db.prepare(`
      INSERT INTO model_request_usage (
        id, project_id, session_id, provider, model, kind, mode, step_index,
        prompt_tokens, completion_tokens, total_tokens, cached_prompt_tokens, cache_write_tokens,
        cache_reported, estimated_cost, compacted, duration_ms, catalog_hash, catalog_format_version, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextId('mreq'),
      projectId,
      sessionId,
      input.provider,
      input.model,
      input.kind,
      input.mode || null,
      input.stepIndex,
      input.promptTokens,
      input.completionTokens,
      input.totalTokens,
      input.cachedPromptTokens,
      input.cacheWriteTokens,
      input.cacheReported ? 1 : 0,
      input.estimatedCost,
      input.compacted ? 1 : 0,
      input.durationMs,
      input.catalogHash || '',
      input.catalogFormatVersion || 0,
      new Date().toISOString()
    )
  }

  getModelRequestUsage(sessionId: string, limit = 100): ModelRequestUsage[] {
    const count = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows = this.db.prepare(`
      SELECT * FROM model_request_usage WHERE session_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(sessionId, count) as Array<{
      id: string
      project_id: string
      session_id: string | null
      provider: string
      model: string
      kind: string
      mode: string | null
      step_index: number
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      cached_prompt_tokens: number
      cache_write_tokens: number
      cache_reported: number
      estimated_cost: number
      compacted: number
      duration_ms: number
      catalog_hash: string
      catalog_format_version: number
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      sessionId: row.session_id,
      provider: row.provider,
      model: row.model,
      kind: row.kind === 'compaction' ? 'compaction' : 'conversation',
      mode: (row.mode as AgentMode | null) || undefined,
      stepIndex: row.step_index,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      totalTokens: row.total_tokens,
      cachedPromptTokens: row.cached_prompt_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      cacheReported: row.cache_reported === 1,
      estimatedCost: row.estimated_cost,
      compacted: row.compacted === 1,
      durationMs: row.duration_ms,
      catalogHash: row.catalog_hash || undefined,
      catalogFormatVersion: row.catalog_format_version || undefined,
      createdAt: row.created_at
    }))
  }

  getSessionStats(sessionId: string): SessionUsageStats {
    const turns = this.db.prepare(`
      SELECT COUNT(*) AS count FROM control_messages WHERE session_id = ? AND role = 'user'
    `).get(sessionId) as { count: number }
    const usage = this.db.prepare(`
      SELECT COUNT(*) AS requests,
             COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
             COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN cache_reported = 1 THEN cached_prompt_tokens ELSE 0 END), 0) AS cached_prompt_tokens,
             COALESCE(SUM(CASE WHEN cache_reported = 1 THEN 1 ELSE 0 END), 0) AS cache_reported_requests,
             COALESCE(SUM(CASE WHEN cache_reported = 1 THEN prompt_tokens ELSE 0 END), 0) AS cache_eligible_prompt_tokens,
             COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
             COALESCE(SUM(steps), 0) AS steps
      FROM model_usage WHERE session_id = ?
    `).get(sessionId) as {
      requests: number
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      cached_prompt_tokens: number
      cache_reported_requests: number
      cache_eligible_prompt_tokens: number
      estimated_cost: number
      steps: number
    }
    const last = this.db.prepare(`
      SELECT completion_tokens, duration_ms, context_tokens
      FROM model_usage WHERE session_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(sessionId) as { completion_tokens: number; duration_ms: number; context_tokens: number } | undefined
    const promptTokens = usage.prompt_tokens
    const cacheEligiblePromptTokens = usage.cache_eligible_prompt_tokens
    return {
      turns: turns.count,
      steps: usage.steps,
      requests: usage.requests,
      promptTokens,
      completionTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens,
      cachedPromptTokens: usage.cached_prompt_tokens,
      cacheReportedRequests: usage.cache_reported_requests,
      cacheHitRate: cacheEligiblePromptTokens > 0 ? (usage.cached_prompt_tokens / cacheEligiblePromptTokens) * 100 : 0,
      estimatedCost: usage.estimated_cost,
      tokensPerSecond: last && last.duration_ms > 0 ? (last.completion_tokens / last.duration_ms) * 1000 : 0,
      contextTokens: last?.context_tokens || 0
    }
  }

  getUsageStats(projectId?: string): UsageStats {
    const scope = projectId ? 'WHERE project_id = ?' : ''
    const row = this.db.prepare(`
      SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
             COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(estimated_cost), 0) AS estimated_cost,
             COALESCE(SUM(CASE WHEN cache_reported = 1 THEN cached_prompt_tokens ELSE 0 END), 0) AS cached_prompt_tokens,
             COALESCE(SUM(CASE WHEN cache_reported = 1 THEN prompt_tokens ELSE 0 END), 0) AS cache_eligible_prompt_tokens
      FROM model_usage ${scope}
    `).get(...(projectId ? [projectId] : [])) as {
      requests: number
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      estimated_cost: number
      cached_prompt_tokens: number
      cache_eligible_prompt_tokens: number
    }
    return {
      requests: row.requests,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      totalTokens: row.total_tokens,
      estimatedCost: row.estimated_cost,
      cachedPromptTokens: row.cached_prompt_tokens,
      cacheHitRate: row.cache_eligible_prompt_tokens > 0
        ? (row.cached_prompt_tokens / row.cache_eligible_prompt_tokens) * 100
        : undefined
    }
  }

  listRecentProjectMessages(projectId: string, limit = 10): ChatMessage[] {
    const rows = this.db.prepare(`
      SELECT m.* FROM control_messages m
      JOIN control_sessions s ON s.id = m.session_id
      WHERE s.project_id = ?
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT ?
    `).all(projectId, limit) as MessageRow[]
    return rows.reverse().map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      text: row.text,
      mode: row.mode,
      citations: safeJsonArray(row.citations_json),
      createdAt: row.created_at
    }))
  }

  createWorkflowRun(
    projectId: string,
    workflowId: string,
    workflowName: string,
    input: string,
    output: string,
    steps: WorkflowRunStep[],
    status: WorkflowRun['status']
  ): WorkflowRun {
    const id = nextId('run')
    const createdAt = new Date().toISOString()
    this.db.prepare(`
      INSERT INTO workflow_runs (id, project_id, workflow_id, workflow_name, input, output, step_log_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, workflowId, workflowName, input, output, JSON.stringify(steps), status, createdAt)
    return { id, workflowId, workflowName, input, output, steps, status, createdAt }
  }

  listWorkflowRuns(projectId: string, workflowId?: string): WorkflowRun[] {
    const rows = (workflowId
      ? this.db.prepare('SELECT * FROM workflow_runs WHERE project_id = ? AND workflow_id = ? ORDER BY created_at DESC, rowid DESC').all(projectId, workflowId)
      : this.db.prepare('SELECT * FROM workflow_runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC').all(projectId)) as Array<{
      id: string
      workflow_id: string
      workflow_name: string
      input: string
      output: string
      step_log_json: string
      status: WorkflowRun['status']
      created_at: string
    }>
    return rows.map((row) => ({
      id: row.id,
      workflowId: row.workflow_id,
      workflowName: row.workflow_name,
      input: row.input,
      output: row.output,
      steps: safeJsonValueArray(row.step_log_json) as WorkflowRunStep[],
      status: row.status,
      createdAt: row.created_at
    }))
  }

  replaceKnowledgeChunks(
    projectId: string,
    chunks: Array<{ documentId: string; chunkIndex: number; content: string; embedding: number[] }>
  ): void {
    const now = new Date().toISOString()
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM knowledge_chunks WHERE project_id = ?').run(projectId)
      const insert = this.db.prepare(`
        INSERT INTO knowledge_chunks (id, project_id, document_id, chunk_index, content, embedding_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const chunk of chunks) {
        insert.run(nextId('chunk'), projectId, chunk.documentId, chunk.chunkIndex, chunk.content, JSON.stringify(chunk.embedding), now, now)
      }
      this.setSetting(`knowledge_indexed_at:${projectId}`, now)
    })()
  }

  listKnowledgeChunks(projectId: string): Array<{ documentId: string; chunkIndex: number; content: string; embedding: number[] }> {
    const rows = this.db.prepare('SELECT * FROM knowledge_chunks WHERE project_id = ? ORDER BY rowid ASC').all(projectId) as Array<{
      document_id: string
      chunk_index: number
      content: string
      embedding_json: string
    }>
    return rows.map((row) => ({
      documentId: row.document_id,
      chunkIndex: row.chunk_index,
      content: row.content,
      embedding: safeJsonNumberArray(row.embedding_json)
    }))
  }

  getKnowledgeStatus(projectId: string): KnowledgeIndexStatus {
    const docs = this.db.prepare('SELECT COUNT(*) AS count FROM documents WHERE project_id = ? AND enabled = 1').get(projectId) as { count: number }
    const chunks = this.db.prepare('SELECT COUNT(*) AS count FROM knowledge_chunks WHERE project_id = ?').get(projectId) as { count: number }
    return {
      documentCount: docs.count,
      chunkCount: chunks.count,
      indexedAt: this.getSetting(`knowledge_indexed_at:${projectId}`) || ''
    }
  }

  appendMcpAudit(
    projectId: string,
    serverId: string,
    serverName: string,
    toolName: string,
    args: unknown,
    result: string,
    meta: {
      sessionId?: string
      turnId?: string
      step?: number
      toolCallId?: string
      status?: 'ok' | 'error' | 'blocked'
      errorCode?: string
    } = {}
  ): void {
    this.db.prepare(`
      INSERT INTO mcp_audit (
        id, project_id, server_id, server_name, tool_name, args_json, result_text, created_at,
        session_id, turn_id, step, tool_call_id, status, error_code
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextId('audit'), projectId, serverId, serverName, toolName, JSON.stringify(args), result, new Date().toISOString(),
      meta.sessionId || '', meta.turnId || '', meta.step || 0, meta.toolCallId || '', meta.status || 'ok', meta.errorCode || ''
    )
  }

  listMcpAudit(projectId: string, limit = 50): Array<{
    id: string
    serverId: string
    serverName: string
    toolName: string
    args: unknown
    result: string
    createdAt: string
    sessionId: string
    turnId: string
    step: number
    toolCallId: string
    status: string
    errorCode: string
  }> {
    const rows = this.db.prepare('SELECT * FROM mcp_audit WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(projectId, limit) as Array<{
      id: string
      server_id: string
      server_name: string
      tool_name: string
      args_json: string
      result_text: string
      created_at: string
      session_id: string
      turn_id: string
      step: number
      tool_call_id: string
      status: string
      error_code: string
    }>
    return rows.map((row) => ({
      id: row.id,
      serverId: row.server_id,
      serverName: row.server_name,
      toolName: row.tool_name,
      args: safeJsonValue(row.args_json),
      result: row.result_text,
      createdAt: row.created_at,
      sessionId: row.session_id || '',
      turnId: row.turn_id || '',
      step: row.step || 0,
      toolCallId: row.tool_call_id || '',
      status: row.status || 'ok',
      errorCode: row.error_code || ''
    }))
  }

  listMcpAuditPage(projectId: string, page = 1, pageSize = 10): {
    items: Array<{
      id: string
      serverId: string
      serverName: string
      toolName: string
      args: unknown
      result: string
      createdAt: string
    }>
    total: number
    page: number
    pageSize: number
  } {
    const safePageSize = Math.min(100, Math.max(1, Math.floor(pageSize) || 10))
    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM mcp_audit WHERE project_id = ?').get(projectId) as { count: number }
    const total = totalRow.count
    const totalPages = Math.max(1, Math.ceil(total / safePageSize))
    const safePage = Math.min(Math.max(1, Math.floor(page) || 1), totalPages)
    const rows = this.db.prepare(`
      SELECT * FROM mcp_audit
      WHERE project_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?
    `).all(projectId, safePageSize, (safePage - 1) * safePageSize) as Array<{
      id: string
      server_id: string
      server_name: string
      tool_name: string
      args_json: string
      result_text: string
      created_at: string
    }>
    return {
      items: rows.map((row) => ({
        id: row.id,
        serverId: row.server_id,
        serverName: row.server_name,
        toolName: row.tool_name,
        args: safeJsonValue(row.args_json),
        result: row.result_text,
        createdAt: row.created_at
      })),
      total,
      page: safePage,
      pageSize: safePageSize
    }
  }

  private seedBuiltinCapabilitiesForAllProjects(): void {
    const projects = this.db.prepare('SELECT id FROM projects ORDER BY created_at ASC').all() as Array<{ id: string }>
    for (const project of projects) this.seedBuiltinCapabilities(project.id)
  }

  private seedBuiltinCapabilities(projectId: string): void {
    const marker = `builtin_capabilities_v7:${projectId}`
    if (this.getSetting(marker)) return
    const now = new Date().toISOString()
    const insertSkill = this.db.prepare(`
      INSERT OR IGNORE INTO skills (id, project_id, name, description, instructions, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const skill of BUILTIN_SKILLS) {
      const skillId = `builtin:skill:${projectId}:${skill.key}`
      const existing = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId) as SkillRow | undefined
      if (existing) {
        const existingAddendum = extractSelfEvolutionAddendum(existing.instructions)
        const existingBase = stripSelfEvolutionAddendum(existing.instructions)
        if (existing.name === skill.name && existing.description === skill.description && existingBase === skill.instructions) continue
        this.recordCapabilityVersion(projectId, 'skill', skillId, existing, '发布前版本')
        this.db.prepare('UPDATE skills SET name = ?, description = ?, instructions = ?, updated_at = ? WHERE id = ?').run(
          skill.name,
          skill.description,
          existingAddendum ? `${skill.instructions}\n\n${existingAddendum}` : skill.instructions,
          now,
          skillId
        )
        const updated = this.listSkills(projectId).find((item) => item.id === skillId)
        if (updated) this.recordCapabilityVersion(projectId, 'skill', skillId, updated, `正式版 ${BUILTIN_SKILLS_RELEASE}`)
      } else {
        insertSkill.run(skillId, projectId, skill.name, skill.description, skill.instructions, 1, now, now)
        const created = this.listSkills(projectId).find((item) => item.id === skillId)
        if (created) this.recordCapabilityVersion(projectId, 'skill', skillId, created, `正式版 ${BUILTIN_SKILLS_RELEASE}`)
      }
    }
    const insertMcp = this.db.prepare(`
      INSERT OR IGNORE INTO mcp_servers (id, project_id, name, transport, command, args_json, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const server of builtinMcpServers(this.workspacePath)) {
      insertMcp.run(
        `builtin:mcp:${projectId}:${server.key}`,
        projectId,
        server.name,
        server.transport,
        server.command,
        JSON.stringify(server.args),
        server.enabled ? 1 : 0,
        now,
        now
      )
    }
    this.setSetting(marker, '1')
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value)
  }

  getModelConfigWithoutKey(): Omit<ModelConfig, 'hasApiKey'> {
    const raw = this.getSetting('model_config')
    if (!raw) {
      const profiles = defaultDemoProfiles()
      return modelProfileView(profiles[0], profiles)
    }
    try {
      const parsed = JSON.parse(raw) as Partial<ModelConfig>
      if (Array.isArray(parsed.profiles) && parsed.profiles.length) {
        const profiles = parsed.profiles
          .map((profile, index) => sanitizeModelProfile(profile, `profile-${index + 1}`))
          .filter((profile): profile is ModelProfile => Boolean(profile))
        if (profiles.length) {
          const active = profiles.find((profile) => profile.id === parsed.activeProfileId)
            || profiles.find((profile) => profile.id === parsed.profileId)
            || profiles[0]
          return modelProfileView(active, profiles)
        }
      }
      // Legacy single-provider layout: derive one selectable profile per configured
      // model option and point all of them at the old workspace credential slot.
      const provider: ModelProvider = isModelProvider(parsed.provider) ? parsed.provider : 'demo'
      const models = sanitizeModelOptions(parsed.models, parsed.model, provider)
      const selected = models.find((item) => item.id === parsed.selectedModelId)
        || models.find((item) => item.model === parsed.model)
        || models[0]
      const baseUrl = parsed.baseUrl || MODEL_PROVIDER_PRESETS[provider].baseUrl || DEFAULT_MODEL_CONFIG.baseUrl
      const shared = {
        provider,
        baseUrl,
        inputPricePer1M: typeof parsed.inputPricePer1M === 'number' ? parsed.inputPricePer1M : 0,
        outputPricePer1M: typeof parsed.outputPricePer1M === 'number' ? parsed.outputPricePer1M : 0,
        ...(typeof parsed.cacheHitInputPricePer1M === 'number' && Number.isFinite(parsed.cacheHitInputPricePer1M) && parsed.cacheHitInputPricePer1M >= 0
          ? { cacheHitInputPricePer1M: parsed.cacheHitInputPricePer1M }
          : {}),
        ...(typeof parsed.cacheWriteInputPricePer1M === 'number' && Number.isFinite(parsed.cacheWriteInputPricePer1M) && parsed.cacheWriteInputPricePer1M >= 0
          ? { cacheWriteInputPricePer1M: parsed.cacheWriteInputPricePer1M }
          : {}),
        contextWindow: typeof parsed.contextWindow === 'number' ? parsed.contextWindow : 128000,
        maxToolIterations: typeof parsed.maxToolIterations === 'number' ? parsed.maxToolIterations : 32
      }
      const profiles = models.map((option, index) => sanitizeModelProfile({
        id: option.id || `legacy-model-${index + 1}`,
        name: option.label || option.model,
        ...shared,
        model: option.model,
        credentialRef: LEGACY_PROFILE_CREDENTIAL_REF
      }, option.id || `legacy-model-${index + 1}`)) as ModelProfile[]
      const active = profiles.find((profile) => profile.id === selected?.id) || profiles[0]
      return {
        ...shared,
        model: selected?.model || parsed.model || DEFAULT_MODEL_CONFIG.model,
        models,
        selectedModelId: selected?.id,
        profileId: active?.id,
        profileName: active?.name,
        credentialRef: LEGACY_PROFILE_CREDENTIAL_REF,
        profiles
      }
    } catch {
      const profiles = defaultDemoProfiles()
      return modelProfileView(profiles[0], profiles)
    }
  }

  saveModelConfigWithoutKey(config: Omit<ModelConfig, 'hasApiKey'>): void {
    if (Array.isArray(config.profiles) && config.profiles.length) {
      const profiles = config.profiles
        .map((profile, index) => sanitizeModelProfile(profile, `profile-${index + 1}`))
        .filter((profile): profile is ModelProfile => Boolean(profile))
      if (!profiles.length) throw new Error('至少保留一个有效的模型配置')
      const activeId = config.activeProfileId || config.profileId || config.selectedModelId || profiles[0].id
      const active = profiles.find((profile) => profile.id === activeId)
        || profiles.find((profile) => profile.provider === config.provider && profile.model === config.model)
        || profiles[0]
      this.setSetting('model_config', JSON.stringify({ version: 2, profiles, activeProfileId: active.id }))
      return
    }
    // Legacy callers that still submit the flat single-provider shape.
    this.setSetting('model_config', JSON.stringify(config))
  }

  selectModel(modelId: string): Omit<ModelConfig, 'hasApiKey'> {
    const config = this.getModelConfigWithoutKey()
    const profiles = config.profiles || []
    const selected = profiles.find((item) => item.id === modelId)
      || profiles.find((item) => item.model === modelId)
    if (!selected) throw new Error('模型配置不存在')
    this.saveModelConfigWithoutKey({
      ...config,
      profileId: selected.id,
      selectedModelId: selected.id,
      model: selected.model,
      profiles
    })
    return this.getModelConfigWithoutKey()
  }

  /**
   * Keep the full oversized tool output on disk while the model transcript only
   * carries a short head/tail preview plus this content-addressed outputId.
   */
  spillToolOutput(content: string): { id: string; path: string; chars: number } {
    const id = createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 24)
    const dir = path.join(this.workspacePath, '.workbench', 'cache', 'tool-outputs')
    fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, `${id}.txt`)
    if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 })
    return { id, path: filePath, chars: content.length }
  }

  /** Bounded, read-only paging over a previously spilled tool output. */
  readToolOutput(outputId: string, start = 0, maxChars = 2000): {
    outputId: string
    totalChars: number
    start: number
    end: number
    nextStart: number | null
    content: string
  } {
    if (!/^[a-f0-9]{24}$/.test(outputId)) throw new Error('无效的工具输出 ID')
    const filePath = path.join(this.workspacePath, '.workbench', 'cache', 'tool-outputs', `${outputId}.txt`)
    if (!fs.existsSync(filePath)) throw new Error('工具输出不存在或已被清理')
    const content = fs.readFileSync(filePath, 'utf8')
    const offset = Number.isFinite(start) ? Math.max(0, Math.floor(start)) : 0
    const limit = Number.isFinite(maxChars) ? Math.max(1, Math.min(2400, Math.floor(maxChars))) : 2000
    const actualStart = Math.min(offset, content.length)
    const end = Math.min(content.length, actualStart + limit)
    return {
      outputId,
      totalChars: content.length,
      start: actualStart,
      end,
      nextStart: end < content.length ? end : null,
      content: content.slice(actualStart, end)
    }
  }

  /**
   * Delete spilled tool-output files no longer referenced by any live
   * transcript, paused-turn snapshot or archived transcript. The cleanup
   * aborts without deleting anything if an archive cannot be read safely.
   */
  cleanupUnreferencedToolOutputs(): { removed: number; kept: number } {
    const dir = path.join(this.workspacePath, '.workbench', 'cache', 'tool-outputs')
    if (!fs.existsSync(dir)) return { removed: 0, kept: 0 }
    const referenced = new Set<string>()
    const pattern = /outputId=([a-f0-9]{24})/g
    const collect = (text: string): void => {
      pattern.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = pattern.exec(text)) !== null) referenced.add(match[1])
    }
    const sessions = this.db.prepare("SELECT model_transcript_json FROM control_sessions WHERE model_transcript_json <> ''").all() as Array<{ model_transcript_json: string }>
    for (const row of sessions) collect(row.model_transcript_json)
    const paused = this.db.prepare("SELECT value FROM settings WHERE key LIKE 'paused_turn:%'").all() as Array<{ value: string }>
    for (const row of paused) collect(row.value)
    const archives = this.db.prepare('SELECT file_path FROM transcript_archives').all() as Array<{ file_path: string }>
    for (const archive of archives) {
      try {
        const absolute = path.join(this.workspacePath, archive.file_path)
        if (fs.existsSync(absolute)) collect(gunzipSync(fs.readFileSync(absolute)).toString('utf8'))
      } catch {
        // If an archive cannot be read, keep every file rather than guess.
        return { removed: 0, kept: fs.readdirSync(dir).filter((name) => /^[a-f0-9]{24}\.txt$/.test(name)).length }
      }
    }
    let removed = 0
    let kept = 0
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{24}\.txt$/.test(name)) continue
      if (referenced.has(name.slice(0, 24))) {
        kept += 1
      } else {
        fs.unlinkSync(path.join(dir, name))
        removed += 1
      }
    }
    return { removed, kept }
  }

  close(): void {
    this.db.close()
  }

  checkpoint(): void {
    this.db.pragma('wal_checkpoint(TRUNCATE)')
  }
}

function safeJsonArray(value: string | null): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

function normalizeDomains(values: string[]): string[] {
  return Array.from(new Set(
    values
      .map((value) => value.trim().toLowerCase())
      .map((value) => value.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter(Boolean)
  ))
}

function sanitizeModelOptions(value: unknown, fallbackModel: string | undefined, provider: ModelProvider): ModelOption[] {
  const preset = MODEL_PROVIDER_PRESETS[provider].models
  if (provider === 'demo') return preset.map((item) => ({ ...item }))
  if (Array.isArray(value)) {
    const options: ModelOption[] = []
    for (const [index, item] of value.entries()) {
      if (!item || typeof item !== 'object') continue
      const raw = item as Record<string, unknown>
      const model = String(raw.model || '').trim()
      if (!model) continue
      options.push({
        id: String(raw.id || `model-${index}-${model}`),
        model,
        label: String(raw.label || model).trim() || model,
        description: raw.description ? String(raw.description) : undefined
      })
    }
    if (options.length) return options
  }
  const base = preset.map((item) => ({ ...item }))
  const fallback = fallbackModel?.trim()
  if (fallback && !base.some((item) => item.model === fallback)) {
    base.unshift({ id: `custom-${fallback}`, model: fallback, label: fallback, description: '当前已配置模型' })
  }
  return base.length ? base : fallback ? [{ id: fallback, model: fallback, label: fallback }] : []
}

function safeJsonValueArray(value: string | null): unknown[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function safeJsonValue(value: string | null): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function safeJsonObject(value: string | null): Record<string, string> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, item]) => typeof item === 'string')
        .map(([key, item]) => [key, item as string])
    )
  } catch {
    return {}
  }
}

function safeJsonNumberArray(value: string | null): number[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is number => typeof item === 'number') : []
  } catch {
    return []
  }
}

function searchSnippet(text: string, keyword: string, maxLength = 140): string {
  const clean = text.replace(/[#*`>]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const index = clean.toLowerCase().indexOf(keyword.toLowerCase())
  if (index < 0) return clean.length > maxLength ? `${clean.slice(0, maxLength)}…` : clean
  const start = Math.max(0, index - 42)
  const end = Math.min(clean.length, index + keyword.length + 72)
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`
}

function normalizeVersionReleaseStatus(status: string, releaseStatus: string | null): string {
  const release = (releaseStatus || '').trim()
  if (release && release !== '未上线') return release
  if (status === '已上线' || status === '开发中' || status === '未上线') return status
  if (status === '已归档') return '已上线'
  return release || '未上线'
}

export function shouldArchiveRequirementQa(question: string, answer: string, citations: string[] = []): boolean {
  const cleanQuestion = question.trim()
  const cleanAnswer = answer.trim()
  if (cleanQuestion.length < 4 || cleanAnswer.length < 40) return false
  if (/^(你好|您好|hi|hello|在吗|谢谢|感谢|好的|ok|收到|嗯+|测试)[\s!！。.?？~～]*$/i.test(cleanQuestion)) return false
  if (/^(已停止生成|调用失败|模型没有返回内容)/.test(cleanAnswer)) return false
  const plain = cleanAnswer
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`|_~\-]/g, ' ')
    .replace(/\s+/g, ' ')
  const structured = /(^|\n)\s*#{1,6}\s+/.test(cleanAnswer)
    || /(^|\n)\s*[-*+]\s+/.test(cleanAnswer)
    || /(^|\n)\s*\d+\.\s+/.test(cleanAnswer)
    || cleanAnswer.includes('|')
    || cleanAnswer.includes('```')
  if (plain.length >= 120) return true
  if (structured && plain.length >= 60) return true
  if (citations.length > 0 && plain.length >= 70) return true
  return false
}

function buildRiskText(detail: RequirementDetail): string {
  return [
    detail.title,
    detail.summary,
    detail.points.map((point) => `${point.title} ${point.detail}`).join(' '),
    detail.designLogic,
    detail.designNote,
    detail.designFlows.join(' '),
    detail.designImpacts.map((impact) => `${impact.dimension} ${impact.detail}`).join(' ')
  ].filter(Boolean).join('\n')
}

function riskTerms(detail: RequirementDetail): Set<string> {
  const text = [
    detail.title,
    detail.summary,
    ...detail.points.map((point) => point.title),
    ...detail.designFlows.map((flow) => flow.split(/[：:]/)[0]),
    ...detail.designImpacts.map((impact) => impact.dimension)
  ].join('\n')
  const tokens = new Set<string>()
  for (const segment of text.split(/[\s，,。；;：:、/→|（）()\[\]【】\-_]+/)) {
    const clean = segment.trim()
    if (clean.length >= 2 && clean.length <= 16) tokens.add(clean)
  }
  for (const match of text.matchAll(/[a-zA-Z][a-zA-Z0-9_\-/]{2,}/g)) {
    tokens.add(match[0].toLowerCase())
  }
  return tokens
}

function sharedRiskKeywords(left: Set<string>, right: Set<string>): string[] {
  const shared: string[] = []
  for (const token of left) {
    if (right.has(token)) shared.push(token)
  }
  const sorted = shared.sort((a, b) => b.length - a.length)
  const result: string[] = []
  for (const token of sorted) {
    if (result.some((item) => item.includes(token))) continue
    result.push(token)
    if (result.length >= 8) break
  }
  return result
}

function nextId(prefix: string): string {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`
}

export const AGENT_MODE_LABEL = modeLabels
