import type { MarkdownHeading } from './types'

/** Remove inline Markdown syntax so heading labels and anchors use plain text. */
export function stripMarkdownInline(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim()
}

/** Generate a readable, Unicode-friendly anchor base that is stable across previews/exports. */
export function slugifyHeading(text: string): string {
  const base = stripMarkdownInline(text)
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=<>?,.;:'"[\]{}|\\/，。；：？！、（）【】《》“”‘’]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return base || 'section'
}

/** Extract the same heading ids used by MarkdownContent and export renderers. */
export function extractMarkdownHeadings(markdown: string, idPrefix = '', maxLevel = 4): MarkdownHeading[] {
  const headings: MarkdownHeading[] = []
  const counts = new Map<string, number>()
  let fence: string | null = null
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0]
      else if (fence === fenceMatch[1][0]) fence = null
      continue
    }
    if (fence) continue
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (!match) continue
    const level = match[1].length
    if (level > maxLevel) continue
    const text = stripMarkdownInline(match[2])
    if (!text) continue
    const base = slugifyHeading(text)
    const seen = (counts.get(base) || 0) + 1
    counts.set(base, seen)
    headings.push({ id: `${idPrefix}${base}${seen > 1 ? `-${seen}` : ''}`, text, level })
  }
  return headings
}

