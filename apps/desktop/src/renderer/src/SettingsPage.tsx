import { Activity, Bot, Check, Download, FolderOpen, KeyRound, Palette, Plus, RefreshCw, Save, Server, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AppUpdateStatus, BootstrapData, ModelConfig, ModelProfile, ModelProvider } from '../../shared/types'
import { MODEL_PROVIDER_PRESETS, providerNeedsApiKey } from '../../shared/modelPresets'
import DropdownSelect from './DropdownSelect'
import PersonalizationPanel from './PersonalizationPanel'
import { usePersonalization } from './personalization'

interface Props {
  bootstrap: BootstrapData
  onModelConfigChange: (config: ModelConfig) => void
  onRefresh: () => Promise<void>
}

type SettingsTab = 'ai' | 'workspace' | 'appearance'

interface ProfileDraft {
  id: string
  name: string
  provider: ModelProvider
  baseUrl: string
  model: string
  credentialRef: string
  hasApiKey: boolean
  apiKey: string
  clearApiKey: boolean
  inputPrice: string
  outputPrice: string
  cacheHitPrice: string
  cacheWritePrice: string
  contextWindow: string
  maxToolIterations: string
  showAdvanced: boolean
}

function profileToDraft(profile: ModelProfile): ProfileDraft {
  return {
    id: profile.id,
    name: profile.name || profile.model,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    model: profile.model,
    credentialRef: profile.credentialRef || profile.id,
    hasApiKey: profile.hasApiKey === true,
    apiKey: '',
    clearApiKey: false,
    inputPrice: String(profile.inputPricePer1M ?? 0),
    outputPrice: String(profile.outputPricePer1M ?? 0),
    cacheHitPrice: profile.cacheHitInputPricePer1M === undefined ? '' : String(profile.cacheHitInputPricePer1M),
    cacheWritePrice: profile.cacheWriteInputPricePer1M === undefined ? '' : String(profile.cacheWriteInputPricePer1M),
    contextWindow: String(profile.contextWindow ?? 128000),
    maxToolIterations: String(profile.maxToolIterations ?? 32),
    showAdvanced: profile.provider === 'custom' || profile.baseUrl !== MODEL_PROVIDER_PRESETS[profile.provider].baseUrl
  }
}

function configToDrafts(config: ModelConfig): ProfileDraft[] {
  if (config.profiles?.length) return config.profiles.map(profileToDraft)
  return [profileToDraft({
    id: config.profileId || config.selectedModelId || 'profile-default',
    name: config.profileName || config.model,
    provider: config.provider,
    baseUrl: config.baseUrl,
    model: config.model,
    credentialRef: config.credentialRef || 'legacy',
    hasApiKey: config.hasApiKey,
    inputPricePer1M: config.inputPricePer1M,
    outputPricePer1M: config.outputPricePer1M,
    cacheHitInputPricePer1M: config.cacheHitInputPricePer1M,
    cacheWriteInputPricePer1M: config.cacheWriteInputPricePer1M,
    contextWindow: config.contextWindow,
    maxToolIterations: config.maxToolIterations
  })]
}

function profileNeedsKey(profile: Pick<ProfileDraft, 'provider'>): boolean {
  return providerNeedsApiKey(profile.provider)
}

function profileConfigured(profile: ProfileDraft): boolean {
  return profile.provider === 'demo' || profile.provider === 'ollama'
    || Boolean(profile.apiKey.trim())
    || (profile.hasApiKey && !profile.clearApiKey)
}

function profileStatus(profile: ProfileDraft): string {
  if (profile.provider === 'demo') return '演示模式'
  if (profile.provider === 'ollama') return '本地模型'
  return profileConfigured(profile) ? '已配置密钥' : '未配置 KEY'
}

export default function SettingsPage({ bootstrap, onModelConfigChange, onRefresh }: Props): React.JSX.Element {
  const { workspace, modelConfig } = bootstrap
  const { t } = usePersonalization()
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('ai')
  const [profiles, setProfiles] = useState<ProfileDraft[]>(() => configToDrafts(modelConfig))
  const [activeProfileId, setActiveProfileId] = useState(modelConfig.profileId || modelConfig.selectedModelId || modelConfig.profiles?.[0]?.id || '')
  const [editingProfileId, setEditingProfileId] = useState(modelConfig.profileId || modelConfig.selectedModelId || modelConfig.profiles?.[0]?.id || '')
  const [testingId, setTestingId] = useState('')
  const [testResults, setTestResults] = useState<Record<string, string>>({})
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, string[]>>({})
  const [usageStats, setUsageStats] = useState(bootstrap.usageStats)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [backupBusy, setBackupBusy] = useState(false)
  const [updateBusy, setUpdateBusy] = useState(false)
  const [updateResult, setUpdateResult] = useState('')
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus>('upToDate')
  const [updateVersion, setUpdateVersion] = useState<string | undefined>(undefined)
  const [updatePercent, setUpdatePercent] = useState<number | undefined>(undefined)
  const providerOptions = Object.entries(MODEL_PROVIDER_PRESETS).map(([id, item]) => ({
    value: id,
    label: item.label,
    meta: item.requiresApiKey ? '需要 API Key' : '无需 Key'
  }))

  useEffect(() => {
    window.workbench.bootstrap.get().then((next) => setUsageStats(next.usageStats)).catch(() => undefined)
  }, [])

  useEffect(() => window.workbench.app.onUpdateEvent((event) => {
    if (event.message) setUpdateResult(event.message)
    if (event.version) setUpdateVersion(event.version)
    if (typeof event.percent === 'number') setUpdatePercent(event.percent)
    setUpdateStatus(event.status)
  }), [])

  const patchProfile = (id: string, patch: Partial<ProfileDraft>): void => {
    setProfiles((current) => current.map((profile) => profile.id === id ? { ...profile, ...patch } : profile))
  }

  const changeProvider = (id: string, nextProvider: ModelProvider): void => {
    const preset = MODEL_PROVIDER_PRESETS[nextProvider]
    const firstModel = preset.models[0]?.model || ''
    setProfiles((current) => current.map((profile) => profile.id === id
      ? {
          ...profile,
          provider: nextProvider,
          baseUrl: preset.baseUrl,
          model: firstModel,
          apiKey: '',
          clearApiKey: false,
          showAdvanced: nextProvider === 'custom'
        }
      : profile))
    setDiscoveredModels((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
    setTestResults((current) => ({ ...current, [id]: '' }))
    setMessage('')
    setError('')
  }

  const addProfile = (): void => {
    const id = `profile-${Date.now()}-${Math.floor(Math.random() * 10000)}`
    const preset = MODEL_PROVIDER_PRESETS.deepseek
    const firstModel = preset.models[0]?.model || ''
    const draft: ProfileDraft = {
      id,
      name: `新模型 ${profiles.length + 1}`,
      provider: 'deepseek',
      baseUrl: preset.baseUrl,
      model: firstModel,
      credentialRef: id,
      hasApiKey: false,
      apiKey: '',
      clearApiKey: false,
      inputPrice: '0',
      outputPrice: '0',
      cacheHitPrice: '',
      cacheWritePrice: '',
      contextWindow: '128000',
      maxToolIterations: '32',
      showAdvanced: false
    }
    setProfiles((current) => [...current, draft])
    setEditingProfileId(id)
    setMessage('')
    setError('')
  }

  const removeProfile = (id: string): void => {
    if (profiles.length <= 1) return
    const remaining = profiles.filter((profile) => profile.id !== id)
    setProfiles(remaining)
    if (activeProfileId === id) setActiveProfileId(remaining[0]?.id || '')
    if (editingProfileId === id) setEditingProfileId(remaining[0]?.id || '')
    setDiscoveredModels((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
    setTestResults((current) => ({ ...current, [id]: '' }))
  }

  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setError('')
    setMessage('')
    try {
      const cleaned = profiles.map((profile) => {
        const preset = MODEL_PROVIDER_PRESETS[profile.provider]
        const model = profile.model.trim()
        const name = profile.name.trim() || model
        if (!model) throw new Error(`「${profile.name.trim() || '未命名模型'}」缺少 API 模型 ID`)
        return {
          id: profile.id,
          name,
          provider: profile.provider,
          baseUrl: profile.baseUrl.trim() || preset.baseUrl,
          model,
          credentialRef: profile.credentialRef,
          inputPricePer1M: Math.max(0, Number(profile.inputPrice) || 0),
          outputPricePer1M: Math.max(0, Number(profile.outputPrice) || 0),
          ...(profile.cacheHitPrice.trim() === '' ? {} : { cacheHitInputPricePer1M: Math.max(0, Number(profile.cacheHitPrice) || 0) }),
          ...(profile.cacheWritePrice.trim() === '' ? {} : { cacheWriteInputPricePer1M: Math.max(0, Number(profile.cacheWritePrice) || 0) }),
          contextWindow: Number(profile.contextWindow) || 128000,
          maxToolIterations: Number(profile.maxToolIterations) || 32,
          ...(profile.apiKey.trim() ? { apiKey: profile.apiKey.trim() } : {}),
          ...(profile.clearApiKey ? { clearApiKey: true } : {})
        }
      })
      if (!cleaned.length) throw new Error('请至少保留一个模型配置')
      const active = cleaned.find((profile) => profile.id === activeProfileId) || cleaned[0]
      const next = await window.workbench.model.saveConfig({
        provider: active.provider,
        baseUrl: active.baseUrl,
        model: active.model,
        profileId: active.id,
        profiles: cleaned
      })
      const nextDrafts = configToDrafts(next)
      setProfiles(nextDrafts)
      setActiveProfileId(next.profileId || next.selectedModelId || nextDrafts[0]?.id || '')
      setEditingProfileId(next.profileId || next.selectedModelId || nextDrafts[0]?.id || '')
      setDiscoveredModels({})
      setTestResults({})
      onModelConfigChange(next)
      setMessage('模型配置已保存')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存模型配置失败')
    } finally {
      setSaving(false)
    }
  }

  const testProfile = async (profile: ProfileDraft): Promise<void> => {
    if (testingId) return
    const model = profile.model.trim()
    if (!model) {
      setTestResults((current) => ({ ...current, [profile.id]: '请先填写模型 ID' }))
      return
    }
    setTestingId(profile.id)
    setTestResults((current) => ({ ...current, [profile.id]: '' }))
    setError('')
    try {
      const result = await window.workbench.model.test({
        provider: profile.provider,
        baseUrl: profile.baseUrl.trim() || MODEL_PROVIDER_PRESETS[profile.provider].baseUrl,
        model,
        apiKey: profile.apiKey.trim() || undefined,
        credentialRef: profile.credentialRef
      })
      setTestResults((current) => ({
        ...current,
        [profile.id]: result.ok ? `连接成功 · ${result.latencyMs} ms` : `连接失败：${result.error || '未知错误'}`
      }))
    } catch (caught) {
      setTestResults((current) => ({
        ...current,
        [profile.id]: `连接失败：${caught instanceof Error ? caught.message : '未知错误'}`
      }))
    } finally {
      setTestingId('')
    }
  }

  const discoverModels = async (profile: ProfileDraft): Promise<void> => {
    if (testingId) return
    setTestingId(profile.id)
    setTestResults((current) => ({ ...current, [profile.id]: '' }))
    setError('')
    try {
      const list = await window.workbench.model.listModels({
        provider: profile.provider,
        baseUrl: profile.baseUrl.trim() || MODEL_PROVIDER_PRESETS[profile.provider].baseUrl,
        model: profile.model.trim(),
        apiKey: profile.apiKey.trim() || undefined,
        credentialRef: profile.credentialRef
      })
      setDiscoveredModels((current) => ({ ...current, [profile.id]: list.slice(0, 80) }))
      if (list.length && !list.includes(profile.model.trim())) patchProfile(profile.id, { model: list[0] })
      setTestResults((current) => ({
        ...current,
        [profile.id]: list.length ? `发现 ${list.length} 个模型，可在上方下拉框选择` : '没有发现模型'
      }))
    } catch (caught) {
      setTestResults((current) => ({
        ...current,
        [profile.id]: `模型列表获取失败：${caught instanceof Error ? caught.message : '未知错误'}`
      }))
    } finally {
      setTestingId('')
    }
  }

  const backup = async (): Promise<void> => {
    if (backupBusy) return
    setBackupBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.workspace.backup()
      if (!result.canceled) setMessage(`备份完成：${result.path || ''}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '备份工作空间失败')
    } finally {
      setBackupBusy(false)
    }
  }

  const restore = async (): Promise<void> => {
    if (backupBusy) return
    if (!window.confirm('恢复会解压备份并打开一个新的工作空间，不会覆盖当前工作空间。继续？')) return
    setBackupBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.workbench.workspace.restore()
      if (result.canceled) return
      if (result.result?.status === 'opened') {
        await onRefresh()
        setMessage(`已恢复并打开：${result.path || ''}`)
      } else {
        setError(result.result?.reason || `恢复结果：${result.result?.status || '未知'}`)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '恢复工作空间失败')
    } finally {
      setBackupBusy(false)
    }
  }

  const checkUpdate = async (): Promise<void> => {
    if (updateBusy) return
    setUpdateBusy(true)
    setUpdateStatus('checking')
    setUpdateResult('正在检查 GitHub Releases…')
    setUpdatePercent(undefined)
    try {
      const result = await window.workbench.app.checkUpdate()
      setUpdateResult(result.message)
      setUpdateStatus(result.status)
      if (result.version) setUpdateVersion(result.version)
    } catch (caught) {
      setUpdateResult(caught instanceof Error ? caught.message : '检查更新失败')
      setUpdateStatus('error')
    } finally {
      setUpdateBusy(false)
    }
  }

  const downloadUpdate = async (): Promise<void> => {
    if (updateBusy) return
    setUpdateBusy(true)
    setUpdateStatus('downloading')
    setUpdateResult('正在下载更新…')
    setUpdatePercent(0)
    try {
      const result = await window.workbench.app.downloadUpdate()
      setUpdateResult(result.message)
      setUpdateStatus(result.status)
      if (result.version) setUpdateVersion(result.version)
      if (result.status === 'downloaded') setUpdatePercent(100)
    } catch (caught) {
      setUpdateResult(caught instanceof Error ? caught.message : '下载更新失败')
      setUpdateStatus('error')
    } finally {
      setUpdateBusy(false)
    }
  }

  const installUpdate = async (): Promise<void> => {
    if (updateBusy) return
    setUpdateBusy(true)
    try {
      const result = await window.workbench.app.installUpdate()
      setUpdateResult(result.message)
      setUpdateStatus(result.status)
    } catch (caught) {
      setUpdateResult(caught instanceof Error ? caught.message : '安装更新失败')
      setUpdateStatus('error')
    } finally {
      setUpdateBusy(false)
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">SETTINGS</div>
          <h1>{t('设置')}</h1>
          <p className="subtle">{t('模型接入、工作空间、界面个性化与本地运行边界。')}</p>
        </div>
        <div className="head-actions">
          <span className="tag green"><i /> {t('本地运行')}</span>
        </div>
      </div>

      <div className="settings-layout">
        <aside className="settings-side panel">
          <button className={`settings-tab ${settingsTab === 'ai' ? 'active' : ''}`} type="button" onClick={() => setSettingsTab('ai')}><Bot size={15} /> {t('AI 配置')}</button>
          <button className={`settings-tab ${settingsTab === 'workspace' ? 'active' : ''}`} type="button" onClick={() => setSettingsTab('workspace')}><FolderOpen size={15} /> {t('工作空间')}</button>
          <button className={`settings-tab ${settingsTab === 'appearance' ? 'active' : ''}`} type="button" onClick={() => setSettingsTab('appearance')}><Palette size={15} /> {t('个性化')}</button>
          <div className="settings-side-note">
            {settingsTab === 'appearance'
              ? t('样式只影响工作台界面，不改变项目数据、文档导出或原型内容。切换到其它工作空间后仍然生效。')
              : t('模型配置保存在当前工作空间；每个模型的 API Key 独立通过系统安全存储加密，不写入数据库或日志。')}
          </div>
        </aside>

        <div className="settings-content">
          {settingsTab === 'ai' ? (
            <>
              <section className="settings-card panel settings-model-card">
                <div className="settings-card-head">
                  <div>
                    <div className="eyebrow">AI MODEL PROFILES</div>
                    <h2>模型配置</h2>
                    <p>可同时添加多个不同模型，列表中的每一行是一条独立的模型配置。点击列表项展开编辑提供商、API 地址、密钥、价格与上下文；点击左侧圆点设为总控当前默认模型，总控输入框也可随时切换。</p>
                  </div>
                  <span className="tag green">{profiles.length} 个模型</span>
                </div>

                <div className="model-profile-list">
                  {profiles.map((profile) => {
                    const preset = MODEL_PROVIDER_PRESETS[profile.provider]
                    const active = profile.id === activeProfileId
                    const editing = profile.id === editingProfileId
                    const configured = profileConfigured(profile)
                    const result = testResults[profile.id]
                    const discovered = discoveredModels[profile.id] || []
                    return (
                      <article className={`model-profile-card ${active ? 'active' : ''} ${editing ? 'is-editing' : ''}`} key={profile.id}>
                        <div className="model-profile-head">
                          <button
                            type="button"
                            className={`model-option-dot ${active ? 'active' : ''}`}
                            title={active ? '当前默认模型' : '设为总控默认模型'}
                            aria-pressed={active}
                            onClick={() => {
                              setActiveProfileId(profile.id)
                              setEditingProfileId(profile.id)
                            }}
                          >
                            {active ? <Check size={12} /> : null}
                          </button>
                          <button
                            type="button"
                            className="model-profile-summary"
                            aria-expanded={editing}
                            onClick={() => setEditingProfileId(editing ? '' : profile.id)}
                          >
                            <strong>{profile.name.trim() || '未命名模型'}</strong>
                            <small>{preset.label} · {profile.model.trim() || '未填写模型 ID'}{active ? ' · 当前默认模型' : ''}</small>
                          </button>
                          <span className={`tag ${configured ? 'green' : 'orange'}`}>{profileStatus(profile)}</span>
                          <span className="model-profile-edit-hint">{editing ? '收起' : '编辑'}</span>
                          <button
                            className="icon-btn"
                            type="button"
                            title="删除这个模型配置"
                            disabled={profiles.length <= 1}
                            onClick={() => removeProfile(profile.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>

                        {editing ? (
                          <div className="model-profile-editor">
                        <div className="model-profile-grid">
                          <label className="form-field">
                            <span>显示名称</span>
                            <input
                              value={profile.name}
                              onChange={(event) => patchProfile(profile.id, { name: event.target.value })}
                              placeholder="例如 DeepSeek-V4.1-Flash"
                              aria-label="模型显示名称"
                            />
                          </label>
                          <label className="form-field">
                            <span>模型提供商</span>
                            <DropdownSelect
                              value={profile.provider}
                              options={providerOptions}
                              onChange={(value) => changeProvider(profile.id, value as ModelProvider)}
                              ariaLabel={`${profile.name || '模型'}的提供商`}
                            />
                          </label>
                          <label className="form-field">
                            <span>API 模型 ID</span>
                            <input
                              value={profile.model}
                              onChange={(event) => patchProfile(profile.id, { model: event.target.value })}
                              placeholder="例如 deepseek-flash / gpt-5.3 / qwen3"
                              autoComplete="off"
                            />
                          </label>
                          {discovered.length ? (
                            <label className="form-field">
                              <span>从接口发现的模型</span>
                              <DropdownSelect
                                value={discovered.includes(profile.model) ? profile.model : ''}
                                options={[{ value: '', label: '选择发现的模型' }, ...discovered.map((name) => ({ value: name, label: name }))]}
                                onChange={(value) => { if (value) patchProfile(profile.id, { model: value }) }}
                                ariaLabel="从发现的模型列表选择"
                              />
                            </label>
                          ) : null}
                        </div>

                        <div className="model-profile-toolbar">
                          <button className="btn small" type="button" onClick={() => patchProfile(profile.id, { showAdvanced: !profile.showAdvanced })}>
                            {profile.showAdvanced ? '收起高级设置' : '高级设置'}
                          </button>
                          <button className="btn small" type="button" disabled={Boolean(testingId)} onClick={() => void testProfile(profile)}>
                            {testingId === profile.id ? <RefreshCw size={13} className="spin" /> : <Activity size={13} />}
                            检测连接
                          </button>
                          <button className="btn small" type="button" disabled={Boolean(testingId) || profile.provider === 'demo'} onClick={() => void discoverModels(profile)}>
                            获取模型列表
                          </button>
                          {result ? <span className="settings-test-result">{result}</span> : null}
                        </div>

                        {profile.showAdvanced ? (
                          <div className="settings-advanced model-profile-advanced">
                            <label className="form-field">
                              <span>API 地址</span>
                              <input value={profile.baseUrl} onChange={(event) => patchProfile(profile.id, { baseUrl: event.target.value })} placeholder={preset.baseUrl || '模型接口基础地址'} autoComplete="off" />
                            </label>
                            <label className="form-field">
                              <span>未命中输入单价（元 / 1M tokens）</span>
                              <input type="number" min={0} step="0.01" value={profile.inputPrice} onChange={(event) => patchProfile(profile.id, { inputPrice: event.target.value })} />
                            </label>
                            <label className="form-field">
                              <span>输出单价（元 / 1M tokens）</span>
                              <input type="number" min={0} step="0.01" value={profile.outputPrice} onChange={(event) => patchProfile(profile.id, { outputPrice: event.target.value })} />
                            </label>
                            <label className="form-field">
                              <span>缓存命中输入单价（元 / 1M tokens）</span>
                              <input type="number" min={0} step="0.01" value={profile.cacheHitPrice} placeholder="留空则按未命中输入单价" onChange={(event) => patchProfile(profile.id, { cacheHitPrice: event.target.value })} />
                            </label>
                            <label className="form-field">
                              <span>缓存写入输入单价（元 / 1M tokens）</span>
                              <input type="number" min={0} step="0.01" value={profile.cacheWritePrice} placeholder="留空则按未命中输入单价" onChange={(event) => patchProfile(profile.id, { cacheWritePrice: event.target.value })} />
                            </label>
                            <label className="form-field">
                              <span>上下文窗口（tokens）</span>
                              <input type="number" min={1000} step="1000" value={profile.contextWindow} onChange={(event) => patchProfile(profile.id, { contextWindow: event.target.value })} />
                            </label>
                            <label className="form-field">
                              <span>单轮工具调用上限（轮）</span>
                              <input type="number" min={1} max={200} step={1} value={profile.maxToolIterations} onChange={(event) => patchProfile(profile.id, { maxToolIterations: event.target.value })} />
                            </label>
                          </div>
                        ) : null}

                        {profile.provider !== 'demo' ? (
                          <div className="model-profile-key">
                            <label className="form-field">
                              <span>
                                API Key / SK{' '}
                                <em>{profile.apiKey.trim() ? '本次输入待保存' : profile.hasApiKey && !profile.clearApiKey ? '已安全保存' : '未配置'}</em>
                              </span>
                              <div className="secret-input">
                                <KeyRound size={15} />
                                <input
                                  type="password"
                                  value={profile.apiKey}
                                  onChange={(event) => patchProfile(profile.id, { apiKey: event.target.value, clearApiKey: false })}
                                  placeholder={profile.hasApiKey ? '输入新密钥可覆盖当前保存值' : `输入 ${preset.label} 的 API Key`}
                                  autoComplete="off"
                                />
                              </div>
                            </label>
                            {profile.hasApiKey && profile.provider !== 'ollama' ? (
                              <label className="check-row model-profile-clear-key">
                                <input
                                  type="checkbox"
                                  checked={profile.clearApiKey}
                                  onChange={(event) => patchProfile(profile.id, { clearApiKey: event.target.checked, apiKey: event.target.checked ? '' : profile.apiKey })}
                                />
                                <span><strong>清除此模型已保存的 API Key</strong></span>
                              </label>
                            ) : null}
                            {profile.provider === 'ollama' ? <small className="model-profile-key-hint">Ollama 默认不需要 API Key；仅远端鉴权实例需要填写。</small> : null}
                          </div>
                        ) : null}
                          </div>
                        ) : null}
                      </article>
                    )
                  })}
                </div>

                <div className="settings-actions model-profile-add-row">
                  <button className="btn" type="button" onClick={addProfile}><Plus size={14} /> 新增模型配置</button>
                  <span className="settings-help">每个模型的密钥独立加密保存；删除模型配置会同时清理它自己的密钥。</span>
                </div>

                {message ? <div className="form-success"><Check size={15} /> {message}</div> : null}
                {error ? <div className="form-error" role="alert">{error}</div> : null}

                <div className="settings-actions">
                  <button className="btn primary" type="button" onClick={() => void save()} disabled={saving}>
                    {saving ? <RefreshCw size={15} className="spin" /> : <Save size={15} />}
                    保存全部模型配置
                  </button>
                  <span className="settings-help">支持同时配置 DeepSeek、OpenAI-compatible、Ollama 与演示模式。</span>
                </div>
              </section>

              <section className="settings-card panel">
                <div className="settings-card-head">
                  <div>
                    <div className="eyebrow">MODEL USAGE</div>
                    <h2>模型用量 <small style={{ marginLeft: 8, color: '#7b92a4', fontSize: 12, fontWeight: 500 }}>全部项目累计</small></h2>
                    <p>汇总当前工作空间所有项目的已记录调用（切换顶栏项目不会清零）；费用按未命中输入、缓存命中输入、缓存写入与输出单价分项估算，仅为本地参考。</p>
                  </div>
                  <span className="tag gray">{usageStats.requests} 次请求</span>
                </div>
                <div className="usage-grid">
                  <div><span>输入 tokens</span><strong>{usageStats.promptTokens.toLocaleString()}</strong></div>
                  <div><span>输出 tokens</span><strong>{usageStats.completionTokens.toLocaleString()}</strong></div>
                  <div><span>合计 tokens</span><strong>{usageStats.totalTokens.toLocaleString()}</strong></div>
                  <div><span>估算费用</span><strong>¥ {usageStats.estimatedCost.toFixed(4)}</strong></div>
                  <div><span>缓存命中 tokens</span><strong>{(usageStats.cachedPromptTokens || 0).toLocaleString()}</strong></div>
                  <div><span>缓存命中率</span><strong>{usageStats.cacheHitRate === undefined ? '未上报' : `${usageStats.cacheHitRate.toFixed(1)}%`}</strong></div>
                </div>
              </section>
            </>
          ) : settingsTab === 'workspace' ? (
            <>
              <section className="settings-card panel">
                <div className="settings-card-head">
                  <div>
                    <div className="eyebrow">WORKSPACE</div>
                    <h2>工作空间</h2>
                    <p>当前所有内容都在这个本地目录下。</p>
                  </div>
                  <span className="tag navy"><Server size={13} /> 本地</span>
                </div>
                <div className="workspace-info-row">
                  <span>名称</span>
                  <strong>{workspace.name}</strong>
                </div>
                <div className="workspace-info-row">
                  <span>路径</span>
                  <code>{workspace.path}</code>
                </div>
                <div className="workspace-info-row">
                  <span>数据目录</span>
                  <code>.workbench/workbench.db</code>
                </div>
                <div className="workspace-info-row">
                  <span>状态</span>
                  <strong>已打开</strong>
                </div>
              </section>

              <section className="settings-card panel">
                <div className="settings-card-head">
                  <div>
                    <div className="eyebrow">WORKSPACE BACKUP</div>
                    <h2>工作空间备份与恢复</h2>
                    <p>备份为 ZIP，包含 SQLite、文档文件和工作空间配置。恢复会解压到新目录并打开，不覆盖当前数据。</p>
                  </div>
                  <span className="tag gray">{workspace.name}</span>
                </div>
                <div className="settings-actions">
                  <button className="btn primary" type="button" disabled={backupBusy} onClick={() => void backup()}>
                    {backupBusy ? <RefreshCw size={15} className="spin" /> : <Save size={15} />}
                    备份工作空间
                  </button>
                  <button className="btn" type="button" disabled={backupBusy} onClick={() => void restore()}>
                    <FolderOpen size={15} /> 从备份恢复
                  </button>
                  <span className="settings-help">备份文件不会自动同步到云端。</span>
                </div>
              </section>

              <section className="settings-card panel">
                <div className="settings-card-head">
                  <div>
                    <div className="eyebrow">AUTO UPDATE</div>
                    <h2>自动更新</h2>
                    <p>打包版会从 GitHub Releases 检查更新：发现新版本后下载，确认后重启安装。也可以直接到 Releases 页面下载 Windows / macOS 安装包。</p>
                  </div>
                  <span className="tag green">GitHub Releases</span>
                </div>
                <div className="settings-actions">
                  {updateStatus === 'downloaded' ? (
                    <button className="btn primary" type="button" disabled={updateBusy} onClick={() => void installUpdate()}>
                      {updateBusy ? <RefreshCw size={15} className="spin" /> : <RefreshCw size={15} />}
                      重启并安装{updateVersion ? ` v${updateVersion}` : ''}
                    </button>
                  ) : updateStatus === 'available' ? (
                    <button className="btn primary" type="button" disabled={updateBusy} onClick={() => void downloadUpdate()}>
                      <Download size={15} /> 下载更新{updateVersion ? ` v${updateVersion}` : ''}
                    </button>
                  ) : null}
                  {updateStatus !== 'downloaded' ? (
                    <button className="btn" type="button" disabled={updateBusy} onClick={() => void checkUpdate()}>
                      {updateBusy ? <RefreshCw size={15} className="spin" /> : <RefreshCw size={15} />}
                      {updateStatus === 'downloading' ? `下载中 ${updatePercent ?? 0}%` : '检查更新'}
                    </button>
                  ) : null}
                  <span className="settings-help">{updateResult || '点击检查更新，从 GitHub Releases 获取最新版本。'}</span>
                </div>
              </section>
            </>
          ) : (
            <PersonalizationPanel />
          )}
        </div>
      </div>
    </>
  )
}
