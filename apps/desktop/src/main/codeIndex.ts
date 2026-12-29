import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { CodeDesignProfile, CodeIndexSummary, CodeRepository } from '../shared/types'
import { describeDesignProfile } from './projectIntelligence'

const execFileAsync = promisify(execFile)

const IGNORE_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'out', 'build', 'release', 'coverage',
  '.next', '.nuxt', '.output', '.workbench', '.idea', '.vscode', 'target', 'bin', 'obj',
  'vendor', '__pycache__', '.cache', 'tmp', 'temp'
])

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.json', '.md', '.mdx',
  '.yml', '.yaml', '.css', '.scss', '.less', '.html', '.htm', '.sql', '.prisma',
  '.py', '.java', '.go', '.cs', '.php', '.rb'
])

const MAX_FILES = 600
const MAX_FILE_SIZE = 420 * 1024

function uniqueLimited(values: Iterable<string>, limit: number | null = 80): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const clean = value.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
    if (limit !== null && result.length >= limit) break
  }
  return result
}

function normalizeDesignColor(value: string): string | undefined {
  const cleaned = value.replace(/!important/gi, '').trim()
  const hex = cleaned.match(/#[0-9a-fA-F]{3,8}\b/)
  if (hex) return hex[0].toLowerCase()
  if (/^(?:rgb|hsl)a?\([^)]+\)$/i.test(cleaned)) return cleaned
  return undefined
}

function isVividColor(value: string): boolean {
  const hex = value.match(/^#([0-9a-f]{3,8})$/i)?.[1]
  if (!hex) return false
  const expanded = hex.length <= 4 ? hex.split('').map((char) => char + char).join('') : hex
  if (expanded.length < 6) return false
  const r = parseInt(expanded.slice(0, 2), 16)
  const g = parseInt(expanded.slice(2, 4), 16)
  const b = parseInt(expanded.slice(4, 6), 16)
  if (![r, g, b].every(Number.isFinite)) return false
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  return max - min > 24 && max < 250 && min < 238
}

function findDesignVariable(variables: Map<string, string>, patterns: RegExp[], options: {
  color?: boolean
  exclude?: RegExp
} = {}): string | undefined {
  for (const pattern of patterns) {
    for (const [name, rawValue] of variables) {
      if (!pattern.test(name) || options.exclude?.test(name)) continue
      const value = options.color ? normalizeDesignColor(rawValue) : rawValue
      if (value) return value
    }
  }
  return undefined
}

async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (queue.length && files.length < MAX_FILES) {
    const current = queue.shift() as { dir: string; depth: number }
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) break
      if (IGNORE_DIRS.has(entry.name)) continue
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
      const absolute = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth < 5) queue.push({ dir: absolute, depth: current.depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!SOURCE_EXTENSIONS.has(ext)) continue
      files.push(absolute)
    }
  }
  return files
}

async function runGit(args: string[], timeout = 300000): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      windowsHide: true,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    })
    return stdout
  } catch (error) {
    const failure = error as { code?: string; stderr?: string; message?: string }
    if (failure.code === 'ENOENT') throw new Error('未找到 git 命令，请先安装 Git 并加入 PATH')
    const detail = String(failure.stderr || failure.message || '').trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' ')
    throw new Error(detail || 'Git 操作失败')
  }
}

export interface SyncedCodeRepository {
  path: string
  branch: string
  commit: string
}

async function resolveRemoteDefaultBranch(source: string): Promise<string> {
  try {
    const output = await runGit(['ls-remote', '--symref', source, 'HEAD'], 30000)
    for (const line of output.split(/\r?\n/)) {
      if (line.startsWith('ref: ') && line.endsWith(' HEAD')) {
        return line.slice('ref: '.length, -' HEAD'.length).replace(/^refs\/heads\//, '')
      }
    }
  } catch {
    // Fall through to the heads list.
  }
  try {
    const output = await runGit(['ls-remote', '--heads', source], 30000)
    const names = output.split(/\r?\n/).filter((line) => line.includes('\t')).map((line) => line.split('\t')[1].replace(/^refs\/heads\//, '').trim())
    for (const candidate of ['main', 'master']) if (names.includes(candidate)) return candidate
    if (names.length) return names.sort()[0]
  } catch {
    // Ignore and report a clear error below.
  }
  return ''
}

export async function syncCodeRepository(repository: CodeRepository, cachePath?: string, branch?: string): Promise<SyncedCodeRepository> {
  const requested = String(branch ?? repository.branch ?? '').trim()
  let source = ''
  let effective = requested
  if (repository.sourceType !== 'remote') {
    const root = path.resolve(repository.path)
    const stat = await fs.stat(root)
    if (!stat.isDirectory()) throw new Error('代码库路径不是目录')
    let current = ''
    let currentCommit = ''
    try {
      current = (await runGit(['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], 15000)).trim()
      if (current === 'HEAD') current = ''
      currentCommit = (await runGit(['-C', root, 'rev-parse', 'HEAD'], 15000)).trim()
    } catch {
      // A local directory that is not a Git checkout still works as a plain folder.
    }
    if (!current) return { path: root, branch: requested, commit: '' }
    if (!requested || requested === current) return { path: root, branch: current, commit: currentCommit }
    source = pathToFileURL(root).toString()
  } else {
    source = repository.remoteUrl.trim()
    if (!source) throw new Error('在线代码库地址不能为空')
    effective = requested || await resolveRemoteDefaultBranch(source)
  }
  if (!effective) throw new Error('无法确定代码库分支，请选择分支')
  const cacheRoot = path.resolve(cachePath || repository.path)
  const mirror = path.join(cacheRoot, 'mirror.git')
  await fs.mkdir(cacheRoot, { recursive: true })
  let mirrorReady = false
  try {
    await fs.access(path.join(mirror, 'HEAD'))
    mirrorReady = true
  } catch {
    mirrorReady = false
  }
  if (!mirrorReady) {
    await fs.rm(mirror, { recursive: true, force: true })
    await fs.mkdir(mirror, { recursive: true })
    await runGit(['init', '--bare', mirror], 30000)
  }
  const fetchRef = `+refs/heads/${effective}:refs/heads/${effective}`
  try {
    await runGit(['--git-dir', mirror, 'fetch', '--depth', '1', source, fetchRef], 180000)
  } catch {
    await runGit(['--git-dir', mirror, 'fetch', source, fetchRef], 180000)
  }
  const commit = (await runGit(['--git-dir', mirror, 'rev-parse', `refs/heads/${effective}`], 15000)).trim()
  const worktrees = path.join(cacheRoot, 'worktrees')
  const worktree = path.join(worktrees, commit)
  let worktreeReady = false
  try {
    await fs.access(path.join(worktree, '.git'))
    worktreeReady = true
  } catch {
    worktreeReady = false
  }
  if (!worktreeReady) {
    await fs.rm(worktree, { recursive: true, force: true })
    await fs.mkdir(worktrees, { recursive: true })
    try {
      await runGit(['--git-dir', mirror, 'worktree', 'prune'], 15000)
    } catch {
      // Ignore stale worktree metadata cleanup failures.
    }
    await runGit(['--git-dir', mirror, 'worktree', 'add', '--detach', worktree, commit], 180000)
  }
  return { path: worktree, branch: effective, commit }
}

export async function listRepositoryBranches(sourceType: 'local' | 'remote', sourceValue: string): Promise<string[]> {
  const source = sourceValue.trim()
  if (!source) throw new Error('请先填写代码库地址或本地路径')
  let output = ''
  try {
    if (sourceType === 'remote') {
      output = await runGit(['ls-remote', '--heads', source], 120000)
    } else {
      output = await runGit(
        ['-C', path.resolve(source), 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'],
        30000
      )
    }
  } catch (error) {
    if (sourceType === 'local') return []
    throw new Error(`读取分支失败：${error instanceof Error ? error.message : '未知错误'}`)
  }
  const branches: string[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let value = ''
    if (sourceType === 'remote') {
      value = (line.split('\t')[1] || '').replace(/^refs\/heads\//, '').trim()
    } else if (line.startsWith('refs/heads/')) {
      value = line.slice('refs/heads/'.length)
    } else if (line.startsWith('refs/remotes/')) {
      const rest = line.slice('refs/remotes/'.length)
      value = rest.includes('/') ? rest.slice(rest.indexOf('/') + 1) : ''
      if (value === 'HEAD') value = ''
    }
    if (value) branches.push(value)
  }
  branches.sort((left, right) => {
    const rank = (value: string): number => value === 'master' ? 0 : value === 'main' ? 1 : 2
    return rank(left) - rank(right) || left.localeCompare(right)
  })
  return uniqueLimited(branches, null)
}

export interface RepositoryMemoryPart {
  key: string
  label: string
  value: string
}

export function repositoryMemoryParts(repository: CodeRepository, unitName: string): RepositoryMemoryPart[] {
  const index = repository.index
  if (!index) return []
  const parts: RepositoryMemoryPart[] = [
    {
      key: 'source',
      label: '代码库来源',
      value: `${repository.name} · ${repository.sourceType === 'remote' ? repository.remoteUrl : repository.path}`
    },
    {
      key: 'branch',
      label: '模块、业务单元与分支',
      value: [
        repository.module ? `模块：${repository.module}` : '',
        `${unitName} · ${repository.branch || '默认分支'}`
      ].filter(Boolean).join(' · ')
    },
    {
      key: 'design',
      label: '核心设计',
      value: uniqueLimited([
        ...(index.architecture || []),
        ...(index.stack || []),
        index.framework ? `框架：${index.framework}` : '',
        index.uiLibrary ? `UI 库：${index.uiLibrary}` : ''
      ], 20).join('；')
    },
    {
      key: 'constraints',
      label: '前端约束',
      value: uniqueLimited(index.frontendConstraints || [], 20).join('；')
    },
    {
      key: 'flows',
      label: '核心流程',
      value: uniqueLimited(index.coreFlows || [], 20).join('；')
    },
    {
      key: 'links',
      label: '路由 / 组件 / 接口 / 数据模型',
      value: [
        index.routes.length ? `路由：${uniqueLimited(index.routes, 30).join('、')}` : '',
        index.components.length ? `组件：${uniqueLimited(index.components, 30).join('、')}` : '',
        index.apis.length ? `接口：${uniqueLimited(index.apis, 30).join('、')}` : '',
        index.tables.length ? `数据模型：${uniqueLimited(index.tables, 30).join('、')}` : ''
      ].filter(Boolean).join('；')
    }
  ]
  return parts.filter((part) => part.value)
}

export function diffRepositoryMemory(before: RepositoryMemoryPart[], after: RepositoryMemoryPart[]): Array<{ label: string; before: string; after: string }> {
  const oldMap = new Map(before.map((part) => [part.key, part]))
  const changes: Array<{ label: string; before: string; after: string }> = []
  for (const part of after) {
    const previous = oldMap.get(part.key)
    if (!previous || previous.value !== part.value) {
      changes.push({ label: part.label, before: previous?.value || '', after: part.value })
    }
  }
  return changes
}

export async function scanCodeRepository(rootPath: string): Promise<CodeIndexSummary> {
  const root = path.resolve(rootPath)
  const stat = await fs.stat(root)
  if (!stat.isDirectory()) throw new Error('代码库路径不是目录')
  let packageName: string | undefined
  let description: string | undefined
  let framework: string | undefined
  let uiLibrary: string | undefined
  let scripts: string[] = []
  const stack: string[] = []
  const frontendConstraints: string[] = []
  let deps: Record<string, string> = {}
  try {
    const pkgRaw = await fs.readFile(path.join(root, 'package.json'), 'utf8')
    const pkg = JSON.parse(pkgRaw) as {
      name?: string
      description?: string
      scripts?: Record<string, string>
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    packageName = pkg.name
    description = pkg.description
    scripts = Object.entries(pkg.scripts || {}).map(([key, value]) => `${key}: ${value}`)
    deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
    const depNames = Object.keys(deps)
    const has = (name: string): boolean => depNames.includes(name)
    if (has('electron') && has('react')) framework = 'Electron + React'
    else if (has('next')) framework = 'Next.js'
    else if (has('nuxt')) framework = 'Nuxt'
    else if (has('vue')) framework = 'Vue'
    else if (has('react')) framework = 'React'
    else if (has('electron')) framework = 'Electron'
    if (has('antd')) uiLibrary = 'Ant Design'
    else if (has('element-plus')) uiLibrary = 'Element Plus'
    else if (has('@arco-design/web-react')) uiLibrary = 'Arco Design'
    else if (has('@mui/material')) uiLibrary = 'MUI'
    else if (has('tailwindcss')) uiLibrary = 'Tailwind CSS'

    if (has('electron')) stack.push('Electron')
    if (has('next')) stack.push('Next.js')
    else if (has('nuxt')) stack.push('Nuxt')
    else if (has('vue')) stack.push('Vue')
    else if (has('react')) stack.push('React')
    if (has('typescript')) stack.push('TypeScript')
    const styling = has('tailwindcss') ? 'Tailwind CSS'
      : has('sass') ? 'Sass'
        : has('less') ? 'Less'
          : has('styled-components') ? 'styled-components'
            : has('@emotion/react') ? 'Emotion'
              : ''
    const state = has('zustand') ? 'Zustand'
      : has('@reduxjs/toolkit') || has('redux') ? 'Redux'
        : has('mobx') ? 'MobX'
          : has('pinia') ? 'Pinia'
            : has('vuex') ? 'Vuex'
              : has('@tanstack/react-query') ? 'TanStack Query'
                : has('swr') ? 'SWR'
                  : ''
    const router = has('react-router-dom') ? 'React Router'
      : has('next') ? 'Next.js 路由'
        : has('vue-router') ? 'Vue Router'
          : has('@angular/router') ? 'Angular Router'
            : ''
    const build = has('electron-vite') ? 'electron-vite'
      : has('vite') ? 'Vite'
        : has('webpack') ? 'Webpack'
          : has('next') ? 'Next.js'
            : has('nuxt') ? 'Nuxt'
              : has('rollup') ? 'Rollup'
                : ''
    const test = has('vitest') ? 'Vitest'
      : has('jest') ? 'Jest'
        : has('@playwright/test') ? 'Playwright'
          : has('cypress') ? 'Cypress'
            : ''
    if (styling) stack.push(styling)
    if (state) stack.push(state)
    if (router) stack.push(router)
    if (build) stack.push(build)
    if (test) stack.push(test)

    if (framework) frontendConstraints.push(`框架：${framework}`)
    if (uiLibrary) frontendConstraints.push(`UI 库：${uiLibrary}`)
    if (styling) frontendConstraints.push(`样式体系：${styling}`)
    else if ((await walkFiles(root)).some((file) => /\.(css|scss|less)$/i.test(file))) frontendConstraints.push('样式体系：原生 CSS / CSS Modules')
    if (state) frontendConstraints.push(`状态管理：${state}`)
    if (router) frontendConstraints.push(`路由：${router}`)
    if (build) frontendConstraints.push(`构建：${build}`)
    if (test) frontendConstraints.push(`测试：${test}`)
    if (has('typescript')) frontendConstraints.push('语言：TypeScript，改动需通过类型检查')
    if (has('tailwindcss')) frontendConstraints.push('样式约束：优先使用项目 Tailwind/CSS 变量，不要另起视觉体系')
  } catch {
    // package.json is optional
  }
  const absoluteFiles = await walkFiles(root)
  const files = absoluteFiles.map((file) => path.relative(root, file).replace(/\\/g, '/'))
  const moduleCount = new Map<string, number>()
  for (const file of files) {
    const parts = file.split('/')
    const key = parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0]
    moduleCount.set(key, (moduleCount.get(key) || 0) + 1)
  }
  const modules = Array.from(moduleCount.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([name, count]) => `${name}（${count} 个文件）`)

  const routes = new Set<string>()
  const apis = new Set<string>()
  const tables = new Set<string>()
  const components = new Set<string>()
  let primaryColor: string | undefined
  let readme = ''
  const designVariables = new Map<string, string>()
  const colorFrequency = new Map<string, number>()
  const radiusFrequency = new Map<string, number>()
  let detectedFontFamily = ''
  let sawSidebar = false
  let sawTopbar = false

  for (const absolute of absoluteFiles) {
    const relative = path.relative(root, absolute).replace(/\\/g, '/')
    if (/^readme(\.md|\.mdx|\.txt)?$/i.test(path.basename(relative))) {
      try {
        const content = await fs.readFile(absolute, 'utf8')
        readme = content.slice(0, 1800)
      } catch {
        // ignore unreadable readme
      }
      continue
    }
    if (!/\.(ts|tsx|js|jsx|mjs|cjs|vue|css|scss|less|py|go|java)$/i.test(relative)) continue
    let content = ''
    try {
      const info = await fs.stat(absolute)
      if (info.size > MAX_FILE_SIZE) continue
      content = await fs.readFile(absolute, 'utf8')
    } catch {
      continue
    }
    if (!primaryColor) {
      const colorMatch = content.match(/--(?:brand|primary)(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})/)
      if (colorMatch) primaryColor = colorMatch[1]
    }
    for (const match of content.matchAll(/--([a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)/g)) {
      const name = match[1].toLowerCase()
      const value = match[2].trim()
      if (!name || !value || value.length > 180 || /var\(/i.test(value)) continue
      if (!designVariables.has(name)) designVariables.set(name, value)
    }
    if (/\.(css|scss|less|vue|html?)$/i.test(relative) || /\.(tsx|jsx)$/i.test(relative)) {
      for (const match of content.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)) {
        const color = match[0].toLowerCase()
        colorFrequency.set(color, (colorFrequency.get(color) || 0) + 1)
      }
      if (!detectedFontFamily) {
        const fontMatch = content.match(/font-family\s*:\s*([^;}{]+)/i)
        const candidate = fontMatch?.[1]?.replace(/!important/gi, '').trim() || ''
        if (candidate && candidate.length <= 160 && !/var\(/i.test(candidate)) detectedFontFamily = candidate
      }
      for (const match of content.matchAll(/border-radius\s*:\s*([^;}{]+)/gi)) {
        const firstValue = match[1].replace(/!important/gi, '').trim().split(/\s+/)[0] || ''
        if (!firstValue || firstValue.includes('var(') || firstValue === '50%' || firstValue.length > 16) continue
        if (/^(?:\d+(?:\.\d+)?(?:px|rem|em|%)|0)$/.test(firstValue)) {
          radiusFrequency.set(firstValue, (radiusFrequency.get(firstValue) || 0) + 1)
        }
      }
      if (!sawSidebar && /(?:class(?:Name)?\s*=\s*["'`][^"'`]*(?:sidebar|sider|side-nav|app-side)|\bel-aside\b|<aside\b)/i.test(content)) sawSidebar = true
      if (!sawTopbar && /(?:class(?:Name)?\s*=\s*["'`][^"'`]*(?:topbar|top-bar|header-bar|app-header)|\bel-header\b|\b<a-layout-header\b)/i.test(content)) sawTopbar = true
    }
    for (const match of content.matchAll(/['"`](\/[a-zA-Z0-9_\-/:{}]*[a-zA-Z0-9_\-}]?)['"`]/g)) {
      const value = match[1]
      if (value.length > 1 && value.length < 100 && !value.startsWith('//')) routes.add(value)
    }
    for (const match of content.matchAll(/(?:fetch|axios\.(?:get|post|put|delete|patch)|request)\s*\(\s*['"`]([^'"`]+)['"`]/g)) {
      apis.add(match[1])
    }
    for (const match of content.matchAll(/(?:GET|POST|PUT|DELETE|PATCH)\s+['"`](\/[^'"`]+)['"`]/g)) {
      apis.add(`${match[0].split(/\s+/)[0]} ${match[1]}`)
    }
    for (const match of content.matchAll(/ipcMain\.(?:handle|on)\(\s*['"`]([^'"`]+)['"`]/g)) {
      apis.add(`ipc:${match[1]}`)
    }
    for (const match of content.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-zA-Z0-9_]+)/gi)) {
      tables.add(match[1])
    }
    for (const match of content.matchAll(/^(?:export\s+)?(?:interface|type|class)\s+([A-Z][a-zA-Z0-9_]+)/gm)) {
      tables.add(match[1])
    }
    if (/\.(tsx|jsx|vue)$/i.test(relative)) {
      const base = path.basename(relative).replace(/\.[^.]+$/, '')
      if (/components?|pages?|views?/i.test(relative) || /^[A-Z]/.test(base)) components.add(base)
    }
  }
  const sortedColors = Array.from(colorFrequency.entries()).sort((left, right) => right[1] - left[1]).map(([color]) => color)
  const variablePrimary = findDesignVariable(designVariables, [
    /^(?:color[-_])?primary(?:[-_]|$)/,
    /^(?:brand|theme|main)(?:[-_]|$)/
  ], { color: true, exclude: /light|dark|hover|disabled|bg|background|text|border|soft|muted|contrast/ })
  const resolvedPrimary = primaryColor || variablePrimary || sortedColors.find(isVividColor)
  if (resolvedPrimary) primaryColor = resolvedPrimary
  const variableRadius = findDesignVariable(designVariables, [
    /^(?:radius|border-radius|rounded)(?:[-_]|$)/,
    /^(?:radius-base|border-radius-base)$/
  ])
  const modeRadius = Array.from(radiusFrequency.entries()).sort((left, right) => right[1] - left[1])[0]?.[0]
  const designProfile: CodeDesignProfile = {
    primaryColor,
    accentColor: findDesignVariable(designVariables, [/^(?:color[-_])?accent(?:[-_]|$)/, /^(?:color[-_])?secondary(?:[-_]|$)/], {
      color: true,
      exclude: /bg|background|text|border|hover|disabled|soft/
    }),
    backgroundColor: findDesignVariable(designVariables, [/^background(?:[-_]color)?$/, /^(?:page|body|app|canvas|layout)[-_]bg$/, /^bg(?:[-_]|$)/, /background/], {
      color: true,
      exclude: /gradient|image|overlay|mask|blur|hover|active|placeholder|disabled|input|opacity/
    }),
    surfaceColor: findDesignVariable(designVariables, [/^(?:surface|card[-_]bg|panel[-_]bg|color[-_]bg[-_]container|bg[-_]surface)(?:[-_]|$)/, /surface/, /(?:card|panel)[-_]bg/], {
      color: true,
      exclude: /hover|active|border|line|shadow|muted|text|placeholder|input|disabled/
    }),
    textColor: findDesignVariable(designVariables, [/^(?:color[-_])?text(?:[-_]|$)/, /^(?:ink|foreground|title[-_]color)(?:[-_]|$)/], {
      color: true,
      exclude: /muted|secondary|sub|light|placeholder|disabled|inverse|hover|link|brand|primary/
    }),
    mutedColor: findDesignVariable(designVariables, [/muted/, /secondary|subtext|sub[-_]text|text[-_]2/], {
      color: true,
      exclude: /bg|background|border|line|button|hover/
    }),
    borderColor: findDesignVariable(designVariables, [/^border(?:[-_]|$)/, /^line(?:[-_]|$)/, /divider/], {
      color: true,
      exclude: /radius|width|style|hover|focus|active|error|danger/
    }),
    sidebarColor: findDesignVariable(designVariables, [/^(?:sidebar|sider|aside)(?:[-_]|$)/, /side[-_]bg/], {
      color: true,
      exclude: /text|border|hover|active|width|shadow/
    }),
    fontFamily: findDesignVariable(designVariables, [/^(?:font[-_]?family|font[-_]?sans|font[-_]?base|body[-_]?font|font)$/]) || detectedFontFamily || undefined,
    borderRadius: (variableRadius?.split(/\s+/)[0] || modeRadius || '').slice(0, 20) || undefined,
    layout: sawSidebar ? (sawTopbar ? 'mixed' : 'sidebar') : sawTopbar ? 'topbar' : undefined
  }
  const colorTokens = uniqueLimited([resolvedPrimary || '', ...sortedColors], 16)
  if (colorTokens.length) designProfile.colorTokens = colorTokens
  for (const key of Object.keys(designProfile) as Array<keyof CodeDesignProfile>) {
    if (designProfile[key] === undefined || designProfile[key] === '') delete designProfile[key]
  }
  const hasDesignProfile = Object.keys(designProfile).length > 0
  const entryFiles = files.filter((file) => /(^|\/)(src\/)?(main|index|app|electron|preload)\.[cm]?[jt]sx?$/i.test(file)).slice(0, 20)
  const coreFlows = [
    routes.size ? `页面路由 ${routes.size} 个：${uniqueLimited(routes, 20).join('、')}` : '',
    apis.size ? `接口调用 ${apis.size} 个：${uniqueLimited(apis, 20).join('、')}` : '',
    tables.size ? `数据表/模型 ${tables.size} 个：${uniqueLimited(tables, 20).join('、')}` : '',
    components.size ? `页面/组件 ${components.size} 个：${uniqueLimited(components, 20).join('、')}` : ''
  ].filter(Boolean)
  const architecture = [
    framework ? `框架：${framework}` : '',
    uiLibrary ? `UI 库：${uiLibrary}` : '',
    stack.length ? `技术栈：${uniqueLimited(stack, 16).join('、')}` : '',
    primaryColor ? `主色：${primaryColor}` : '',
    hasDesignProfile ? `设计基线：${describeDesignProfile(designProfile)}` : '',
    modules.length ? `主要模块：${modules.slice(0, 12).join('、')}` : '',
    entryFiles.length ? `关键入口：${entryFiles.join('、')}` : '',
    scripts.length ? `脚本：${scripts.join('；')}` : ''
  ].filter(Boolean)

  return {
    fileCount: files.length,
    modules,
    routes: uniqueLimited(routes, 80),
    apis: uniqueLimited(apis, 80),
    tables: uniqueLimited(tables, 60),
    components: uniqueLimited(components, 80),
    readme,
    packageName,
    description,
    framework,
    uiLibrary,
    primaryColor,
    stack: uniqueLimited(stack, 20),
    frontendConstraints: uniqueLimited(frontendConstraints, 16),
    architecture,
    coreFlows,
    entryFiles,
    scripts,
    ...(hasDesignProfile ? { designProfile } : {})
  }
}
