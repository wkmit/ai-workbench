import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const packagePath = require.resolve('electron-vite/package.json')
const bin = path.join(path.dirname(packagePath), 'bin', 'electron-vite.js')
const env = { ...process.env }

// DSH runs with ELECTRON_RUN_AS_NODE=1 in some shells. Strip it so Electron
// launches as an app instead of a Node process.
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(process.execPath, [bin, 'dev'], {
  cwd: process.cwd(),
  env,
  stdio: 'inherit'
})

child.on('exit', (code) => process.exit(code ?? 1))
