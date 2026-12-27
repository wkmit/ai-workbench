import type { DeliveryArtifactKind, DeliveryReviewIssue, DeliveryReviewState, DeliveryTemplate } from '../shared/types'
import type { DeliveryGenerationContext } from './deliverySpec'
import type { WorkspaceDatabase } from './db'

interface StoredReview {
  digest: string
  reviewedAt: string
  model: string
  issues: DeliveryReviewIssue[]
}

const REVIEW_RULES = `请只从以下审查维度报告问题：
- unsupported_claim：没有来源支撑的事实、数字、权限、角色、承诺或接口；来源无法支持该表述。
- missing_requirement_point：版本需求或需求点没有进入产物，或仅在标题出现但规则/验收不可操作。
- contradiction：与输入需求、需求点、设计确认或 BRP 的明确内容矛盾；同一字段 / 状态 / 权限前后不一致。
- missing_rule_path：关键业务规则缺少触发条件、校验、权限、状态变化、失败提示或恢复路径。
- untestable_acceptance：验收标准空泛、无法判断通过 / 不通过，或未覆盖主要异常。
- scope_creep：把建议、假设或演示默认值写成已确认政策；BRP 进入页面控件与布局细节或市场分析。
- cross_artifact_mismatch：PRD 未承接 BRP 关键业务规则，或 PRD 的界面要求没有对应版本原型页面 / 状态。
- stale_or_pending：应标 TODO / 待确认而未标，或把模板示例当作当前业务事实。
不要为了凑数量报告问题；没有证据就不报。不得虚构上下文不存在的问题。`

export function emptyDeliveryReview(): DeliveryReviewState {
  return { status: 'not_run', reviewedAt: '', model: '', digest: '', issues: [], blockCount: 0, warnCount: 0 }
}

export function buildSemanticReviewMessages(
  kind: DeliveryArtifactKind,
  context: DeliveryGenerationContext,
  draft: string,
  deterministicIssues: string[],
  template?: DeliveryTemplate | null
): Array<{ role: 'system' | 'user'; content: string }> {
  if (kind === 'prototype') throw new Error('原型语义审查不在模型审查范围内，请使用结构与覆盖校验')
  const system = `你是独立的产品交付物语义审查员。你不改写产物、不补写需求，只返回 JSON 问题清单。
${REVIEW_RULES}
严重级别：block = 会误导研发实现或造成明显错误，必须修复；warn = 质量不足但不阻止人工确认。
输出严格 JSON：{"summary":"一句话审查结论","issues":[{"ruleId":"...","severity":"block|warn","sectionTitle":"所在章节标题","quote":"逐字摘自产物的原文片段，最多 160 字","reason":"为什么是问题及依据","suggestion":"最小修改建议"}]}
若没有发现问题，issues 必须为空数组。不要输出 Markdown。`
  const templateBlock = template ? { name: template.name, version: template.version, requiredSections: template.sections.map((section) => section.title) } : null
  const user = JSON.stringify({
    artifactKind: kind.toUpperCase(),
    reviewTask: kind === 'brp'
      ? '审查版本级 BRP 业务基线：是否事实有来源、覆盖全部需求与需求点、规则与验收可执行，是否越界写页面细节或市场分析。'
      : '审查 PRD：是否承接 BRP、覆盖需求与需求点、权限/状态/异常/验收可执行，是否与上下文和版本原型矛盾。',
    formatTemplate: templateBlock,
    deterministicValidationAlreadyReported: deterministicIssues,
    sourceContext: context,
    draft: kind === 'brp' ? draft : draft
  })
  return [{ role: 'system', content: system }, { role: 'user', content: user }]
}

function cleanField(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

export function parseSemanticReviewResult(raw: string): { summary: string; issues: DeliveryReviewIssue[] } {
  const stripped = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('语义审查没有返回可解析的 JSON')
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1))
  } catch {
    throw new Error('语义审查返回的 JSON 无法解析，原草稿未被修改')
  }
  const obj = parsed as { summary?: unknown; issues?: unknown }
  if (!Array.isArray(obj.issues)) throw new Error('语义审查返回缺少 issues 数组')
  const issues: DeliveryReviewIssue[] = []
  for (let index = 0; index < Math.min(obj.issues.length, 30); index += 1) {
    const item = obj.issues[index] as Record<string, unknown>
    const reason = cleanField(item.reason, 600)
    if (!reason) continue
    const ruleId = cleanField(item.ruleId, 60).replace(/[^a-zA-Z0-9_-]/g, '_') || 'semantic_issue'
    const severity = item.severity === 'block' ? 'block' : 'warn'
    issues.push({
      id: `review-${index + 1}-${ruleId}`,
      ruleId,
      severity,
      sectionTitle: cleanField(item.sectionTitle, 100),
      quote: cleanField(item.quote, 180),
      reason,
      suggestion: cleanField(item.suggestion, 500)
    })
  }
  return { summary: cleanField(obj.summary, 300), issues }
}

function reviewKey(projectId: string, versionId: string, kind: DeliveryArtifactKind): string {
  return `delivery_review:${projectId}:${versionId}:${kind}`
}

export function saveSemanticReview(db: WorkspaceDatabase, projectId: string, versionId: string, kind: DeliveryArtifactKind, digest: string, model: string, issues: DeliveryReviewIssue[]): void {
  const stored: StoredReview = { digest, reviewedAt: new Date().toISOString(), model, issues }
  db.setSetting(reviewKey(projectId, versionId, kind), JSON.stringify(stored))
}

export function readSemanticReview(db: WorkspaceDatabase, projectId: string, versionId: string, kind: DeliveryArtifactKind, currentDigest: string): DeliveryReviewState {
  try {
    const raw = db.getSetting(reviewKey(projectId, versionId, kind))
    if (!raw) return emptyDeliveryReview()
    const stored = JSON.parse(raw) as StoredReview
    const issues = Array.isArray(stored.issues) ? stored.issues : []
    const blockCount = issues.filter((item) => item.severity === 'block').length
    const warnCount = issues.length - blockCount
    const stale = stored.digest !== currentDigest
    return {
      status: stale ? 'stale' : issues.length ? 'issues' : 'passed',
      reviewedAt: stored.reviewedAt || '', model: stored.model || '', digest: stored.digest || '',
      issues, blockCount, warnCount
    }
  } catch {
    return emptyDeliveryReview()
  }
}

