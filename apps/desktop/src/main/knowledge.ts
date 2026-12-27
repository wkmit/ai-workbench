import type { KnowledgeIndexStatus, KnowledgeSearchHit } from '../shared/types'
import type { WorkspaceDatabase } from './db'

const EMBEDDING_DIMENSION = 384

export function chunkDocument(content: string, maxChars = 620): string[] {
  const text = content.replace(/\r\n/g, '\n').trim()
  if (!text) return []
  const paragraphs = text.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean)
  const chunks: string[] = []
  let current = ''
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current) {
        chunks.push(current)
        current = ''
      }
      for (let start = 0; start < paragraph.length; start += maxChars - 80) {
        chunks.push(paragraph.slice(start, start + maxChars))
        if (start + maxChars >= paragraph.length) break
      }
      continue
    }
    if (current && current.length + paragraph.length + 2 > maxChars) {
      chunks.push(current)
      current = paragraph
    } else {
      current = current ? `${current}\n\n${paragraph}` : paragraph
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export function embedText(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSION).fill(0)
  const normalized = text.toLowerCase().replace(/\s+/g, ' ')
  const tokens = new Set<string>()
  for (const token of normalized.match(/[a-z0-9_]+/g) || []) tokens.add(token)
  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g) || []
  for (const run of cjkRuns) {
    for (let index = 0; index < run.length; index += 1) {
      tokens.add(run[index])
      if (index + 1 < run.length) tokens.add(run.slice(index, index + 2))
      if (index + 2 < run.length) tokens.add(run.slice(index, index + 3))
    }
  }
  for (const token of tokens) {
    const hash = fnv1a(token)
    const index = Math.abs(hash) % EMBEDDING_DIMENSION
    vector[index] += (hash & 1) === 0 ? 1 : -1
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  return norm ? vector.map((value) => Number((value / norm).toFixed(6))) : vector
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < length; index += 1) {
    dot += a[index] * b[index]
    normA += a[index] * a[index]
    normB += b[index] * b[index]
  }
  if (!normA || !normB) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

export function reindexKnowledge(db: WorkspaceDatabase, projectId: string): KnowledgeIndexStatus {
  const documents = db.listDocuments(projectId).filter((doc) => doc.enabled)
  const chunks: Array<{ documentId: string; chunkIndex: number; content: string; embedding: number[] }> = []
  for (const document of documents) {
    const parts = chunkDocument(`${document.title}\n\n${document.content}`)
    parts.forEach((content, index) => {
      chunks.push({
        documentId: document.id,
        chunkIndex: index,
        content,
        embedding: embedText(content)
      })
    })
  }
  db.replaceKnowledgeChunks(projectId, chunks)
  return db.getKnowledgeStatus(projectId)
}

export function searchKnowledge(db: WorkspaceDatabase, projectId: string, query: string, limit = 4): KnowledgeSearchHit[] {
  const clean = query.trim()
  if (!clean) return []
  const chunks = db.listKnowledgeChunks(projectId)
  if (!chunks.length) return []
  const docs = new Map(db.listDocuments(projectId).map((doc) => [doc.id, doc]))
  const queryEmbedding = embedText(clean)
  return chunks
    .map((chunk) => ({
      documentId: chunk.documentId,
      documentTitle: docs.get(chunk.documentId)?.title || '未知文档',
      chunkIndex: chunk.chunkIndex,
      content: chunk.content,
      score: cosineSimilarity(queryEmbedding, chunk.embedding)
    }))
    .filter((hit) => hit.score > 0.02)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash | 0
}
