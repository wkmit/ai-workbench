import { List } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { MarkdownHeading } from '../../shared/types'

interface Props {
  headings: MarkdownHeading[]
  title?: string
  className?: string
}

export default function DocumentToc({ headings, title = '目录', className = '' }: Props): React.JSX.Element {
  const [activeId, setActiveId] = useState(headings[0]?.id || '')

  useEffect(() => {
    setActiveId(headings[0]?.id || '')
    if (!headings.length) return
    let frame = 0
    const update = (): void => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        let current = headings[0]?.id || ''
        for (const heading of headings) {
          const element = document.getElementById(heading.id)
          if (element && element.getBoundingClientRect().top <= 150) current = heading.id
        }
        const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4
        if (nearBottom) current = headings[headings.length - 1]?.id || current
        setActiveId(current)
      })
    }
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [headings])

  if (!headings.length) {
    return <aside className={`doc-toc ${className}`.trim()}><div className="doc-toc-empty">本文档还没有标题</div></aside>
  }

  const minLevel = Math.min(...headings.map((heading) => heading.level))

  return (
    <aside className={`doc-toc ${className}`.trim()} aria-label="文档目录">
      <div className="doc-toc-head"><List size={14} /><strong>{title}</strong><span>{headings.length}</span></div>
      <nav className="doc-toc-list">
        {headings.map((heading) => (
          <button
            type="button"
            key={heading.id}
            className={`doc-toc-item level-${heading.level} ${activeId === heading.id ? 'active' : ''}`}
            style={{ paddingLeft: `${8 + (heading.level - minLevel) * 12}px` }}
            aria-current={activeId === heading.id ? 'location' : undefined}
            title={heading.text}
            onClick={() => {
              const target = document.getElementById(heading.id)
              if (!target) return
              setActiveId(heading.id)
              target.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }}
          >
            {heading.text}
          </button>
        ))}
      </nav>
    </aside>
  )
}

