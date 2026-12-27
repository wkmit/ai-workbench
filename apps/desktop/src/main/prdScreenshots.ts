import { BrowserWindow } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PrdScreenshot } from '../shared/types'
import type { WorkspaceDatabase } from './db'
import { stripPrototypeAnnotations } from './prototypeAnnotations'
import { pythonRequest } from './pythonSidecar'

export interface CapturedPrototypeScreen {
  screenTitle: string
  fileName: string
  data: Buffer
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(win: BrowserWindow, expression: string, timeoutMs = 5000): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const ready = await win.webContents.executeJavaScript(expression)
      if (ready) return
    } catch {
      // page may still be loading
    }
    await wait(120)
  }
  throw new Error('原型页面加载超时，无法生成线上截图')
}

export async function capturePrototypeScreens(html: string, limit = 8): Promise<CapturedPrototypeScreen[]> {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      offscreen: true,
      sandbox: false,
      contextIsolation: true,
      backgroundThrottling: false
    }
  })
  const shots: CapturedPrototypeScreen[] = []
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    await waitFor(win, 'Boolean(document.querySelector("#app") && document.querySelector("#app").children.length)')
    await wait(200)
    const capture = async (screenTitle: string): Promise<void> => {
      const image = await win.webContents.capturePage()
      if (image.isEmpty()) return
      const resized = image.getSize().width > 960 ? image.resize({ width: 960 }) : image
      const data = resized.toJPEG(82)
      shots.push({
        screenTitle,
        fileName: `screen-${String(shots.length + 1).padStart(2, '0')}.jpg`,
        data
      })
    }
    const hasLogin = await win.webContents.executeJavaScript('Boolean(document.querySelector(".login-page"))') as boolean
    if (hasLogin) {
      await capture('登录')
      await win.webContents.executeJavaScript(`(() => {
        const user = document.getElementById('loginUser')
        const pass = document.getElementById('loginPass')
        if (user) user.value = 'admin'
        if (pass) pass.value = '123456'
        const button = document.querySelector('[data-act="start"]')
        if (button) button.click()
      })()`)
      await wait(320)
    }
    const titles = await win.webContents.executeJavaScript(
      'Array.from(document.querySelectorAll(".nav-item")).map(function (item) { return (item.textContent || "").trim() })'
    ) as string[]
    for (let index = 0; index < titles.length && shots.length < limit; index += 1) {
      await win.webContents.executeJavaScript(`(() => {
        const item = document.querySelectorAll('.nav-item')[${index}]
        if (item) item.click()
      })()`)
      await wait(240)
      await capture(titles[index] || `页面 ${index + 1}`)
    }
    if (!shots.length) {
      await capture('页面')
    }
    return shots
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}

export async function captureVersionPrdScreenshots(
  db: WorkspaceDatabase,
  workspacePath: string,
  projectId: string,
  versionId: string
): Promise<void> {
  const pyPlan = await pythonRequest<{ plan?: {
    versionLabel: string; prototypeHtml: string; outputSubdir: string
    requirements: Array<{ id: string; title: string }>
    screenModels: Array<{ id: string; title: string; requirementId?: string; requirementTitle?: string }>
  } }>(
    path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_screenshot_plan',
    { projectId, versionId }, 180000
  )
  if (pyPlan?.plan) {
    const outputDir = path.join(workspacePath, pyPlan.plan.outputSubdir)
    await fs.rm(outputDir, { recursive: true, force: true })
    await fs.mkdir(outputDir, { recursive: true })
    const captured: Array<{ screenTitle: string; fileName: string; capturedAt: string }> = []
    if (pyPlan.plan.prototypeHtml) {
      const shots = await capturePrototypeScreens(pyPlan.plan.prototypeHtml, 12)
      for (const shot of shots.slice(0, 12)) {
        const absolutePath = path.join(outputDir, `${versionId}-${shot.fileName}`)
        await fs.writeFile(absolutePath, shot.data)
        captured.push({ screenTitle: shot.screenTitle, fileName: shot.fileName, capturedAt: new Date().toISOString() })
      }
    }
    const finalized = await pythonRequest<{ screenshots?: PrdScreenshot[] }>(
      path.join(db.getWorkspacePath(), '.workbench', 'workbench.db'), 'prd_screenshot_finalize',
      { projectId, versionId, workspacePath, captured }, 60000
    )
    if (Array.isArray(finalized?.screenshots)) return
  }
  const version = db.listVersions(projectId).find((item) => item.id === versionId)
  if (!version) throw new Error('版本不存在')
  const outputDir = path.join(workspacePath, 'files', 'prd-screenshots', versionId)
  await fs.rm(outputDir, { recursive: true, force: true })
  await fs.mkdir(outputDir, { recursive: true })
  const requirements = db.listRequirements(projectId).filter((item) => item.versionLabel === version.label)
  const screenshots: PrdScreenshot[] = []
  let prototype = db.getVersionPrototype(versionId)
  if ((!prototype?.html || !prototype.html.includes('interactive-prototype-v2')) && requirements.length) {
    db.generateRequirementPrototype(requirements[0].id)
    prototype = db.getVersionPrototype(versionId)
  }
  if (prototype?.html) {
    const captured = await capturePrototypeScreens(stripPrototypeAnnotations(prototype.html), 12)
    const usedScreens = new Set<string>()
    for (const shot of captured.slice(0, 12)) {
      const absolutePath = path.join(outputDir, `${versionId}-${shot.fileName}`)
      await fs.writeFile(absolutePath, shot.data)
      const screenModel = prototype.screenModels.find((screen) => screen.title === shot.screenTitle && !usedScreens.has(screen.id))
      if (screenModel) usedScreens.add(screenModel.id)
      const mappedRequirement = requirements.find((item) => item.id === screenModel?.requirementId)
        screenshots.push({
          id: `${versionId}-${shot.fileName}`,
          requirementId: mappedRequirement?.id || screenModel?.requirementId || requirements[0]?.id || versionId,
          requirementTitle: mappedRequirement?.title || screenModel?.requirementTitle || `版本 ${version.label} 原型`,
          screenTitle: shot.screenTitle,
        filePath: path.relative(workspacePath, absolutePath).replace(/\\/g, '/'),
        capturedAt: new Date().toISOString()
      })
    }
  }
  db.savePrdScreenshots(projectId, versionId, screenshots)
}
