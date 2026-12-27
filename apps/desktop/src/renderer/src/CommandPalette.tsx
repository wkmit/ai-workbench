import { Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import type { AppView } from './App'
import { usePersonalization } from './personalization'

export interface PaletteCommand {
  id: AppView
  label: string
  group: string
  keywords?: string
  icon: ComponentType<{ size?: number; strokeWidth?: number }>
}

interface Props {
  open: boolean
  commands: PaletteCommand[]
  onClose: () => void
  onNavigate: (view: AppView) => void
  onSearch: (query: string) => void
}

type PaletteResult =
  | { kind: 'command'; command: PaletteCommand }
  | { kind: 'search'; query: string }

export default function CommandPalette({
  open,
  commands,
  onClose,
  onNavigate,
  onSearch
}: Props): React.JSX.Element | null {
  const { t } = usePersonalization()
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const results = useMemo<PaletteResult[]>(() => {
    const needle = query.trim().toLowerCase()
    const matched = commands.filter((command) => {
      if (!needle) return true
      return `${command.label} ${t(command.label)} ${command.group} ${t(command.group)} ${command.keywords || ''}`.toLowerCase().includes(needle)
    }).map((command) => ({ kind: 'command' as const, command }))
    if (!needle) return matched
    return [...matched, { kind: 'search' as const, query: query.trim() }]
  }, [commands, query, t])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelected(0)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus())
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => {
      window.cancelAnimationFrame(frame)
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onWindowKeyDown)
    }
  }, [open, onClose])

  useEffect(() => {
    if (!open) return
    const active = listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${selected}"]`)
    active?.scrollIntoView({ block: 'nearest' })
  }, [open, selected])

  if (!open) return null

  const run = (result: PaletteResult | undefined): void => {
    if (!result) return
    if (result.kind === 'command') {
      onNavigate(result.command.id)
      onClose()
      return
    }
    onSearch(result.query)
    onClose()
  }

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!results.length) return
      setSelected((current) => (current + 1) % results.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!results.length) return
      setSelected((current) => (current - 1 + results.length) % results.length)
      return
    }
    if (event.key === 'Home' && results.length) {
      event.preventDefault()
      setSelected(0)
      return
    }
    if (event.key === 'End' && results.length) {
      event.preventDefault()
      setSelected(results.length - 1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      run(results[selected] || results[0])
    }
  }

  const queryText = query.trim()

  return (
    <div
      className="command-layer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section className="command-palette" role="dialog" aria-modal="true" aria-label={t('命令面板')}>
        <div className="command-search">
          <Search size={19} aria-hidden="true" />
          <input
            ref={inputRef}
            aria-label={t('搜索或跳转')}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-results"
            aria-activedescendant={results.length ? `command-result-${selected}` : undefined}
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={t('搜索内容，或直接输入页面名称…')}
            onChange={(event) => {
              setQuery(event.target.value)
              setSelected(0)
            }}
            onKeyDown={handleInputKeyDown}
          />
          <kbd>Esc</kbd>
        </div>

        <div className="command-results" id="command-palette-results" ref={listRef} role="listbox" aria-label={t('跳转与搜索')}>
          {queryText ? (
            <div className="command-caption">
              {results.some((result) => result.kind === 'command') ? t('匹配到 {count} 个页面', { count: results.filter((result) => result.kind === 'command').length }) : t('没有匹配的页面')}
            </div>
          ) : (
            <div className="command-caption">{t('跳转到工作区')}</div>
          )}

          {results.map((result, index) => {
            if (result.kind === 'search') {
              return (
                <button
                  key="search-all"
                  id={`command-result-${index}`}
                  data-palette-index={index}
                  type="button"
                  role="option"
                  aria-selected={selected === index}
                  tabIndex={-1}
                  className={`command-item command-item-search ${selected === index ? 'is-selected' : ''}`}
                  onMouseEnter={() => setSelected(index)}
                  onClick={() => run(result)}
                >
                  <span className="command-item-icon"><Search size={17} /></span>
                  <span className="command-item-copy">
                    <strong>{t('搜索全部内容')}</strong>
                    <small>{t('在项目、需求、文档、PRD、技能与工作流中查找「{query}」', { query: result.query })}</small>
                  </span>
                  <span className="command-item-go">{t('回车搜索')}</span>
                </button>
              )
            }
            const command = result.command
            const Icon = command.icon
            return (
              <button
                key={command.id}
                id={`command-result-${index}`}
                data-palette-index={index}
                type="button"
                role="option"
                aria-selected={selected === index}
                tabIndex={-1}
                className={`command-item ${selected === index ? 'is-selected' : ''}`}
                onMouseEnter={() => setSelected(index)}
                onClick={() => run(result)}
              >
                <span className="command-item-icon"><Icon size={17} /></span>
                <span className="command-item-copy">
                  <strong>{t(command.label)}</strong>
                  <small>{t(command.group)}</small>
                </span>
                <span className="command-item-go">{t('打开')}</span>
              </button>
            )
          })}

          {!results.length ? (
            <div className="command-empty">
              <strong>{t('没有找到「{query}」', { query: queryText })}</strong>
              <span>{t('换个关键词，或直接回车搜索全部内容。')}</span>
            </div>
          ) : null}
        </div>

        <footer className="command-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t('选择')}</span>
          <span><kbd>Enter</kbd> {t('打开')}</span>
          <span><kbd>Esc</kbd> {t('关闭')}</span>
          <span className="command-foot-note">{t('搜索会查找项目里的真实内容')}</span>
        </footer>
      </section>
    </div>
  )
}
