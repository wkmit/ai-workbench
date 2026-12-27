import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import MarkdownContent from '../MarkdownContent'

describe('MarkdownContent', () => {
  it('renders headings, tables, inline formatting, lists and code blocks', () => {
    const html = renderToStaticMarkup(
      <MarkdownContent content={[
        '## 风险清单',
        '',
        '| # | 风险 | 证据 |',
        '| --- | --- | --- |',
        '| R1 | **需求点未确认** | `documentIds` 为空 |',
        '',
        '- 第一步',
        '- 第二步',
        '',
        '```ts',
        'const value = 1',
        '```'
      ].join('\n')} />
    )
    expect(html).toContain('<h2 id="md-风险清单">风险清单</h2>')
    expect(html).toContain('<table class="md-table">')
    expect(html).toContain('<strong>需求点未确认</strong>')
    expect(html).toContain('<code>documentIds</code>')
    expect(html).toContain('<ul>')
    expect(html).toContain('<pre class="md-code-block">')
    expect(html).toContain('const value = 1')
  })

  it('does not render unsafe links or raw html', () => {
    const html = renderToStaticMarkup(<MarkdownContent content={'[javascript](javascript:alert(1)) <script>alert(1)</script>'} />)
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })
})
