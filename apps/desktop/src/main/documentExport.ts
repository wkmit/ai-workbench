import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableOfContents,
  TableRow,
  TextRun,
  WidthType
} from 'docx'
import { marked } from 'marked'
import { extractMarkdownHeadings, stripMarkdownInline } from '../shared/markdownOutline'
import type { DocumentExportResult, PrdSection } from '../shared/types'
import type { WorkspaceDatabase } from './db'
import { getDeliveryConfirmationEvidence } from './deliverySpec'

export interface ExportImage {
  title: string
  data: Buffer
  kind: 'jpg' | 'png'
}

export interface ExportDocumentContent {
  kind: 'brp' | 'prd'
  title: string
  projectName: string
  unitName: string
  versionLabel: string
  documentVersion: string
  status: string
  generatedAt: string
  markdown: string
  screenshots: ExportImage[]
  screenshotsMarkdown: string
}

export interface DocxBuildInput {
  title: string
  kindLabel: string
  subtitle: string
  meta: Array<[string, string]>
  markdown: string
  status: string
  screenshots: ExportImage[]
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatExportTime(): string {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date())
}

function formatEvidenceTime(value: string): string {
  const date = new Date(value)
  if (!value || Number.isNaN(date.getTime())) return value || '—'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).format(date)
}

function buildMarkdownToc(markdown: string): string {
  return extractMarkdownHeadings(markdown, '', 4)
    .map((heading) => `${'  '.repeat(Math.max(0, heading.level - 1))}- [${heading.text}](#${heading.id})`)
    .join('\n')
}

function withMarkdownToc(markdown: string): string {
  const toc = buildMarkdownToc(markdown)
  if (!toc) return markdown
  const lines = markdown.split(/\r?\n/)
  // Insert after the document title and its metadata blockquote.
  let insertAt = 0
  if (/^#\s+/.test(lines[0] || '')) {
    insertAt = 1
    while (insertAt < lines.length && (lines[insertAt].trim() === '' || lines[insertAt].trim().startsWith('>'))) insertAt += 1
  }
  lines.splice(insertAt, 0, '', '**目录**', '', toc, '')
  return lines.join('\n')
}

function prdSectionsToMarkdown(sections: PrdSection[]): string {
  return sections
    .map((section) => `## ${section.title}\n\n${section.body.trim()}`)
    .join('\n\n')
}

/**
 * Compose one canonical Markdown representation from the same persisted
 * documents the workbench displays online. Word/PDF/Markdown then only differ
 * by their renderer, never by their business content.
 */
export function buildExportContent(
  db: WorkspaceDatabase,
  projectId: string,
  versionId: string,
  kind: 'brp' | 'prd',
  screenshots: ExportImage[] = [],
  statusOverride?: string
): ExportDocumentContent {
  const project = db.listProjects().find((item) => item.id === projectId)
  if (!project) throw new Error('项目不存在')
  const version = db.listVersions(projectId).find((item) => item.id === versionId)
  if (!version) throw new Error('版本不存在')
  const unitName = db.listBusinessUnits(projectId).find((item) => item.id === version.businessUnitId)?.name || '未归属业务单元'
  const generatedAt = formatExportTime()
  const label = kind === 'brp' ? 'BRP（版本级业务需求基线）' : 'PRD（版本级产品需求文档）'
  const confirmation = getDeliveryConfirmationEvidence(db, projectId, versionId, kind)
  const acceptedWarningCount = confirmation
    ? confirmation.acceptedDeterministicWarnings.length + confirmation.acceptedReviewWarnings.length
    : 0
  const confirmationLines = confirmation
    ? [
        `> 确认记录：${confirmation.localUserLabel || '本机用户'} · ${formatEvidenceTime(confirmation.confirmedAt)}`,
        `> 确认内容指纹：${confirmation.digest.slice(0, 16)}…`,
        ...(confirmation.reviewDigest
          ? [`> 语义审查：${confirmation.reviewModel || '未知模型'} · ${formatEvidenceTime(confirmation.reviewReviewedAt)} · 审查指纹 ${confirmation.reviewDigest.slice(0, 16)}…`]
          : []),
        `> 已接受提示：${acceptedWarningCount} 项${acceptedWarningCount
          ? `（${[...confirmation.acceptedDeterministicWarnings.map((item) => item.id), ...confirmation.acceptedReviewWarnings.map((item) => item.id)].slice(0, 8).join('、')}${acceptedWarningCount > 8 ? ' 等' : ''}）`
          : ''}`
      ]
    : []
  if (kind === 'brp') {
    const brp = db.getBrp(projectId, versionId)
    if (!brp) throw new Error('当前版本还没有 BRP 可导出')
    const status = statusOverride || brp.status || '草稿'
    const body = brp.content.replace(/^#\s+[^\n]*\n+/, '').trim()
    const meta = [
      `> 文档类型：${label}`,
      `> 项目：${project.name} · 业务单元：${unitName} · 版本：${version.label}`,
      `> 状态：${status} · 导出时间：${generatedAt}`,
      status.includes('草稿') ? '> 工作台导出草稿，未经人工审核不得作为对外承诺。' : '> 本文档为工作台人工确认的基线版本，仅代表该版本范围内约定。',
      ...confirmationLines
    ].join('\n')
    const markdown = withMarkdownToc(`# ${brp.title}\n\n${meta}\n\n${body}`)
    return {
      kind, title: brp.title, projectName: project.name, unitName, versionLabel: version.label,
      documentVersion: version.label, status, generatedAt, markdown, screenshots, screenshotsMarkdown: ''
    }
  }
  const prd = db.getPrd(projectId, versionId)
  if (!prd) throw new Error('当前版本还没有 PRD 可导出')
  const status = statusOverride || '草稿'
  const meta = [
    `> 文档类型：${label}`,
    `> 项目：${project.name} · 业务单元：${unitName} · 版本：${version.label} · PRD 文档版本：${prd.version}`,
    `> 状态：${status} · 导出时间：${generatedAt}`,
    status.includes('草稿') ? '> 工作台导出草稿，未经人工审核不得作为对外承诺。' : '> 本文档为工作台人工确认的基线版本，仅代表该版本范围内约定。',
    ...confirmationLines
  ].join('\n')
  const sectionsMarkdown = prdSectionsToMarkdown(prd.sections)
  const screenshotMarkdown = screenshots.length
    ? `\n\n## 附录：版本原型截图\n\n${screenshots.map((image, index) => `### 图 ${index + 1} · ${image.title}\n\n![${image.title}](data:image/${image.kind === 'png' ? 'png' : 'jpeg'};base64,${image.data.toString('base64')})`).join('\n\n')}\n`
    : ''
  const markdown = withMarkdownToc(`# ${prd.title}\n\n${meta}\n\n${sectionsMarkdown}${screenshotMarkdown}`)
  return {
    kind, title: prd.title, projectName: project.name, unitName, versionLabel: version.label,
    documentVersion: prd.version, status, generatedAt, markdown, screenshots, screenshotsMarkdown: screenshotMarkdown
  }
}

export function markdownForDocument(doc: ExportDocumentContent): string {
  return doc.markdown
}

function inlineText(tokens: Array<Record<string, unknown>> | undefined, fallback: string): string {
  if (!tokens?.length) return stripMarkdownInline(fallback)
  return tokens.map((token) => {
    if (typeof token.text === 'string') return stripMarkdownInline(token.text)
    if (typeof token.raw === 'string') return stripMarkdownInline(token.raw)
    return ''
  }).join('')
}

function inlineRuns(tokens: Array<Record<string, unknown>> | undefined, fallback: string, style: { bold?: boolean; italics?: boolean } = {}): TextRun[] {
  if (!tokens?.length) return [new TextRun({ text: stripMarkdownInline(fallback) || ' ', ...style })]
  const runs: TextRun[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
        runs.push(...inlineRuns(token.tokens as Array<Record<string, unknown>>, String(token.text || ''), { ...style, bold: true }))
        break
      case 'em':
        runs.push(...inlineRuns(token.tokens as Array<Record<string, unknown>>, String(token.text || ''), { ...style, italics: true }))
        break
      case 'codespan':
        runs.push(new TextRun({ text: String(token.text || ''), font: 'Consolas', size: 18, ...style }))
        break
      case 'link':
        runs.push(...inlineRuns(token.tokens as Array<Record<string, unknown>>, String(token.text || token.href || ''), style))
        if (typeof token.href === 'string' && token.href) runs.push(new TextRun({ text: ` (${token.href})`, color: '557A8E', size: 18 }))
        break
      case 'br':
        runs.push(new TextRun({ text: '', break: 1 }))
        break
      case 'image':
        runs.push(new TextRun({ text: `[图片：${String(token.text || token.title || '原型截图')}]`, color: '557A8E', ...style }))
        break
      case 'text':
      case 'escape':
        runs.push(new TextRun({ text: String(token.text || token.raw || ''), ...style }))
        break
      default:
        runs.push(new TextRun({ text: stripMarkdownInline(String(token.text || token.raw || '')), ...style }))
    }
  }
  return runs.length ? runs : [new TextRun({ text: ' ' })]
}

function headingLevel(depth: number): (typeof HeadingLevel)[keyof typeof HeadingLevel] {
  if (depth <= 1) return HeadingLevel.HEADING_1
  if (depth === 2) return HeadingLevel.HEADING_2
  if (depth === 3) return HeadingLevel.HEADING_3
  if (depth === 4) return HeadingLevel.HEADING_4
  if (depth === 5) return HeadingLevel.HEADING_5
  return HeadingLevel.HEADING_6
}

function listParagraphs(token: Record<string, unknown>, ordered: boolean, level = 0): Paragraph[] {
  const items = (Array.isArray(token.items) ? token.items : []) as Array<Record<string, unknown>>
  const result: Paragraph[] = []
  for (const item of items) {
    const text = stripMarkdownInline(String(item.text || '')).replace(/\n+/g, ' ').trim()
    result.push(new Paragraph({
      ...(ordered ? { numbering: { reference: 'delivery-numbering', level } } : { bullet: { level: Math.min(level, 4) } }),
      spacing: { after: 70, line: 320 },
      children: [new TextRun({ text, size: 20 })]
    }))
    if (Array.isArray(item.items) && item.items.length) result.push(...listParagraphs(item, ordered, level + 1))
  }
  return result
}

function markdownToDocxChildren(markdown: string): Array<Paragraph | Table> {
  const tokens = marked.lexer(markdown.replace(/\r\n/g, '\n')) as unknown as Array<Record<string, unknown>>
  const children: Array<Paragraph | Table> = []
  for (const token of tokens) {
    switch (token.type) {
      case 'heading': {
        const depth = Number(token.depth || 2)
        children.push(new Paragraph({
          heading: headingLevel(depth),
          spacing: { before: depth <= 2 ? 260 : 170, after: 100 },
          children: inlineRuns(token.tokens as Array<Record<string, unknown>>, String(token.text || ''))
        }))
        break
      }
      case 'paragraph': {
        // Marked parses standalone images into paragraph tokens containing image children.
        const onlyImage = Array.isArray(token.tokens) && token.tokens.length === 1 && (token.tokens[0] as Record<string, unknown>).type === 'image'
        if (onlyImage) break
        children.push(new Paragraph({
          spacing: { after: 110, line: 330 },
          children: inlineRuns(token.tokens as Array<Record<string, unknown>>, String(token.text || ''))
        }))
        break
      }
      case 'list': {
        const listToken = token as Record<string, unknown>
        const items = (Array.isArray(listToken.items) ? listToken.items : []) as Array<Record<string, unknown>>
        for (const item of items) {
          children.push(new Paragraph({
            ...(listToken.ordered ? { numbering: { reference: 'delivery-numbering', level: 0 } } : { bullet: { level: 0 } }),
            spacing: { after: 70, line: 320 },
            children: inlineRuns(item.tokens as Array<Record<string, unknown>>, String(item.text || ''))
          }))
        }
        break
      }
      case 'table': {
        const header = (Array.isArray(token.header) ? token.header : []) as Array<Record<string, unknown>>
        const rows = (Array.isArray(token.rows) ? token.rows : []) as Array<Array<Record<string, unknown>>>
        const allRows = [header, ...rows]
        if (!header.length) break
        children.push(new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: allRows.map((row, rowIndex) => new TableRow({
            tableHeader: rowIndex === 0,
            children: row.map((cell) => new TableCell({
              shading: rowIndex === 0 ? { type: ShadingType.CLEAR, fill: 'E7F3F5', color: 'auto' } : undefined,
              margins: { top: 85, bottom: 85, left: 100, right: 100 },
              children: [new Paragraph({ spacing: { after: 0, line: 285 }, children: inlineRuns(cell.tokens as Array<Record<string, unknown>>, String(cell.text || ''), { bold: rowIndex === 0 }) })]
            }))
          }))
        }))
        children.push(new Paragraph({ spacing: { after: 90 }, children: [new TextRun({ text: '' })] }))
        break
      }
      case 'code': {
        const lines = String(token.text || '').replace(/\n$/, '').split('\n')
        for (const line of lines) {
          children.push(new Paragraph({
            shading: { type: ShadingType.CLEAR, fill: 'F3F6F8', color: 'auto' },
            spacing: { after: 0, line: 270 },
            indent: { left: 180, right: 180 },
            children: [new TextRun({ text: line || ' ', font: 'Consolas', size: 17 })]
          }))
        }
        children.push(new Paragraph({ spacing: { after: 80 }, children: [new TextRun({ text: '' })] }))
        break
      }
      case 'blockquote': {
        const quoteTokens = (Array.isArray(token.tokens) ? token.tokens : []) as Array<Record<string, unknown>>
        for (const inner of quoteTokens) {
          if (inner.type === 'paragraph') {
            children.push(new Paragraph({
              spacing: { after: 100, line: 315 },
              indent: { left: 260 },
              border: { left: { style: BorderStyle.SINGLE, size: 14, color: '8ABCC5', space: 10 } },
              children: inlineRuns(inner.tokens as Array<Record<string, unknown>>, String(inner.text || ''))
            }))
          }
        }
        break
      }
      case 'hr':
        children.push(new Paragraph({
          spacing: { before: 80, after: 120 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'D8E3EA' } },
          children: [new TextRun({ text: '' })]
        }))
        break
      case 'space':
      default:
        break
    }
  }
  return children
}

function coverChildren(input: DocxBuildInput): Array<Paragraph | Table> {
  const metaTable = new Table({
    width: { size: 86, type: WidthType.PERCENTAGE },
    alignment: AlignmentType.CENTER,
    rows: input.meta.map(([key, value]) => new TableRow({
      children: [
        new TableCell({
          width: { size: 28, type: WidthType.PERCENTAGE },
          shading: { type: ShadingType.CLEAR, fill: 'F0F6F8', color: 'auto' },
          margins: { top: 100, bottom: 100, left: 120, right: 120 },
          children: [new Paragraph({ children: [new TextRun({ text: key, bold: true, color: '36566C', size: 22 })] })]
        }),
        new TableCell({
          width: { size: 72, type: WidthType.PERCENTAGE },
          margins: { top: 100, bottom: 100, left: 120, right: 120 },
          children: [new Paragraph({ children: [new TextRun({ text: value, color: '284A60', size: 22 })] })]
        })
      ]
    }))
  })
  return [
    new Paragraph({ spacing: { before: 2300, after: 220 }, alignment: AlignmentType.CENTER, children: [new TextRun({ text: input.kindLabel, bold: true, color: '0B7285', size: 24, characterSpacing: 40 })] }),
    new Paragraph({ spacing: { after: 260 }, alignment: AlignmentType.CENTER, children: [new TextRun({ text: input.title, bold: true, color: '102A43', size: 48 })] }),
    new Paragraph({ spacing: { after: 750 }, alignment: AlignmentType.CENTER, children: [new TextRun({ text: input.subtitle, color: '698295', size: 25 })] }),
    metaTable,
    new Paragraph({ spacing: { before: 680, after: 80 }, alignment: AlignmentType.CENTER, children: [new TextRun({ text: input.status === '草稿' || !input.status ? '草稿 · 仅供评审，不构成正式承诺' : input.status, color: 'A7612B', size: 20 })] }),
    new Paragraph({ children: [new PageBreak()] })
  ]
}

export async function buildDocxBuffer(input: DocxBuildInput): Promise<Buffer> {
  const screenshotChildren: Paragraph[] = input.screenshots.flatMap((image, index) => [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 170, after: 80 },
      children: [new ImageRun({ type: image.kind, data: image.data, transformation: { width: 600, height: 380 } })]
    }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 170 }, children: [new TextRun({ text: `图 ${index + 1} · ${image.title}`, color: '627D90', size: 18 })] })
  ])
  const doc = new Document({
    creator: 'AI 工作台',
    title: input.title,
    description: `${input.kindLabel} · ${input.subtitle}`,
    styles: {
      default: {
        document: {
          run: { font: { ascii: 'Aptos', eastAsia: 'Microsoft YaHei', hAnsi: 'Aptos' }, size: 21, color: '213C50' },
          paragraph: { spacing: { after: 110, line: 330 } }
        },
        heading1: { run: { font: { ascii: 'Aptos Display', eastAsia: 'Microsoft YaHei', hAnsi: 'Aptos Display' }, size: 34, bold: true, color: '102A43' }, paragraph: { spacing: { before: 260, after: 160 } } },
        heading2: { run: { font: { ascii: 'Aptos Display', eastAsia: 'Microsoft YaHei', hAnsi: 'Aptos Display' }, size: 28, bold: true, color: '173D57' }, paragraph: { spacing: { before: 260, after: 120 } } },
        heading3: { run: { font: { ascii: 'Aptos Display', eastAsia: 'Microsoft YaHei', hAnsi: 'Aptos Display' }, size: 24, bold: true, color: '174F62' }, paragraph: { spacing: { before: 190, after: 95 } } }
      }
    },
    numbering: {
      config: [{
        reference: 'delivery-numbering',
        levels: [{
          level: 0,
          format: 'decimal',
          text: '%1.',
          alignment: AlignmentType.START,
          style: { paragraph: { indent: { left: 420, hanging: 230 } } }
        }]
      }]
    },
    sections: [{
      properties: { page: { margin: { top: 1100, right: 1000, bottom: 1050, left: 1000 } } },
      headers: { default: new Header({ children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: `${input.kindLabel} · ${input.subtitle}`, color: '8A9BAA', size: 16 })] })] }) },
      footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: `AI 工作台 · ${input.status || '草稿'}    `, color: '8A9BAA', size: 16 }), new TextRun({ children: [PageNumber.CURRENT], color: '8A9BAA', size: 16 }), new TextRun({ text: ' / ', color: '8A9BAA', size: 16 }), new TextRun({ children: [PageNumber.TOTAL_PAGES], color: '8A9BAA', size: 16 })] })] }) },
      children: [
        ...coverChildren(input),
        new Paragraph({ heading: HeadingLevel.HEADING_1, alignment: AlignmentType.CENTER, children: [new TextRun('目录')] }),
        new TableOfContents('目录', { hyperlink: true, headingStyleRange: '1-3' }),
        new Paragraph({ spacing: { before: 130, after: 120 }, alignment: AlignmentType.CENTER, children: [new TextRun({ text: '提示：如 Word 未自动刷新页码，请右键目录选择“更新域”。', color: '8A9BAA', size: 17, italics: true })] }),
        new Paragraph({ children: [new PageBreak()] }),
        ...markdownToDocxChildren(input.markdown),
        ...(input.screenshots.length ? [
          new Paragraph({ children: [new PageBreak()] }),
          new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('附录：版本原型截图')] }),
          ...screenshotChildren
        ] : [])
      ]
    }]
  })
  return Packer.toBuffer(doc)
}

function printHtml(doc: ExportDocumentContent): string {
  const imagesHtml = doc.screenshots.length
    ? `<section class="screenshot-appendix"><h1>附录：版本原型截图</h1>${doc.screenshots.map((image, index) => `<figure><img src="data:image/${image.kind === 'png' ? 'png' : 'jpeg'};base64,${image.data.toString('base64')}" alt="${xmlEscape(image.title)}" /><figcaption>图 ${index + 1} · ${xmlEscape(image.title)}</figcaption></figure>`).join('')}</section>`
    : ''
  const bodyMarkdown = doc.markdown.replace(doc.screenshotsMarkdown, '')
  const rawBody = marked.parse(bodyMarkdown, { gfm: true, breaks: true })
  const parsedBody = typeof rawBody === 'string' ? rawBody : ''
  const headingIds = extractMarkdownHeadings(bodyMarkdown, 'doc-', 4)
  let headingIndex = 0
  const withIds = parsedBody.replace(/<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/g, (match, level: string, attrs: string, inner: string) => {
    const heading = headingIds[headingIndex]
    headingIndex += 1
    return heading ? `<h${level}${attrs} id="${xmlEscape(heading.id)}">${inner}</h${level}>` : match
  })
  const toc = headingIds.map((heading) => `<a class="toc-item level-${heading.level}" href="#${xmlEscape(heading.id)}">${xmlEscape(heading.text)}</a>`).join('')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${xmlEscape(doc.title)}</title>
<style>
@page { size: A4; margin: 18mm 16mm 18mm 16mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { font-family: "Microsoft YaHei", "Noto Sans SC", "Segoe UI", sans-serif; color: #213c50; font-size: 10.5pt; line-height: 1.75; }
.cover { height: 255mm; display: flex; flex-direction: column; justify-content: center; text-align: center; page-break-after: always; }
.cover-kind { color: #0b7285; font-size: 12pt; font-weight: 700; letter-spacing: 2px; }
.cover-title { margin: 14mm 0 7mm; color: #102a43; font-size: 30pt; line-height: 1.45; font-weight: 800; }
.cover-sub { color: #627b8e; font-size: 13pt; }
.cover-meta { width: 76%; margin: 15mm auto 0; border-collapse: collapse; text-align: left; font-size: 10.5pt; }
.cover-meta td { padding: 3mm 4mm; border: 1px solid #d7e4eb; }
.cover-meta td:first-child { width: 28%; background: #f0f6f8; color: #36566c; font-weight: 700; }
.cover-status { margin-top: 10mm; color: #a7612b; font-size: 9.5pt; }
.toc-page { page-break-after: always; padding-top: 4mm; }
.toc-title { font-size: 22pt; color: #102a43; text-align: center; margin: 0 0 9mm; }
.toc-list { display: flex; flex-direction: column; gap: 2.4mm; }
.toc-item { color: #28536b; text-decoration: none; line-height: 1.55; }
.toc-item.level-2 { padding-left: 5mm; }
.toc-item.level-3 { padding-left: 10mm; color: #4e7187; font-size: 9.5pt; }
.toc-item.level-4 { padding-left: 15mm; color: #617e91; font-size: 9pt; }
main h1 { font-size: 21pt; color: #102a43; margin: 0 0 6mm; line-height: 1.4; }
main h2 { break-after: avoid; font-size: 15pt; color: #173d57; margin: 8mm 0 3mm; padding-bottom: 1.7mm; border-bottom: 1px solid #cfe0e8; }
main h3 { break-after: avoid; font-size: 12.5pt; color: #174f62; margin: 6mm 0 2mm; }
main h4 { break-after: avoid; font-size: 11pt; color: #294c63; margin: 4mm 0 1.5mm; }
main p { margin: 1.4mm 0 2.5mm; }
main ul, main ol { margin: 1.5mm 0 3mm; padding-left: 7mm; }
main li { margin: 0.8mm 0; }
main code { font-family: "Cascadia Code", Consolas, monospace; font-size: 9pt; padding: 0.3mm 1mm; border-radius: 2px; background: #eff4f7; color: #24516a; }
main pre { break-inside: avoid; padding: 3mm 4mm; border-radius: 2mm; background: #f3f6f8; white-space: pre-wrap; word-break: break-word; font-size: 8.7pt; }
main pre code { padding: 0; background: transparent; }
main blockquote { margin: 2mm 0 3.5mm; padding: 2mm 4mm; border-left: 2.5pt solid #8abcc5; background: #f5fafb; color: #557387; }
main table { width: 100%; border-collapse: collapse; margin: 2.5mm 0 4.5mm; font-size: 9.3pt; line-height: 1.55; break-inside: auto; }
main tr { break-inside: avoid; }
main th, main td { border: 1px solid #cfdde6; padding: 2.1mm 2.2mm; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
main th { background: #e8f4f5; color: #244b62; font-weight: 700; }
main hr { border: 0; border-top: 1px solid #d8e3ea; margin: 5mm 0; }
main img { max-width: 100%; }
.screenshot-appendix { break-before: page; }
.screenshot-appendix h1 { font-size: 21pt; color: #102a43; margin-bottom: 5mm; }
.screenshot-appendix figure { margin: 0 0 8mm; break-inside: avoid; text-align: center; }
.screenshot-appendix img { max-width: 100%; max-height: 115mm; border: 1px solid #d7e4eb; border-radius: 2mm; }
.screenshot-appendix figcaption { margin-top: 2mm; color: #627d90; font-size: 9.3pt; }
.hint { margin-top: 6mm; color: #91a2b0; font-size: 8.5pt; text-align: center; }
</style></head><body>
<section class="cover"><div class="cover-kind">${xmlEscape(doc.kind === 'brp' ? 'BRP · BUSINESS REQUIREMENT PROPOSAL' : 'PRD · PRODUCT REQUIREMENT DOCUMENT')}</div><div class="cover-title">${xmlEscape(doc.title)}</div><div class="cover-sub">AI 工作台 · ${xmlEscape(doc.projectName)} · ${xmlEscape(doc.versionLabel)}</div><table class="cover-meta"><tr><td>项目</td><td>${xmlEscape(doc.projectName)}</td></tr><tr><td>业务单元</td><td>${xmlEscape(doc.unitName)}</td></tr><tr><td>业务版本</td><td>${xmlEscape(doc.versionLabel)}</td></tr><tr><td>文档版本</td><td>${xmlEscape(doc.documentVersion)}</td></tr><tr><td>导出时间</td><td>${xmlEscape(doc.generatedAt)}</td></tr><tr><td>状态</td><td>${xmlEscape(doc.status || '草稿')}</td></tr></table><div class="cover-status">${doc.status.includes('草稿') ? '草稿 · 仅供评审，不构成正式承诺' : xmlEscape(doc.status)}</div></section>
<section class="toc-page"><h1 class="toc-title">目录</h1><nav class="toc-list">${toc}</nav></section>
<main>${withIds}${imagesHtml}</main>
<div class="hint">${doc.status.includes('草稿') ? '本文件由 AI 工作台依据当前版本上下文导出的草稿，未经人工审核不得对外发布。' : `本文件为 AI 工作台人工确认的基线版本（${xmlEscape(doc.status)}）。`}</div>
</body></html>`
}

export function renderExportHtml(doc: ExportDocumentContent): string {
  return printHtml(doc)
}

export async function writeDocumentExport(
  doc: ExportDocumentContent,
  format: 'docx' | 'pdf' | 'md',
  outputPath: string,
  printPdf: (html: string, outputPath: string) => Promise<void>,
  fsPromises: typeof import('node:fs/promises')
): Promise<DocumentExportResult> {
  if (format === 'md') {
    await fsPromises.writeFile(outputPath, markdownForDocument(doc), 'utf8')
  } else if (format === 'pdf') {
    await printPdf(renderExportHtml(doc), outputPath)
  } else {
    const buffer = await buildDocxBuffer({
      title: doc.title,
      kindLabel: doc.kind === 'brp' ? 'BRP · 版本级业务需求基线' : 'PRD · 版本级产品需求文档',
      subtitle: `${doc.projectName} · ${doc.unitName} · ${doc.versionLabel}`,
      meta: [
        ['项目', doc.projectName],
        ['业务单元', doc.unitName],
        ['业务版本', doc.versionLabel],
        ['文档版本', doc.documentVersion],
        ['导出时间', doc.generatedAt],
        ['状态', doc.status || '草稿']
      ],
      markdown: doc.markdown,
      status: doc.status,
      screenshots: doc.screenshots
    })
    await fsPromises.writeFile(outputPath, buffer)
  }
  return { canceled: false, path: outputPath }
}
