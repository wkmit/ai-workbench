import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(here, '..')
const backend = path.join(desktopRoot, 'python_backend')
const venvPython = process.platform === 'win32'
  ? path.join(backend, '.venv', 'Scripts', 'python.exe')
  : path.join(backend, '.venv', 'bin', 'python')
const configuredPython = process.env.WORKBENCH_PYTHON?.trim()
const python = configuredPython || (fs.existsSync(venvPython) ? venvPython : 'python')

if (!configuredPython && python === 'python') {
  console.error('Python environment not found.')
  console.error('Install requirements-build.txt with Python 3.12, then set WORKBENCH_PYTHON to that interpreter.')
  process.exit(1)
}

const check = spawnSync(python, ['-c', 'import PyInstaller'], { cwd: backend, stdio: 'ignore' })
if (check.status !== 0) {
  console.error('PyInstaller is not installed in the Python environment.')
  console.error(`Run: ${python === 'python' ? 'python' : JSON.stringify(python)} -m pip install -r requirements-build.txt`)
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
