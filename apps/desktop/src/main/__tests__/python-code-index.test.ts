import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceDatabase } from '../db'
import { listRepositoryBranches, scanCodeRepository } from '../codeIndex'
import { pythonRequest, stopPythonSidecar } from '../pythonSidecar'

const tempDirs: string[] = []

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

afterEach(async () => {
  stopPythonSidecar()
  await new Promise((resolve) => setTimeout(resolve, 120))
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* Windows sidecar handle */ }
  }
})

describe('Python code repository scanner', () => {
  it('lists local and remote-tracking branches without truncation in TS and Python', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-branches-'))
    tempDirs.push(root)
    fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
    const db = new WorkspaceDatabase(root)
    try {
      const repo = path.join(root, 'repo')
      fs.mkdirSync(repo, { recursive: true })
      const git = (args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git(['init'])
      git(['config', 'user.email', 'test@example.com'])
      git(['config', 'user.name', 'Workbench Test'])
      git(['checkout', '-b', 'main'])
      fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n')
      git(['add', '.'])
      git(['commit', '-m', 'init'])
      const head = git(['rev-parse', 'HEAD']).trim()
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: repo,
        encoding: 'utf8',
        input: [
          `create refs/remotes/origin/remote-only ${head}`,
          `create refs/remotes/origin/HEAD ${head}`,
          ...Array.from({ length: 102 }, (_, index) => `create refs/heads/bulk-${String(index).padStart(3, '0')} ${head}`)
        ].join('\n') + '\n',
        stdio: ['pipe', 'pipe', 'pipe']
      })
      const tsBranches = await listRepositoryBranches('local', repo)
      const dbFile = path.join(root, '.workbench', 'workbench.db')
      const pyBranches = await pythonRequest<{ branches?: string[] }>(
        dbFile, 'list_repository_branches', { sourceType: 'local', source: repo }, 30000
      )
      expect(pyBranches?.branches).toEqual(tsBranches)
      expect(tsBranches).toEqual(expect.arrayContaining(['main', 'remote-only']))
      expect(tsBranches).not.toContain('HEAD')
      expect(tsBranches).not.toContain('origin')
      expect(tsBranches.length).toBeGreaterThanOrEqual(104)
    } finally {
      db.close()
    }
  }, 30000)

  it('creates, updates, indexes and removes repositories through Python RPC with CRUD parity', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-repocrud-'))
    tempDirs.push(root)
    fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
    const db = new WorkspaceDatabase(root)
    try {
      const project = db.createProject({ name: 'Python 仓库 CRUD 项目' })
      const unit = db.listBusinessUnits(project.id)[0]
      const dbFile = path.join(root, '.workbench', 'workbench.db')
      const remote = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['createCodeRepository']> }>(
        dbFile, 'create_code_repository', { projectId: project.id, input: {
          sourceType: 'remote', remoteUrl: 'https://example.com/org/demo-repo.git', name: '', module: ' 核心 ',
          businessUnitIds: [unit.id], branch: 'main', description: ' 在线仓库 '
        } }, 30000
      )
      expect(remote?.repository).toMatchObject({
        projectId: project.id, name: 'demo-repo', sourceType: 'remote', remoteUrl: 'https://example.com/org/demo-repo.git',
        businessUnitId: unit.id, businessUnitIds: [unit.id], module: '核心', branch: 'main', description: '在线仓库', enabled: true
      })
      expect(remote?.repository?.path).toContain(path.join('.workbench', 'code-repositories'))
      expect(db.listCodeRepositories(project.id).some((item) => item.id === remote?.repository?.id)).toBe(true)

      const fixture = path.join(root, 'fixture-repo')
      fs.mkdirSync(fixture, { recursive: true })
      const local = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['createCodeRepository']> }>(
        dbFile, 'create_code_repository', { projectId: project.id, input: {
          name: '本地样例', path: fixture, businessUnitId: unit.id, enabled: false
        } }, 30000
      )
      expect(local?.repository).toMatchObject({
        name: '本地样例', path: fixture, sourceType: 'local', businessUnitIds: [unit.id], enabled: false
      })
      const updated = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['updateCodeRepository']> }>(
        dbFile, 'update_code_repository', { repositoryId: local!.repository!.id, input: {
          name: ' 改名仓库 ', module: ' 前端 ', branch: ' feature ', description: ' 更新说明 ', enabled: true,
          businessUnitIds: []
        } }, 30000
      )
      expect(updated?.repository).toMatchObject({
        id: local?.repository?.id, name: '改名仓库', module: '前端', branch: 'feature',
        description: '更新说明', enabled: true, businessUnitId: null, businessUnitIds: []
      })
      const saved = await pythonRequest<{ repository?: ReturnType<WorkspaceDatabase['saveCodeRepositoryIndex']> }>(
        dbFile, 'save_code_repository_index', { repositoryId: local!.repository!.id, index: {
          fileCount: 2, modules: ['src（2 个文件）'], routes: ['/demo'], apis: [], tables: [], components: ['Demo'],
          readme: '# Demo', framework: 'React'
        } }, 30000
      )
      expect(saved?.repository?.index).toMatchObject({ fileCount: 2, framework: 'React', routes: ['/demo'] })
      expect(saved?.repository?.lastIndexedAt).toBeTruthy()
      expect(db.listCodeRepositories(project.id).find((item) => item.id === local?.repository?.id)?.index?.fileCount).toBe(2)
      const understanding = await pythonRequest<{ document?: { id: string; title: string } | null }>(
        dbFile, 'code_understanding_refresh', { projectId: project.id }, 30000
      )
      expect(understanding?.document?.title).toBe(`代码库理解 · ${project.name}`)
      const report = db.listDocuments(project.id).find((item) => item.id === understanding?.document?.id)
      expect(report?.content).toContain('## 改名仓库')
      expect(report?.content).toContain('### 核心设计')
      expect(report?.content).toContain('路由：/demo')

      const synced = await pythonRequest<{ result?: { path: string; branch: string } }>(
        dbFile, 'sync_code_repository', { repository: updated?.repository, cachePath: path.join(root, 'cache') }, 30000
      )
      expect(synced?.result).toEqual({ path: fs.realpathSync.native(fixture), branch: 'feature' })
      const loaded = await pythonRequest<{ job?: { running: boolean; currentRepositoryId: string; completedRepositoryIds: string[]; total: number; error: string; message: string } }>(
        dbFile, 'code_load_start', { projectId: project.id, repositoryIds: [local!.repository!.id] }, 60000
      )
      expect(loaded?.job).toMatchObject({
        running: false, currentRepositoryId: '', completedRepositoryIds: [local?.repository?.id], total: 1, error: ''
      })
      expect(loaded?.job?.message).toContain('加载完成')
      const loadStatus = await pythonRequest<{ job?: { completedRepositoryIds: string[]; running: boolean } }>(dbFile, 'code_load_status', {})
      expect(loadStatus?.job).toMatchObject({ running: false, completedRepositoryIds: [local?.repository?.id] })
      const pyBranches = await pythonRequest<{ branches?: string[] }>(
        dbFile, 'list_repository_branches', { sourceType: 'local', source: fixture }, 30000
      )
      expect(pyBranches?.branches).toEqual(await listRepositoryBranches('local', fixture))
      expect(pyBranches?.branches).toEqual([])
      const listed = await pythonRequest<{ repositories?: Array<{ id: string }> }>(
        dbFile, 'code_repositories_list', { projectId: project.id }, 15000
      )
      expect(listed?.repositories?.map((item) => item.id).sort()).toEqual(db.listCodeRepositories(project.id).map((item) => item.id).sort())
      const removed = await pythonRequest<{ ok?: boolean }>(
        dbFile, 'delete_code_repository', { repositoryId: local!.repository!.id }, 15000
      )
      expect(removed?.ok).toBe(true)
      expect(db.listCodeRepositories(project.id).some((item) => item.id === local?.repository?.id)).toBe(false)
    } finally {
      db.close()
    }
  }, 60000)

  it('matches the TypeScript scanner for files, routes, APIs, models, components and design baseline', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-codeindex-'))
    tempDirs.push(root)
    const repo = path.join(root, 'sample-repo')
    fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
    write(repo, 'package.json', JSON.stringify({
      name: 'styled-dashboard', description: 'Python scanner fixture', scripts: { dev: 'vite', build: 'vite build' },
      dependencies: { react: '^19', 'react-dom': '^19', 'react-router-dom': '^7', antd: '^5', zustand: '^5' },
      devDependencies: { vite: '^8', typescript: '^7', vitest: '^5' }
    }, null, 2))
    write(repo, 'README.md', '# Styled Dashboard\n\n用于验证 Python 代码库索引。\n')
    write(repo, 'src/main.tsx', [
      'import React from "react"',
      'const routes = ["/dashboard", "/settings/users", "/api/projects"]',
      'export function App() { return <div className="app-shell"><aside className="sidebar">nav</aside><header className="topbar">top</header></div> }'
    ].join('\n'))
    write(repo, 'src/api/client.ts', [
      'export interface ProjectRecord { id: string; name: string }',
      "export const load = () => fetch('/api/projects')",
      "export const login = () => axios.post('/api/login', {})",
      "ipcMain.handle('demo:run', async () => true)"
    ].join('\n'))
    write(repo, 'src/components/ProjectCard.tsx', 'export function ProjectCard() { return <div className="card">card</div> }')
    write(repo, 'src/pages/Dashboard.tsx', 'export default function Dashboard() { return <main>dashboard</main> }')
    write(repo, 'src/db/schema.sql', 'CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);\nCREATE TABLE IF NOT EXISTS tasks (id TEXT);')
    write(repo, 'src/styles.css', [
      ':root {',
      '  --color-primary: #0f766e;',
      '  --color-accent: #f59e0b;',
      '  --background: #f8fafc;',
      '  --surface: #ffffff;',
      '  --text-color: #0f172a;',
      '  --muted-color: #64748b;',
      '  --border-color: #cbd5e1;',
      '  --sidebar-bg: #0b2530;',
      '  --font-family: "Inter", "Microsoft YaHei", sans-serif;',
      '  --radius-base: 12px;',
      '}',
      'body { font-family: "Inter", sans-serif; border-radius: 12px; color: #0f172a; background: #f8fafc; }',
      '.sidebar { background: #0b2530; } .topbar { border: 1px solid #cbd5e1; }'
    ].join('\n'))

    const tsSummary = await scanCodeRepository(repo)
    const response = await pythonRequest<{ summary?: typeof tsSummary }>(
      path.join(root, '.workbench', 'workbench.db'), 'scan_code_repository', { path: repo }, 30000
    )
    expect(response?.summary).toBeTruthy()
    expect(response?.summary).toEqual(tsSummary)
    expect(response?.summary).toMatchObject({
      fileCount: 8, framework: 'React', uiLibrary: 'Ant Design', primaryColor: '#0f766e',
      packageName: 'styled-dashboard', description: 'Python scanner fixture'
    })
    expect(response?.summary?.stack).toEqual(expect.arrayContaining(['React', 'TypeScript', 'Zustand', 'React Router', 'Vite', 'Vitest']))
    expect(response?.summary?.routes).toEqual(expect.arrayContaining(['/dashboard', '/settings/users']))
    expect(response?.summary?.apis).toEqual(expect.arrayContaining(['/api/projects', '/api/login', 'ipc:demo:run']))
    expect(response?.summary?.tables).toContain('ProjectRecord')
    expect(response?.summary?.components).toEqual(expect.arrayContaining(['ProjectCard', 'Dashboard']))
    expect(response?.summary?.designProfile).toMatchObject({
      primaryColor: '#0f766e', accentColor: '#f59e0b', backgroundColor: '#f8fafc', surfaceColor: '#ffffff',
      textColor: '#0f172a', borderColor: '#cbd5e1', sidebarColor: '#0b2530', borderRadius: '12px', layout: 'mixed'
    })
    expect(response?.summary?.frontendConstraints).toEqual(expect.arrayContaining([
      '框架：React', 'UI 库：Ant Design', '状态管理：Zustand', '路由：React Router', '语言：TypeScript，改动需通过类型检查'
    ]))
  }, 60000)

  it('ignores dependency/build directories and supports plain non-package folders', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workbench-py-codeindex-plain-'))
    tempDirs.push(root)
    const repo = path.join(root, 'plain')
    fs.mkdirSync(path.join(root, '.workbench'), { recursive: true })
    write(repo, 'src/app.py', 'def main():\n    return "/plain-route"\n')
    write(repo, 'node_modules/ignored/index.js', 'export const route = "/should-not-appear"\n')
    write(repo, 'dist/ignored.js', 'export const route = "/built-output"\n')
    const tsSummary = await scanCodeRepository(repo)
    const response = await pythonRequest<{ summary?: typeof tsSummary }>(
      path.join(root, '.workbench', 'workbench.db'), 'scan_code_repository', { path: repo }, 30000
    )
    expect(response?.summary).toEqual(tsSummary)
    expect(response?.summary?.fileCount).toBe(1)
    expect(response?.summary?.routes).toEqual(['/plain-route'])
    expect(response?.summary?.framework).toBeUndefined()
    expect(response?.summary?.designProfile).toBeUndefined()
  }, 60000)
})
