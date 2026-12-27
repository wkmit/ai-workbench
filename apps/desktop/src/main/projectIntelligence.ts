import { createHash } from 'node:crypto'
import type {
  BusinessUnit,
  CodeDesignProfile,
  CodeRepository,
  ExistingFeatureMatch,
  ExistingFunctionalityRepository,
  ExistingFunctionalityRequirement,
  ExistingFunctionalitySnapshot,
  MemoryEvolutionStats,
  PrototypeReferenceFeature,
  PrototypeSourceRepository,
  RequirementDetail
} from '../shared/types'

const STOP_KEYWORDS = new Set([
  '支持', '新增', '功能', '需求', '系统', '页面', '进行', '以及', '相关', '实现',
  '管理', '用户', '数据', '查询', '一个', '可以', '需要', '用于', '通过', '当前'
])

function uniqueLimited(values: Iterable<string>, limit = 20): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const clean = value.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
    if (result.length >= limit) break
  }
  return result
}

function clip(value: string, max: number): string {
  const clean = value.trim()
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean
}

export function repositoryScopeLabel(repository: CodeRepository, units: Array<{ id: string; name: string }>): string {
  if (!repository.businessUnitIds.length) return '全项目'
  return repository.businessUnitIds.map((unitId) => units.find((unit) => unit.id === unitId)?.name || '未知业务单元').join('、')
}

export function describeDesignProfile(profile?: CodeDesignProfile): string {
  if (!profile) return ''
  return [
    profile.primaryColor ? `主色 ${profile.primaryColor}` : '',
    profile.accentColor ? `辅助色 ${profile.accentColor}` : '',
    profile.backgroundColor ? `背景 ${profile.backgroundColor}` : '',
    profile.surfaceColor ? `表面 ${profile.surfaceColor}` : '',
    profile.textColor ? `文字 ${profile.textColor}` : '',
    profile.mutedColor ? `次要文字 ${profile.mutedColor}` : '',
    profile.borderColor ? `边框 ${profile.borderColor}` : '',
    profile.sidebarColor ? `侧边栏 ${profile.sidebarColor}` : '',
    profile.fontFamily ? `字体 ${profile.fontFamily}` : '',
    profile.borderRadius ? `圆角 ${profile.borderRadius}` : '',
    profile.layout ? `布局 ${profile.layout}` : ''
  ].filter(Boolean).join(' · ')
}

export function extractMatchKeywords(text: string): Set<string> {
  const normalized = String(text || '').toLowerCase().replace(/\s+/g, ' ')
  const keywords = new Set<string>()
  for (const match of normalized.matchAll(/[a-z0-9][a-z0-9_\-/]{1,}/g)) {
    const word = match[0]
    if (word.length >= 2 && !/^\d+$/.test(word)) keywords.add(word)
  }
  for (const match of normalized.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0]
    if (run.length <= 8) keywords.add(run)
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (!STOP_KEYWORDS.has(bigram)) keywords.add(bigram)
    }
  }
  return keywords
}

function scoreLabel(label: string, keywords: Set<string>): number {
  if (!label || !keywords.size) return 0
  const lower = label.toLowerCase()
  let score = 0
  for (const keyword of keywords) {
    if (lower.includes(keyword)) score += keyword.length >= 3 ? 2 : 1
  }
  return score
}

/**
 * Match a requirement / user request against the real capabilities in the code
 * index. Matching is intentionally conservative: unrelated labels are dropped
 * and the full as-is snapshot is still provided separately to the model.
 */
export function matchExistingFeatures(
  text: string,
  repositories: CodeRepository[],
  limit = 24,
  requirements: ExistingFunctionalityRequirement[] = []
): ExistingFeatureMatch[] {
  const keywords = extractMatchKeywords(text)
  if (!keywords.size) return []
  const matches: ExistingFeatureMatch[] = []
  const seen = new Set<string>()
  const push = (kind: ExistingFeatureMatch['kind'], label: string, repositoryId: string, repositoryName: string, detail?: string): void => {
    const cleanLabel = clip(label, 180)
    if (!cleanLabel) return
    const score = scoreLabel(cleanLabel, keywords) + (detail ? Math.min(2, scoreLabel(detail, keywords)) : 0)
    if (score <= 0) return
    const key = `${kind}|${repositoryId}|${cleanLabel.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    matches.push({ kind, label: cleanLabel, repositoryId, repositoryName, detail: detail ? clip(detail, 220) : undefined, score })
  }
  for (const repository of repositories) {
    const index = repository.index
    if (!index) continue
    push('module', repository.name, repository.id, repository.name, [repository.module, repository.description, index.description].filter(Boolean).join(' · '))
    for (const component of index.components || []) push('component', component, repository.id, repository.name)
    for (const route of index.routes || []) push('route', route, repository.id, repository.name)
    for (const api of index.apis || []) push('api', api, repository.id, repository.name)
    for (const table of index.tables || []) push('table', table, repository.id, repository.name)
    for (const flow of index.coreFlows || []) push('flow', flow, repository.id, repository.name)
  }
  for (const requirement of requirements) {
    if (!requirement.designLogic && !requirement.designFlows.length) continue
    const label = requirement.title
    const score = scoreLabel(label, keywords) + scoreLabel(requirement.designLogic, keywords)
    if (score <= 0) continue
    const key = `requirement||${requirement.id}`
    if (seen.has(key)) continue
    seen.add(key)
    matches.push({
      kind: 'requirement',
      label,
      repositoryName: `已有需求（${requirement.designStatus}）`,
      detail: clip([requirement.designLogic, requirement.designFlows.length ? `流程：${requirement.designFlows.slice(0, 6).join(' → ')}` : ''].filter(Boolean).join('；'), 220),
      score
    })
  }
  matches.sort((left, right) => right.score - left.score || left.repositoryName.localeCompare(right.repositoryName))
  return matches.slice(0, Math.max(1, limit))
}

export function toExistingFunctionalityRepository(repository: CodeRepository, scope: string): ExistingFunctionalityRepository {
  const index = repository.index
  return {
    id: repository.id,
    name: repository.name,
    module: repository.module || '',
    scope,
    indexed: Boolean(index),
    framework: index?.framework,
    uiLibrary: index?.uiLibrary,
    description: index?.description || repository.description || '',
    routes: index?.routes || [],
    apis: index?.apis || [],
    tables: index?.tables || [],
    components: index?.components || [],
    coreFlows: index?.coreFlows || [],
    frontendConstraints: index?.frontendConstraints || [],
    designProfile: index?.designProfile
  }
}

export function describeExistingFeatureMatch(match: ExistingFeatureMatch): string {
  const kindLabel: Record<ExistingFeatureMatch['kind'], string> = {
    module: '模块',
    component: '页面/组件',
    route: '路由',
    api: '接口',
    table: '数据模型',
    flow: '现有链路',
    requirement: '已有需求'
  }
  return `[${kindLabel[match.kind]}] ${match.label}${match.repositoryName ? `（${match.repositoryName}）` : ''}`
}

export function buildExistingFunctionalitySummary(repositories: ExistingFunctionalityRepository[], requirements: ExistingFunctionalityRequirement[]): string {
  const lines: string[] = []
  if (!repositories.length) {
    lines.push('尚未配置代码库。')
  } else if (!repositories.some((repo) => repo.indexed)) {
    lines.push('代码库尚未建立索引，暂无已有功能与原逻辑证据；请先加载代码记忆。')
  }
  for (const repo of repositories) {
    lines.push(`### ${repo.name}${repo.module ? ` · ${repo.module}` : ''}${repo.scope ? `（${repo.scope}）` : ''}`)
    if (!repo.indexed) {
      lines.push('- 状态：尚未建立索引，无法引用已有功能。')
      continue
    }
    lines.push(`- 技术画像：${[repo.framework, repo.uiLibrary, repo.description].filter(Boolean).join(' · ') || '未识别'}`)
    if (repo.components.length) lines.push(`- 现有页面/组件：${repo.components.slice(0, 16).join('、')}`)
    if (repo.routes.length) lines.push(`- 现有路由：${repo.routes.slice(0, 16).join('、')}`)
    if (repo.apis.length) lines.push(`- 现有接口：${repo.apis.slice(0, 16).join('、')}`)
    if (repo.tables.length) lines.push(`- 数据模型/表：${repo.tables.slice(0, 12).join('、')}`)
    if (repo.coreFlows.length) lines.push(`- 现有功能链路：${repo.coreFlows.slice(0, 4).join('；')}`)
    if (repo.frontendConstraints.length) lines.push(`- 前端约束：${repo.frontendConstraints.slice(0, 8).join('；')}`)
    const profileSummary = describeDesignProfile(repo.designProfile)
    if (profileSummary) lines.push(`- 设计基线：${profileSummary}`)
  }
  const requirementsWithLogic = requirements.filter((item) => item.designLogic || item.designFlows.length)
  if (requirementsWithLogic.length) {
    lines.push('', '### 既有需求中的原逻辑与规则')
    for (const item of requirementsWithLogic.slice(0, 12)) {
      lines.push(`- ${item.title}（${item.versionLabel} · ${item.designStatus}）：${[item.designLogic, item.designFlows.length ? `流程：${item.designFlows.slice(0, 6).join(' → ')}` : ''].filter(Boolean).join('；')}`)
    }
  }
  return clip(lines.join('\n'), 7000)
}

/**
 * Aggregate the frontend design baseline across all applicable repos. Backend
 * repositories never contribute UI tokens when a frontend repo is available.
 */
export function aggregateDesignProfile(repositories: CodeRepository[]): { profile: CodeDesignProfile; sources: PrototypeSourceRepository[] } {
  const indexed = repositories.filter((repo) => repo.index)
  const frontendRepos = indexed.filter((repo) => {
    const index = repo.index
    return Boolean(index && (index.designProfile || index.uiLibrary || index.primaryColor || index.frontendConstraints?.length))
  })
  const candidates = frontendRepos.length ? frontendRepos : indexed
  const profile: CodeDesignProfile = {}
  const colorTokens: string[] = []
  const sources: PrototypeSourceRepository[] = []
  for (const repo of candidates) {
    const index = repo.index
    if (!index) continue
    const design = index.designProfile
    const primaryColor = design?.primaryColor || index.primaryColor
    if (!profile.primaryColor && primaryColor) profile.primaryColor = primaryColor
    if (!profile.accentColor && design?.accentColor) profile.accentColor = design.accentColor
    if (!profile.backgroundColor && design?.backgroundColor) profile.backgroundColor = design.backgroundColor
    if (!profile.surfaceColor && design?.surfaceColor) profile.surfaceColor = design.surfaceColor
    if (!profile.textColor && design?.textColor) profile.textColor = design.textColor
    if (!profile.mutedColor && design?.mutedColor) profile.mutedColor = design.mutedColor
    if (!profile.borderColor && design?.borderColor) profile.borderColor = design.borderColor
    if (!profile.sidebarColor && design?.sidebarColor) profile.sidebarColor = design.sidebarColor
    if (!profile.fontFamily && design?.fontFamily) profile.fontFamily = design.fontFamily
    if (!profile.borderRadius && design?.borderRadius) profile.borderRadius = design.borderRadius
    if (!profile.layout && design?.layout) profile.layout = design.layout
    if (design?.colorTokens?.length) colorTokens.push(...design.colorTokens)
    sources.push({
      id: repo.id,
      name: repo.name,
      module: repo.module || '',
      framework: index.framework,
      uiLibrary: index.uiLibrary,
      primaryColor,
      fontFamily: design?.fontFamily,
      borderRadius: design?.borderRadius
    })
  }
  if (colorTokens.length) profile.colorTokens = uniqueLimited(colorTokens, 16)
  return { profile, sources: sources.slice(0, 8) }
}

/**
 * Pick the most relevant existing features for prototype references. Even when
 * keywords don't hit an exact label, the first frontend repository is used so the
 * prototype still states which real UI it follows.
 */
export function buildPrototypeReferences(text: string, repositories: CodeRepository[], limit = 3): PrototypeReferenceFeature[] {
  const indexedRepos = repositories.filter((repo) => repo.index)
  if (!indexedRepos.length) return []
  const frontendRepos = indexedRepos.filter((repo) => {
    const index = repo.index
    return Boolean(index && (index.designProfile || index.uiLibrary || index.primaryColor || index.frontendConstraints?.length))
  })
  const indexed = frontendRepos.length ? frontendRepos : indexedRepos
  const matches = matchExistingFeatures(text, indexed, 60)
  const scores = new Map<string, number>()
  const matchedLabels = new Map<string, string[]>()
  for (const match of matches) {
    if (!match.repositoryId) continue
    scores.set(match.repositoryId, (scores.get(match.repositoryId) || 0) + match.score)
    if (match.kind !== 'module' && match.kind !== 'requirement') {
      const current = matchedLabels.get(match.repositoryId) || []
      if (!current.includes(match.label)) current.push(match.label)
      matchedLabels.set(match.repositoryId, current)
    }
  }
  const frontendFirst = [...indexed].sort((left, right) => {
    const leftFront = left.index?.designProfile || left.index?.uiLibrary || left.index?.primaryColor ? 1 : 0
    const rightFront = right.index?.designProfile || right.index?.uiLibrary || right.index?.primaryColor ? 1 : 0
    return rightFront - leftFront
  })
  const ranked = [...frontendFirst].sort((left, right) => (scores.get(right.id) || 0) - (scores.get(left.id) || 0))
  const selected = ranked.slice(0, Math.max(1, limit))
  return selected.map((repo) => {
    const index = repo.index
    const matched = matchedLabels.get(repo.id) || []
    const labels = matched.length
      ? matched.slice(0, 5)
      : [
          ...(index?.components || []).slice(0, 2).map((item) => `页面 · ${item}`),
          ...(index?.routes || []).slice(0, 2).map((item) => `路由 · ${item}`)
        ]
    const matchedComponents = matched.filter((label) => index?.components?.includes(label))
    const matchedRoutes = matched.filter((label) => index?.routes?.includes(label))
    const matchedFlows = matched.filter((label) => index?.coreFlows?.includes(label))
    return {
      repositoryId: repo.id,
      repositoryName: repo.name,
      module: repo.module || '',
      score: scores.get(repo.id) || 0,
      framework: index?.framework,
      uiLibrary: index?.uiLibrary,
      routes: (matchedRoutes.length ? matchedRoutes : index?.routes || []).slice(0, 6),
      components: (matchedComponents.length ? matchedComponents : index?.components || []).slice(0, 6),
      flows: (matchedFlows.length ? matchedFlows : index?.coreFlows || []).slice(0, 3),
      labels: labels.slice(0, 5)
    }
  })
}

export interface ProjectLearningEvolutionInput {
  projectName: string
  iteration: number
  now?: string
  repositories: CodeRepository[]
  units: BusinessUnit[]
  requirements: RequirementDetail[]
  documents: Array<{ title: string; type: string }>
}

export interface ProjectLearningEvolutionOutput {
  memoryContent: string
  skillInstructions: string
  /** Project-specific addenda appended only to built-in skills, keyed by built-in skill key. */
  skillAddenda: Record<string, string>
  stats: MemoryEvolutionStats
  evidenceFingerprint: string
}

/**
 * Build the next self-evolved project memory and the auto-maintained skill
 * instructions from evidence. It is deterministic and evidence-bound: drafts are
 * never promoted to confirmed rules.
 */
export function buildProjectLearningEvolution(input: ProjectLearningEvolutionInput): ProjectLearningEvolutionOutput {
  const now = input.now || new Date().toISOString()
  const repositories = input.repositories
  const requirementDetails = input.requirements
  const confirmed = requirementDetails.filter((detail) => detail.designStatus === '已确认')
  const pending = requirementDetails.filter((detail) => detail.designStatus !== '已确认')
  const design = aggregateDesignProfile(repositories)
  const stats: MemoryEvolutionStats = {
    repositories: repositories.length,
    indexedRepositories: repositories.filter((repo) => repo.index).length,
    frontendRepositories: design.sources.filter((repo) => repo.primaryColor || repo.uiLibrary || repo.fontFamily).length,
    requirements: requirementDetails.length,
    confirmedRequirements: confirmed.length,
    documents: input.documents.length,
    routes: repositories.reduce((sum, repo) => sum + (repo.index?.routes.length || 0), 0),
    apis: repositories.reduce((sum, repo) => sum + (repo.index?.apis.length || 0), 0),
    tables: repositories.reduce((sum, repo) => sum + (repo.index?.tables.length || 0), 0),
    components: repositories.reduce((sum, repo) => sum + (repo.index?.components.length || 0), 0)
  }
  const snapshotRepositories = repositories.map((repo) => toExistingFunctionalityRepository(repo, repositoryScopeLabel(repo, input.units)))
  const existingSummary = buildExistingFunctionalitySummary(snapshotRepositories, requirementDetails.map((detail) => ({
    id: detail.id,
    title: detail.title,
    versionLabel: detail.versionLabel,
    designStatus: detail.designStatus,
    designLogic: detail.designLogic,
    designFlows: detail.designFlows
  })))

  const memoryLines: string[] = [
    `# 项目学习记忆（自动迭代 · 第 ${input.iteration} 版）`,
    '',
    `> 生成时间：${now}`,
    `> 证据：代码库 ${stats.repositories} 个（已索引 ${stats.indexedRepositories} 个、前端 ${stats.frontendRepositories} 个）、需求 ${stats.requirements} 条（已确认 ${stats.confirmedRequirements} 条）、文档 ${stats.documents} 份。`,
    '> 本记忆由工作台根据代码库索引、需求与已确认设计自动迭代生成；只将已确认设计作为业务规则，草稿一律保留【待确认】。',
    '',
    '## 一、现有功能与原逻辑（复用优先）',
    existingSummary,
    '',
    '## 二、已确认业务规则'
  ]
  if (confirmed.length) {
    for (const detail of confirmed.slice(0, 10)) {
      const points = detail.points.slice(0, 5).map((point) => point.title).join('、')
      memoryLines.push(`- 「${detail.title}」：${clip([detail.designLogic, detail.designFlows.length ? `关键流程 ${detail.designFlows.slice(0, 7).join(' → ')}` : '', points ? `要点 ${points}` : ''].filter(Boolean).join('；') || detail.summary || '已确认设计', 420)}`)
    }
  } else {
    memoryLines.push('尚无已确认设计。请勿将需求草稿当作确定规则；先完成设计确认后再作为项目规则复用。')
  }
  memoryLines.push('', '## 三、前端设计基线（原型与 UI 需求必须遵循）')
  const designSummary = describeDesignProfile(design.profile)
  if (designSummary) {
    memoryLines.push(`- 设计令牌：${designSummary}`)
    memoryLines.push(`- 风格来源：${design.sources.map((repo) => `${repo.name}${repo.module ? `（${repo.module}）` : ''}${repo.uiLibrary ? ` / ${repo.uiLibrary}` : ''}`).join('、')}`)
    const constraints = uniqueLimited(repositories.flatMap((repo) => repo.index?.frontendConstraints || []), 14)
    if (constraints.length) memoryLines.push(`- 前端约束：${constraints.join('；')}`)
    const components = uniqueLimited(repositories.flatMap((repo) => repo.index?.components || []), 20)
    if (components.length) memoryLines.push(`- 可复用现有页面/组件：${components.join('、')}`)
    const reference = buildPrototypeReferences(requirementDetails.map((item) => `${item.title} ${item.summary} ${item.designLogic} ${item.designFlows.join(' ')}`).join(' '), repositories, 3)
    if (reference.length) memoryLines.push(`- 原型参考已有功能：${reference.map((item) => `${item.repositoryName}：${item.labels.join('、') || '现有页面结构'}`).join('；')}`)
  } else {
    memoryLines.push('尚未索引到带前端信号的代码库；原型沿用默认界面基线并显式标注假设，加载前端代码库后自动迭代。')
  }
  memoryLines.push(
    '',
    '## 四、自迭代工作规则',
    '1. 需求拆解、需求分析、BRP/PRD 与原型生成前，先查阅「现有功能与原逻辑」，明确标注「复用 / 改造 / 新增」，不重复设计已有功能。',
    '2. 生成原型时先匹配相似已有功能，复用前端代码库的主色、字体、圆角、布局和组件习惯；生成后按设计基线自检并迭代修正。',
    '3. 仅「已确认业务规则」可作为确定事实；草稿、假设与缺失信息一律标【待确认】，不得编造页面、接口、数据表或字段。',
    '4. 代码库、需求与已确认设计变化后，工作台自动重新生成学习记忆，并仅优化内置技能的项目补充层；自定义技能不会被自动修改。人工设定与已确认基线优先于本记忆。'
  )
  memoryLines.push('', '## 五、待确认与准备度')
  if (pending.length) {
    memoryLines.push(`- 待确认设计的需求 ${pending.length} 条：${pending.slice(0, 8).map((detail) => detail.title).join('、')}。这些需求尚不能作为项目规则。`)
  } else if (requirementDetails.length) {
    memoryLines.push('- 当前需求设计均已确认，可作为后续需求复用的规则依据。')
  } else {
    memoryLines.push('- 尚无需求证据；录入并设计需求后将自动补充业务规则。')
  }
  const unindexed = repositories.filter((repo) => !repo.index)
  if (unindexed.length) memoryLines.push(`- 尚未建立索引的代码库 ${unindexed.length} 个：${unindexed.slice(0, 8).map((repo) => repo.name).join('、')}。加载代码记忆后再引用其原逻辑。`)
  if (!design.sources.length) memoryLines.push('- 尚未识别到前端代码库设计基线；建议为前端仓库建立索引。')
  if (!pending.length && !unindexed.length && design.sources.length) memoryLines.push('- 当前准备度良好：可复用前端设计基线与已确认需求规则。')

  const addendumEnd = '<!-- SELF_EVOLUTION_ADDENDUM_END -->'
  const addendumHeader = (role: string): string[] => [
    '<!-- SELF_EVOLUTION_ADDENDUM_START -->',
    `## 项目自学习补充 · 自动迭代第 ${input.iteration} 版（${role}）`,
    '> 由工作台根据当前项目代码库索引、需求与已确认设计自动生成；仅内置技能可通过自我迭代更新，本节内容不可手动编辑。'
  ]
  const confirmedRuleLines = confirmed.slice(0, 6).map((detail) =>
    `- 「${detail.title}」：${clip([detail.designLogic, detail.designFlows.length ? `关键流程 ${detail.designFlows.slice(0, 6).join(' → ')}` : ''].filter(Boolean).join('；') || detail.summary || '已确认设计', 260)}`)
  const confirmedRuleBlock = confirmedRuleLines.length
    ? confirmedRuleLines
    : ['- 尚无已确认设计；需求草稿与待确认内容只可作线索，必须标注【待确认】，不得当作确定规则。']
  const pendingTitles = pending.slice(0, 6).map((detail) => detail.title).join('、')
  const pendingLine = pending.length ? `- 待确认设计的需求（不可作为已确认规则）：${pendingTitles}${pending.length > 6 ? ' 等' : ''}` : ''
  const unindexedLine = unindexed.length ? `- 尚未建立索引的代码库：${unindexed.slice(0, 6).map((repo) => repo.name).join('、')}；引用前须先加载记忆或标注【待确认】。` : ''
  const referenceFeatures = buildPrototypeReferences(
    requirementDetails.map((item) => `${item.title} ${item.summary} ${item.designLogic} ${item.designFlows.join(' ')}`).join(' '),
    repositories,
    3
  )
  const referenceLine = referenceFeatures.length
    ? `- 相似已有功能参考：${referenceFeatures.map((item) => `${item.repositoryName}（${item.labels.slice(0, 4).join('、') || '现有页面结构'}）`).join('；')}`
    : '- 尚无已索引前端代码库可参考；沿用默认风格并显式标注假设。'
  const designLine = designSummary
    ? `- 设计令牌：${designSummary}${design.sources.length ? `；来源：${design.sources.map((repo) => `${repo.name}${repo.uiLibrary ? ` / ${repo.uiLibrary}` : ''}`).join('、')}` : ''}`
    : '- 尚无带前端信号的代码库设计基线；沿用默认风格并显式标注假设。'
  const constraintLine = (() => {
    const constraints = uniqueLimited(repositories.flatMap((repo) => repo.index?.frontendConstraints || []), 12)
    return constraints.length ? `- 现有前端约束：${constraints.join('；')}` : ''
  })()
  const repoAnchorLines = snapshotRepositories.slice(0, 6).map((repo) => {
    if (!repo.indexed) return `- ${repo.name}${repo.module ? `（${repo.module}）` : ''}：尚未索引，暂不能引用其原逻辑。`
    return `- ${repo.name}${repo.module ? `（${repo.module}）` : ''}［${repo.scope}］：${[repo.framework, repo.uiLibrary].filter(Boolean).join(' / ') || '技术栈未识别'}；页面/组件：${repo.components.slice(0, 6).join('、') || '暂无'}；路由：${repo.routes.slice(0, 6).join('、') || '暂无'}；接口：${repo.apis.slice(0, 5).join('、') || '暂无'}；数据模型：${repo.tables.slice(0, 5).join('、') || '暂无'}${repo.coreFlows.length ? `；已有链路：${clip(repo.coreFlows[0] || '', 150)}` : ''}`
  })
  if (!repoAnchorLines.length) repoAnchorLines.push('- 尚未配置代码库；依据代码的判断必须先声明证据缺口并标注【待确认】。')
  const compactRepoLines = snapshotRepositories.slice(0, 5).map((repo) =>
    repo.indexed
      ? `- ${repo.name}${repo.module ? `（${repo.module}）` : ''}：页面/组件 ${repo.components.slice(0, 4).join('、') || '暂无'}；路由 ${repo.routes.slice(0, 4).join('、') || '暂无'}；接口 ${repo.apis.slice(0, 4).join('、') || '暂无'}；数据模型 ${repo.tables.slice(0, 4).join('、') || '暂无'}`
      : `- ${repo.name}：尚未索引，不能引用其原逻辑。`)
  if (!compactRepoLines.length) compactRepoLines.push('- 尚未配置代码库；须声明缺少代码证据的假设。')
  const addendum = (lines: Array<string | false | undefined>): string => `${clip(lines.filter(Boolean).join('\n'), 4300)}\n${addendumEnd}`
  const skillAddenda: Record<string, string> = {
    'requirement-analysis': addendum([
      ...addendumHeader('需求文档与设计'),
      '',
      '### 现有功能与原逻辑（拆解与分析前必须核对）',
      ...repoAnchorLines,
      unindexedLine,
      '',
      '### 已确认业务规则',
      ...confirmedRuleBlock,
      pendingLine,
      '',
      '### 前端设计基线',
      designLine,
      constraintLine,
      referenceLine,
      '',
      '### 本轮自我迭代要求',
      '- 拆解需求、AI 重新分析与设计影响范围前先对照以上现有功能与原逻辑，明确写出「复用 / 改造 / 新增」及依据，不重复建设已有能力。',
      '- 复用现有入口、字段、接口与流程命名；与既有逻辑冲突时列出影响并标【待确认】，不静默覆盖。',
      '- 前端/原型相关需求必须遵循以上前端设计基线，优先参考相似已有功能。'
    ]),
    'brp-writing': addendum([
      ...addendumHeader('BRP 撰写与评审'),
      '',
      '### 本项目 As-Is 基线（写 BRP 前必须核对）',
      ...compactRepoLines,
      unindexedLine,
      '',
      '### 已确认业务规则',
      ...confirmedRuleBlock,
      pendingLine,
      designLine,
      '',
      '### 本轮自我迭代要求',
      '- 先写「现有功能与原逻辑（As-Is）」，再写目标范围（To-Be）；逐条标注复用/改造/新增边界及引用依据。',
      '- 不把草稿需求或待确认设计当作事实；与已确认规则冲突时列出冲突与影响。'
    ]),
    'prd-writing': addendum([
      ...addendumHeader('PRD 撰写与评审'),
      '',
      '### 本项目功能与设计基线（写 PRD 前必须核对）',
      ...compactRepoLines,
      unindexedLine,
      '',
      '### 已确认业务规则',
      ...confirmedRuleBlock,
      pendingLine,
      designLine,
      constraintLine,
      referenceLine,
      '',
      '### 本轮自我迭代要求',
      '- 功能需求先写清复用的现有页面/接口/数据模型与改造点，再补充新增逻辑；禁止重复设计已有能力。',
      '- 页面与交互章节须对照前端设计基线与已有功能参考，保留迭代得分与对照说明。'
    ]),
    'prototype-design': addendum([
      ...addendumHeader('原型设计与走查'),
      '',
      '### 前端设计基线（生成原型必须应用）',
      designLine,
      constraintLine,
      referenceLine,
      '',
      '### 已确认业务规则（原型需覆盖）',
      ...confirmedRuleBlock,
      pendingLine,
      '',
      '### 原型自迭代要求',
      '- 生成前匹配最相似的已有功能，沿用其页面结构、导航、组件和文案习惯；不得用通用模板覆盖现有项目风格。',
      '- 按「生成 → 对照设计基线与已有功能自检 → 修正 → 复核」迭代，检查主色、背景、表面、边框、字体、圆角、已有功能对照、键盘焦点可见与减少动效。',
      '- 每轮保留评分与优化点；缺少前端代码库证据时明确声明假设，不编造字段、页面或接口。'
    ]),
    'control-project-ops': addendum([
      ...addendumHeader('总控：项目与版本操作'),
      `- 当前证据：代码库 ${stats.repositories} 个（已索引 ${stats.indexedRepositories} 个）、需求 ${stats.requirements} 条（已确认 ${stats.confirmedRequirements} 条）、文档 ${stats.documents} 份。`,
      '- 调整业务单元或代码库关联范围时保持版本适用范围一致；代码库或需求变化会自动触发学习记忆与内置技能迭代，不要手动编辑或删除内置技能。'
    ]),
    'control-requirement-ops': addendum([
      ...addendumHeader('总控：需求与需求点操作'),
      '- 创建/拆解需求前先读取「已有功能与原逻辑」并调用 workbench_get_existing_functionality；在需求点中写清复用的现有页面、路由、接口、数据模型与改造/新增点。',
      ...confirmedRuleBlock.slice(0, 4),
      pendingLine
    ]),
    'control-prd-doc-ops': addendum([
      ...addendumHeader('总控：PRD 与项目文档操作'),
      '- 生成或更新 PRD、文档前先对照「已有功能与原逻辑」与前端设计基线，引用证据并标注【待确认】；禁止把草稿当成已确认事实。',
      designLine,
      ...confirmedRuleBlock.slice(0, 4),
      pendingLine
    ])
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({
    projectName: input.projectName,
    repositories: repositories.map((repo) => ({
      id: repo.id,
      name: repo.name,
      module: repo.module,
      branch: repo.branch,
      unitIds: repo.businessUnitIds,
      enabled: repo.enabled,
      lastIndexedAt: repo.lastIndexedAt,
      index: repo.index ? {
        framework: repo.index.framework,
        uiLibrary: repo.index.uiLibrary,
        description: repo.index.description,
        routes: repo.index.routes,
        apis: repo.index.apis,
        tables: repo.index.tables,
        components: repo.index.components,
        coreFlows: repo.index.coreFlows,
        frontendConstraints: repo.index.frontendConstraints,
        designProfile: repo.index.designProfile
      } : null
    })),
    requirements: requirementDetails.map((detail) => ({
      id: detail.id,
      title: detail.title,
      summary: detail.summary,
      versionLabel: detail.versionLabel,
      businessUnitId: detail.businessUnitId,
      designStatus: detail.designStatus,
      refineStatus: detail.refineStatus,
      points: detail.points.map((point) => `${point.title}:${point.detail}`),
      designLogic: detail.designLogic,
      designFlows: detail.designFlows,
      designImpacts: detail.designImpacts
    })),
    documents: input.documents.map((doc) => `${doc.type}:${doc.title}`)
  })).digest('hex').slice(0, 24)
  return {
    memoryContent: clip(memoryLines.join('\n'), 8000),
    skillInstructions: skillAddenda['requirement-analysis'] || '',
    skillAddenda,
    stats,
    evidenceFingerprint: fingerprint
  }
}

export function makeExistingFunctionalitySnapshot(
  repositories: ExistingFunctionalityRepository[],
  requirements: ExistingFunctionalityRequirement[],
  matches: ExistingFeatureMatch[] = []
): ExistingFunctionalitySnapshot {
  return {
    generatedAt: new Date().toISOString(),
    summary: buildExistingFunctionalitySummary(repositories, requirements),
    repositories,
    requirements,
    matches
  }
}
