import { app, BrowserWindow, Menu, shell } from 'electron'
import path from 'node:path'
import { registerIpc } from './ipc'
import { WorkspaceManager } from './workspace'
import { startWorkflowScheduler } from './workflowScheduler'
import { stopPythonSidecar } from './pythonSidecar'

let mainWindow: BrowserWindow | null = null
let workspaceManager: WorkspaceManager | null = null
let stopWorkflowScheduler: (() => void) | null = null

app.setName('AI Workbench')

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f3f6f9',
    title: 'AI 工作台',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.setMenuBarVisibility(false)
    mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('Renderer failed to load:', errorCode, errorDescription)
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null)
    workspaceManager = new WorkspaceManager(() => mainWindow)
    registerIpc(workspaceManager)
    stopWorkflowScheduler = startWorkflowScheduler(workspaceManager)
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    stopWorkflowScheduler?.()
    stopPythonSidecar()
    workspaceManager?.closeCurrent()
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    stopPythonSidecar()
    workspaceManager?.closeCurrent()
  })
}
