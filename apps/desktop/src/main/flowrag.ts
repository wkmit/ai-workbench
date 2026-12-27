import type { FlowCard } from '../shared/types'

export interface FlowPathResult {
  card: FlowCard
  path: string
  score: number
}

/**
 * Phase 0 FlowRAG: deterministic, explicit-path retrieval.
 * The full control-flow graph and hybrid graph/vector retrieval arrive in Phase 2.
 */
export function retrieveFlowPath(cards: FlowCard[], query: string): FlowPathResult | undefined {
  if (!cards.length) return undefined
  const normalized = query.trim().toLowerCase()
  const tokens = normalized
    .split(/[\s,，。；;：:、/\\]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2)
  let best: FlowPathResult | undefined
  for (const card of cards) {
    const haystack = [
      card.title,
      card.summary,
      ...card.steps.map((step) => `${step.label} ${step.note}`)
    ].join(' ').toLowerCase()
    let score = 0
    for (const token of tokens) {
      if (haystack.includes(token)) score += token.length
    }
    for (const keyword of ['审批', '导出', '流程', '申请', '水印', '检索']) {
      if (normalized.includes(keyword) && haystack.includes(keyword)) score += 3
    }
    if (score > 0 && (!best || score > best.score)) {
      best = {
        card,
        score,
        path: card.steps.map((step) => step.label).join(' → ')
      }
    }
  }
  return best
}

export function flowCardText(card: FlowCard): string {
  const path = card.steps.map((step) => step.label).join(' → ')
  return `${card.title}：${path}`
}
