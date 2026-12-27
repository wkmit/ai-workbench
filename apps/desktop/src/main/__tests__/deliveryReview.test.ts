import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceDatabase } from '../db'
import { parseSemanticReviewResult, readSemanticReview, saveSemanticReview } from '../deliveryReview'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('independent semantic review state', () => {
  it('parses a fenced structured review and downgrades unknown severity conservatively to warn', () => {
    const result = parseSemanticReviewResult('```json\n{"summary":"需补充异常路径","issues":[{"ruleId":"missing_rule_path","severity":"block","sectionTitle":"5. 功能需求","quote":"导出后直接关闭","reason":"缺少失败恢复","suggestion":"补充超时与重试提示"},{"ruleId":"wording","severity":"critical","reason":"验收表述不可测试"}]}\n```')
    expect(result.issues).toHaveLength(2)
    expect(result.issues[0].severity).toBe('block')
    expect(result.issues[0].ruleId).toBe('missing_rule_path')
    expect(result.issues[1].severity).toBe('warn')
    expect(() => parseSemanticReviewResult('not json')).toThrow('没有返回可解析')
    expect(() => parseSemanticReviewResult('{"issues":"bad"}')).toThrow('缺少 issues 数组')
  })

  it('marks saved review passed, issues, or stale against the artifact digest', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-review-'))
    fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
    tempDirs.push(root)
    const db = new WorkspaceDatabase(root)
    try {
      saveSemanticReview(db, 'p1', 'v1', 'brp', 'digest-a', 'mock-model', [{ id: 'r1', ruleId: 'missing_rule_path', severity: 'warn', sectionTitle: '规则', quote: '', reason: '缺少恢复路径', suggestion: '补充' }])
      const issues = readSemanticReview(db, 'p1', 'v1', 'brp', 'digest-a')
      expect(issues.status).toBe('issues')
      expect(issues.warnCount).toBe(1)
      expect(readSemanticReview(db, 'p1', 'v1', 'brp', 'digest-b').status).toBe('stale')
      saveSemanticReview(db, 'p1', 'v1', 'prd', 'digest-p', 'mock-model', [])
      expect(readSemanticReview(db, 'p1', 'v1', 'prd', 'digest-p').status).toBe('passed')
      expect(readSemanticReview(db, 'p1', 'v1', 'prototype', 'digest-x').status).toBe('not_run')
    } finally {
      db.close()
    }
  })
})
