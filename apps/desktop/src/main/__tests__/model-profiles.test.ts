import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceDatabase } from '../db'
import { activeModelApiKey, hydrateModelConfig } from '../modelConfigRuntime'
import { MODEL_PROVIDER_PRESETS, providerNeedsApiKey } from '../../shared/modelPresets'
import type { SecretStore } from '../secrets'

const tempDirs: string[] = []

function createDb(): WorkspaceDatabase {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-model-profiles-'))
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

describe('multi-profile model configuration', () => {
  it('starts with one demo profile and exposes it in the canonical profile shape', () => {
    const db = createDb()
    try {
      const config = db.getModelConfigWithoutKey()
      expect(config.provider).toBe('demo')
      expect(config.profileId).toBe('demo')
      expect(config.profiles).toHaveLength(1)
      expect(config.profiles?.[0]).toMatchObject({
        id: 'demo',
        provider: 'demo',
        model: 'demo',
        credentialRef: 'legacy'
      })
      expect(config.models).toEqual([expect.objectContaining({ id: 'demo', model: 'demo' })])
    } finally {
      db.close()
    }
  })

  it('keeps several independently configured providers/models and switches the active one', () => {
    const db = createDb()
    try {
      db.saveModelConfigWithoutKey({
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        profiles: [
          {
            id: 'p-deepseek',
            name: 'DeepSeek 日常对话',
            provider: 'deepseek',
            baseUrl: 'https://api.deepseek.com',
            model: 'deepseek-flash',
            credentialRef: 'cred-deepseek',
            inputPricePer1M: 4,
            outputPricePer1M: 16,
            cacheHitInputPricePer1M: 1,
            contextWindow: 128000,
            maxToolIterations: 32
          },
          {
            id: 'p-openai',
            name: 'OpenAI 复杂推理',
            provider: 'custom',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-5.3',
            credentialRef: 'cred-openai',
            inputPricePer1M: 8,
            outputPricePer1M: 24,
            contextWindow: 200000,
            maxToolIterations: 48
          },
          {
            id: 'p-local',
            name: '本地 Qwen',
            provider: 'ollama',
            baseUrl: 'http://localhost:11434',
            model: 'qwen3:32b',
            credentialRef: 'cred-local',
            contextWindow: 64000
          }
        ],
        profileId: 'p-deepseek'
      })
      const initial = db.getModelConfigWithoutKey()
      expect(initial.profiles?.map((profile) => [profile.id, profile.provider, profile.model])).toEqual([
        ['p-deepseek', 'deepseek', 'deepseek-flash'],
        ['p-openai', 'custom', 'gpt-5.3'],
        ['p-local', 'ollama', 'qwen3:32b']
      ])
      expect(initial).toMatchObject({
        profileId: 'p-deepseek',
        profileName: 'DeepSeek 日常对话',
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        credentialRef: 'cred-deepseek',
        inputPricePer1M: 4,
        contextWindow: 128000
      })
      expect(initial.models?.map((item) => item.id)).toEqual(['p-deepseek', 'p-openai', 'p-local'])
      expect(initial.profiles?.[1].credentialRef).toBe('cred-openai')

      const switched = db.selectModel('p-openai')
      expect(switched).toMatchObject({
        profileId: 'p-openai',
        profileName: 'OpenAI 复杂推理',
        provider: 'custom',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5.3',
        credentialRef: 'cred-openai',
        inputPricePer1M: 8,
        outputPricePer1M: 24,
        contextWindow: 200000,
        maxToolIterations: 48
      })
      expect(switched.profiles).toHaveLength(3)
      expect(switched.selectedModelId).toBe('p-openai')

      const local = db.selectModel('p-local')
      expect(local).toMatchObject({ provider: 'ollama', model: 'qwen3:32b', profileId: 'p-local' })
      expect(() => db.selectModel('missing-profile')).toThrow('模型配置不存在')
    } finally {
      db.close()
    }
  })

  it('migrates the legacy single-provider model list into selectable profiles sharing the old credential slot', () => {
    const db = createDb()
    try {
      db.saveModelConfigWithoutKey({
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
        models: [
          { id: 'flash', model: 'deepseek-flash', label: 'DeepSeek Flash' },
          { id: 'pro', model: 'deepseek-v4-pro', label: 'DeepSeek Pro' }
        ],
        selectedModelId: 'flash',
        inputPricePer1M: 1,
        outputPricePer1M: 2,
        contextWindow: 128000
      })
      const legacy = db.getModelConfigWithoutKey()
      expect(legacy.models).toHaveLength(2)
      expect(legacy.selectedModelId).toBe('flash')
      expect(legacy.profiles).toHaveLength(2)
      expect(legacy.profiles?.map((profile) => profile.id)).toEqual(['flash', 'pro'])
      expect(legacy.profiles?.every((profile) => profile.credentialRef === 'legacy')).toBe(true)
      expect(legacy.profiles?.map((profile) => profile.model)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])

      const selected = db.selectModel('pro')
      expect(selected).toMatchObject({
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        selectedModelId: 'pro',
        profileId: 'pro',
        profileName: 'DeepSeek Pro',
        credentialRef: 'legacy'
      })
      expect(selected.profiles).toHaveLength(2)
      // Canonical v2 storage no longer keeps the legacy flat shape.
      const stored = JSON.parse(db.getSetting('model_config') || '{}') as { activeProfileId?: string }
      expect(stored.activeProfileId).toBe('pro')
    } finally {
      db.close()
    }
  })

  it('hydrates each profile key independently without exposing raw secrets', () => {
    const db = createDb()
    try {
      const keys: Record<string, string> = { 'cred-openai': 'sk-openai-secret' }
      const fakeSecrets = {
        hasApiKey: (ref: string) => Boolean(keys[ref]),
        getApiKey: (ref: string) => keys[ref]
      } as unknown as SecretStore
      db.saveModelConfigWithoutKey({
        provider: 'demo',
        baseUrl: '',
        model: 'demo',
        profiles: [
          { id: 'p-demo', name: '演示', provider: 'demo', baseUrl: '', model: 'demo', credentialRef: 'cred-demo' },
          { id: 'p-openai', name: 'OpenAI', provider: 'custom', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.3', credentialRef: 'cred-openai' }
        ],
        profileId: 'p-demo'
      })
      const hydratedDemo = hydrateModelConfig(db.getModelConfigWithoutKey(), fakeSecrets)
      expect(hydratedDemo.hasApiKey).toBe(false)
      expect(hydratedDemo.profiles?.map((profile) => [profile.id, profile.hasApiKey])).toEqual([
        ['p-demo', false],
        ['p-openai', true]
      ])
      expect(JSON.stringify(hydratedDemo)).not.toContain('sk-openai-secret')
      expect(activeModelApiKey(hydratedDemo, fakeSecrets)).toBeUndefined()

      db.selectModel('p-openai')
      const hydratedOpenAI = hydrateModelConfig(db.getModelConfigWithoutKey(), fakeSecrets)
      expect(hydratedOpenAI.hasApiKey).toBe(true)
      expect(activeModelApiKey(hydratedOpenAI, fakeSecrets)).toBe('sk-openai-secret')
    } finally {
      db.close()
    }
  })

  it('registers mainstream model vendors and preserves their provider ids in saved profiles', () => {
    const mainstream = [
      'deepseek', 'openai', 'anthropic', 'gemini', 'qwen', 'moonshot', 'zhipu', 'doubao',
      'hunyuan', 'wenxin', 'minimax', 'xai', 'mistral', 'groq', 'siliconflow', 'openrouter', 'ollama', 'custom'
    ]
    for (const provider of mainstream) {
      const preset = MODEL_PROVIDER_PRESETS[provider as keyof typeof MODEL_PROVIDER_PRESETS]
      expect(preset, provider).toBeTruthy()
      expect(preset.label.length, provider).toBeGreaterThan(0)
      if (provider !== 'ollama' && provider !== 'custom') expect(preset.baseUrl, provider).toMatch(/^https:\/\//)
    }
    expect(providerNeedsApiKey('openai')).toBe(true)
    expect(providerNeedsApiKey('qwen')).toBe(true)
    expect(providerNeedsApiKey('ollama')).toBe(false)
    expect(MODEL_PROVIDER_PRESETS.openai.baseUrl).toBe('https://api.openai.com/v1')
    expect(MODEL_PROVIDER_PRESETS.gemini.baseUrl).toContain('generativelanguage.googleapis.com')
    expect(MODEL_PROVIDER_PRESETS.qwen.baseUrl).toContain('dashscope.aliyuncs.com')

    const db = createDb()
    try {
      db.saveModelConfigWithoutKey({
        provider: 'qwen',
        baseUrl: MODEL_PROVIDER_PRESETS.qwen.baseUrl,
        model: 'qwen-plus',
        profiles: [
          { id: 'p-qwen', name: '通义千问', provider: 'qwen', baseUrl: MODEL_PROVIDER_PRESETS.qwen.baseUrl, model: 'qwen-plus', credentialRef: 'p-qwen' },
          { id: 'p-gemini', name: 'Gemini', provider: 'gemini', baseUrl: MODEL_PROVIDER_PRESETS.gemini.baseUrl, model: 'gemini-2.5-pro', credentialRef: 'p-gemini' },
          { id: 'p-xai', name: 'Grok', provider: 'xai', baseUrl: MODEL_PROVIDER_PRESETS.xai.baseUrl, model: 'grok-4', credentialRef: 'p-xai' }
        ],
        profileId: 'p-qwen'
      })
      const saved = db.getModelConfigWithoutKey()
      expect(saved.profiles?.map((profile) => profile.provider)).toEqual(['qwen', 'gemini', 'xai'])
      expect(saved).toMatchObject({ provider: 'qwen', model: 'qwen-plus', profileId: 'p-qwen' })
      expect(db.selectModel('p-gemini')).toMatchObject({ provider: 'gemini', model: 'gemini-2.5-pro', profileId: 'p-gemini' })
    } finally {
      db.close()
    }
  })
})
