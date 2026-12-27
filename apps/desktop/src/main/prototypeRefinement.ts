import type {
  CodeDesignProfile,
  PrototypeDesignContext,
  PrototypeDesignMeta,
  PrototypeIterationRecord
} from '../shared/types'

function cssSafe(value: string): string {
  return value.replace(/[<>{};\r\n]/g, ' ').replace(/\s+/g, ' ').trim()
}

function normalizedProfile(context?: PrototypeDesignContext): CodeDesignProfile {
  const raw = context?.profile || {}
  const profile: CodeDesignProfile = {}
  if (raw.primaryColor || context?.brandColor) profile.primaryColor = raw.primaryColor || context?.brandColor
  if (raw.accentColor) profile.accentColor = raw.accentColor
  if (raw.backgroundColor) profile.backgroundColor = raw.backgroundColor
  if (raw.surfaceColor) profile.surfaceColor = raw.surfaceColor
  if (raw.textColor) profile.textColor = raw.textColor
  if (raw.mutedColor) profile.mutedColor = raw.mutedColor
  if (raw.borderColor) profile.borderColor = raw.borderColor
  if (raw.sidebarColor) profile.sidebarColor = raw.sidebarColor
  if (raw.fontFamily) profile.fontFamily = raw.fontFamily
  if (raw.borderRadius) profile.borderRadius = raw.borderRadius
  if (raw.layout) profile.layout = raw.layout
  if (raw.colorTokens?.length) profile.colorTokens = raw.colorTokens
  return profile
}

function hasDesignTokenExpectation(profile: CodeDesignProfile): boolean {
  return Boolean(profile.primaryColor || profile.accentColor || profile.backgroundColor || profile.surfaceColor || profile.textColor || profile.mutedColor || profile.borderColor || profile.sidebarColor || profile.fontFamily || profile.borderRadius || profile.layout)
}

function colorLuminance(value: string): number | null {
  const hex = value.match(/^#([0-9a-f]{3,8})$/i)?.[1]
  if (!hex) return null
  const expanded = hex.length <= 4 ? hex.split('').map((char) => char + char).join('') : hex
  if (expanded.length < 6) return null
  const channels = [0, 2, 4].map((offset) => {
    const channel = parseInt(expanded.slice(offset, offset + 2), 16) / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

function themeCss(profile: CodeDesignProfile, context?: PrototypeDesignContext): string {
  const primary = cssSafe(profile.primaryColor || '#0b7285')
  const background = cssSafe(profile.backgroundColor || '#eef3f7')
  const surface = cssSafe(profile.surfaceColor || '#ffffff')
  const text = cssSafe(profile.textColor || '#102a43')
  const muted = cssSafe(profile.mutedColor || '#8196a7')
  const border = cssSafe(profile.borderColor || '#dfe8ef')
  const sidebar = cssSafe(profile.sidebarColor || surface)
  const font = cssSafe(profile.fontFamily || '"Segoe UI Variable Text","Microsoft YaHei UI","Microsoft YaHei",sans-serif')
  const radius = cssSafe(profile.borderRadius || '10px')
  const soft = `color-mix(in srgb, ${primary} 11%, white)`
  const strong = `color-mix(in srgb, ${primary} 86%, black)`
  const sidebarLuminance = colorLuminance(sidebar)
  const darkSidebar = sidebarLuminance !== null && sidebarLuminance < 0.32
  const sideText = darkSidebar ? '#f5f9ff' : text
  const sideMuted = darkSidebar ? 'rgba(233,242,250,.70)' : muted
  const sideActiveBg = darkSidebar ? 'rgba(255,255,255,.14)' : soft
  const sideActiveText = darkSidebar ? '#ffffff' : primary
  const framework = cssSafe(context?.framework || '')
  const uiLibrary = cssSafe(context?.uiLibrary || '')
  return [
    '<style id="codebase-design-profile" data-source="frontend-codebase">',
    `/* 由前端代码库抽取的设计基线自动生成${framework ? ` · 框架 ${framework}` : ''}${uiLibrary ? ` · UI 库 ${uiLibrary}` : ''} */`,
    ':root{',
    `--brand:${primary};--brand-soft:${soft};--line:${border};--muted:${muted};--navy:${text};`,
    `--design-bg:${background};--design-surface:${surface};--design-text:${text};--design-radius:${radius};--design-font:${font};`,
    '}',
    `html,body{background:${background};color:${text};font-family:${font};}`,
    `.shell{background:${background};}`,
    `.side{background:${sidebar};border-right-color:${border};}`,
    `.topbar{background:${surface};border-bottom-color:${border};}`,
    `.panel,.stat,.shortcut,.modal,.table-wrap,.search,.user-btn,.btn,.field input,.field select,.field textarea{border-color:${border};}`,
    `.panel,.stat,.shortcut,.modal{border-radius:${radius};}`,
    `.btn,.field input,.field select,.field textarea,.search,.user-btn{border-radius:calc(${cssSafe(profile.borderRadius || '10px')} - 2px);}`,
    `.panel,.stat,.shortcut,.side,.topbar{color:${text};}`,
    `.page-head h1,.modal-head h3,.detail-rows strong,.approval-detail h3{color:${text};}`,
    `.page-head p,.muted,.side-title,.side-foot,.crumbs,.table th,.hint{color:${muted};}`,
    `.table th{background:${soft};}`,
    `.side .nav-item{color:${sideMuted};}`,
    `.side .nav-item:hover{background:${sideActiveBg};color:${sideText};}`,
    `.side .nav-item.active{background:${sideActiveBg};color:${sideActiveText};}`,
    `.side .side-title,.side .side-foot,.side .brand small{color:${sideMuted};}`,
    `.side .brand strong{color:${sideText};}`,
    `.btn.primary{background:${primary};border-color:${primary};}`,
    `.btn.primary:hover{background:${strong};border-color:${strong};}`,
    `.status.on{background:${soft};color:${strong};}`,
    `.design-reference-strip{border-color:${border};background:${soft};}`,
    `.design-reference{border-color:${border};background:${surface};}`,
    `</style>`
  ].join('\n')
}

function a11yCss(): string {
  return [
    '<style id="codebase-design-a11y">',
    'button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--brand);outline-offset:2px}',
    '@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important;scroll-behavior:auto !important}}',
    '</style>'
  ].join('\n')
}

function injectBeforeHeadEnd(html: string, snippet: string): string {
  if (!html.includes('</head>')) return html
  return html.replace('</head>', `${snippet}\n</head>`)
}

interface SelfCheck {
  expected: boolean
  label: string
  passed: (html: string) => boolean
}

function buildChecks(profile: CodeDesignProfile, referencesCount: number): SelfCheck[] {
  const primary = (profile.primaryColor || '').toLowerCase()
  return [
    {
      expected: true,
      label: '交互原型结构完整',
      passed: (html) => html.includes('interactive-prototype-v2') && html.includes('data-act')
    },
    {
      expected: hasDesignTokenExpectation(profile),
      label: '应用前端代码库设计令牌',
      passed: (html) => html.includes('id="codebase-design-profile"')
        && (!primary || html.toLowerCase().includes(primary))
        && (!profile.fontFamily || html.includes(cssSafe(profile.fontFamily)))
        && (!profile.backgroundColor || html.includes(cssSafe(profile.backgroundColor)))
        && (!profile.borderRadius || html.includes(cssSafe(profile.borderRadius)))
    },
    {
      expected: referencesCount > 0,
      label: '挂接已有功能对照',
      passed: () => referencesCount > 0
    },
    {
      expected: true,
      label: '键盘焦点可见与减少动效',
      passed: (html) => html.includes('id="codebase-design-a11y"')
    }
  ]
}

/**
 * Generate → self-check against the frontend code baseline → repair → re-check.
 * The loop is deterministic so it works without a model and never mutates the
 * base template's interactive behaviour; it only layers design tokens and a11y.
 */
export function refinePrototypeDesign(html: string, context?: PrototypeDesignContext): { html: string; design: PrototypeDesignMeta } {
  const profile = normalizedProfile(context)
  const sources = context?.sourceRepositories || []
  const references = context?.references || []
  const checks = buildChecks(profile, references.length)
  let current = html
  const iterations: PrototypeIterationRecord[] = []
  let pass = 1
  while (pass <= 5) {
    const optimizations: string[] = []
    const expectedBefore = checks.filter((check) => check.expected)
    const tokenCheck = checks.find((check) => check.label === '应用前端代码库设计令牌')
    const a11yCheck = checks.find((check) => check.label === '键盘焦点可见与减少动效')
    // One improvement category per pass; the next pass re-reads the repaired
    // output and decides whether another repair is still needed.
    if (tokenCheck?.expected && !tokenCheck.passed(current) && !current.includes('id="codebase-design-profile"')) {
      current = injectBeforeHeadEnd(current, themeCss(profile, context))
      optimizations.push('应用前端代码库设计令牌：主色、背景、表面色、边框、字体与圆角')
    } else if (a11yCheck && !a11yCheck.passed(current)) {
      current = injectBeforeHeadEnd(current, a11yCss())
      optimizations.push('补充键盘焦点可见样式与 prefers-reduced-motion 规则')
    }
    const passed = expectedBefore.filter((check) => check.passed(current))
    const score = expectedBefore.length ? Math.round((passed.length / expectedBefore.length) * 100) : 100
    iterations.push({
      pass,
      score,
      checks: passed.map((check) => check.label),
      optimizations
    })
    if (!optimizations.length) break
    pass += 1
  }
  const last = iterations[iterations.length - 1]
  const design: PrototypeDesignMeta = {
    sourceRepositories: sources,
    appliedProfile: profile,
    references,
    iterations,
    finalScore: last?.score ?? 100,
    generatedAt: new Date().toISOString()
  }
  return { html: current, design }
}
