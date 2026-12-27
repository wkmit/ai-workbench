import { app, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readAppState, rememberWorkspace, forgetWorkspace } from './appState'
import { WorkspaceDatabase } from './db'
import { validateLocalWorkspacePath } from './pathGuard'
import { SecretStore } from './secrets'
import type {
  RecentWorkspace,
  WorkspaceOpenResult,
  WorkspaceSummary
} from '../shared/types'

interface WorkspaceManifest {
  schemaVersion: number
  workspaceId: string
  name: string
  createdAt: string
  appVersion: string
  dataDir: string
  filesDir: string
}

interface CurrentWorkspace {
  path: string
  manifest: WorkspaceManifest
  db: WorkspaceDatabase
  secrets: SecretStore
}

const WORKSPACE_DIR = '.workbench'
const MANIFEST_FILE = 'workspace.json'

export class WorkspaceManager {
  private current: CurrentWorkspace | null = null

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  listRecent(): RecentWorkspace[] {
    const state = readAppState()
    const result: RecentWorkspace[] = []
    for (const item of state.recentWorkspaces) {
      const manifest = readManifest(item.path)
      if (!manifest) {
        forgetWorkspace(item.path)
        continue
      }
      let projectCount = 0
      try {
        const dbPath = path.join(item.path, WORKSPACE_DIR, 'workbench.db')
        if (fs.existsSync(dbPath)) {
          const db = new Database(dbPath, { readonly: true })
          const row = db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number }
          projectCount = row.count
          db.close()
        }
      } catch {
        projectCount = 0
      }
      result.push({
        path: item.path,
        name: manifest.name,
        lastOpenedAt: item.lastOpenedAt,
        projectCount
      })
    }
    return result
  }

  async chooseExisting(): Promise<WorkspaceOpenResult> {
    const options: OpenDialogOptions = {
      title: '打开工作空间',
      buttonLabel: '打开',
      properties: ['openDirectory', 'createDirectory']
    }
    const window = this.getWindow()
    const dialogResult = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (dialogResult.canceled || !dialogResult.filePaths[0]) {
      return { status: 'cancelled' }
    }
    return this.inspectPath(dialogResult.filePaths[0])
  }

  async chooseNew(): Promise<WorkspaceOpenResult> {
    const options: OpenDialogOptions = {
      title: '新建工作空间',
      buttonLabel: '选择文件夹',
      properties: ['openDirectory', 'createDirectory']
    }
    const window = this.getWindow()
    const dialogResult = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (dialogResult.canceled || !dialogResult.filePaths[0]) {
      return { status: 'cancelled' }
    }
    const target = dialogResult.filePaths[0]
    const blocked = validateLocalWorkspacePath(target)
    if (blocked) return { status: 'blocked', path: target, reason: blocked }
    const manifest = readManifest(target)
    if (manifest) return this.openAt(target)
    const entries = safeReadDir(target)
    if (entries.length > 0) {
      return {
        status: 'needsInit',
        path: target,
        reason: '该目录已有文件，将创建 .workbench 工作空间目录，不删除现有文件。'
      }
    }
    return this.initializeAt(target)
  }

  async openRecent(workspacePath: string): Promise<WorkspaceOpenResult> {
    return this.inspectPath(workspacePath)
  }

  async initializeAt(workspacePath: string): Promise<WorkspaceOpenResult> {
    const blocked = validateLocalWorkspacePath(workspacePath)
    if (blocked) return { status: 'blocked', path: workspacePath, reason: blocked }
    try {
      fs.mkdirSync(workspacePath, { recursive: true })
      const existing = readManifest(workspacePath)
      if (!existing) {
        const now = new Date().toISOString()
        const manifest: WorkspaceManifest = {
          schemaVersion: 1,
          workspaceId: `ws_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          name: path.basename(workspacePath),
          createdAt: now,
          appVersion: app.getVersion(),
          dataDir: WORKSPACE_DIR,
          filesDir: 'files'
        }
        const dirs = [
          path.join(workspacePath, WORKSPACE_DIR),
          path.join(workspacePath, WORKSPACE_DIR, 'logs'),
          path.join(workspacePath, WORKSPACE_DIR, 'cache'),
          path.join(workspacePath, WORKSPACE_DIR, 'secrets'),
          path.join(workspacePath, WORKSPACE_DIR, 'versions', 'skills'),
          path.join(workspacePath, WORKSPACE_DIR, 'versions', 'workflows'),
          path.join(workspacePath, 'files', 'projects'),
          path.join(workspacePath, 'skills'),
          path.join(workspacePath, 'workflows'),
          path.join(workspacePath, 'backups'),
          path.join(workspacePath, 'exports')
        ]
        for (const dir of dirs) fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(
          path.join(workspacePath, WORKSPACE_DIR, MANIFEST_FILE),
          JSON.stringify(manifest, null, 2),
          'utf8'
        )
      }
      return this.openAt(workspacePath)
    } catch (error) {
      return {
        status: 'error',
        path: workspacePath,
        reason: error instanceof Error ? error.message : '初始化工作空间失败'
      }
    }
  }

  getCurrent(): WorkspaceSummary | null {
    if (!this.current) return null
    return {
      name: this.current.manifest.name,
      path: this.current.path,
      schemaVersion: this.current.manifest.schemaVersion
    }
  }

  getDb(): WorkspaceDatabase {
    if (!this.current) throw new Error('尚未打开工作空间')
    return this.current.db
  }

  getSecrets(): SecretStore {
    if (!this.current) throw new Error('尚未打开工作空间')
    return this.current.secrets
  }

  closeCurrent(): void {
    if (!this.current) return
    this.current.db.close()
    this.current = null
  }

  private inspectPath(workspacePath: string): WorkspaceOpenResult {
    const blocked = validateLocalWorkspacePath(workspacePath)
    if (blocked) return { status: 'blocked', path: workspacePath, reason: blocked }
    if (!fs.existsSync(workspacePath)) {
      return { status: 'notFound', path: workspacePath, reason: '工作空间目录不存在' }
    }
    if (!fs.statSync(workspacePath).isDirectory()) {
      return { status: 'error', path: workspacePath, reason: '请选择文件夹，不是文件' }
    }
    const manifest = readManifest(workspacePath)
    if (!manifest) {
      return {
        status: 'needsInit',
        path: workspacePath,
        reason: '此处还不是 AI 工作台工作空间。是否创建 .workbench 目录并生成演示项目？'
      }
    }
    return this.openAt(workspacePath)
  }

  private openAt(workspacePath: string): WorkspaceOpenResult {
    const manifest = readManifest(workspacePath)
    if (!manifest) {
      return { status: 'notFound', path: workspacePath, reason: '缺少 .workbench/workspace.json' }
    }
    if (manifest.schemaVersion > 1) {
      return {
        status: 'error',
        path: workspacePath,
        reason: `工作空间版本 ${manifest.schemaVersion} 高于当前应用支持的版本 1，请升级应用`
      }
    }
    try {
      this.closeCurrent()
      const db = new WorkspaceDatabase(workspacePath)
      const secrets = new SecretStore(workspacePath)
      this.current = { path: workspacePath, manifest, db, secrets }
      rememberWorkspace(workspacePath)
      return {
        status: 'opened',
        path: workspacePath,
        workspace: {
          name: manifest.name,
          path: workspacePath,
          schemaVersion: manifest.schemaVersion
        }
      }
    } catch (error) {
      return {
        status: 'error',
        path: workspacePath,
        reason: error instanceof Error ? error.message : '打开工作空间失败'
      }
    }
  }
}

function readManifest(workspacePath: string): WorkspaceManifest | null {
  try {
    const file = path.join(workspacePath, WORKSPACE_DIR, MANIFEST_FILE)
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceManifest>
    if (!parsed.name || typeof parsed.schemaVersion !== 'number') return null
    return {
      schemaVersion: parsed.schemaVersion,
      workspaceId: parsed.workspaceId || '',
      name: parsed.name,
      createdAt: parsed.createdAt || '',
      appVersion: parsed.appVersion || '',
      dataDir: parsed.dataDir || WORKSPACE_DIR,
      filesDir: parsed.filesDir || 'files'
    }
  } catch {
    return null
  }
}

function safeReadDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name !== '.DS_Store' && name !== 'Thumbs.db')
  } catch {
    return []
  }
}
