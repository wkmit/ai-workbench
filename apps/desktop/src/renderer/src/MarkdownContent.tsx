import { Fragment } from 'react'
import { slugifyHeading, stripMarkdownInline } from '../../shared/markdownOutline'

interface Props {
  content: string
  className?: string
  idPrefix?: string
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell))
}

function parseTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').replace(/\\\|/g, '|').split('|').map((cell) => cell.trim())
}

function renderInline(text: string, keyPrefix = 'inline'): React.ReactNode {
  const nodes: React.ReactNode[] = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s)]+)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let index = 0
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index))
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={`${keyPrefix}-${index++}`}>{token.slice(1, -1)}</code>)
    } else if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
      nodes.push(<strong key={`${keyPrefix}-${index++}`}>{renderInline(token.slice(2, -2), `${keyPrefix}-b${index}`)}</strong>)
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(<del key={`${keyPrefix}-${index++}`}>{renderInline(token.slice(2, -2), `${keyPrefix}-s${index}`)}</del>)
    } else if (token.startsWith('[')) {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (link) {
        const label = link[1]
        const url = link[2]
        if (/^https?:\/\//i.test(url)) {
          nodes.push(<a key={`${keyPrefix}-${index++}`} href={url} target="_blank" rel="noreferrer">{label}</a>)
        } else {
          nodes.push(<span key={`${keyPrefix}-${index++}`}>{label}</span>)
        }
      } else {
        nodes.push(token)
      }
    } else if (/^https?:\/\//i.test(token)) {
      nodes.push(<a key={`${keyPrefix}-${index++}`} href={token} target="_blank" rel="noreferrer">{token}</a>)
    } else {
      nodes.push(token)
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex))
  return <Fragment>{nodes}</Fragment>
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]
  if (!line || !line.trim()) return true
  if (/^```/.test(line.trim())) return true
  if (/^#{1,6}\s+/.test(line)) return true
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true
  if (/^\s*>\s?/.test(line)) return true
  if (/^\s*([-*+]|\d+\.)\s+/.test(line)) return true
  if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) return true
  return false
}

interface HeadingSlugState {
  counts: Map<string, number>
}

function renderBlocks(content: string, keyPrefix = 'md', idPrefix = 'md-', headingState: HeadingSlugState = { counts: new Map() }): React.ReactNode[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let index = 0
  let key = 0

  while (index < lines.length) {
    const line = lines[index]

    if (!line.trim()) {
      index += 1
      continue
    }

    const fence = line.trim().match(/^```(\w+)?\s*$/)
    if (fence) {
      index += 1
      const codeLines: string[] = []
      while (index < lines.length && !/^```/.test(lines[index].trim())) {
        codeLines.push(lines[index])
        index += 1
      }
      if (index < lines.length) index += 1
      blocks.push(
        <pre className="md-code-block" key={`${keyPrefix}-${key++}`}>
          {fence[1] ? <span className="md-code-lang">{fence[1]}</span> : null}
          <code>{codeLines.join('\n')}</code>
        </pre>
      )
      continue
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/)
    if (heading) {
      const level = Math.min(heading[1].length, 4)
      const HeadingTag = (`h${level}`) as 'h1' | 'h2' | 'h3' | 'h4'
      const base = slugifyHeading(stripMarkdownInline(heading[2]))
      const seen = (headingState.counts.get(base) || 0) + 1
      headingState.counts.set(base, seen)
      const id = `${idPrefix}${base}${seen > 1 ? `-${seen}` : ''}`
      blocks.push(<HeadingTag id={id} key={`${keyPrefix}-${key++}`}>{renderInline(heading[2], `${keyPrefix}-h${key}`)}</HeadingTag>)
      index += 1
      continue
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-${key++}`} />)
      index += 1
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quoteLines.push(lines[index].replace(/^\s*>\s?/, ''))
        index += 1
      }
      blocks.push(
        <blockquote key={`${keyPrefix}-${key++}`}>
          {renderBlocks(quoteLines.join('\n'), `${keyPrefix}-q-${key}`, idPrefix, headingState)}
        </blockquote>
      )
      continue
    }

    if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      const header = parseTableRow(line)
      const align = parseTableRow(lines[index + 1]).map((cell) => {
        if (cell.startsWith(':') && cell.endsWith(':')) return 'center' as const
        if (cell.endsWith(':')) return 'right' as const
        return 'left' as const
      })
      index += 2
      const rows: string[][] = []
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
        rows.push(parseTableRow(lines[index]))
        index += 1
      }
      blocks.push(
        <div className="md-table-wrap" key={`${keyPrefix}-${key++}`}>
          <table className="md-table">
            <thead>
              <tr>
                {header.map((cell, cellIndex) => (
                  <th key={cellIndex} style={{ textAlign: align[cellIndex] || 'left' }}>{renderInline(cell, `${keyPrefix}-th-${key}-${cellIndex}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {header.map((_, cellIndex) => (
                    <td key={cellIndex} style={{ textAlign: align[cellIndex] || 'left' }}>
                      {renderInline(row[cellIndex] || '', `${keyPrefix}-td-${key}-${rowIndex}-${cellIndex}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    const listMatch = line.match(/^\s*([-*+]|\d+\.)\s+/)
    if (listMatch) {
      const ordered = /\d+\./.test(listMatch[1])
      const items: string[] = []
      while (index < lines.length) {
        const itemMatch = lines[index].match(/^\s*([-*+]|\d+\.)\s+(.*)$/)
        if (!itemMatch) break
        if (/\d+\./.test(itemMatch[1]) !== ordered) break
        let item = itemMatch[2]
        index += 1
        while (index < lines.length && /^\s{2,}\S/.test(lines[index]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[index])) {
          item += ` ${lines[index].trim()}`
          index += 1
        }
        items.push(item)
      }
      const ListTag = ordered ? 'ol' : 'ul'
      blocks.push(
        <ListTag key={`${keyPrefix}-${key++}`}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>
              {renderInline(item.replace(/^\[([ xX])\]\s+/, (_, checked: string) => checked.trim() ? '☑ ' : '☐ '), `${keyPrefix}-li-${key}-${itemIndex}`)}
            </li>
          ))}
        </ListTag>
      )
      continue
    }

    const paragraphLines: string[] = []
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) {
      paragraphLines.push(lines[index])
      index += 1
    }
    if (paragraphLines.length) {
      blocks.push(
        <p key={`${keyPrefix}-${key++}`}>
          {paragraphLines.map((paragraphLine, lineIndex) => (
            <Fragment key={lineIndex}>
              {lineIndex > 0 ? <br /> : null}
              {renderInline(paragraphLine, `${keyPrefix}-p-${key}-${lineIndex}`)}
            </Fragment>
          ))}
        </p>
      )
    } else {
      index += 1
    }
  }
  return blocks
}

export default function MarkdownContent({ content, className = '', idPrefix = 'md-' }: Props): React.JSX.Element {
  return <div className={`markdown-body ${className}`.trim()}>{renderBlocks(content, 'md', idPrefix)}</div>
}
