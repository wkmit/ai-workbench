import { ArrowUpRight, Bot, Braces, ClipboardList, Clock, FileText, FolderKanban, RefreshCw, Search, Workflow, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { GlobalSearchHit } from '../../shared/types'

const TYPE_ORDER: Array<GlobalSearchHit['type']> = ['project', 'requirement', 'document', 'prd', 'skill', 'workflow']

const TYPE_LABELS: Record<GlobalSearchHit['type'], string> = {
  project: '项目',
  requirement: '需求',
  document: '文档',
  prd: 'PRD',
  skill: '技能',
  workflow: '工作流'
}

const TYPE_ICONS: Record<GlobalSearchHit['type'], React.ComponentType<{ size?: number }>> = {
  project: FolderKanban,
  requirement: ClipboardList,
  document: FileText,
  prd: Braces,
  skill: Bot,
  workflow: Workflow
}

const HISTORY_KEY = 'ai-workbench.global-search-history'

function loadHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 6) : []
  } catch {
    return []
  }
}

interface Props {
  initialQuery?: string
  onOpenHit?: (hit: GlobalSearchHit) => Promise<void> | void
}

export default function SearchPage({ initialQuery = '', onOpenHit }: Props): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<GlobalSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  const [error, setError] = useState('')
  const [activeType, setActiveType] = useState<'all' | GlobalSearchHit['type']>('all')
  const [recent, setRecent] = useState<string[]>(() => loadHistory())
  const [openingKey, setOpeningKey] = useState('')
  const requestRef = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const remember = (value: string): void => {
    setRecent((current) => {
      const next = [value, ...current.filter((item) => item !== value)].slice(0, 6)
      try { window.localStorage.setItem(HISTORY_KEY, JSON.stringify(next)) } catch { /* ignore storage errors */ }
      return next
    })
  }

  const search = async (value = query, record = true): Promise<void> => {
    const clean = value.trim()
    if (!clean) return
    const requestId = ++requestRef.current
    setSearching(true)
    setError('')
    try {
      const result = await window.workbench.search.global(clean)
      if (requestId !== requestRef.current) return
      setHits(result.hits)
      setSearched(true)
      setActiveType('all')
      if (record) remember(clean)
    } catch (caught) {
      if (requestId === requestRef.current) setError(caught instanceof Error ? caught.message : '全局搜索失败')
    } finally {
      if (requestId === requestRef.current) setSearching(false)
    }
  }

  useEffect(() => {
    const next = initialQuery.trim()
    if (next) setQuery(next)
  }, [initialQuery])

  useEffect(() => {
    const clean = query.trim()
    if (!clean) {
      requestRef.current += 1
      setHits([])
      setSearched(false)
      setSearching(false)
      setError('')
      return
    }
    requestRef.current += 1
    setSearching(true)
    const timer = window.setTimeout(() => { void search(clean, false) }, 320)
    return () => window.clearTimeout(timer)
  }, [query])

  const clearQuery = (): void => {
    setQuery('')
    inputRef.current?.focus()
  }

  const openHit = async (hit: GlobalSearchHit): Promise<void> => {
    if (!onOpenHit || openingKey) return
    const key = `${hit.type}-${hit.id}`
    setOpeningKey(key)
    setError('')
    try {
      await onOpenHit(hit)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '打开搜索结果失败')
    } finally {
      setOpeningKey('')
    }
  }

  const filteredHits = activeType === 'all' ? hits : hits.filter((hit) => hit.type === activeType)
  const counts = TYPE_ORDER.map((type) => ({ type, count: hits.filter((hit) => hit.type === type).length }))
  const presentTypes = counts.filter((item) => item.count > 0)
  const groups = TYPE_ORDER
    .map((type) => ({ type, label: TYPE_LABELS[type], items: filteredHits.filter((hit) => hit.type === type) }))
    .filter((group) => group.items.length > 0)

  const highlight = (text: string, keyword: string): React.ReactNode => {
    const clean = keyword.trim()
    if (!clean) return text
    const lower = text.toLowerCase()
    const target = clean.toLowerCase()
    const nodes: React.ReactNode[] = []
    let cursor = 0
    let index = lower.indexOf(target)
    while (index >= 0 && index < text.length) {
      if (index > cursor) nodes.push(text.slice(cursor, index))
      nodes.push(<mark key={`${index}-${cursor}`} className="search-mark">{text.slice(index, index + clean.length)}</mark>)
      cursor = index + clean.length
      index = lower.indexOf(target, cursor)
    }
    if (cursor < text.length) nodes.push(text.slice(cursor))
    return nodes.length ? nodes : text
  }

  const renderHit = (hit: GlobalSearchHit): React.JSX.Element => {
    const Icon = TYPE_ICONS[hit.type]
    const key = `${hit.type}-${hit.id}`
    const opening = openingKey === key
    const clickable = Boolean(onOpenHit)
    return (
      <button
        className={`search-hit ${clickable ? 'clickable' : ''}`}
        key={key}
        type="button"
        disabled={!clickable || Boolean(openingKey)}
        onClick={() => void openHit(hit)}
        title={clickable ? `打开${TYPE_LABELS[hit.type]}：${hit.title}` : hit.title}
      >
        <span className="search-hit-icon"><Icon size={16} /></span>
        <span className="search-hit-copy">
          <strong>{highlight(hit.title, query)}</strong>
          <small>{highlight(hit.subtitle, query)}</small>
          {hit.snippet && hit.snippet.replace(/\s+/g, ' ').trim() && !hit.subtitle.includes(hit.snippet) ? (
            <p className="search-hit-snippet">{highlight(hit.snippet, query)}</p>
          ) : null}
        </span>
        <span className="search-hit-arrow">
          {opening ? <RefreshCw size={14} className="spin" /> : clickable ? <ArrowUpRight size={15} /> : null}
        </span>
      </button>
    )
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">GLOBAL SEARCH</div>
          <h1>全局搜索</h1>
          <p className="subtle">跨项目搜索项目、需求、文档、PRD、技能与工作流；点击结果可直接进入对应内容。</p>
        </div>
        <div className="head-actions">
          <span className="tag navy">{searching ? '搜索中…' : searched ? `${hits.length} 个结果` : '当前工作空间'}</span>
        </div>
      </div>

      <section className="panel search-hero">
        <div className="search-hero-box">
          <Search size={18} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void search(query, true)
              }
              if (event.key === 'Escape') clearQuery()
            }}
            placeholder="搜索项目、需求、文档、PRD、技能或工作流关键词"
            autoFocus
          />
          {query ? (
            <button className="search-clear" type="button" title="清空搜索" onClick={clearQuery}><X size={14} /></button>
          ) : null}
          <button className="btn primary" type="button" disabled={searching || !query.trim()} onClick={() => void search(query, true)}>
            {searching ? <RefreshCw size={14} className="spin" /> : <Search size={14} />}
            搜索
          </button>
        </div>
        <div className="search-hero-tips">
          <span>支持项目、需求、文档、PRD、技能、工作流</span>
          <span>·</span>
          <span>输入时自动搜索，Enter 立即搜索，Esc 清空</span>
        </div>
        {recent.length ? (
          <div className="search-recent">
            <span className="search-recent-label"><Clock size={13} /> 最近搜索</span>
            <div className="search-recent-chips">
              {recent.map((item) => (
                <button
                  className="search-chip"
                  key={item}
                  type="button"
                  onClick={() => {
                    setQuery(item)
                    void search(item, true)
                  }}
                >
                  {item}
                </button>
              ))}
            </div>
            <button
              className="search-history-clear"
              type="button"
              onClick={() => {
                setRecent([])
                try { window.localStorage.removeItem(HISTORY_KEY) } catch { /* ignore */ }
              }}
            >
              清空
            </button>
          </div>
        ) : null}
        {error ? <div className="form-error" role="alert">{error}</div> : null}
      </section>

      {!searched && !searching ? (
        <section className="panel search-empty">
          <div className="placeholder-icon"><Search size={26} /></div>
          <h3>输入关键词开始搜索</h3>
          <p>可以搜索项目名称、需求标题、文档正文、PRD 章节、技能说明或工作流步骤。</p>
          <div className="search-scope-tags">
            {presentTypes.length ? null : TYPE_ORDER.map((type) => (
              <span className="tag gray" key={type}>{TYPE_LABELS[type]}</span>
            ))}
          </div>
        </section>
      ) : null}

      {searching && !searched ? (
        <section className="panel empty-state"><RefreshCw size={16} className="spin" /> 正在搜索当前工作空间</section>
      ) : null}

      {searched ? (
        <>
          <div className="search-result-toolbar">
            <div className="search-result-summary">
              <strong>{hits.length}</strong>
              <span>个结果</span>
              <small>关键词：{query.trim()}</small>
              {searching ? <small className="search-updating"><RefreshCw size={11} className="spin" /> 更新中</small> : null}
            </div>
            <div className="search-filter-bar">
              <button
                type="button"
                className={activeType === 'all' ? 'active' : ''}
                onClick={() => setActiveType('all')}
              >
                全部 <em>{hits.length}</em>
              </button>
              {presentTypes.map((item) => (
                <button
                  key={item.type}
                  type="button"
                  className={activeType === item.type ? 'active' : ''}
                  onClick={() => setActiveType(item.type)}
                >
                  {TYPE_LABELS[item.type]} <em>{item.count}</em>
                </button>
              ))}
            </div>
          </div>

          {hits.length === 0 ? (
            <section className="no-project panel search-no-result">
              <div className="no-project-icon"><Search size={28} /></div>
              <h2>没有找到匹配结果</h2>
              <p>尝试更短的关键词，或换一个项目、文档或需求名称再搜索。</p>
              <button className="btn" type="button" onClick={clearQuery}>清空关键词</button>
            </section>
          ) : (
            <div className="search-result-sections">
              {groups.map((group) => (
                <section className="panel search-result-section" key={group.type}>
                  <div className="search-section-head">
                    <div>
                      <div className="eyebrow">{group.type.toUpperCase()}</div>
                      <h3>{group.label}</h3>
                    </div>
                    <span className="tag gray">{group.items.length}</span>
                  </div>
                  <div className="search-result-list">
                    {group.items.map(renderHit)}
                  </div>
                </section>
              ))}
              {groups.length === 0 ? <div className="panel empty-state">当前筛选条件下没有结果</div> : null}
            </div>
          )}
        </>
      ) : null}
    </>
  )
}
