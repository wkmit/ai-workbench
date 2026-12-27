import { Check, Database, RefreshCw, Save, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'

type EmbeddingConfig = {
  provider: 'fastembed' | 'openai-compatible'
  model: string
  dimensions: 'auto' | number
  normalize: boolean
  endpoint: string
  apiKeyEnv: string
  apiKey?: string
  clearApiKey?: boolean
  headers: Record<string, string>
  batchSize: number
  threads: number
  timeoutMs: number
  maxInputChars: number
}

type VectorStoreConfig = {
  provider: 'chroma-local' | 'chroma-http'
  url: string
  tenant: string
  database: string
  apiKeyEnv: string
  apiKey?: string
  clearApiKey?: boolean
  headers: Record<string, string>
  collectionPrefix: string
}

type BackendConfig = {
  embedding: EmbeddingConfig
  vectorStore: VectorStoreConfig
  index: { metric: 'cosine' | 'l2' | 'ip'; hnsw: { m: number; efConstruction: number; efSearch: number } }
  retrieval: {
    knowledge: { topK: number; candidateK: number; minScore: number }
    memory: { project: number; version: number; session: number }
  }
  fallback: { policy: 'hash' | 'off'; strict: boolean }
  [key: string]: unknown
}

type BackendStatus = {
  mode: string
  provider?: string
  model?: string
  dimension?: number
  fallback: boolean
  index?: string
  fingerprint?: string
  collections?: { knowledge?: string; memory?: string }
  memoryCount?: number
  knowledgeCount?: number
  error?: string
}

function parseHeaders(text: string, label: string): Record<string, string> {
  let value: unknown
  try {
    value = JSON.parse(text.trim() || '{}')
  } catch {
    throw new Error(`${label}必须是合法 JSON 对象`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}必须是 JSON 对象`)
  }
  for (const [name, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw new Error(`${label}.${name} 必须是字符串`)
  }
  return value as Record<string, string>
}

export default function MemoryBackendSettings(): React.JSX.Element {
  const [config, setConfig] = useState<BackendConfig | null>(null)
  const [status, setStatus] = useState<BackendStatus | null>(null)
  const [embeddingKey, setEmbeddingKey] = useState('')
  const [vectorKey, setVectorKey] = useState('')
  const [embeddingHeadersText, setEmbeddingHeadersText] = useState('{}')
  const [vectorHeadersText, setVectorHeadersText] = useState('{}')
  const [busy, setBusy] = useState(false)
  const [statusLoading, setStatusLoading] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const refreshStatus = async (): Promise<void> => {
    if (statusLoading) return
    setStatusLoading(true)
    try {
      setStatus(await window.workbench.knowledge.backendStatus())
      setError('')
    } catch (caught) {
      setStatus(null)
      setError(caught instanceof Error ? caught.message : '检测记忆后端状态失败')
    } finally {
      setStatusLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        // Configuration comes from SQLite and is fast. Model loading / vector-store
        // health checks are deliberately explicit so opening this tab never waits
        // for FastEmbed or a remote service before the controls are editable.
        const loaded = await window.workbench.knowledge.getBackendConfig()
        if (active) {
          const backendConfig = loaded as unknown as BackendConfig
          setConfig(backendConfig)
          setEmbeddingHeadersText(JSON.stringify(backendConfig.embedding.headers || {}, null, 2))
          setVectorHeadersText(JSON.stringify(backendConfig.vectorStore.headers || {}, null, 2))
          setStatus(null)
        }
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : '读取记忆后端配置失败')
      }
    })()
    return () => { active = false }
  }, [])

  const prefix = (
    key: 'embedding' | 'vectorStore' | 'index' | 'retrieval' | 'fallback',
    patch: Record<string, unknown>
  ): void => {
    setConfig((current) => current ? { ...current, [key]: { ...current[key], ...patch } } : current)
  }

  const save = async (): Promise<void> => {
    if (!config || busy) return
    setBusy(true)
    setMessage('')
    setError('')
    try {
      const draft = JSON.parse(JSON.stringify(config)) as BackendConfig
      draft.embedding.headers = parseHeaders(embeddingHeadersText, 'Embedding 自定义请求头')
      draft.vectorStore.headers = parseHeaders(vectorHeadersText, '向量库自定义请求头')
      delete draft.embedding.apiKey
      delete draft.vectorStore.apiKey
      if (embeddingKey.trim()) draft.embedding.apiKey = embeddingKey.trim()
      if (vectorKey.trim()) draft.vectorStore.apiKey = vectorKey.trim()
      const saved = await window.workbench.knowledge.saveBackendConfig(draft as unknown as Record<string, unknown>)
      const savedConfig = saved as unknown as BackendConfig
      setConfig(savedConfig)
      setEmbeddingHeadersText(JSON.stringify(savedConfig.embedding.headers || {}, null, 2))
      setVectorHeadersText(JSON.stringify(savedConfig.vectorStore.headers || {}, null, 2))
      setEmbeddingKey('')
      setVectorKey('')
      setStatus(null)
      setMessage('记忆后端已保存。新的模型/索引配置会使用独立集合，并在下次检索时按当前数据重建。')
      void refreshStatus()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存记忆后端配置失败')
    } finally {
      setBusy(false)
    }
  }

  if (!config) {
    return (
      <section className="panel memory-panel memory-backend-panel">
        <div className="memory-settings-head">
          <div><div className="eyebrow">VECTOR MEMORY</div><h3>向量记忆后端</h3></div>
        </div>
        {error ? <div className="memory-backend-error">{error}</div> : <div className="settings-hint">正在读取后端配置…</div>}
      </section>
    )
  }

  const remoteEmbedding = config.embedding.provider === 'openai-compatible'
  const remoteStore = config.vectorStore.provider === 'chroma-http'

  return (
    <section className="panel memory-panel memory-backend-panel">
      <div className="memory-settings-head">
        <div>
          <div className="eyebrow">VECTOR MEMORY</div>
          <h3>向量记忆后端</h3>
          <p>可选本地 FastEmbed + Chroma，也可接入 OpenAI-compatible Embedding 服务与外部 Chroma HTTP。模型、维度和 HNSW 参数变化后会使用带指纹的新集合，避免混用不同向量空间。</p>
        </div>
        <span className="memory-settings-badge"><Database size={13} /> SQLite 仍是事实源</span>
      </div>

      {status ? (
        <div className={`memory-backend-status ${status.fallback ? 'warn' : ''}`}>
          <strong>{status.fallback ? '当前为词法降级' : '当前语义后端可用'}</strong>
          <span>{status.mode}{status.model ? ` · ${status.model}` : ''}{status.dimension ? ` · ${status.dimension} 维` : ''}{status.memoryCount !== undefined ? ` · 记忆向量 ${status.memoryCount}` : ''}</span>
          {status.fingerprint ? <code title={status.collections?.memory}>{status.fingerprint.slice(0, 12)}</code> : null}
          {status.error ? <small>{status.error}</small> : null}
        </div>
      ) : (
        <div className="memory-backend-status checking">
          <strong>配置已加载，尚未检测运行状态</strong>
          <span>{config.embedding.provider === 'fastembed' ? '本地 FastEmbed' : 'OpenAI-compatible'} · {config.embedding.model} · {config.embedding.dimensions === 'auto' ? (config.embedding.provider === 'fastembed' ? '原生 512 维' : 'auto 原生维度') : `${config.embedding.dimensions} 维`} · {config.vectorStore.provider === 'chroma-http' ? '外部 Chroma HTTP' : '本地 Chroma'}</span>
          <button className="btn" type="button" disabled={statusLoading} onClick={() => void refreshStatus()}>
            {statusLoading ? <RefreshCw size={13} className="spin" /> : <RefreshCw size={13} />}
            {statusLoading ? '正在检测（首次会加载模型）…' : '检测后端状态'}
          </button>
          <small>打开设置只读取配置，不加载模型；首次检测/检索时才会加载本地模型或连接外部服务，低配机器可能多等几秒。</small>
        </div>
      )}

      <details className="memory-backend-guide" open>
        <summary>
          <span>配置说明与推荐</span>
          <small>默认值可以直接用；不确定参数时先看这里，再针对自己的数据做小范围对比。</small>
        </summary>
        <div className="memory-backend-guide-grid">
          <article>
            <h4>维度怎么选</h4>
            <p><strong>默认：</strong>本地 FastEmbed 的 BGE-small-zh-v1.5 是 <b>512 维</b>。保持 <code>auto</code> 最省心；OpenAI-compatible 的 <code>auto</code> 会采用服务端模型的原生维度。</p>
            <ul>
              <li><b>调大：</b>向量能容纳更多细节，通常可能提升细粒度区分能力，但存储、内存、传输和索引开销近似随维度线性增长，embedding 也可能更慢/更贵。不是越大一定越准，数据少或模型不支持时收益有限。</li>
              <li><b>调小：</b>更省内存/磁盘、传输和检索更快；过度压缩会丢失语义细节，召回率下降。只有模型明确支持降维（如 Matryoshka/服务端 dimensions 参数）时才建议尝试。</li>
              <li><b>常见可选值：</b>128 / 256 / 384 / 512 / 1024 / 2048 等只是常见配置，<b>不是所有模型都能任意选</b>。外部服务需明确支持 <code>dimensions</code> 参数；本地 FastEmbed 的 BGE-small-zh-v1.5 原生固定 512 维，不能截成 128/256/384。</li>
              <li><b>电脑配置不够时：</b>512 维本身只占约 2 KB/条（float32），不是主要瓶颈；本地模型权重与推理内存通常更大，而且截断输出维度并不会减少模型网络计算。优先把批大小降到 8~16、限制 FastEmbed 线程数为 1~4、降低 topK/maxInputChars，或使用外部 Embedding API 卸载本地计算；若改模型，应选原生维度更小且体积更小的模型，并验证中文效果。</li>
              <li><b>注意：</b>换维度或换模型都会生成新集合并重新 embed，旧向量不能混用；不同维度的相似度分数也不可直接比较。</li>
            </ul>
          </article>

          <article>
            <h4>本地还是外部 Embedding</h4>
            <ul>
              <li><b>本地 FastEmbed：</b>离线、数据不出本机、无 API 费用，占用本地 CPU/内存，首次加载模型稍慢。推荐个人使用、隐私敏感或网络不稳定场景。</li>
              <li><b>OpenAI-compatible：</b>可接入云端或内网模型服务，质量取决于所选模型；需要网络、API Key，可能产生费用并把记忆/文档文本发送给该服务。推荐已有合规模型服务、希望使用更强模型或集中管理模型的场景。</li>
              <li>外部模式建议先用 <code>auto</code> 维度 + <code>cosine</code> + <code>normalize=true</code>；确认服务支持的模型、维度和认证方式后再调参。</li>
            </ul>
          </article>

          <article>
            <h4>归一化与距离规则</h4>
            <ul>
              <li><b>L2 归一化：</b>cosine 检索建议开启。开启后只比较方向，避免向量长度影响分数。</li>
              <li><b>cosine：</b>通用默认，推荐大多数文本 embedding 模型。</li>
              <li><b>inner product / ip：</b>适合明确按内积训练的模型；未归一化时向量长度会影响结果。</li>
              <li><b>l2：</b>距离越小越好；本应用会换算为 0~1 的相似度，归一化后排序通常与 cosine 接近，但分数含义不同。</li>
              <li>距离规则、归一化或 HNSW 参数改变都会生成新指纹和新集合，不会原地破坏旧索引。</li>
            </ul>
          </article>

          <article>
            <h4>本地还是外部 Chroma</h4>
            <ul>
              <li><b>本地 Chroma：</b>随应用进程/工作区使用，零部署、无端口。推荐单人单机、离线默认。</li>
              <li><b>Chroma HTTP：</b>适合团队共享、远程/集中备份或多应用复用；需要部署服务、网络与认证，并考虑数据离开本机的合规要求。</li>
              <li>团队场景建议为每人/项目设置独立 <code>collectionPrefix</code>、tenant/database 或过滤边界，避免混库。</li>
            </ul>
          </article>

          <article>
            <h4>HNSW 参数怎么权衡</h4>
            <ul>
              <li><b>M（默认 16）：</b>每个节点的连接数。调到 24~32 通常有利于高维/大规模数据的召回，但内存和建索引成本更高；调到 8~12 更省资源，召回可能下降。</li>
              <li><b>efConstruction（默认 100）：</b>建索引时候选范围。增大到 200~300 通常得到更好的图、索引更慢；降低到 64~100 更快但质量可能下降。</li>
              <li><b>efSearch（默认 100）：</b>查询时候选范围。增大到 128~256 通常提高召回但每次查询更慢；降低到 32~64 更快但可能漏召回。</li>
              <li>这些是通用起点，不是越大越好；请用真实问题做小规模 A/B，比较命中结果、延迟和资源占用。调整 HNSW 会重建索引。</li>
            </ul>
          </article>

          <article>
            <h4>topK、minScore 与降级</h4>
            <ul>
              <li><b>知识 topK（默认 4）：</b>最终送给模型的片段数。调大覆盖更广但上下文更长、成本更高、易引入噪声；调小更聚焦但可能漏信息。可先从 4~8 试。</li>
              <li><b>candidateK（默认 20）：</b>先召回的候选数，应不少于 topK。数据多或需要更多过滤时可增到 30~50；它会影响召回延迟。</li>
              <li><b>minScore（默认 0）：</b>过滤最低分。调高提高精度、结果更少，过高可能返回空；不同 embedding/metric 的分数分布不同，需用真实查询标定。</li>
              <li><b>记忆分层 topK（默认 5 / 5 / 2）：</b>项目/版本记忆调大能提供更多背景，但更耗 token；会话记忆保持较小可避免近因噪声。复杂长项目可先小幅提高并观察总上下文。</li>
              <li><b>失败策略：</b><code>SQLite 哈希降级</code>保证后端不可用时仍能按词法找结果，但不再是语义检索；<code>关闭降级</code>或严格模式适合必须保证语义质量并暴露故障的场景。</li>
            </ul>
          </article>
        </div>
        <div className="memory-backend-preset">
          <strong>推荐起步：</strong>个人/离线 → 本地 FastEmbed + <code>auto</code>（512）+ normalize + cosine + 本地 Chroma + M16 / efConstruction100 / efSearch100 + 知识 topK4 / candidate20 + 记忆 5/5/2 + 哈希降级。<br />
          <strong>更强外部模型：</strong>OpenAI-compatible + <code>auto</code> 维度 + normalize + cosine；需要高质量时可把小规模验证后的 topK 调到 6~8、candidateK 调到 30~40，并考虑严格失败策略。
        </div>
      </details>

      <div className="memory-backend-section-title">Embedding 模型</div>
      <div className="memory-backend-grid">
        <label className="form-field">
          <span>提供方</span>
          <select value={config.embedding.provider} onChange={(event) => prefix('embedding', { provider: event.target.value })}>
            <option value="fastembed">本地 FastEmbed</option>
            <option value="openai-compatible">OpenAI-compatible API</option>
          </select>
        </label>
        <label className="form-field">
          <span>模型</span>
          <input value={config.embedding.model} onChange={(event) => prefix('embedding', { model: event.target.value })} placeholder="BAAI/bge-small-zh-v1.5" />
        </label>
        <label className="form-field">
          <span>维度（auto 或模型支持的正整数）</span>
          <input list={remoteEmbedding ? 'memory-dimension-remote-presets' : 'memory-dimension-local-presets'} value={String(config.embedding.dimensions)} onChange={(event) => {
            const value = event.target.value.trim()
            prefix('embedding', { dimensions: value === '' || value.toLowerCase() === 'auto' ? 'auto' : Number(value) || 'auto' })
          }} />
          <datalist id="memory-dimension-remote-presets">
            <option value="auto" /><option value="128" /><option value="256" /><option value="384" /><option value="512" />
            <option value="768" /><option value="1024" /><option value="1536" /><option value="2048" /><option value="3072" />
          </datalist>
          <datalist id="memory-dimension-local-presets"><option value="auto" /><option value="512" /></datalist>
          <small className="memory-backend-hint">{remoteEmbedding ? '推荐 auto：使用服务端模型原生维度。128 / 256 / 384 / 512 / 1024 / 2048 等只是常见可选值，只有该服务与模型明确支持 dimensions 降维时才有效；否则请用 auto，后端会校验返回维度并拒绝不匹配。' : config.embedding.model === 'BAAI/bge-small-zh-v1.5' ? '当前默认 BGE-small-zh-v1.5 原生固定 512 维（已经是小模型），FastEmbed 不支持把它截成 128/256/384；请用 auto 或 512。其他 FastEmbed 模型也只能使用其原生维度。' : '本地 FastEmbed 的输出维度由当前模型的原生结构决定，不支持任意截断；请填 auto 或该模型的原生维度。首次使用未缓存模型可能需要联网下载，体积/内存通常比改输出维度影响更大。'}</small>
        </label>
        <label className="form-field">
          <span>批大小</span>
          <input type="number" min={1} max={2048} value={config.embedding.batchSize} onChange={(event) => prefix('embedding', { batchSize: Number(event.target.value) || 1 })} />
          <small className="memory-backend-hint">本地低配建议 8~16，降低单批峰值内存；外部 API 可保持较大值减少请求数。</small>
        </label>
        {!remoteEmbedding ? (
          <label className="form-field">
            <span>FastEmbed 推理线程数（0 = 自动）</span>
            <input type="number" min={0} max={256} value={config.embedding.threads} onChange={(event) => prefix('embedding', { threads: Math.max(0, Number(event.target.value) || 0) })} />
            <small className="memory-backend-hint">低配可限制为 1~4 降低 CPU 占用；增大通常更快但不能突破 CPU 核心数。不改变向量维度。</small>
          </label>
        ) : null}
        <label className="form-field">
          <span>单条最大字符 maxInputChars</span>
          <input type="number" min={1} max={1000000} value={config.embedding.maxInputChars} onChange={(event) => prefix('embedding', { maxInputChars: Math.max(1, Number(event.target.value) || 1) })} />
          <small className="memory-backend-hint">过长文本会在 embedding 前截断；低配可调低以减少计算，但可能丢失长文末尾信息。</small>
        </label>
        {remoteEmbedding ? (
          <>
            <label className="form-field memory-backend-wide">
              <span>Embedding endpoint（base 或完整 /embeddings）</span>
              <input value={config.embedding.endpoint} onChange={(event) => prefix('embedding', { endpoint: event.target.value })} placeholder="https://example.com/v1" />
            </label>
            <label className="form-field">
              <span>API Key（加密保存，不回显）</span>
              <input type="password" autoComplete="new-password" value={embeddingKey} onChange={(event) => setEmbeddingKey(event.target.value)} placeholder="留空保持当前密钥" />
            </label>
            <label className="form-field">
              <span>兜底环境变量名</span>
              <input value={config.embedding.apiKeyEnv} onChange={(event) => prefix('embedding', { apiKeyEnv: event.target.value })} />
            </label>
            <label className="form-field memory-backend-wide memory-backend-check">
              <input type="checkbox" checked={config.embedding.clearApiKey === true} onChange={(event) => prefix('embedding', { clearApiKey: event.target.checked })} />
              <span>清除已保存的 Embedding API Key</span>
            </label>
            <label className="form-field memory-backend-wide">
              <span>自定义请求头（JSON 对象，值可用 <code>{'{apiKey}'}</code> 引用运行时密钥）</span>
              <textarea rows={3} spellCheck={false} value={embeddingHeadersText} onChange={(event) => setEmbeddingHeadersText(event.target.value)} placeholder={'{\n  "X-Tenant": "team-a",\n  "api-key": "{apiKey}"\n}'} />
              <small className="memory-backend-hint">设置含 {'{apiKey}'} 的头后不再自动附加 Authorization: Bearer；原始密钥不写入请求头配置。</small>
            </label>
          </>
        ) : null}
        <label className="form-field memory-backend-wide memory-backend-check">
          <input type="checkbox" checked={config.embedding.normalize} onChange={(event) => prefix('embedding', { normalize: event.target.checked })} />
          <span>L2 归一化向量（cosine 推荐开启）</span>
        </label>
      </div>

      <div className="memory-backend-section-title">向量库与索引</div>
      <div className="memory-backend-grid">
        <label className="form-field">
          <span>向量库</span>
          <select value={config.vectorStore.provider} onChange={(event) => prefix('vectorStore', { provider: event.target.value })}>
            <option value="chroma-local">本地 Chroma</option>
            <option value="chroma-http">外部 Chroma HTTP</option>
          </select>
        </label>
        <label className="form-field">
          <span>距离规则</span>
          <select value={config.index.metric} onChange={(event) => prefix('index', { metric: event.target.value })}>
            <option value="cosine">cosine</option>
            <option value="l2">l2</option>
            <option value="ip">inner product</option>
          </select>
        </label>
        {remoteStore ? (
          <>
            <label className="form-field memory-backend-wide">
              <span>Chroma 服务地址（根地址）</span>
              <input value={config.vectorStore.url} onChange={(event) => prefix('vectorStore', { url: event.target.value })} placeholder="http://127.0.0.1:8000" />
            </label>
            <label className="form-field">
              <span>Tenant</span>
              <input value={config.vectorStore.tenant} onChange={(event) => prefix('vectorStore', { tenant: event.target.value })} />
            </label>
            <label className="form-field">
              <span>Database</span>
              <input value={config.vectorStore.database} onChange={(event) => prefix('vectorStore', { database: event.target.value })} />
            </label>
            <label className="form-field">
              <span>Chroma API Key（加密保存）</span>
              <input type="password" autoComplete="new-password" value={vectorKey} onChange={(event) => setVectorKey(event.target.value)} placeholder="留空保持当前密钥" />
            </label>
            <label className="form-field">
              <span>兜底环境变量名</span>
              <input value={config.vectorStore.apiKeyEnv} onChange={(event) => prefix('vectorStore', { apiKeyEnv: event.target.value })} />
            </label>
            <label className="form-field memory-backend-wide memory-backend-check">
              <input type="checkbox" checked={config.vectorStore.clearApiKey === true} onChange={(event) => prefix('vectorStore', { clearApiKey: event.target.checked })} />
              <span>清除已保存的 Chroma API Key</span>
            </label>
            <label className="form-field memory-backend-wide">
              <span>自定义请求头（JSON 对象，值可用 <code>{'{apiKey}'}</code> 引用运行时密钥）</span>
              <textarea rows={3} spellCheck={false} value={vectorHeadersText} onChange={(event) => setVectorHeadersText(event.target.value)} placeholder={'{\n  "X-Tenant": "team-a",\n  "api-key": "{apiKey}"\n}'} />
              <small className="memory-backend-hint">设置含 {'{apiKey}'} 的头后不再自动附加 Authorization: Bearer；原始密钥不写入请求头配置。</small>
            </label>
          </>
        ) : <label className="form-field"><span>集合前缀</span><input value={config.vectorStore.collectionPrefix} onChange={(event) => prefix('vectorStore', { collectionPrefix: event.target.value })} /></label>}
        <label className="form-field"><span>HNSW M</span><input type="number" value={config.index.hnsw.m} onChange={(event) => prefix('index', { hnsw: { ...config.index.hnsw, m: Number(event.target.value) || 2 } })} /></label>
        <label className="form-field"><span>efConstruction</span><input type="number" value={config.index.hnsw.efConstruction} onChange={(event) => prefix('index', { hnsw: { ...config.index.hnsw, efConstruction: Number(event.target.value) || 1 } })} /></label>
        <label className="form-field"><span>efSearch</span><input type="number" value={config.index.hnsw.efSearch} onChange={(event) => prefix('index', { hnsw: { ...config.index.hnsw, efSearch: Number(event.target.value) || 1 } })} /></label>
        <div className="memory-backend-inline-note memory-backend-wide">M 越大连接越密、更耗内存；efConstruction 越大建索引越慢但图质量通常更好；efSearch 越大查询召回越高但更慢。修改任一项都会重建到新指纹集合。</div>
      </div>

      <div className="memory-backend-section-title">召回与降级</div>
      <div className="memory-backend-grid memory-backend-compact">
        <label className="form-field"><span>知识 topK</span><input type="number" min={0} max={100} value={config.retrieval.knowledge.topK} onChange={(event) => prefix('retrieval', { knowledge: { ...config.retrieval.knowledge, topK: Number(event.target.value) || 0 } })} /></label>
        <label className="form-field"><span>候选 candidateK</span><input type="number" min={0} max={1000} value={config.retrieval.knowledge.candidateK} onChange={(event) => prefix('retrieval', { knowledge: { ...config.retrieval.knowledge, candidateK: Number(event.target.value) || 0 } })} /></label>
        <label className="form-field"><span>最低分 minScore</span><input type="number" step={0.01} min={0} max={1} value={config.retrieval.knowledge.minScore} onChange={(event) => prefix('retrieval', { knowledge: { ...config.retrieval.knowledge, minScore: Number(event.target.value) || 0 } })} /></label>
        <label className="form-field"><span>项目记忆 topK</span><input type="number" min={0} max={100} value={config.retrieval.memory.project} onChange={(event) => prefix('retrieval', { memory: { ...config.retrieval.memory, project: Number(event.target.value) || 0 } })} /></label>
        <label className="form-field"><span>版本记忆 topK</span><input type="number" min={0} max={100} value={config.retrieval.memory.version} onChange={(event) => prefix('retrieval', { memory: { ...config.retrieval.memory, version: Number(event.target.value) || 0 } })} /></label>
        <label className="form-field"><span>会话记忆 topK</span><input type="number" min={0} max={100} value={config.retrieval.memory.session} onChange={(event) => prefix('retrieval', { memory: { ...config.retrieval.memory, session: Number(event.target.value) || 0 } })} /></label>
        <label className="form-field"><span>后端失败策略</span><select value={config.fallback.policy} onChange={(event) => prefix('fallback', { policy: event.target.value })}><option value="hash">SQLite 哈希降级</option><option value="off">关闭降级（报错）</option></select></label>
        <label className="form-field memory-backend-check"><input type="checkbox" checked={config.fallback.strict} onChange={(event) => prefix('fallback', { strict: event.target.checked })} /><span>严格模式：失败直接报错</span></label>
      </div>
      <div className="memory-backend-inline-note">topK 越大上下文越丰富，但更慢、更耗 token 且可能带入噪声；candidateK 应不小于 topK。调小维度/HNSW/topK 能降低资源占用，但是否损失效果应以真实数据的命中情况为准。</div>

      {message ? <div className="memory-backend-message"><Check size={14} /> {message}</div> : null}
      {error ? <div className="memory-backend-error">{error}</div> : null}
      <div className="memory-settings-foot">
        <span><ShieldCheck size={12} /> API Key 由 Electron safeStorage 加密，仅在 Python 子进程运行时解密。</span>
        <button className="btn primary" type="button" disabled={busy} onClick={() => void save()}>
          {busy ? <RefreshCw size={14} className="spin" /> : <Save size={14} />} 保存并切换后端
        </button>
      </div>
    </section>
  )
}
