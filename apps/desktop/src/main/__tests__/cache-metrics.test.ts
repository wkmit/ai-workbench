import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { estimateUsageCost, normalizeUsage } from '../aiClient'
import { pruneToolMessages } from '../compaction'
import { WorkspaceDatabase } from '../db'
import type { ModelConfig } from '../../shared/types'

const tempDirs: string[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-cache-metrics-'))
  fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
  tempDirs.push(root)
  return new WorkspaceDatabase(root)
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

const pricedConfig: ModelConfig = {
  provider: 'deepseek',
  baseUrl: 'http://127.0.0.1',
  model: 'deepseek-flash',
  hasApiKey: true,
  inputPricePer1M: 4,
  outputPricePer1M: 16
}

describe('cache accounting', () => {
  it('distinguishes reported cache misses from providers that never reported cache usage', () => {
    const deepseekHit = normalizeUsage({
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_cache_hit_tokens: 800,
      prompt_cache_miss_tokens: 200
    }, 'input', 'output')
    expect(deepseekHit).toMatchObject({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cachedPromptTokens: 800,
      cacheWriteTokens: 0,
      cacheReported: true
    })

    const deepseekZeroHit = normalizeUsage({
      prompt_tokens: 500,
      completion_tokens: 10,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 500
    }, 'input', 'output')
    expect(deepseekZeroHit).toMatchObject({ cachedPromptTokens: 0, cacheReported: true })

    const missOnly = normalizeUsage({
      prompt_tokens: 500,
      completion_tokens: 10,
      prompt_cache_miss_tokens: 100
    }, 'input', 'output')
    expect(missOnly).toMatchObject({ cachedPromptTokens: 400, cacheReported: true })

    const openaiCached = normalizeUsage({
      prompt_tokens: 500,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 128 }
    }, 'input', 'output')
    expect(openaiCached).toMatchObject({ cachedPromptTokens: 128, cacheReported: true })

    const unreported = normalizeUsage({
      prompt_tokens: 500,
      completion_tokens: 20,
      total_tokens: 520
    }, 'input', 'output')
    expect(unreported).toMatchObject({ cachedPromptTokens: 0, cacheReported: false })
    expect(unreported.cacheReported).toBe(false)
  })

  it('prices uncached input, cache reads, cache writes and output separately', () => {
    const usage = {
      promptTokens: 1_000_000,
      completionTokens: 200_000
    }
    // No cache prices configured: preserve the old all-input-at-full-price behavior.
    expect(estimateUsageCost(usage, pricedConfig)).toBeCloseTo(7.2, 6)
    expect(estimateUsageCost({
      ...usage,
      cachedPromptTokens: 600_000,
      cacheWriteTokens: 100_000
    }, {
      ...pricedConfig,
      cacheHitInputPricePer1M: 1,
      cacheWriteInputPricePer1M: 2
    })).toBeCloseTo(5.2, 6)
  })

  it('excludes unreported rows from cache-hit statistics while keeping their token totals', () => {
    const db = createDb()
    try {
      const project = db.createProject({ name: '缓存口径项目' })
      const session = db.createSession(project.id, 'execute')
      db.recordModelUsage(project.id, session.id, 'deepseek', 'deepseek-flash', 1000, 100, 0.01, {
        cachedPromptTokens: 900,
        cacheReported: true
      })
      db.recordModelUsage(project.id, session.id, 'ollama', 'local', 5000, 10, 0, {
        cacheReported: false
      })
      db.recordModelUsage(project.id, session.id, 'deepseek', 'deepseek-flash', 1000, 50, 0.02, {
        cachedPromptTokens: 0,
        cacheReported: true
      })
      const stats = db.getSessionStats(session.id)
      expect(stats).toMatchObject({
        requests: 3,
        promptTokens: 7000,
        completionTokens: 160,
        totalTokens: 7160,
        cachedPromptTokens: 900,
        cacheReportedRequests: 2
      })
      // Only the two reported calls form the denominator: 900 / (1000 + 1000).
      expect(stats.cacheHitRate).toBeCloseTo(45)
      const projectStats = db.getUsageStats(project.id)
      expect(projectStats).toMatchObject({
        requests: 3,
        promptTokens: 7000,
        cachedPromptTokens: 900
      })
      expect(projectStats.cacheHitRate).toBeCloseTo(45)
    } finally {
      db.close()
    }
  })

  it('backfills reported-hit markers for legacy usage rows during migration', () => {
    const db = createDb()
    const project = db.createProject({ name: '迁移口径项目' })
    const session = db.createSession(project.id, 'execute')
    db.recordModelUsage(project.id, session.id, 'deepseek', 'deepseek-flash', 1000, 100, 0.01, {
      cachedPromptTokens: 900,
      cacheReported: true
    })
    db.recordModelUsage(project.id, session.id, 'ollama', 'local', 2000, 20, 0)
    db.close()
    const root = tempDirs[tempDirs.length - 1]
    const raw = new Database(path.join(root, '.workbench', 'workbench.db'))
    raw.prepare('UPDATE model_usage SET cache_reported = 0').run()
    raw.close()
    const reopened = new WorkspaceDatabase(root)
    try {
      const stats = reopened.getSessionStats(session.id)
      expect(stats.promptTokens).toBe(3000)
      expect(stats.cachedPromptTokens).toBe(900)
      expect(stats.cacheReportedRequests).toBe(1)
      // Only the legacy row with positive cached tokens can be proven reported.
      expect(stats.cacheHitRate).toBeCloseTo(90)
    } finally {
      reopened.close()
    }
  })

  it('aggregates settings usage across all workspace projects instead of only the selected project', () => {
    const db = createDb()
    try {
      const first = db.createProject({ name: '用量项目一' })
      const second = db.createProject({ name: '用量项目二' })
      db.recordModelUsage(first.id, null, 'deepseek', 'deepseek-flash', 1000, 100, 0.01, {
        cachedPromptTokens: 400,
        cacheReported: true
      })
      db.recordModelUsage(second.id, null, 'custom', 'gpt-5.3', 2000, 200, 0.03, {
        cachedPromptTokens: 1500,
        cacheReported: true
      })
      const firstOnly = db.getUsageStats(first.id)
      expect(firstOnly).toMatchObject({ requests: 1, promptTokens: 1000, completionTokens: 100, cachedPromptTokens: 400 })
      const all = db.getUsageStats()
      expect(all).toMatchObject({
        requests: 2,
        promptTokens: 3000,
        completionTokens: 300,
        totalTokens: 3300,
        cachedPromptTokens: 1900
      })
      expect(all.estimatedCost).toBeCloseTo(0.04, 6)
      expect(all.cacheHitRate).toBeCloseTo(1900 / 3000 * 100, 4)
    } finally {
      db.close()
    }
  })

  it('spills oversized tool output to disk and keeps only a bounded head/tail preview', () => {
    const db = createDb()
    try {
      const huge = `HEAD-${'原始工具内容'.repeat(1500)}-MIDDLE-${'JSON字段与数据'.repeat(500)}-TAIL`
      expect(huge.length).toBeGreaterThan(12000)
      const record = db.spillToolOutput(huge)
      expect(record.id).toMatch(/^[a-f0-9]{24}$/)
      expect(record.chars).toBe(huge.length)
      expect(fs.existsSync(record.path)).toBe(true)
      expect(fs.readFileSync(record.path, 'utf8')).toBe(huge)
      expect(db.spillToolOutput(huge).id).toBe(record.id)

      const firstPage = db.readToolOutput(record.id, 0, 2400)
      expect(firstPage.totalChars).toBe(huge.length)
      expect(firstPage.content).toBe(huge.slice(0, 2400))
      expect(firstPage.nextStart).toBe(2400)
      const lastPage = db.readToolOutput(record.id, huge.length - 100, 2400)
      expect(lastPage.content).toBe(huge.slice(-100))
      expect(lastPage.nextStart).toBeNull()
      expect(db.readToolOutput(record.id, 0, 999999).content.length).toBe(2400)
      expect(() => db.readToolOutput('../outside')).toThrow('无效的工具输出 ID')
      expect(() => db.readToolOutput('0'.repeat(24))).toThrow('工具输出不存在')

      const pruned = pruneToolMessages(
        [{ role: 'tool', toolCallId: 'call-big', content: huge }],
        6000,
        (content) => db.spillToolOutput(content)
      )
      expect(pruned[0].content.length).toBeLessThan(2000)
      expect(pruned[0].content).toContain(`outputId=${record.id}`)
      expect(pruned[0].content).toContain('workbench_read_tool_output')
      expect(pruned[0].content).toContain(huge.slice(0, 100))
      expect(pruned[0].content).toContain(huge.slice(-100))
      expect(pruned[0].content).not.toContain('JSON字段与数据'.repeat(100))
      expect(pruned[0].toolCallId).toBe('call-big')

      // A placeholder already committed to an older session is frozen; the new
      // spill path must not rewrite it and invalidate that session's prefix.
      const legacyPlaceholder = {
        role: 'tool' as const,
        toolCallId: 'call-legacy',
        content: `${'旧输出'.repeat(2000)}\n…（工具输出过长，已截断 500 字符）`
      }
      let extraSpills = 0
      const unchanged = pruneToolMessages([legacyPlaceholder], 6000, (content) => {
        extraSpills += 1
        return db.spillToolOutput(content)
      })
      expect(unchanged[0]).toBe(legacyPlaceholder)
      expect(extraSpills).toBe(0)
      // The new preview is below the threshold and therefore idempotent too.
      expect(pruneToolMessages(pruned, 6000, (content) => db.spillToolOutput(content))[0]).toBe(pruned[0])
    } finally {
      db.close()
    }
  })
})
