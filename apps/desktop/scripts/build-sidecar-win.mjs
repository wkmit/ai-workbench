import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(here, '..')
const backend = path.join(desktopRoot, 'python_backend')
const python = process.env.WORKBENCH_PYTHON || path.join(backend, '.venv', 'Scripts', 'python.exe')

if (process.platform !== 'win32') {
  console.error('build-sidecar-win.mjs is for Windows packaging only.')
  process.exit(1)
}
if (!fs.existsSync(python)) {
  console.error(`Python venv not found: ${python}`)
  console.error('Run: cd apps/desktop/python_backend && py -m venv .venv && .venv\\Scripts\\python.exe -m pip install -r requirements-build.txt')
  process.exit(1)
}

const check = spawnSync(python, ['-c', 'import PyInstaller'], { cwd: backend, stdio: 'ignore' })
if (check.status !== 0) {
  console.error('PyInstaller is not installed in the sidecar venv.')
  console.error('Run: .venv\\Scripts\\python.exe -m pip install -r requirements-build.txt')
  process.exit(1)
}

const result = spawnSync(
  python,
  [
    '-m', 'PyInstaller', '--noconfirm', '--clean',
    '--distpath', 'dist', '--workpath', 'build/pyinstaller',
    'ai-workbench-sidecar.spec'
  ],
  { cwd: backend, stdio: 'inherit', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }
)
if (result.error) console.error(result.error)
process.exit(result.status ?? 1)
