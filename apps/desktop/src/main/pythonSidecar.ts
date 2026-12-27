import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

interface PendingRequest {
  resolve: (value: unknown) => void
  timer: NodeJS.Timeout
}

export interface PythonSidecarEvent {
  event: string
  payload: unknown
}

type PythonSidecarEventListener = (event: PythonSidecarEvent) => void

let child: ChildProcessWithoutNullStreams | null = null
let childDb = ''
let sequence = 0
let stdoutBuffer = ''
const pending = new Map<number, PendingRequest>()
const eventListeners = new Set<PythonSidecarEventListener>()

/** Subscribe to unsolicited JSON-line notifications emitted by the Python runtime. */
export function onPythonSidecarEvent(listener: PythonSidecarEventListener): () => void {
  eventListeners.add(listener)
  return () => eventListeners.delete(listener)
}

function sidecarScript(): string | null {
  const candidates = [
    path.join(__dirname, '../../python_backend/sidecar.py'),
    process.resourcesPath ? path.join(process.resourcesPath, 'python_backend', 'sidecar.py') : '',
    path.join(process.cwd(), 'python_backend', 'sidecar.py')
  ].filter(Boolean)
  return candidates.find((candidate) => fs.existsSync(candidate)) || null
}

function sidecarExecutable(): string | null {
  const executable = process.platform === 'win32' ? 'ai-workbench-sidecar.exe' : 'ai-workbench-sidecar'
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'python_backend', executable) : '',
    path.join(__dirname, '../../python_backend/dist/ai-workbench-sidecar', executable),
    path.join(process.cwd(), 'python_backend', 'dist', 'ai-workbench-sidecar', executable)
  ].filter(Boolean)
  return candidates.find((candidate) => fs.existsSync(candidate)) || null
}

function rejectAll(): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.resolve(null)
  }
  pending.clear()
}

/**
 * The Windows venv python.exe is a launcher that starts the real interpreter
 * as a child process. Terminating only the launcher left the real sidecar
 * alive after a workspace switch, so the next request could spawn another
 * process against the same SQLite file. Kill the whole tree on Windows.
 */
function terminateProcessTree(processHandle: ChildProcessWithoutNullStreams): void {
  if (!processHandle || processHandle.exitCode !== null || !processHandle.pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(processHandle.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000
      })
      return
    } catch {
      // Fall through to the regular child.kill() below.
    }
  }
  try {
    processHandle.kill()
  } catch {
    // The process may already have exited.
  }
}

function ensureProcess(dbPath: string): ChildProcessWithoutNullStreams | null {
  if (child && !child.killed && childDb === dbPath) return child
  if (child) {
    const previous = child
    rejectAll()
    terminateProcessTree(previous)
    child = null
    childDb = ''
  }
  const script = sidecarScript()
  const executable = script ? null : sidecarExecutable()
  if (!script && !executable) return null
  let command: string
  let args: string[]
  if (script) {
    const venvPython = process.platform === 'win32'
      ? path.join(path.dirname(script), '.venv', 'Scripts', 'python.exe')
      : path.join(path.dirname(script), '.venv', 'bin', 'python')
    command = process.env['WORKBENCH_PYTHON'] || (fs.existsSync(venvPython) ? venvPython : 'python')
    args = ['-u', script, '--db', dbPath]
  } else {
    command = executable!
    args = ['--db', dbPath]
  }
  let spawned: ChildProcessWithoutNullStreams
  try {
    spawned = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        HF_HUB_DISABLE_SYMLINKS_WARNING: '1'
      }
    })
  } catch (error) {
    console.error('Python retrieval sidecar failed to start:', error)
    child = null
    return null
  }
  child = spawned
  childDb = dbPath
  stdoutBuffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk
    const lines = stdoutBuffer.split(/\r?\n/)
    stdoutBuffer = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const response = JSON.parse(line) as {
          id?: number; ok?: boolean; result?: unknown; error?: string; event?: string; payload?: unknown
        }
        if (typeof response.event === 'string') {
          for (const listener of eventListeners) {
            try {
              listener({ event: response.event, payload: response.payload })
            } catch (error) {
              console.error('Python sidecar event listener failed:', error)
            }
          }
          continue
        }
        if (typeof response.id !== 'number') continue
        const entry = pending.get(response.id)
        if (!entry) continue
        clearTimeout(entry.timer)
        pending.delete(response.id)
        if (response.ok) entry.resolve(response.result)
        else {
          console.error('Python sidecar error:', response.error)
          entry.resolve(null)
        }
      } catch (error) {
        console.error('Invalid Python sidecar response:', error)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    const text = chunk.trim()
    if (text) console.error('[python-sidecar]', text.slice(0, 1000))
  })
  child.on('exit', () => {
    // An old sidecar's delayed exit event must not clear a replacement child
    // or reject requests that belong to the new workspace database.
    if (child !== spawned) return
    rejectAll()
    child = null
    childDb = ''
  })
  child.on('error', (error) => {
    if (child !== spawned) return
    console.error('Python sidecar process error:', error)
    rejectAll()
    child = null
    childDb = ''
  })
  return child
}

/** Returns null (so callers can fall back to the TS implementation) on any failure. */
export function pythonRequest<T>(dbPath: string, method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const processHandle = ensureProcess(dbPath)
    if (!processHandle) return resolve(null)
    const id = ++sequence
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(null)
    }, timeoutMs)
    pending.set(id, { resolve: (value) => resolve(value as T | null), timer })
    try {
      processHandle.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      console.error('Python sidecar write failed:', error)
      resolve(null)
    }
  })
}

/**
 * Answer a blocking Python→Electron host call. The sidecar keeps owning the
 * Agent loop; Electron only executes operations that need its live handles
 * (currently MCP SDK client calls hosted by McpManager).
 */
export function sendPythonHostResponse(requestId: string, response: Record<string, unknown>): boolean {
  if (!requestId || !child || child.killed || !child.stdin.writable) return false
  try {
    child.stdin.write(`${JSON.stringify({
      id: -1, method: '__host_response', params: { requestId, ...response }
    })}\n`)
    return true
  } catch {
    return false
  }
}

export function stopPythonSidecar(): void {
  rejectAll()
  const previous = child
  child = null
  childDb = ''
  if (previous) terminateProcessTree(previous)
}
