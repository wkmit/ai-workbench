import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

interface AppStateFile {
  recentWorkspaces: Array<{ path: string; lastOpenedAt: string }>
}

const defaultState = (): AppStateFile => ({ recentWorkspaces: [] })

export function appStatePath(): string {
  return path.join(app.getPath('userData'), 'app-state.json')
}

export function readAppState(): AppStateFile {
  try {
    const raw = fs.readFileSync(appStatePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<AppStateFile>
    return {
      recentWorkspaces: Array.isArray(parsed.recentWorkspaces)
        ? parsed.recentWorkspaces.filter((item) => item && typeof item.path === 'string')
        : []
    }
  } catch {
    return defaultState()
  }
}

export function writeAppState(state: AppStateFile): void {
  const file = appStatePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8')
}

export function rememberWorkspace(workspacePath: string): void {
  const state = readAppState()
  const next = state.recentWorkspaces.filter((item) => item.path !== workspacePath)
  next.unshift({ path: workspacePath, lastOpenedAt: new Date().toISOString() })
  writeAppState({ recentWorkspaces: next.slice(0, 12) })
}

export function forgetWorkspace(workspacePath: string): void {
  const state = readAppState()
  writeAppState({
    recentWorkspaces: state.recentWorkspaces.filter((item) => item.path !== workspacePath)
  })
}
